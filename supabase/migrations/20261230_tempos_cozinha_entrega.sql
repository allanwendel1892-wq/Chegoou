-- ============================================================================
-- TEMPOS DE COZINHA E ENTREGA: o banco grava a hora de cada etapa do pedido.
-- Execute inteiro no SQL Editor do Supabase. Pode ser executado de novo sem problema.
-- Horários ficam em UTC (padrão do Supabase: 18h de Brasília = 21h UTC). As contas são
-- feitas entre instantes, então o fuso não altera nenhum resultado.
-- ============================================================================

-- 1. Hora de cada etapa ------------------------------------------------------
alter table public.orders add column if not exists "queuedAt"       timestamptz; -- entrou na fila (depois do pagamento, se houver)
alter table public.orders add column if not exists "kitchenReadyAt" timestamptz; -- ficou pronto
alter table public.orders add column if not exists "dispatchedAt"   timestamptz; -- saiu para entrega
alter table public.orders add column if not exists "completedAt"    timestamptz; -- concluído
alter table public.salon_rounds add column if not exists "readyAt"     timestamptz;
alter table public.salon_rounds add column if not exists "deliveredAt" timestamptz;

create or replace function public.order_stage_times() returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare s text := lower(coalesce(new.status::text, ''));
begin
  if tg_op = 'INSERT' then
    new."queuedAt" := case when s = 'waiting_payment' then null else now() end;
    new."kitchenReadyAt" := null; new."dispatchedAt" := null; new."completedAt" := null;
    return new;
  end if;

  -- Só este gatilho escreve estas colunas: uma tela com dados antigos não apaga os horários
  new."queuedAt" := old."queuedAt"; new."kitchenReadyAt" := old."kitchenReadyAt";
  new."dispatchedAt" := old."dispatchedAt"; new."completedAt" := old."completedAt";
  if s = lower(coalesce(old.status::text, '')) then return new; end if;

  if lower(coalesce(old.status::text, '')) = 'waiting_payment' and new."queuedAt" is null then new."queuedAt" := now(); end if;

  if s in ('waiting_payment', 'pending', 'preparing') then           -- voltou para a cozinha: mede de novo
    new."kitchenReadyAt" := null; new."dispatchedAt" := null; new."completedAt" := null;
  elsif s in ('ready', 'waiting_courier') then
    new."kitchenReadyAt" := coalesce(new."kitchenReadyAt", now()); new."dispatchedAt" := null; new."completedAt" := null;
  elsif s = 'delivering' then
    new."kitchenReadyAt" := coalesce(new."kitchenReadyAt", now()); new."dispatchedAt" := coalesce(new."dispatchedAt", now()); new."completedAt" := null;
  elsif s = 'delivered' then                                          -- sem passar por Pronto, a cozinha fica sem medida
    new."completedAt" := now();
  end if;
  return new;
end $$;
drop trigger if exists order_stage_times on public.orders;
create trigger order_stage_times before insert or update on public.orders for each row execute function public.order_stage_times();

create or replace function public.round_stage_times() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.status = old.status then return new; end if;
  if new.status in ('pending', 'preparing') then new."readyAt" := null; new."deliveredAt" := null;
  elsif new.status = 'ready' then new."readyAt" := coalesce(new."readyAt", now()); new."deliveredAt" := null;
  elsif new.status = 'delivered' then new."deliveredAt" := now();
  end if;
  return new;
end $$;
drop trigger if exists round_stage_times on public.salon_rounds;
create trigger round_stage_times before update on public.salon_rounds for each row execute function public.round_stage_times();

-- 2. Tempos em minutos, sem nome, telefone nem valores -----------------------
--    kind: delivery | pickup | table. A venda gerada ao fechar a mesa não entra: contam as rodadas.
create or replace function public.order_times(p_company text, p_from timestamptz, p_to timestamptz) returns jsonb
language sql stable security definer set search_path = public, pg_temp set timezone = 'UTC' as $$
  with base as (
    select case when coalesce(o."deliveryMethod"::text, '') ~* 'pickup|retirada' then 'pickup' else 'delivery' end as kind,
           coalesce(o."queuedAt", o."timestamp"::timestamptz) as started,
           o."kitchenReadyAt" as ready, o."dispatchedAt" as dispatched,
           -- antes desta versão só existia readyAt, gravado ao concluir
           case when lower(o.status::text) = 'delivered' then coalesce(o."completedAt", nullif(o."readyAt"::text, '')::timestamptz) end as completed,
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

-- 3. Metas de tempo (minutos) ------------------------------------------------
create table if not exists public.time_goals (
  "companyId" text primary key,
  kitchen     integer not null default 30 check (kitchen between 1 and 240),
  delivery    integer not null default 30 check (delivery between 1 and 240)
);
alter table public.time_goals enable row level security;
drop policy if exists time_goals_read on public.time_goals;
create policy time_goals_read on public.time_goals for select using (true);
revoke insert, update, delete on public.time_goals from anon, authenticated;
grant select on public.time_goals to anon, authenticated;

create or replace function public.time_goals_save(p_company text, p_manager text, p_kitchen integer, p_delivery integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from companies c where c.id::text = p_company and coalesce(to_jsonb(c)->>'adminPin', '') = coalesce(p_manager, '')) then
    raise exception 'Senha gerencial incorreta. Recarregue a página e tente de novo';
  end if;
  insert into time_goals ("companyId", kitchen, delivery) values (p_company, p_kitchen, p_delivery)
  on conflict ("companyId") do update set kitchen = excluded.kitchen, delivery = excluded.delivery;
end $$;
grant execute on function public.time_goals_save(text, text, integer, integer) to anon, authenticated;

notify pgrst, 'reload schema';
