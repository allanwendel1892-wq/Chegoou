-- ============================================================================
-- "ENTREGUEI AO CLIENTE": o entregador marca a entrega sem concluir o pedido.
-- Execute inteiro no SQL Editor do Supabase ANTES de publicar o site.
-- Requer 20261230_tempos_cozinha_entrega.sql. Pode ser executado de novo sem problema.
-- ============================================================================

alter table public.orders add column if not exists "courierDeliveredAt" timestamptz;

-- A hora é a do banco, não a do celular. Voltar o pedido de etapa ou trocar o entregador apaga a marcação.
create or replace function public.order_courier_delivered() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'INSERT' then new."courierDeliveredAt" := null; return new; end if;
  if lower(coalesce(new.status::text, '')) not in ('delivering', 'delivered')
     or (lower(coalesce(new.status::text, '')) = 'delivering' and new."courierId" is distinct from old."courierId") then
    new."courierDeliveredAt" := null;
  elsif new."courierDeliveredAt" is not null then
    new."courierDeliveredAt" := coalesce(old."courierDeliveredAt", now());
  end if;
  return new;
end $$;
drop trigger if exists order_courier_delivered on public.orders;
create trigger order_courier_delivered before insert or update on public.orders for each row execute function public.order_courier_delivered();

-- O tempo de entrega passa a terminar quando o cliente recebe, não quando o caixa conclui.
create or replace function public.order_times(p_company text, p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp set timezone = 'UTC' as $$
  with base as (
    select case when coalesce(o."deliveryMethod"::text, '') ~* 'pickup|retirada' then 'pickup' else 'delivery' end as kind,
           coalesce(o."queuedAt", o."timestamp"::timestamptz) as started,
           o."kitchenReadyAt" as ready, o."dispatchedAt" as dispatched,
           -- antes desta versão só existia readyAt, gravado ao concluir
           coalesce(o."courierDeliveredAt", case when lower(o.status::text) = 'delivered' then coalesce(o."completedAt", nullif(o."readyAt"::text, '')::timestamptz) end) as completed,
           lower(o.status::text) as status
      from orders o
     where o."companyId"::text = p_company and lower(coalesce(o.origin::text, '')) <> 'salon'
       and lower(o.status::text) not in ('cancelled', 'canceled', 'cancelado', 'cancelada', 'rejected', 'rejeitado', 'waiting_payment')
    union all
    select 'table', r."createdAt", r."readyAt", null, r."deliveredAt", r.status
      from salon_rounds r where r."companyId" = p_company and r.status <> 'cancelled'
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', kind, 'started', started, 'ready', ready, 'done', status = 'delivered',
           'kitchen', extract(epoch from ready - started) / 60,
           'wait',    case when kind = 'delivery' then extract(epoch from dispatched - ready) / 60 end,
           'route',   case when kind = 'delivery' then extract(epoch from completed - dispatched) / 60 end,
           'delivery', case when kind = 'delivery' then extract(epoch from completed - ready) / 60 end,
           'total',   case when kind = 'delivery' then extract(epoch from completed - started) / 60
                           else extract(epoch from ready - started) / 60 end
         ) order by started), '[]'::jsonb)
    from base where started >= p_from and started < p_to;
$$;
grant execute on function public.order_times(text, timestamptz, timestamptz) to anon, authenticated;

notify pgrst, 'reload schema';
