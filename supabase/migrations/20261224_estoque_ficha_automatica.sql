-- ============================================================================
-- CHEGOOU - ESTOQUE, PARTE 3: o botão do produto diz onde olhar
-- Rode depois do 20261224_estoque_combos.sql. Pode ser executado mais de uma vez.
--
--   Não controlar      -> a venda não mexe no estoque, nem pelas opções
--   Por quantidade     -> desconta do saldo do próprio produto
--   Por ficha técnica  -> desconta a ficha do produto e a de cada sabor/opção
--                         (opção que é produto por quantidade desconta do saldo dele)
-- Não altera saldos, fichas nem pedidos já feitos.
-- ============================================================================

begin;

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public'
              and table_name = 'stock_product_settings' and column_name = 'stock_item_id') then return; end if;

  alter table public.stock_product_settings add column stock_item_id text;
  alter table public.stock_product_settings add column recipe_percent numeric not null default 100 check (recipe_percent > 0);

  -- Produto por quantidade: o item sai da tabela de fichas e vai para a configuração
  update public.stock_product_settings s set stock_item_id = r.inventory_item_id
    from public.stock_recipes r where s.mode = 'unit' and r.target = 'product' and r.product_id = s.product_id;
  delete from public.stock_recipes r using public.stock_product_settings s
   where s.mode = 'unit' and r.target = 'product' and r.product_id = s.product_id;

  -- Combos e pizzas que já descontavam pelas opções passam para "Por ficha técnica"
  insert into public.stock_product_settings (product_id, company_id, mode, block_when_empty)
  select p.id::text, p."companyId"::text, 'recipe', false from public.products p
   where exists (
     select 1 from jsonb_array_elements(stock_items(to_jsonb(p)->'groups')) g,
                   lateral jsonb_array_elements(stock_items(g->'options')) o
      where exists (select 1 from public.stock_recipes r where r.company_id = p."companyId"::text and r.target = 'option'
                       and r.option_key = stock_norm(o->>'name') and (r.product_id is null or r.product_id = p.id::text))
         or stock_option_product(p."companyId"::text, o->>'name', 'unit', p.id::text) is not null
         or stock_option_product(p."companyId"::text, o->>'name', 'recipe', p.id::text) is not null)
  on conflict (product_id) do nothing;
end $$;

-- Produto do cardápio com o mesmo nome da opção (no modo ficha, só se tiver ficha própria)
create or replace function public.stock_option_product(p_company text, p_name text, p_mode text, p_except text)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select s.product_id from stock_product_settings s join products p on p.id::text = s.product_id
   where s.company_id = p_company and s.mode = p_mode and s.product_id is distinct from p_except
     and stock_key(p_name) <> '' and stock_key(p.name) = stock_key(p_name)
     and (p_mode = 'unit' or exists (select 1 from stock_recipes r where r.target = 'product' and r.product_id = s.product_id))
   order by s.product_id limit 1
$$;

