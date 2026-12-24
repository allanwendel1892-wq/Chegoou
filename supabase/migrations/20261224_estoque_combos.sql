-- ============================================================================
-- CHEGOOU - ESTOQUE, PARTE 2: combos e opções
-- Rode depois do 20261224_controle_estoque.sql. Pode ser executado mais de uma vez.
--
-- Ordem da baixa de cada opção escolhida no pedido (sabor, bebida, adicional):
--   1. Existe produto com o mesmo nome controlado por quantidade? Desconta dele.
--   2. Senão, usa a ficha técnica da opção e desconta os insumos.
--   3. Senão, usa a ficha técnica do produto com o mesmo nome.
-- Não altera saldos, produtos, fichas nem pedidos já feitos.
-- ============================================================================

begin;

-- Compara nomes ignorando acento, maiúscula, espaço, hífen e pontuação
-- ("Coca- Cola Zero 1 Litro" = "coca-cola zero 1 litro")
create or replace function public.stock_key(t text) returns text
language sql immutable as $$ select regexp_replace(public.stock_norm(t), '[^a-z0-9]', '', 'g') $$;

-- Produto do cardápio que tem o mesmo nome da opção
create or replace function public.stock_option_product(p_company text, p_name text, p_mode text, p_except text)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select s.product_id from stock_product_settings s join products p on p.id::text = s.product_id
   where s.company_id = p_company and s.mode = p_mode and s.product_id is distinct from p_except
     and stock_key(p_name) <> '' and stock_key(p.name) = stock_key(p_name)
   order by s.product_id limit 1
$$;
revoke execute on function public.stock_option_product(text, text, text, text) from public, anon, authenticated;

create or replace function public.stock_order_usage(p_company text, p_items jsonb)
returns table (item_id text, qty numeric)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  it jsonb; op jsonb; opts jsonb; prod jsonb;
  v_pid text; v_name text; v_qty numeric; v_oqty numeric; v_frac numeric;
  v_group text; v_raw text; v_key text; v_base text; v_src text; m text[];
begin
  for it in select value from jsonb_array_elements(stock_items(p_items)) loop
    continue when jsonb_typeof(it) <> 'object';

    v_qty := coalesce(stock_num(it->>'quantity'), stock_num(it->>'quantidade'), stock_num(it->>'qty'), 1);
    continue when v_qty <= 0;

    -- Acha o produto pelo id; se o pedido não trouxer id (ex: WhatsApp), pelo nome
    v_pid  := coalesce(it->>'productId', it->>'product_id');
    v_name := coalesce(nullif(it->>'productName', ''), nullif(it->>'name', ''), it->>'nome', it->>'produto');
    prod := null;
    if v_pid is not null then
      select to_jsonb(p) into prod from products p
       where p.id::text = v_pid and p."companyId"::text = p_company limit 1;
    end if;
    if prod is null and stock_norm(v_name) <> '' then
      select to_jsonb(p) into prod from products p
       where p."companyId"::text = p_company and stock_norm(p.name) = stock_norm(v_name)
       order by p.id limit 1;
    end if;
    v_pid := prod->>'id';

    -- Produto (quantidade direta ou ficha técnica)
    return query
      select r.inventory_item_id, r.amount * v_qty from stock_recipes r
       where r.company_id = p_company and r.target = 'product' and r.product_id = v_pid;

    -- Opções, sabores e adicionais
    opts := '[]'::jsonb;
    if jsonb_typeof(it->'selectedOptions') = 'array' and jsonb_array_length(it->'selectedOptions') > 0 then opts := it->'selectedOptions';
    elsif jsonb_typeof(it->'options') = 'array' and jsonb_array_length(it->'options') > 0 then opts := it->'options';
    elsif jsonb_typeof(it->'complements') = 'array' then opts := it->'complements';
    end if;

    for op in select value from jsonb_array_elements(opts) loop
      continue when jsonb_typeof(op) <> 'object';
      v_raw   := coalesce(nullif(op->>'name', ''), nullif(op->>'optionName', ''), op->>'nome');
      v_group := coalesce(op->>'groupName', '');
      v_oqty  := coalesce(stock_num(op->>'quantity'), 1);
      v_key   := stock_norm(v_raw);
      v_frac  := null;
      continue when v_key = '' or v_oqty <= 0;

      -- "1/2 Calabresa" -> metade da ficha de Calabresa
      if not exists (select 1 from stock_recipes r where r.company_id = p_company and r.target = 'option' and r.option_key = v_key)
         and stock_option_product(p_company, v_key, 'unit', v_pid) is null
         and stock_option_product(p_company, v_key, 'recipe', v_pid) is null then
        m := regexp_match(v_key, '^(\d{1,2}) ?/ ?(\d{1,2}) ?(.+)$');
        if m is not null and m[2]::int > 0 then
          v_frac := m[1]::numeric / m[2]::numeric;
          v_key  := btrim(m[3]);
        elsif v_key ~ '^(meia|meio) ' then
          v_frac := 0.5;
          v_key  := btrim(substr(v_key, 6));
        end if;
      end if;

      -- 1o) É um produto controlado POR QUANTIDADE? Baixa direto do saldo dele, sempre inteiro
      v_src := stock_option_product(p_company, v_key, 'unit', v_pid);
      if v_src is not null then
        return query
          select r.inventory_item_id, r.amount * v_qty * v_oqty from stock_recipes r
           where r.company_id = p_company and r.target = 'product' and r.product_id = v_src;
        continue;
      end if;

      -- 2o) FICHA TÉCNICA: baixa os insumos, dividindo quando é meio a meio
      -- Sem a fração no nome, mas o grupo é dividido entre os sabores
      if v_frac is null and (
           op->>'dividePrice' = 'true'
        or (prod->>'pricingMode' = 'pizza' and stock_norm(v_group) like '%sabor%')
        or exists (select 1 from jsonb_array_elements(stock_items(prod->'groups')) g
                    where stock_norm(g->>'name') = stock_norm(v_group) and g->>'dividePrice' = 'true')
      ) then
        select 1.0 / greatest(count(*), 1) into v_frac
          from jsonb_array_elements(opts) o
         where coalesce(o->>'groupName', '') = v_group
           and coalesce(o->>'groupIndex', '') = coalesce(op->>'groupIndex', '');
      end if;

      -- Ficha específica do produto tem prioridade sobre a ficha geral da opção
      select r.product_id into v_base from stock_recipes r
       where r.company_id = p_company and r.target = 'option' and r.option_key = v_key and r.product_id = v_pid limit 1;

      return query
        select r.inventory_item_id, r.amount * v_qty * v_oqty * coalesce(v_frac, 1) from stock_recipes r
         where r.company_id = p_company and r.target = 'option' and r.option_key = v_key
           and r.product_id is not distinct from v_base;

      -- Sem ficha da opção: usa a ficha do produto do cardápio com o mesmo nome
      if not found then
        v_src := stock_option_product(p_company, v_key, 'recipe', v_pid);
        return query
          select r.inventory_item_id, r.amount * v_qty * v_oqty * coalesce(v_frac, 1) from stock_recipes r
           where r.company_id = p_company and r.target = 'product' and r.product_id = v_src;
      end if;
    end loop;
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';
