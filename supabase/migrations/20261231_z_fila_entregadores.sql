-- ============================================================================
-- FILA DE ENTREGADORES E DESPACHO DE VÁRIOS PEDIDOS JUNTOS
-- Execute inteiro no SQL Editor do Supabase, DEPOIS de 20261231_entregue_pelo_entregador.sql
-- e 20261231_localizacao_pedidos.sql. Pode ser executado de novo sem problema.
--
-- available  na fila (a ordem é queuedAt)     out        com entrega pendente
-- returning  entregou tudo e está voltando    off        fora do turno
-- ============================================================================

alter table public.orders add column if not exists "tripId" text;
alter table public.orders add column if not exists "tripStop" integer;                       -- ordem da parada
alter table public.orders add column if not exists "dispatchSkipped" boolean not null default false; -- já foi passado para trás uma vez

-- Só a última posição, e apenas durante o turno. Ninguém lê a tabela direto: só pelas funções, com a senha da conta.
create table if not exists public.courier_shifts (
  "courierId"   text primary key,
  "companyId"   text not null,
  status        text not null default 'off' check (status in ('available', 'out', 'returning', 'off')),
  "queuedAt"    timestamptz,
  "returningAt" timestamptz,
  lat double precision, lng double precision, "positionAt" timestamptz,
  "updatedAt"   timestamptz not null default now()
);
create index if not exists courier_shifts_company on public.courier_shifts ("companyId");
create table if not exists public.dispatch_store ("companyId" text primary key, lat double precision not null, lng double precision not null);
alter table public.courier_shifts enable row level security;
alter table public.dispatch_store enable row level security;
revoke all on public.courier_shifts, public.dispatch_store from anon, authenticated;

-- Internas ---------------------------------------------------------------------
create or replace function public.account_ok(p_user text, p_secret text, p_role text) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from users u where u.id::text = p_user and u.role::text = p_role
                    and coalesce(p_secret, '') <> '' and to_jsonb(u)->>'password' = p_secret);
$$;

create or replace function public.courier_pending(p_courier text) returns integer
language sql stable security definer set search_path = public, pg_temp as $$
  select count(*)::integer from orders o where o."courierId"::text = p_courier and o.status::text = 'delivering' and o."courierDeliveredAt" is null
     and coalesce(o."dispatchedAt", o."timestamp"::timestamptz) > now() - interval '12 hours';
$$;

