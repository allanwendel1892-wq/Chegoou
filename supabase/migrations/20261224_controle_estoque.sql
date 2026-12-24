-- ============================================================================
-- CHEGOOU - NOVO CONTROLE DE ESTOQUE
-- Rode este arquivo inteiro no SQL Editor do Supabase ANTES de publicar o site.
-- Pode ser executado mais de uma vez sem duplicar nada.
--
-- Como funciona:
--   * inventory_items  continua sendo a lista única do que existe fisicamente
--                      (carne, pão, refrigerante...).
--   * Cada produto do cardápio usa um destes modos:
--        unit   -> controlado por quantidade (refrigerante, água, doce pronto)
--        recipe -> controlado por ficha técnica (hambúrguer, pizza)
--        (sem registro) -> não controla estoque
--   * A baixa é feita AQUI no banco, por gatilho na tabela orders. Vale para
--     app, cardápio digital, PDV, mesas e WhatsApp, com qualquer tela aberta.
--   * Toda alteração de saldo vira uma linha em stock_movements.
-- ============================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. Saldos com casas decimais (0,150 kg não pode ser arredondado)
-- ---------------------------------------------------------------------------
do $$
declare c record;
begin
  for c in
    select column_name from information_schema.columns
     where table_schema = 'public' and table_name = 'inventory_items'
       and column_name in ('current_stock', 'min_stock', 'cost_price')
       and (data_type <> 'numeric' or numeric_scale is not null)
  loop
    execute format('alter table public.inventory_items alter column %I type numeric using %I::numeric',
                   c.column_name, c.column_name);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Tabelas novas
-- ---------------------------------------------------------------------------
create table if not exists public.stock_product_settings (
  product_id       text primary key,
  company_id       text not null,
  mode             text not null check (mode in ('unit', 'recipe')),
  block_when_empty boolean not null default false,
  updated_at       timestamptz not null default now()
);
create index if not exists stock_product_settings_company_idx on public.stock_product_settings (company_id);

-- O que sai do estoque quando 1 unidade do produto (ou da opção) é vendida
create table if not exists public.stock_recipes (
  id                bigint generated always as identity primary key,
  company_id        text not null,
  target            text not null check (target in ('product', 'option')),
  product_id        text,          -- opção com product_id nulo = vale para todos os produtos
  option_name       text,
  option_key        text,          -- nome normalizado (sem acento/maiúscula)
  inventory_item_id text not null,
  amount            numeric not null check (amount > 0),
  check (target = 'option' or product_id is not null),
  check (target = 'product' or option_key is not null)
);
create unique index if not exists stock_recipes_unique_idx on public.stock_recipes
  (company_id, target, coalesce(product_id, ''), coalesce(option_key, ''), inventory_item_id);

create table if not exists public.stock_movements (
  id                bigint generated always as identity primary key,
  company_id        text not null,
  inventory_item_id text not null,
  item_name         text,
  unit              text,
  type              text not null check (type in ('entrada', 'perda', 'ajuste', 'venda', 'estorno')),
  quantity          numeric not null,   -- positivo entra, negativo sai
  balance_after     numeric not null,
  unit_cost         numeric,
  order_id          text,
  note              text,
  created_at        timestamptz not null default now()
);
create index if not exists stock_movements_company_idx on public.stock_movements (company_id, created_at desc);
create index if not exists stock_movements_order_idx on public.stock_movements (order_id) where order_id is not null;

-- Situação de cada pedido no estoque (também serve de trava contra baixa dupla)
create table if not exists public.stock_orders (
  order_id   text primary key,
  company_id text,
  active     boolean not null default false,
  last_error text,
  updated_at timestamptz not null default now()
);

-- Leitura liberada (o app usa a chave pública); escrita só pelas funções abaixo
alter table public.stock_product_settings enable row level security;
alter table public.stock_recipes          enable row level security;
alter table public.stock_movements        enable row level security;
alter table public.stock_orders           enable row level security;

drop policy if exists stock_read on public.stock_product_settings;
drop policy if exists stock_read on public.stock_recipes;
drop policy if exists stock_read on public.stock_movements;
drop policy if exists stock_read on public.stock_orders;
create policy stock_read on public.stock_product_settings for select using (true);
create policy stock_read on public.stock_recipes          for select using (true);
create policy stock_read on public.stock_movements        for select using (true);
create policy stock_read on public.stock_orders           for select using (true);
grant select on public.stock_product_settings, public.stock_recipes,
                public.stock_movements, public.stock_orders to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Funções auxiliares
