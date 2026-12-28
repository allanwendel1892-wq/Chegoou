-- ============================================================================
-- SALÃO: pedidos por rodada no Kanban, chamados de garçom e senha do caixa.
-- Execute inteiro no SQL Editor do Supabase. Pode ser executado de novo sem
-- problema: não apaga mesas, comandas, vendas nem senhas.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Tabelas
-- ---------------------------------------------------------------------------

-- Cada envio para a cozinha é uma rodada. A comanda (salon_tabs) continua única
-- e aberta: a mesa pode ter quantas rodadas quiser e paga tudo no final.
create table if not exists public.salon_rounds (
  id            text primary key,
  "companyId"   text not null,
  "tabId"       text not null,
  "tableId"     text not null,
  "tableNumber" integer not null,
  "customerName" text,
  number        integer not null default 1,          -- 1º pedido da mesa, 2º...
  status        text not null default 'pending' check (status in ('pending', 'preparing', 'ready', 'delivered', 'cancelled')),
  source        text not null default 'waiter' check (source in ('waiter', 'tablet')),
  note          text,
  items         jsonb not null default '[]'::jsonb,  -- cópia dos itens para a cozinha
  "createdAt"   timestamptz not null default now(),
  "updatedAt"   timestamptz not null default now()
);
create index if not exists salon_rounds_company_idx on public.salon_rounds ("companyId", "createdAt" desc);
create index if not exists salon_rounds_tab_idx on public.salon_rounds ("tabId");

alter table public.salon_tab_items add column if not exists "roundId" text;

-- Uma comanda aberta por mesa. Se hoje houver mesa com duas, o índice é ignorado e nada quebra.
do $$
begin
  create unique index if not exists salon_tabs_one_open_idx on public.salon_tabs ("tableId") where status = 'open';
exception when others then raise notice 'Há mesa com mais de uma comanda aberta: %', sqlerrm;
end $$;

create table if not exists public.salon_calls (
  id            text primary key default gen_random_uuid()::text,
  "companyId"   text not null,
  "tableId"     text not null,
  "tableNumber" integer not null,
  type          text not null check (type in ('waiter', 'bill')),
  "createdAt"   timestamptz not null default now(),
  "resolvedAt"  timestamptz
);
-- No máximo um chamado aberto de cada tipo por mesa (tocar 10 vezes não gera 10 avisos)
create unique index if not exists salon_calls_open_idx on public.salon_calls ("tableId", type) where "resolvedAt" is null;

-- Senha do caixa: sem política de leitura, ninguém consegue ler pelo app.
create table if not exists public.cashier_pins (
  company_id text primary key,
  salt       text not null,
  pin_hash   text not null,
  updated_at timestamptz not null default now()
);

alter table public.salon_rounds enable row level security;
alter table public.salon_calls  enable row level security;
alter table public.cashier_pins enable row level security;
revoke all on public.cashier_pins from anon, authenticated;

drop policy if exists salon_rounds_read on public.salon_rounds;
drop policy if exists salon_calls_read on public.salon_calls;
create policy salon_rounds_read on public.salon_rounds for select using (true);
create policy salon_calls_read  on public.salon_calls  for select using (true);
revoke insert, update, delete on public.salon_rounds, public.salon_calls from anon, authenticated;
grant select on public.salon_rounds, public.salon_calls to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Enviar uma rodada. Abre a comanda se a mesa estiver livre (tablet).
--    p_round vem do aparelho: reenviar por falha de internet não duplica.
-- ---------------------------------------------------------------------------
create or replace function public.salon_send_round(
  p_company text, p_table text, p_tab text, p_round text, p_items jsonb, p_note text default null, p_source text default 'waiter'
) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_table salon_tables%rowtype; v_tab salon_tabs%rowtype; v_row salon_tab_items%rowtype;
  it jsonb; v_items jsonb := '[]'::jsonb; v_number integer; i integer := 0; v_done text;
