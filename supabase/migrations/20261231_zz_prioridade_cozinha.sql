-- ============================================================================
-- "ADIANTAR NA COZINHA": o painel de Entregas avisa a cozinha quais pedidos fazer primeiro,
-- porque vão sair juntos. Execute no SQL Editor do Supabase. Pode ser executado de novo sem problema.
-- ============================================================================

-- Texto com os pedidos que vão junto ("#A1B2"). Vazio = ordem normal
alter table public.orders add column if not exists "rushWith" text;

notify pgrst, 'reload schema';