create or replace function public.stock_order_usage(p_company text, p_items jsonb)
returns table (item_id text, qty numeric)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  it jsonb; op jsonb; opts jsonb; prod jsonb;
  v_pid text; v_name text; v_qty numeric; v_oqty numeric; v_frac numeric;
  v_group text; v_raw text; v_key text; v_base text; v_src text; m text[]; v_set stock_product_settings%rowtype; v_pct numeric;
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

    -- O botão do produto diz onde olhar
    select * into v_set from stock_product_settings s where s.product_id = v_pid and s.company_id = p_company;
    continue when not found;                       -- Não controlar

    if v_set.mode = 'unit' then                    -- Por quantidade: só o saldo do próprio produto
      item_id := v_set.stock_item_id; qty := v_qty;
      if item_id is not null then return next; end if;
      continue;
    end if;

    v_pct := coalesce(v_set.recipe_percent, 100) / 100;

    -- Por ficha técnica: ficha do próprio produto ou, se não houver, a de mesmo nome
    return query
      select r.inventory_item_id, r.amount * v_qty from stock_recipes r
       where r.company_id = p_company and r.target = 'product' and r.product_id = v_pid;
    if not found then
      return query
        select r.inventory_item_id, r.amount * v_qty * v_pct from stock_recipes r
         where r.company_id = p_company and r.target = 'option' and r.product_id is null
           and r.option_key = stock_norm(prod->>'name');
    end if;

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
          select s.stock_item_id, v_qty * v_oqty from stock_product_settings s
           where s.product_id = v_src and s.stock_item_id is not null;
        continue;
      end if;

      -- 2o) FICHA TÉCNICA: baixa os insumos, dividindo quando é meio a meio
      -- Sem a fração no nome, mas o grupo é dividido entre os sabores
      if v_frac is null and (
           op->>'dividePrice' = 'true'
        or (stock_norm(v_group) like '%sabor%' and (prod->>'pricingMode' = 'pizza'
            or stock_norm(concat(prod->>'name', ' ', prod->>'category')) like '%pizza%'))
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
        select r.inventory_item_id,
               r.amount * v_qty * v_oqty * coalesce(v_frac, 1) * case when r.product_id is null then v_pct else 1 end
          from stock_recipes r
         where r.company_id = p_company and r.target = 'option' and r.option_key = v_key
           and r.product_id is not distinct from v_base;

      -- Sem ficha da opção: usa a ficha do produto do cardápio com o mesmo nome
      if not found then
        v_src := stock_option_product(p_company, v_key, 'recipe', v_pid);
        return query
          select r.inventory_item_id, r.amount * v_qty * v_oqty * coalesce(v_frac, 1) * v_pct from stock_recipes r
           where r.company_id = p_company and r.target = 'product' and r.product_id = v_src;
      end if;
    end loop;
  end loop;
end $$;

drop function if exists public.stock_set_product(text, text, text, boolean, text, text, numeric, numeric, numeric, jsonb);
create or replace function public.stock_set_product(
  p_company text, p_product_id text, p_mode text, p_block boolean default false,
  p_item_id text default null, p_item_name text default null,
  p_qty numeric default null, p_min numeric default null, p_cost numeric default null,
  p_lines jsonb default null,       -- nulo = não mexe na ficha do produto
  p_percent numeric default 100
) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id inventory_items.id%type; v_company inventory_items.company_id%type; v_item text := nullif(p_item_id, '');
begin
  if not exists (select 1 from products p where p.id::text = p_product_id and p."companyId"::text = p_company) then
    raise exception 'Produto não encontrado no cardápio';
  end if;

  if p_mode = 'none' then
    delete from stock_product_settings where product_id = p_product_id;
    return null;
  elsif p_mode = 'recipe' then
    v_item := null;
    if p_percent is null or p_percent <= 0 then raise exception 'A porcentagem da ficha precisa ser maior que zero'; end if;
    if p_lines is not null then perform stock_save_recipe(p_company, 'product', p_product_id, null, p_lines); end if;
  elsif p_mode = 'unit' then
    if v_item is null then
      v_id := gen_random_uuid()::text;
      v_company := p_company;
      insert into inventory_items (id, company_id, name, category, unit, current_stock, min_stock, cost_price)
      values (v_id, v_company, p_item_name, 'Revenda', 'UN', 0, 0, 0);
      v_item := v_id::text;
    elsif not exists (select 1 from inventory_items i where i.id::text = v_item and i.company_id::text = p_company) then
      raise exception 'Item de estoque não encontrado';
    end if;
    update inventory_items i set min_stock = coalesce(p_min, i.min_stock), cost_price = coalesce(p_cost, i.cost_price)
     where i.id::text = v_item and i.company_id::text = p_company;
    if p_qty is not null then perform stock_move(p_company, v_item, 'ajuste', p_qty, 'Contagem pelo cardápio'); end if;
  else
    raise exception 'Modo de estoque inválido';
  end if;

  insert into stock_product_settings (product_id, company_id, mode, block_when_empty, stock_item_id, recipe_percent)
  values (p_product_id, p_company, p_mode, coalesce(p_block, false), v_item, coalesce(p_percent, 100))
  on conflict (product_id) do update
    set company_id = excluded.company_id, mode = excluded.mode, block_when_empty = excluded.block_when_empty,
        stock_item_id = excluded.stock_item_id, recipe_percent = excluded.recipe_percent, updated_at = now();
  return v_item;
end $$;
grant execute on function public.stock_set_product(text, text, text, boolean, text, text, numeric, numeric, numeric, jsonb, numeric) to anon, authenticated;

-- available nulo = produto que só desconta pelas opções (não tem saldo próprio)
create or replace function public.stock_availability(p_company text)
returns table (product_id text, mode text, block boolean, available numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  with used as (
    select s.product_id, s.stock_item_id as item_id, 1::numeric as amount
      from stock_product_settings s where s.company_id = p_company and s.mode = 'unit'
    union all
    select s.product_id, r.inventory_item_id, r.amount from stock_product_settings s
      join stock_recipes r on r.company_id = s.company_id and r.target = 'product' and r.product_id = s.product_id
     where s.company_id = p_company and s.mode = 'recipe'
    union all
    select s.product_id, r.inventory_item_id, r.amount * s.recipe_percent / 100 from stock_product_settings s
      join products p on p.id::text = s.product_id
      join stock_recipes r on r.company_id = s.company_id and r.target = 'option' and r.product_id is null and r.option_key = stock_norm(p.name)
     where s.company_id = p_company and s.mode = 'recipe'
       and not exists (select 1 from stock_recipes x where x.target = 'product' and x.product_id = s.product_id)
  )
  select s.product_id, s.mode, s.block_when_empty and count(i.id) > 0,
         case when count(i.id) > 0 then greatest(min(floor(coalesce(i.current_stock, 0) / u.amount)), 0) end
    from stock_product_settings s
    left join used u on u.product_id = s.product_id
    left join inventory_items i on i.id::text = u.item_id and i.company_id::text = s.company_id
   where s.company_id = p_company
   group by s.product_id, s.mode, s.block_when_empty
$$;

commit;

notify pgrst, 'reload schema';
