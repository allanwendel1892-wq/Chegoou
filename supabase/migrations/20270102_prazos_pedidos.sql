-- ============================================================================
-- PRAZO DE CADA PEDIDO. Execute no SQL Editor do Supabase. Pode ser executado de novo sem problema.
-- Requer 20261231_localizacao_pedidos.sql.
--  promisedMinutes  "Estimativa de saída" do restaurante na hora em que o pedido chegou.
--                   Mudar a estimativa depois não altera os pedidos antigos.
--  travelMinutes    minutos da loja até o cliente pelas ruas (serviço de mapas).
-- ============================================================================

alter table public.orders add column if not exists "promisedMinutes" integer;
alter table public.orders add column if not exists "travelMinutes" double precision;

create or replace function public.order_promise() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v text; n integer;
begin
  if tg_op = 'UPDATE' then
    new."promisedMinutes" := coalesce(old."promisedMinutes", new."promisedMinutes");
    -- outro endereço, outra distância
    if (new."deliveryLat" is distinct from old."deliveryLat" or new."deliveryLng" is distinct from old."deliveryLng")
       and new."travelMinutes" is not distinct from old."travelMinutes" then new."travelMinutes" := null; end if;
    return new;
  end if;
  select to_jsonb(c)->>'estimativaTempo' into v from companies c where c.id::text = new."companyId"::text;
  select max(m[1]::integer) into n from regexp_matches(coalesce(v, ''), '(\d{1,3})', 'g') m;   -- "30-40" vale 40
  new."promisedMinutes" := case when n between 1 and 600 then n end;
  return new;
exception when others then
  raise warning 'order_promise: %', sqlerrm; return new;    -- o prazo nunca pode impedir um pedido
end $$;
drop trigger if exists order_promise on public.orders;
create trigger order_promise before insert or update on public.orders for each row execute function public.order_promise();

notify pgrst, 'reload schema';