begin
  select * into v_table from salon_tables t where t.id::text = p_table and t."companyId"::text = p_company;
  if not found then raise exception 'Mesa não encontrada'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) = 0 then raise exception 'O pedido está vazio'; end if;
  if jsonb_array_length(p_items) > 100 then raise exception 'Pedido grande demais. Envie em partes'; end if;

  perform pg_advisory_xact_lock(hashtext('mesa-' || p_table));
  select r."tabId" into v_done from salon_rounds r where r.id = p_round;
  if found then return v_done; end if;

  if p_tab is not null then
    select * into v_tab from salon_tabs t
     where t.id::text = p_tab and t."companyId"::text = p_company and t."tableId"::text = p_table and t.status = 'open' for update;
    if not found then raise exception 'Esta comanda já foi fechada ou mudou de mesa'; end if;
  else
    select * into v_tab from salon_tabs t
     where t."tableId"::text = p_table and t."companyId"::text = p_company and t.status = 'open' limit 1 for update;
    if not found then
      v_tab.id := 'tab-' || gen_random_uuid()::text;
      insert into salon_tabs (id, "companyId", "tableId", "tableNumber", status, "openedAt")
      values (v_tab.id, v_table."companyId", v_table.id, v_table.number, 'open', now())
      returning * into v_tab;
    end if;
  end if;

  for it in select value from jsonb_array_elements(p_items) loop
    i := i + 1;
    v_row.id := p_round || '-' || i;
    v_row."productId" := it->>'productId';
    v_row."productName" := it->>'productName';
    v_row.quantity := (it->>'quantity')::numeric;
    v_row.price := (it->>'price')::numeric;
    v_row."selectedOptions" := coalesce(it->'selectedOptions', '[]'::jsonb);
    v_row.note := left(nullif(btrim(it->>'note'), ''), 300);
    if coalesce(v_row."productName"::text, '') = '' or coalesce(v_row.quantity, 0) <= 0 or v_row.quantity > 999 or coalesce(v_row.price, -1) < 0 then
      raise exception 'Item inválido no pedido';
    end if;
    -- o produto precisa ser desta loja (o tablet fica na mão do cliente)
    if not exists (select 1 from products p where p.id::text = v_row."productId"::text and p."companyId"::text = p_company) then
      raise exception 'Produto não encontrado: %', v_row."productName";
    end if;
    insert into salon_tab_items (id, "tabId", "companyId", "productId", "productName", quantity, price, "selectedOptions", note, "createdAt", "roundId")
    values (v_row.id, v_tab.id, v_table."companyId", v_row."productId", v_row."productName", v_row.quantity, v_row.price, v_row."selectedOptions", v_row.note, now(), p_round);
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'id', v_row.id, 'productId', v_row."productId", 'productName', v_row."productName", 'quantity', v_row.quantity,
      'price', v_row.price, 'selectedOptions', v_row."selectedOptions", 'note', v_row.note));
  end loop;

  select coalesce(max(r.number), 0) + 1 into v_number from salon_rounds r where r."tabId" = v_tab.id::text;
  insert into salon_rounds (id, "companyId", "tabId", "tableId", "tableNumber", "customerName", number, source, note, items)
  values (p_round, p_company, v_tab.id, p_table, v_table.number, v_tab."customerName", v_number, p_source, left(nullif(btrim(p_note), ''), 300), v_items);
  return v_tab.id;
end $$;

