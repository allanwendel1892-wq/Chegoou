-- ============================================================================
-- LOCALIZAÇÃO DE CADA PEDIDO. Execute inteiro no SQL Editor do Supabase ANTES de publicar o site.
-- Pode ser executado de novo sem problema. O fluxo do n8n NÃO muda.
--
-- 1º a localização que o cliente mandou no WhatsApp (o n8n grava em users.latitude/longitude).
--    O banco anota sozinho quando ela chegou: a de um pedido antigo não é usada no pedido de hoje.
-- 2º sem ela, o painel procura o endereço digitado (serviço Chegoou Mapas).
-- ============================================================================

alter table public.orders add column if not exists "deliveryLat" double precision;
alter table public.orders add column if not exists "deliveryLng" double precision;
-- gps = enviada pelo cliente | numero = endereço exato | rua / bairro = aproximada
alter table public.orders add column if not exists "locationSource" text;
alter table public.users  add column if not exists "locationReceivedAt" timestamptz;

-- Telefone sem 55 e sem o nono dígito, para casar qualquer formato
create or replace function public.phone_key(p text) returns text
language plpgsql immutable as $$
declare d text := regexp_replace(coalesce(p, ''), '\D', '', 'g');
begin
  if length(d) > 11 and left(d, 2) = '55' then d := substr(d, 3); end if;
  if length(d) = 11 then d := left(d, 2) || substr(d, 4); end if;
  return case when length(d) = 10 then d end;
end $$;
create index if not exists users_phone_key on public.users (public.phone_key(phone::text));

-- Aceita número ou texto, com ponto ou vírgula. Fora do Brasil ou zerada = sem localização
create or replace function public.valid_coord(p text, p_min double precision, p_max double precision) returns double precision
language plpgsql immutable as $$
declare v double precision;
begin
  v := replace(trim(p), ',', '.')::double precision;
  return case when v between p_min and p_max and abs(v) > 0.0001 then v end;
exception when others then return null;
end $$;

create or replace function public.is_delivery(p_method text) returns boolean
language sql immutable as $$ select coalesce(p_method, '') !~* 'pickup|retirada' $$;

-- Chegou localização: dispara quando o n8n grava as coordenadas, mesmo que sejam iguais às anteriores
create or replace function public.user_location_received() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if valid_coord(to_jsonb(new)->>'latitude', -34, 6) is not null and valid_coord(to_jsonb(new)->>'longitude', -74, -28) is not null then
    new."locationReceivedAt" := now();
  end if;
  return new;
end $$;
drop trigger if exists user_location_received on public.users;
create trigger user_location_received before insert or update of latitude, longitude on public.users for each row execute function public.user_location_received();

-- ... e vai para os pedidos dele que ainda não foram entregues
create or replace function public.user_location_to_orders() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare k text := phone_key(new.phone::text);
        la double precision := valid_coord(to_jsonb(new)->>'latitude', -34, 6);
        lo double precision := valid_coord(to_jsonb(new)->>'longitude', -74, -28);
begin
  if k is null or la is null or lo is null then return null; end if;
  update orders o set "deliveryLat" = la, "deliveryLng" = lo, "locationSource" = 'gps'
   where phone_key(o."customerPhone"::text) = k and is_delivery(o."deliveryMethod"::text)
     and o.status::text in ('waiting_payment', 'pending', 'preparing', 'ready', 'waiting_courier', 'delivering')
     and o."timestamp"::timestamptz > now() - interval '12 hours';
  return null;
end $$;
drop trigger if exists user_location_to_orders on public.users;
create trigger user_location_to_orders after insert or update of latitude, longitude on public.users for each row execute function public.user_location_to_orders();

create or replace function public.order_location() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare u record; k text;
        addr constant text[] := array['street', 'number', 'neighborhood', 'city'];
        a jsonb; b jsonb; f text; changed boolean := false;
begin
  if not is_delivery(new."deliveryMethod"::text) then
    new."deliveryLat" := null; new."deliveryLng" := null; new."locationSource" := null; return new;
  end if;

  if tg_op = 'UPDATE' then
    -- endereço corrigido: a posição achada pelo endereço antigo não vale mais
    a := to_jsonb(new)->'deliveryAddress'; b := to_jsonb(old)->'deliveryAddress';
    if a is distinct from b then
      if jsonb_typeof(a) = 'string' then a := (a #>> '{}')::jsonb; end if;
      if jsonb_typeof(b) = 'string' then b := (b #>> '{}')::jsonb; end if;
      foreach f in array addr loop changed := changed or coalesce(a->>f, '') <> coalesce(b->>f, ''); end loop;
    end if;
    if old."locationSource" = 'gps' and new."locationSource" is distinct from 'gps' then   -- a do cliente sempre ganha
      new."deliveryLat" := old."deliveryLat"; new."deliveryLng" := old."deliveryLng"; new."locationSource" := 'gps';
    elsif changed and new."locationSource" is distinct from 'gps' then
      new."deliveryLat" := null; new."deliveryLng" := null; new."locationSource" := null;
    end if;
    if is_delivery(old."deliveryMethod"::text) then return new; end if;
  end if;

  -- pedido novo: usa a localização que o cliente mandou nas últimas 2 horas
  k := phone_key(new."customerPhone"::text);
  if k is not null and new."locationSource" is distinct from 'gps' then
    select valid_coord(to_jsonb(x)->>'latitude', -34, 6) as la, valid_coord(to_jsonb(x)->>'longitude', -74, -28) as lo into u
      from users x where phone_key(x.phone::text) = k and x."locationReceivedAt" > now() - interval '2 hours'
     order by x."locationReceivedAt" desc limit 1;
    if u.la is not null and u.lo is not null then
      new."deliveryLat" := u.la; new."deliveryLng" := u.lo; new."locationSource" := 'gps';
    end if;
  end if;
  return new;
exception when others then
  return new;                                       -- localização nunca pode impedir um pedido
end $$;
drop trigger if exists order_location on public.orders;
create trigger order_location before insert or update on public.orders for each row execute function public.order_location();

notify pgrst, 'reload schema';
