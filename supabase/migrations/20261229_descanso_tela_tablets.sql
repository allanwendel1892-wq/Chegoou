-- ============================================================================
-- DESCANSO DE TELA DOS TABLETS: cria o bucket "tablets" e a lista de imagens.
-- Execute inteiro no SQL Editor do Supabase. Pode ser executado de novo sem problema.
-- ============================================================================

-- 1. Bucket público (só imagens, até 5 MB cada)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tablets', 'tablets', true, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- O app envia arquivos; ninguém troca nem apaga por fora.
drop policy if exists tablets_upload on storage.objects;
create policy tablets_upload on storage.objects for insert to anon, authenticated with check (bucket_id = 'tablets');

-- 2. Quais imagens passam e depois de quanto tempo parado.
--    Um arquivo só aparece nos tablets se estiver nesta lista, salva com a senha gerencial.
create table if not exists public.salon_screensavers (
  "companyId"   text primary key,
  images        jsonb not null default '[]'::jsonb,
  "idleSeconds" integer not null default 120 check ("idleSeconds" between 30 and 3600),
  "updatedAt"   timestamptz not null default now()
);
alter table public.salon_screensavers enable row level security;
drop policy if exists salon_screensavers_read on public.salon_screensavers;
create policy salon_screensavers_read on public.salon_screensavers for select using (true);
revoke insert, update, delete on public.salon_screensavers from anon, authenticated;
grant select on public.salon_screensavers to anon, authenticated;

create or replace function public.salon_screensaver_save(p_company text, p_manager text, p_images jsonb, p_idle integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from companies c where c.id::text = p_company and coalesce(to_jsonb(c)->>'adminPin', '') = coalesce(p_manager, '')) then
    perform pg_sleep(1);
    raise exception 'Senha gerencial incorreta. Recarregue a página e tente de novo';
  end if;
  if jsonb_typeof(p_images) is distinct from 'array' or jsonb_array_length(p_images) > 20 then raise exception 'Use até 20 imagens'; end if;
  insert into salon_screensavers ("companyId", images, "idleSeconds") values (p_company, p_images, p_idle)
  on conflict ("companyId") do update set images = excluded.images, "idleSeconds" = excluded."idleSeconds", "updatedAt" = now();
end $$;
grant execute on function public.salon_screensaver_save(text, text, jsonb, integer) to anon, authenticated;

notify pgrst, 'reload schema';