-- ---------------------------------------------------------------------------
-- 3. Mudar a etapa da rodada. Cancelar tira os itens da conta (e devolve o estoque).
-- ---------------------------------------------------------------------------
create or replace function public.salon_round_status(p_company text, p_round text, p_status text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v salon_rounds%rowtype;
begin
  select * into v from salon_rounds r where r.id = p_round and r."companyId" = p_company for update;
  if not found then raise exception 'Pedido não encontrado'; end if;
  if v.status = p_status then return; end if;
  if v.status = 'cancelled' then raise exception 'Este pedido foi cancelado. Lance um novo'; end if;
  if p_status = 'cancelled' then
    if exists (select 1 from salon_tabs t where t.id::text = v."tabId" and t.status <> 'open') then
      raise exception 'A conta desta mesa já foi fechada. O pedido não pode mais ser cancelado';
    end if;
    delete from salon_tab_items i where i."roundId" = p_round;
  end if;
  update salon_rounds set status = p_status, "updatedAt" = now() where id = p_round;
end $$;

-- Tira p_qty unidades de um item da conta e atualiza o cartão da cozinha.
create or replace function public.salon_remove_item(p_company text, p_item text, p_qty numeric) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v salon_tab_items%rowtype; v_items jsonb;
begin
  select * into v from salon_tab_items i where i.id::text = p_item and i."companyId"::text = p_company for update;
  if not found then return; end if;
  if not exists (select 1 from salon_tabs t where t.id::text = v."tabId"::text and t.status = 'open') then
    raise exception 'A conta desta mesa já foi fechada';
  end if;
  if p_qty is null or p_qty <= 0 then raise exception 'Quantidade inválida'; end if;

  if v.quantity <= p_qty then delete from salon_tab_items i where i.id::text = p_item;
  else update salon_tab_items i set quantity = i.quantity - p_qty where i.id::text = p_item; end if;

  if v."roundId" is not null then
    perform 1 from salon_rounds r where r.id = v."roundId" for update;
    select coalesce(jsonb_agg(case when e->>'id' = p_item then jsonb_set(e, '{quantity}', to_jsonb(v.quantity - p_qty)) else e end order by ord), '[]'::jsonb)
      into v_items
      from salon_rounds r, jsonb_array_elements(r.items) with ordinality as x(e, ord)
     where r.id = v."roundId" and not (e->>'id' = p_item and v.quantity <= p_qty);
    update salon_rounds set items = case when v_items = '[]'::jsonb then items else v_items end,
           status = case when v_items = '[]'::jsonb then 'cancelled' else status end, "updatedAt" = now()
     where id = v."roundId";
  end if;
end $$;

-- Mesa transferida: a cozinha passa a ver o número novo. Mesa fechada: encerra os chamados.
create or replace function public.salon_tab_changed() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new."tableId" is distinct from old."tableId" then
    update salon_rounds set "tableId" = new."tableId", "tableNumber" = new."tableNumber", "updatedAt" = now() where "tabId" = new.id::text;
  end if;
  if new.status = 'closed' and old.status = 'open' then
    update salon_calls set "resolvedAt" = now() where "tableId" = new."tableId"::text and "resolvedAt" is null;
  end if;
  return null;
end $$;
drop trigger if exists salon_tab_changed on public.salon_tabs;
create trigger salon_tab_changed after update on public.salon_tabs for each row execute function public.salon_tab_changed();

-- ---------------------------------------------------------------------------
-- 4. Chamar garçom / pedir a conta
-- ---------------------------------------------------------------------------
create or replace function public.salon_call(p_company text, p_table text, p_type text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_number integer;
begin
  select t.number into v_number from salon_tables t where t.id::text = p_table and t."companyId"::text = p_company;
  if not found then raise exception 'Mesa não encontrada'; end if;
  insert into salon_calls ("companyId", "tableId", "tableNumber", type) values (p_company, p_table, v_number, p_type)
  on conflict do nothing;
end $$;

create or replace function public.salon_call_done(p_company text, p_call text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update salon_calls set "resolvedAt" = now() where id = p_call and "companyId" = p_company and "resolvedAt" is null;
$$;

-- ---------------------------------------------------------------------------
-- 5. Senha do caixa (a gerencial também abre). A conferência é feita no banco.
-- ---------------------------------------------------------------------------
create or replace function public.cashier_status(p_company text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'manager', exists (select 1 from companies c where c.id::text = p_company and coalesce(to_jsonb(c)->>'adminPin', '') <> ''),
    'cashier', exists (select 1 from cashier_pins p where p.company_id = p_company));
$$;

create or replace function public.cashier_unlock(p_company text, p_pin text) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if coalesce(p_pin, '') <> '' and (
       exists (select 1 from companies c where c.id::text = p_company and to_jsonb(c)->>'adminPin' = p_pin)
    or exists (select 1 from cashier_pins p where p.company_id = p_company and p.pin_hash = encode(sha256(convert_to(p.salt || p_pin, 'UTF8')), 'hex'))
  ) then return true; end if;
  perform pg_sleep(1);  -- dificulta ficar tentando senhas
  return false;
end $$;

-- p_pin vazio remove a senha do caixa (só a gerencial passa a abrir)
create or replace function public.cashier_set_pin(p_company text, p_manager text, p_pin text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_salt text := gen_random_uuid()::text;
begin
  if coalesce(p_manager, '') = '' or not exists (select 1 from companies c where c.id::text = p_company and to_jsonb(c)->>'adminPin' = p_manager) then
    perform pg_sleep(1);
    raise exception 'Senha gerencial incorreta';
  end if;
  if coalesce(p_pin, '') = '' then delete from cashier_pins where company_id = p_company; return; end if;
  if p_pin !~ '^\d{4,6}$' then raise exception 'A senha do caixa precisa ter de 4 a 6 números'; end if;
  insert into cashier_pins (company_id, salt, pin_hash) values (p_company, v_salt, encode(sha256(convert_to(v_salt || p_pin, 'UTF8')), 'hex'))
  on conflict (company_id) do update set salt = excluded.salt, pin_hash = excluded.pin_hash, updated_at = now();
end $$;

-- ---------------------------------------------------------------------------
-- 6. Permissões e tempo real
-- ---------------------------------------------------------------------------
grant execute on function public.salon_send_round(text, text, text, text, jsonb, text, text) to anon, authenticated;
grant execute on function public.salon_round_status(text, text, text)     to anon, authenticated;
grant execute on function public.salon_remove_item(text, text, numeric)   to anon, authenticated;
grant execute on function public.salon_call(text, text, text)             to anon, authenticated;
grant execute on function public.salon_call_done(text, text)              to anon, authenticated;
grant execute on function public.cashier_status(text)                     to anon, authenticated;
grant execute on function public.cashier_unlock(text, text)               to anon, authenticated;
grant execute on function public.cashier_set_pin(text, text, text)        to anon, authenticated;

do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime' and not puballtables) then
    foreach t in array array['salon_rounds', 'salon_calls'] loop
      if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

notify pgrst, 'reload schema';