create or replace function public.courier_sync(p_courier text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare c text;
begin
  select u."companyId"::text into c from users u where u.id::text = p_courier and u.role::text = 'courier';
  if c is null then return; end if;
  if courier_pending(p_courier) > 0 then
    insert into courier_shifts ("courierId", "companyId", status) values (p_courier, c, 'out')
    on conflict ("courierId") do update set "companyId" = c, status = 'out', "queuedAt" = null, "returningAt" = null, "updatedAt" = now();
  else
    update courier_shifts set status = 'returning', "returningAt" = now(), "queuedAt" = null, "updatedAt" = now()
     where "courierId" = p_courier and status = 'out';
  end if;
end $$;

create or replace function public.store_point(p_company text, out lat double precision, out lng double precision)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare a jsonb;
begin
  select s.lat, s.lng into lat, lng from dispatch_store s where s."companyId" = p_company;
  if lat is not null then return; end if;
  select to_jsonb(c)->'address' into a from companies c where c.id::text = p_company;
  if jsonb_typeof(a) = 'string' then a := (a #>> '{}')::jsonb; end if;
  lat := valid_coord(a->>'lat', -34, 6); lng := valid_coord(a->>'lng', -74, -28);
  -- centro de São Paulo é o valor padrão do cadastro, não um endereço de verdade
  if lat is null or lng is null or (abs(lat + 23.55052) < 0.0005 and abs(lng + 46.633308) < 0.0005) then lat := null; lng := null; end if;
exception when others then lat := null; lng := null;
end $$;

create or replace function public.meters(la1 double precision, lo1 double precision, la2 double precision, lo2 double precision) returns double precision
language sql immutable as $$ select sqrt(power((la1 - la2) * 110570, 2) + power((lo1 - lo2) * 111320 * cos(radians((la1 + la2) / 2)), 2)) $$;

revoke all on function public.account_ok(text, text, text), public.courier_pending(text), public.courier_sync(text), public.store_point(text) from public, anon, authenticated;

-- O estado do entregador acompanha os pedidos, seja qual for a tela que os alterou ------
create or replace function public.order_courier_sync() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new."courierId" is not null then perform courier_sync(new."courierId"::text); end if;
  if tg_op = 'UPDATE' then
    if old."courierId" is not null and old."courierId" is distinct from new."courierId" then perform courier_sync(old."courierId"::text); end if;
  end if;
  return null;
exception when others then
  raise warning 'order_courier_sync: %', sqlerrm; return null;    -- a fila nunca pode impedir um pedido
end $$;
drop trigger if exists order_courier_sync on public.orders;
create trigger order_courier_sync after insert or update of status, "courierId", "courierDeliveredAt" on public.orders for each row execute function public.order_courier_sync();

-- Voltou para a cozinha ou trocou de entregador: sai da viagem
create or replace function public.order_trip_reset() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new."tripId" is not null and new."tripId" is not distinct from old."tripId"
     and (new.status::text in ('waiting_payment', 'pending', 'preparing', 'ready', 'waiting_courier') or new."courierId" is distinct from old."courierId") then
    new."tripId" := null; new."tripStop" := null;
  end if;
  return new;
end $$;
drop trigger if exists order_trip_reset on public.orders;
create trigger order_trip_reset before update on public.orders for each row execute function public.order_trip_reset();

create or replace function public.courier_queue_action(p_company text, p_courier text, p_action text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare ids text[]; i integer; j integer; t text; base timestamptz;
begin
  if p_action = 'arrive' then
    if courier_pending(p_courier) > 0 then raise exception 'Ainda há entrega sem marcar como entregue'; end if;
    insert into courier_shifts ("courierId", "companyId", status, "queuedAt") values (p_courier, p_company, 'available', clock_timestamp())
    on conflict ("courierId") do update set "companyId" = p_company, status = 'available', "returningAt" = null, "updatedAt" = now(),
      "queuedAt" = case when courier_shifts.status = 'available' and courier_shifts."updatedAt" > now() - interval '14 hours' then courier_shifts."queuedAt" else clock_timestamp() end;
  elsif p_action = 'leave' then
    if courier_pending(p_courier) > 0 then raise exception 'Ainda há entrega sem marcar como entregue'; end if;
    update courier_shifts set status = 'off', "queuedAt" = null, "returningAt" = null, lat = null, lng = null, "positionAt" = null, "updatedAt" = now() where "courierId" = p_courier;
  elsif p_action in ('up', 'down') then
    perform 1 from courier_shifts where "companyId" = p_company for update;
    select array_agg("courierId" order by "queuedAt"), min("queuedAt") into ids, base from courier_shifts where "companyId" = p_company and status = 'available';
    i := array_position(ids, p_courier); j := i + case when p_action = 'up' then -1 else 1 end;
    if i is null or j < 1 or j > array_length(ids, 1) then return; end if;
    t := ids[i]; ids[i] := ids[j]; ids[j] := t;
    for i in 1 .. array_length(ids, 1) loop
      update courier_shifts set "queuedAt" = base + i * interval '1 millisecond' where "courierId" = ids[i];
    end loop;
  else raise exception 'Ação inválida'; end if;
end $$;
revoke all on function public.courier_queue_action(text, text, text) from public, anon, authenticated;

-- App do entregador -------------------------------------------------------------
create or replace function public.courier_state(p_courier text, p_secret text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare s courier_shifts; pos integer;
begin
  if not account_ok(p_courier, p_secret, 'courier') then raise exception 'Entre de novo na sua conta' using errcode = '28000'; end if;
  select * into s from courier_shifts where "courierId" = p_courier;
  if s."courierId" is null or (s.status <> 'out' and s."updatedAt" < now() - interval '14 hours') then return jsonb_build_object('status', 'off'); end if;
  if s.status = 'available' then
    select count(*) + 1 into pos from courier_shifts q where q."companyId" = s."companyId" and q.status = 'available' and q."queuedAt" < s."queuedAt" and q."updatedAt" > now() - interval '14 hours';
  end if;
  return jsonb_build_object('status', s.status, 'position', pos);
end $$;

create or replace function public.courier_shift(p_courier text, p_secret text, p_action text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare c text;
begin
  if not account_ok(p_courier, p_secret, 'courier') then raise exception 'Entre de novo na sua conta' using errcode = '28000'; end if;
  select u."companyId"::text into c from users u where u.id::text = p_courier;
  if c is null then raise exception 'Sua conta não está vinculada a um restaurante'; end if;
  if p_action not in ('arrive', 'leave') then raise exception 'Ação inválida'; end if;
  perform courier_queue_action(c, p_courier, p_action);
  return courier_state(p_courier, p_secret);
end $$;

-- Recebe a posição. Voltando e a até 120 m da loja, entra sozinho no fim da fila
create or replace function public.courier_ping(p_courier text, p_secret text, p_lat double precision, p_lng double precision) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare s courier_shifts; la double precision; lo double precision;
begin
  if not account_ok(p_courier, p_secret, 'courier') then raise exception 'Entre de novo na sua conta' using errcode = '28000'; end if;
  if p_lat not between -34 and 6 or p_lng not between -74 and -28 then return courier_state(p_courier, p_secret); end if;
  update courier_shifts set lat = p_lat, lng = p_lng, "positionAt" = now(), "updatedAt" = now()
   where "courierId" = p_courier and status <> 'off' and (status = 'out' or "updatedAt" > now() - interval '14 hours') returning * into s;
  if s.status = 'returning' and s."returningAt" < now() - interval '20 seconds' then
    select p.lat, p.lng into la, lo from store_point(s."companyId") p;
    if la is not null and meters(la, lo, p_lat, p_lng) <= 120 then perform courier_queue_action(s."companyId", p_courier, 'arrive'); end if;
  end if;
  return courier_state(p_courier, p_secret);
end $$;

-- Painel do restaurante ----------------------------------------------------------
create or replace function public.dispatch_board(p_company text, p_secret text) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare la double precision; lo double precision;
begin
  if not account_ok(p_company, p_secret, 'partner') then raise exception 'Saia e entre de novo na conta do restaurante' using errcode = '28000'; end if;
  select p.lat, p.lng into la, lo from store_point(p_company) p;
  return jsonb_build_object('store', case when la is not null then jsonb_build_object('lat', la, 'lng', lo) end, 'couriers', coalesce((
    select jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'status', case when s.status is null or (s.status <> 'out' and s."updatedAt" < now() - interval '14 hours') then 'off' else s.status end,
             'queuedAt', s."queuedAt", 'lat', s.lat, 'lng', s.lng, 'positionAge', extract(epoch from now() - s."positionAt")::integer) order by s."queuedAt" nulls last, u.name)
      from users u left join courier_shifts s on s."courierId" = u.id::text and s."companyId" = p_company
     where u."companyId"::text = p_company and u.role::text = 'courier'), '[]'::jsonb));
end $$;

create or replace function public.dispatch_courier(p_company text, p_secret text, p_courier text, p_action text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not account_ok(p_company, p_secret, 'partner') then raise exception 'Saia e entre de novo na conta do restaurante' using errcode = '28000'; end if;
  if not exists (select 1 from users u where u.id::text = p_courier and u."companyId"::text = p_company and u.role::text = 'courier') then raise exception 'Entregador não vinculado'; end if;
  perform courier_queue_action(p_company, p_courier, p_action);
end $$;

create or replace function public.dispatch_store_set(p_company text, p_secret text, p_lat double precision, p_lng double precision) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not account_ok(p_company, p_secret, 'partner') then raise exception 'Saia e entre de novo na conta do restaurante' using errcode = '28000'; end if;
  if p_lat not between -34 and 6 or p_lng not between -74 and -28 then raise exception 'Posição inválida'; end if;
  insert into dispatch_store values (p_company, p_lat, p_lng) on conflict ("companyId") do update set lat = excluded.lat, lng = excluded.lng;
end $$;

-- Saída: tudo ou nada. Se outra tela já despachou um dos pedidos, nenhum sai
create or replace function public.dispatch_trip(p_company text, p_secret text, p_courier text, p_orders text[]) returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare n integer; trip text := 'trip-' || (extract(epoch from clock_timestamp()) * 1000)::bigint; newest timestamptz;
begin
  if not account_ok(p_company, p_secret, 'partner') then raise exception 'Saia e entre de novo na conta do restaurante' using errcode = '28000'; end if;
  if not exists (select 1 from users u where u.id::text = p_courier and u."companyId"::text = p_company and u.role::text = 'courier') then raise exception 'Entregador não vinculado'; end if;
  n := coalesce(array_length(p_orders, 1), 0);
  if n < 1 or n > 3 then raise exception 'Escolha de 1 a 3 pedidos'; end if;
  if (select count(distinct x) from unnest(p_orders) x) <> n then raise exception 'Pedido repetido'; end if;
  perform 1 from orders o where o.id::text = any(p_orders) order by o.id for update;
  if (select count(*) from orders o where o.id::text = any(p_orders) and o."companyId"::text = p_company and o.status::text in ('ready', 'waiting_courier') and is_delivery(o."deliveryMethod"::text)) <> n then
    raise exception 'Um dos pedidos já saiu ou mudou de etapa. Confira a lista';
  end if;
  select max(coalesce(o."queuedAt", o."timestamp"::timestamptz)) into newest from orders o where o.id::text = any(p_orders);
  update orders o set status = 'delivering', "courierId" = p_courier, "deliveryType" = 'chegoou', "tripId" = trip, "tripStop" = array_position(p_orders, o.id::text) where o.id::text = any(p_orders);
  update orders o set "dispatchSkipped" = true
   where o."companyId"::text = p_company and o.status::text in ('ready', 'waiting_courier') and is_delivery(o."deliveryMethod"::text) and not o."dispatchSkipped"
     and coalesce(o."queuedAt", o."timestamp"::timestamptz) < newest and o."timestamp"::timestamptz > now() - interval '1 day';
  return trip;
end $$;

grant execute on function public.courier_state(text, text), public.courier_shift(text, text, text), public.courier_ping(text, text, double precision, double precision),
  public.dispatch_board(text, text), public.dispatch_courier(text, text, text, text), public.dispatch_store_set(text, text, double precision, double precision),
  public.dispatch_trip(text, text, text, text[]) to anon, authenticated;

notify pgrst, 'reload schema';
