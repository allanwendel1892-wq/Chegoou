-- ============================================================================
-- CHEGOOU - ESTOQUE, PARTE 4: trocar a unidade de um item convertendo tudo
-- Rode depois do 20261224_estoque_ficha_automatica.sql. Pode ser executado mais de uma vez.
-- Só cria a função; nenhum item é alterado ao rodar este arquivo.
-- ============================================================================

-- p_factor = quantas unidades NOVAS cabem em 1 unidade ANTIGA
--   lata de 170 g, UN -> KG: 0.17  |  KG -> GR: 1000  |  só corrigir o rótulo: 1
create or replace function public.stock_change_unit(
  p_company text, p_item text, p_from text, p_to text, p_factor numeric
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_unit text; v_product text;
begin
  if p_factor is null or p_factor <= 0 then raise exception 'Informe um valor de conversão maior que zero'; end if;
  if coalesce(btrim(p_to), '') = '' or p_to = p_from then raise exception 'Escolha uma unidade diferente da atual'; end if;

  select i.unit::text into v_unit from inventory_items i
   where i.id::text = p_item and i.company_id::text = p_company for update;
  if not found then raise exception 'Item de estoque não encontrado'; end if;
  -- impede converter duas vezes (clique duplo ou outro aparelho)
  if v_unit is distinct from p_from then raise exception 'A unidade deste item já foi alterada. Recarregue a tela.'; end if;

  select p.name into v_product from stock_product_settings s join products p on p.id::text = s.product_id
   where s.company_id = p_company and s.mode = 'unit' and s.stock_item_id = p_item limit 1;
  if found and p_factor <> 1 then
    raise exception 'Este item é vendido por quantidade no produto "%". Cada venda tira 1, então não dá para converter.', v_product;
  end if;

  update inventory_items i
     set unit = p_to,
         current_stock = round(coalesce(i.current_stock, 0) * p_factor, 6),
         min_stock     = round(coalesce(i.min_stock, 0) * p_factor, 6),
         cost_price    = round(coalesce(i.cost_price, 0) / p_factor, 6)
   where i.id::text = p_item and i.company_id::text = p_company;

  update stock_recipes set amount = amount * p_factor
   where company_id = p_company and inventory_item_id = p_item;

  -- O histórico acompanha, para um pedido antigo cancelado devolver a quantidade certa
  update stock_movements
     set unit = p_to, quantity = round(quantity * p_factor, 6), balance_after = round(balance_after * p_factor, 6),
         unit_cost = round(unit_cost / p_factor, 6)
   where company_id = p_company and inventory_item_id = p_item;
end $$;
grant execute on function public.stock_change_unit(text, text, text, text, numeric) to anon, authenticated;

notify pgrst, 'reload schema';