-- ---------------------------------------------------------------------------
create or replace function public.stock_norm(t text) returns text
language sql immutable as $$
  select btrim(regexp_replace(lower(translate(coalesce(t, ''),
    'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäéèêëíìîïóòôõöúùûüçñ',
    'AAAAAEEEEIIIIOOOOOUUUUCNaaaaaeeeeiiiiooooouuuucn')), '\s+', ' ', 'g'))
$$;

create or replace function public.stock_num(t text) returns numeric
language sql immutable as $$
  select case when replace(btrim(t), ',', '.') ~ '^-?\d+(\.\d+)?$'
              then replace(btrim(t), ',', '.')::numeric end
$$;

-- Aceita items como lista, como texto JSON ou vazio
create or replace function public.stock_items(v jsonb) returns jsonb
language plpgsql immutable as $$
begin
  if jsonb_typeof(v) = 'string' then v := (v #>> '{}')::jsonb; end if;
  if jsonb_typeof(v) = 'array' then return v; end if;
  return '[]'::jsonb;
exception when others then
  return '[]'::jsonb;
end $$;

-- O pedido baixa estoque desde que entra na loja; aguardando pagamento e cancelado não baixam
create or replace function public.stock_status_active(s text) returns boolean
language sql immutable as $$
  select coalesce(lower(btrim(s)), '') not in
    ('', 'waiting_payment', 'cancelled', 'canceled', 'cancelado', 'cancelada')
$$;

-- Altera o saldo de forma atômica e registra a movimentação
create or replace function public.stock_apply(
  p_company text, p_item text, p_delta numeric, p_type text,
  p_order text default null, p_note text default null, p_unit_cost numeric default null
) returns numeric
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_name text; v_unit text; v_balance numeric;
begin
  update inventory_items i
     set current_stock = coalesce(i.current_stock, 0) + p_delta
   where i.id::text = p_item and i.company_id::text = p_company
  returning i.name, i.unit::text, i.current_stock into v_name, v_unit, v_balance;
  if not found then return null; end if;

  insert into stock_movements (company_id, inventory_item_id, item_name, unit, type, quantity, balance_after, unit_cost, order_id, note)
  values (p_company, p_item, v_name, v_unit, p_type, p_delta, v_balance, p_unit_cost, p_order, nullif(btrim(p_note), ''));
  return v_balance;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Cálculo: o que um pedido consome do estoque
-- ---------------------------------------------------------------------------
create or replace function public.stock_order_usage(p_company text, p_items jsonb)
returns table (item_id text, qty numeric)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  it jsonb; op jsonb; opts jsonb; prod jsonb;
  v_pid text; v_name text; v_qty numeric; v_oqty numeric; v_frac numeric;
  v_group text; v_raw text; v_key text; v_base text; m text[];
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
      if not exists (select 1 from stock_recipes r where r.company_id = p_company and r.target = 'option' and r.option_key = v_key) then
        m := regexp_match(v_key, '^(\d{1,2}) ?/ ?(\d{1,2}) ?(.+)$');
        if m is not null and m[2]::int > 0 then
          v_frac := m[1]::numeric / m[2]::numeric;
          v_key  := btrim(m[3]);
        elsif v_key ~ '^(meia|meio) ' then
          v_frac := 0.5;
          v_key  := btrim(substr(v_key, 6));
        end if;
      end if;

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
    end loop;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 5. Sincroniza um pedido: compara o que DEVERIA ter saído com o que JÁ saiu e
--    lança só a diferença. Repetir não duplica; editar corrige; cancelar devolve.
-- ---------------------------------------------------------------------------
create or replace function public.stock_sync_order(p_order text, p_company text, p_items jsonb, p_active boolean)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare r record;
begin
  insert into stock_orders (order_id, company_id, active) values (p_order, p_company, p_active)
  on conflict (order_id) do update set active = excluded.active, company_id = excluded.company_id, last_error = null, updated_at = now();

  for r in
    with want as (
      select u.item_id, round(sum(u.qty), 4) as q
        from stock_order_usage(p_company, case when p_active then p_items else '[]'::jsonb end) u group by u.item_id
    ), had as (
      select mv.inventory_item_id as item_id, -sum(mv.quantity) as q
        from stock_movements mv where mv.order_id = p_order group by mv.inventory_item_id
    )
    select coalesce(w.item_id, h.item_id) as item_id, coalesce(w.q, 0) - coalesce(h.q, 0) as diff
      from want w full join had h on h.item_id = w.item_id
     order by 1  -- ordem fixa evita deadlock entre pedidos simultâneos
  loop
    if r.diff <> 0 then
      perform stock_apply(p_company, r.item_id, -r.diff, case when r.diff > 0 then 'venda' else 'estorno' end, p_order);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Gatilho dos pedidos. Um erro de estoque nunca impede a venda: fica anotado
--    em stock_orders.last_error e é refeito na próxima mudança do pedido.
-- ---------------------------------------------------------------------------
create or replace function public.stock_orders_trigger() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_state stock_orders%rowtype; v_now boolean; v_items jsonb;
begin
  begin
    if tg_op = 'DELETE' then
      -- Apagar pedido já concluído (limpeza de histórico) não devolve estoque
      if lower(coalesce(old.status::text, '')) <> 'delivered' then
        select * into v_state from stock_orders where order_id = old.id::text;
        if v_state.active then
          perform stock_sync_order(old.id::text, old."companyId"::text, '[]'::jsonb, false);
        end if;
      end if;
      return null;
    end if;

    v_now   := stock_status_active(new.status::text);
    v_items := to_jsonb(new)->'items';

    if tg_op = 'INSERT' then
      if v_now then perform stock_sync_order(new.id::text, new."companyId"::text, v_items, true); end if;
      return null;
    end if;

    select * into v_state from stock_orders where order_id = new.id::text;
    if v_now then
      if not stock_status_active(old.status::text)
         or v_state.last_error is not null
         or (v_state.active and v_items is distinct from to_jsonb(old)->'items') then
        perform stock_sync_order(new.id::text, new."companyId"::text, v_items, true);
      end if;
    elsif v_state.active then
      perform stock_sync_order(new.id::text, new."companyId"::text, '[]'::jsonb, false);
    end if;
  exception when others then
    insert into stock_orders (order_id, company_id, last_error)
    values (case when tg_op = 'DELETE' then old.id::text else new.id::text end,
            case when tg_op = 'DELETE' then old."companyId"::text else new."companyId"::text end, sqlerrm)
    on conflict (order_id) do update set last_error = excluded.last_error, updated_at = now();
  end;
  return null;
end $$;

drop trigger if exists stock_orders_sync on public.orders;
create trigger stock_orders_sync
  after insert or delete or update of status, items on public.orders
  for each row execute function public.stock_orders_trigger();

-- Mesas: baixa assim que o item é lançado. Ao fechar a conta, o pedido gerado usa
-- o mesmo código (ord-salon-<comanda>), então a venda não é descontada de novo.
create or replace function public.stock_salon_trigger() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_tab text; v_company text; v_order text; v_items jsonb;
begin
  if tg_op = 'DELETE' then v_tab := old."tabId"::text; v_company := old."companyId"::text;
  else v_tab := new."tabId"::text; v_company := new."companyId"::text; end if;
  v_order := 'ord-salon-' || v_tab;
  begin
    if exists (select 1 from orders o where o.id::text = v_order) then return null; end if;
    -- trava a comanda antes de ler os itens (dois garçons lançando ao mesmo tempo)
    perform pg_advisory_xact_lock(hashtext(v_order));
    select coalesce(jsonb_agg(to_jsonb(i)), '[]'::jsonb) into v_items from salon_tab_items i where i."tabId"::text = v_tab;
    perform stock_sync_order(v_order, v_company, v_items, true);
  exception when others then
    insert into stock_orders (order_id, company_id, last_error) values (v_order, v_company, sqlerrm)
    on conflict (order_id) do update set last_error = excluded.last_error, updated_at = now();
  end;
  return null;
end $$;

do $$
begin
  if to_regclass('public.salon_tab_items') is not null then
    drop trigger if exists stock_salon_sync on public.salon_tab_items;
    create trigger stock_salon_sync after insert or update or delete on public.salon_tab_items
      for each row execute function public.stock_salon_trigger();
  end if;
end $$;

-- Produto apagado do cardápio: limpa a configuração dele
create or replace function public.stock_product_deleted() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  delete from stock_product_settings where product_id = old.id::text;
  delete from stock_recipes where product_id = old.id::text;
  return null;
end $$;
drop trigger if exists stock_product_deleted on public.products;
create trigger stock_product_deleted after delete on public.products
  for each row execute function public.stock_product_deleted();

-- ---------------------------------------------------------------------------
-- 7. Funções chamadas pelo app
-- ---------------------------------------------------------------------------

-- entrada: soma | perda: subtrai | ajuste: p_qty é a contagem real
create or replace function public.stock_move(
  p_company text, p_item text, p_type text, p_qty numeric, p_note text default null, p_unit_cost numeric default null
) returns numeric
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_cur numeric; v_cost numeric; v_base numeric;
begin
  if p_type not in ('entrada', 'perda', 'ajuste') then raise exception 'Tipo de movimentação inválido'; end if;
  if p_qty is null or p_qty < 0 or (p_qty = 0 and p_type <> 'ajuste') then raise exception 'Informe uma quantidade válida'; end if;

  select coalesce(i.current_stock, 0), coalesce(i.cost_price, 0) into v_cur, v_cost
    from inventory_items i where i.id::text = p_item and i.company_id::text = p_company for update;
  if not found then raise exception 'Item de estoque não encontrado'; end if;

  if p_type = 'ajuste' then
    if p_qty = v_cur then return v_cur; end if;
    return stock_apply(p_company, p_item, p_qty - v_cur, 'ajuste', null, p_note);
  elsif p_type = 'perda' then
    return stock_apply(p_company, p_item, -p_qty, 'perda', null, p_note, v_cost);
  end if;

  if p_unit_cost is not null and p_unit_cost > 0 then  -- custo médio ponderado
    v_base := greatest(v_cur, 0);
    if v_cost <= 0 then v_base := 0; end if;
    update inventory_items i set cost_price = round((v_base * v_cost + p_qty * p_unit_cost) / (v_base + p_qty), 4)
     where i.id::text = p_item and i.company_id::text = p_company;
  end if;
  return stock_apply(p_company, p_item, p_qty, 'entrada', null, p_note, p_unit_cost);
end $$;

-- p_lines: [{"item": "<id>", "amount": 0.15}, ...]  lista vazia remove a ficha
create or replace function public.stock_save_recipe(
  p_company text, p_target text, p_product_id text, p_option_name text, p_lines jsonb
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_key text := case when p_target = 'option' then stock_norm(p_option_name) end;
begin
  if p_target = 'option' and v_key = '' then raise exception 'Informe o nome da opção'; end if;

  delete from stock_recipes r
   where r.company_id = p_company and r.target = p_target
     and r.product_id is not distinct from p_product_id and r.option_key is not distinct from v_key;

  insert into stock_recipes (company_id, target, product_id, option_name, option_key, inventory_item_id, amount)
  select p_company, p_target, p_product_id, case when p_target = 'option' then btrim(p_option_name) end, v_key,
         l->>'item', sum((l->>'amount')::numeric)
    from jsonb_array_elements(coalesce(p_lines, '[]'::jsonb)) l
    join inventory_items i on i.id::text = l->>'item' and i.company_id::text = p_company
   group by l->>'item' having sum((l->>'amount')::numeric) > 0;
end $$;

-- Configura o estoque de um produto do cardápio. Devolve o id do item de estoque (modo unit)
create or replace function public.stock_set_product(
  p_company text, p_product_id text, p_mode text, p_block boolean default false,
  p_item_id text default null, p_item_name text default null,
  p_qty numeric default null, p_min numeric default null, p_cost numeric default null,
  p_lines jsonb default '[]'::jsonb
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
    perform stock_save_recipe(p_company, 'product', p_product_id, null, '[]'::jsonb);
    return null;
  elsif p_mode = 'recipe' then
    perform stock_save_recipe(p_company, 'product', p_product_id, null, p_lines);
    if not exists (select 1 from stock_recipes where target = 'product' and product_id = p_product_id) then
      raise exception 'A ficha técnica precisa de pelo menos um insumo';
    end if;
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
    perform stock_save_recipe(p_company, 'product', p_product_id, null,
                              jsonb_build_array(jsonb_build_object('item', v_item, 'amount', 1)));
  else
    raise exception 'Modo de estoque inválido';
  end if;

  insert into stock_product_settings (product_id, company_id, mode, block_when_empty)
  values (p_product_id, p_company, p_mode, coalesce(p_block, false))
  on conflict (product_id) do update
    set company_id = excluded.company_id, mode = excluded.mode, block_when_empty = excluded.block_when_empty, updated_at = now();
  return v_item;
end $$;

-- Quantas unidades de cada produto ainda dá para vender
create or replace function public.stock_availability(p_company text)
returns table (product_id text, mode text, block boolean, available numeric)
language sql stable security definer set search_path = public, pg_temp as $$
  select s.product_id, s.mode, s.block_when_empty,
         greatest(min(floor(coalesce(i.current_stock, 0) / r.amount)), 0)
    from stock_product_settings s
    join stock_recipes r on r.target = 'product' and r.product_id = s.product_id and r.company_id = s.company_id
    join inventory_items i on i.id::text = r.inventory_item_id and i.company_id::text = s.company_id
   where s.company_id = p_company
   group by s.product_id, s.mode, s.block_when_empty
$$;

-- Refaz a baixa dos pedidos que deram erro. Devolve quantos continuam com erro
create or replace function public.stock_retry_errors(p_company text) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare o record; v_left integer;
begin
  for o in select ord.id::text as id, ord.status::text as status, to_jsonb(ord)->'items' as items
             from orders ord join stock_orders s on s.order_id = ord.id::text
            where s.company_id = p_company and s.last_error is not null
  loop
    begin
      perform stock_sync_order(o.id, p_company, o.items, stock_status_active(o.status));
    exception when others then
      update stock_orders set last_error = sqlerrm, updated_at = now() where order_id = o.id;
    end;
  end loop;
  select count(*) into v_left from stock_orders where company_id = p_company and last_error is not null;
  return v_left;
end $$;

-- Funções internas não ficam expostas na API
revoke execute on function public.stock_apply(text, text, numeric, text, text, text, numeric) from public, anon, authenticated;
revoke execute on function public.stock_sync_order(text, text, jsonb, boolean)                from public, anon, authenticated;
revoke execute on function public.stock_order_usage(text, jsonb)                              from public, anon, authenticated;
grant execute on function public.stock_move(text, text, text, numeric, text, numeric)         to anon, authenticated;
grant execute on function public.stock_save_recipe(text, text, text, text, jsonb)             to anon, authenticated;
grant execute on function public.stock_set_product(text, text, text, boolean, text, text, numeric, numeric, numeric, jsonb) to anon, authenticated;
grant execute on function public.stock_availability(text)                                     to anon, authenticated;
grant execute on function public.stock_retry_errors(text)                                     to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 8. Aproveita as receitas antigas e aposenta a tabela "compositions".
--    Ela NÃO é apagada: vira "compositions_antiga". Sem ela, os motores antigos
--    que ainda estiverem abertos em algum navegador param de dar baixa.
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.compositions') is null then return; end if;

  create temp table _old on commit drop as
    select coalesce(c.company_id::text, i.company_id::text) as company_id, c.reference_id::text as ref,
           stock_norm(c.reference_id::text) as ref_key, c.inventory_item_id::text as item_id,
           sum(c.amount_needed::numeric) as amount
      from public.compositions c join public.inventory_items i on i.id::text = c.inventory_item_id::text
     where c.reference_id is not null
     group by 1, 2, 3, 4 having sum(c.amount_needed::numeric) > 0;

  -- receita com nome (ou id) de produto
  insert into public.stock_recipes (company_id, target, product_id, inventory_item_id, amount)
  select o.company_id, 'product', p.id::text, o.item_id, max(o.amount)
    from _old o join public.products p
      on p."companyId"::text = o.company_id and (stock_norm(p.name) = o.ref_key or p.id::text = o.ref)
   group by 1, 3, 4
  on conflict do nothing;

  -- receita com nome de opção/sabor, ou que não casa com nada (fica visível na tela para corrigir)
  insert into public.stock_recipes (company_id, target, option_name, option_key, inventory_item_id, amount)
  select o.company_id, 'option', min(o.ref), o.ref_key, o.item_id, max(o.amount)
    from _old o
   where o.ref_key <> '' and (
         exists (select 1 from public.products p,
                        lateral jsonb_array_elements(stock_items(to_jsonb(p)->'groups')) g,
                        lateral jsonb_array_elements(stock_items(g->'options')) op
                  where p."companyId"::text = o.company_id and stock_norm(op->>'name') = o.ref_key)
      or not exists (select 1 from public.products p
                      where p."companyId"::text = o.company_id and (stock_norm(p.name) = o.ref_key or p.id::text = o.ref)))
   group by o.company_id, o.ref_key, o.item_id
  on conflict do nothing;

  -- um único insumo, 1 unidade (ex: "Guaraná 1L") = controle por quantidade
  insert into public.stock_product_settings (product_id, company_id, mode, block_when_empty)
  select r.product_id, r.company_id,
         case when count(*) = 1 and max(r.amount) = 1 and upper(max(i.unit::text)) = 'UN' then 'unit' else 'recipe' end, false
    from public.stock_recipes r join public.inventory_items i on i.id::text = r.inventory_item_id
   where r.target = 'product'
   group by r.product_id, r.company_id
  on conflict do nothing;

  alter table public.compositions rename to compositions_antiga;
end $$;

commit;

notify pgrst, 'reload schema';
