import { useCallback, useEffect, useState } from 'react';
import { supabase } from './supabaseClient';

/**
 * ESTOQUE - acesso ao banco.
 * A baixa das vendas NÃO acontece aqui: é feita por gatilho no banco
 * (ver supabase/migrations/20261224_controle_estoque.sql).
 */

export type StockMode = 'none' | 'unit' | 'recipe';
export type MoveType = 'entrada' | 'perda' | 'ajuste';

export interface InventoryItem {
    id: string;
    name: string;
    category: string;
    unit: string;
    currentStock: number;
    minStock: number;
    costPrice: number;
}

export interface StockRecipe {
    id: number;
    target: 'product' | 'option';
    product_id: string | null;
    option_name: string | null;
    option_key: string | null;
    inventory_item_id: string;
    amount: number;
}

export interface StockMovement {
    id: number;
    inventory_item_id: string;
    item_name: string | null;
    unit: string | null;
    type: MoveType | 'venda' | 'estorno';
    quantity: number;
    balance_after: number;
    order_id: string | null;
    note: string | null;
    created_at: string;
}

/** Linha da ficha técnica como o usuário digita (na unidade que escolheu). */
export interface RecipeLine { itemId: string; amount: string; unit: string; }

/** available nulo = produto sem saldo próprio, que só desconta pelas opções. */
export interface Availability { mode: StockMode; block: boolean; available: number | null; }
export type AvailabilityMap = Record<string, Availability>;

/** Aceita vírgula ou ponto. Vazio ou inválido devolve null. */
export const parseDecimal = (value: string | number | null | undefined): number | null => {
    const text = String(value ?? '').trim().replace(',', '.');
    if (!text) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
};

export const formatQty = (n: number) => n.toLocaleString('pt-BR', { maximumFractionDigits: 3 });

/** Mesma regra da função stock_norm do banco. */
export const normalizeName = (s: any) =>
    String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Mesma regra da função stock_key do banco: ignora também espaço, hífen e pontuação. */
export const stockKey = (s: any) => normalizeName(s).replace(/[^a-z0-9]/g, '');

// ---------------------------------------------------------------- unidades
const SUB_UNITS: Record<string, { label: string; factor: number }> = {
    KG: { label: 'g', factor: 0.001 },
    LT: { label: 'ml', factor: 0.001 },
    L: { label: 'ml', factor: 0.001 },
};

/** Unidades que podem ser usadas na ficha técnica de um insumo (ex: KG aceita g). */
export const unitsFor = (unit: string): string[] => {
    const sub = SUB_UNITS[(unit || '').toUpperCase()];
    return sub ? [sub.label, unit] : [unit || 'UN'];
};

export const toBaseAmount = (amount: number, lineUnit: string, itemUnit: string) => {
    const sub = SUB_UNITS[(itemUnit || '').toUpperCase()];
    return sub && lineUnit === sub.label ? amount * sub.factor : amount;
};

// Quantos g (peso) ou ml (volume) há em 1 unidade
const WEIGHT: Record<string, number> = { KG: 1000, GR: 1 };
const VOLUME: Record<string, number> = { LT: 1000, L: 1000 };

export interface UnitChange {
    /** Fator direto (ex: KG para GR). Nulo quando é preciso perguntar. */
    factor: number | null;
    /** Pergunta ao usuário e a unidade da resposta. */
    question?: string;
    answerUnit?: string;
    toFactor?: (answer: number) => number;
}

/** Como converter de uma unidade para outra. O fator é quantas unidades novas há em 1 antiga. */
export const unitChange = (from: string, to: string): UnitChange => {
    const a = from.toUpperCase(), b = to.toUpperCase();
    if (WEIGHT[a] && WEIGHT[b]) return { factor: WEIGHT[a] / WEIGHT[b] };
    if (VOLUME[a] && VOLUME[b]) return { factor: 1 };
    // Um lado é contado (unidade, ou litro quando o outro é peso) e o outro é medido em g ou ml
    const measured = WEIGHT[a] || WEIGHT[b] ? WEIGHT : VOLUME;
    const answerUnit = measured === WEIGHT ? 'g' : 'ml';
    const counted = measured[a] ? b : a;
    if (!measured[a] && !measured[b]) {
        return { factor: null, question: `1 ${from} equivale a quantos ${to}?`, answerUnit: to, toFactor: n => n };
    }
    const question = measured === WEIGHT
        ? `Quanto pesa 1 ${VOLUME[counted] ? 'litro' : 'unidade'}?`
        : 'Quantos ml tem 1 unidade?';
    return { factor: null, question, answerUnit, toFactor: n => (measured[b] ? n / measured[b] : measured[a] / n) };
};

/** Do banco para a tela: 0,15 KG vira "150 g". */
export const toRecipeLine = (itemId: string, amount: number, itemUnit: string): RecipeLine => {
    const sub = SUB_UNITS[(itemUnit || '').toUpperCase()];
    const useSub = !!sub && amount < 1;
    const shown = useSub ? amount / sub!.factor : amount;
    return { itemId, amount: String(Number(shown.toFixed(4))).replace('.', ','), unit: useSub ? sub!.label : itemUnit };
};

/** Valida e converte as linhas da ficha. Lança erro com mensagem amigável. */
export const linesToPayload = (lines: RecipeLine[], items: InventoryItem[]) => {
    const filled = lines.filter(l => l.itemId || String(l.amount).trim());
    return filled.map(l => {
        const item = items.find(i => i.id === l.itemId);
        if (!item) throw new Error('Selecione o insumo em todas as linhas da ficha técnica.');
        const amount = parseDecimal(l.amount);
        if (!amount || amount <= 0) throw new Error(`Informe a quantidade de "${item.name}" na ficha técnica.`);
        return { item: item.id, amount: toBaseAmount(amount, l.unit, item.unit) };
    });
};

// ---------------------------------------------------------------- onde o sistema olha
interface MenuItem { id: string; name: string; groups?: { options?: { name: string }[] }[]; }
export interface StockConfig { modes: Record<string, StockMode>; recipes: StockRecipe[]; }
export interface OptionSource<T> { kind: 'unit' | 'recipe' | 'product' | 'none'; product?: T; }

/** Como uma opção dá baixa. Mesma ordem do banco: quantidade, ficha da opção, ficha do produto de mesmo nome. */
export const optionSource = <T extends MenuItem>(name: string, ownerId: string | undefined, products: T[], { modes, recipes }: StockConfig): OptionSource<T> => {
    const key = stockKey(name);
    const same = (mode: StockMode) => key ? products.find(p => p.id !== ownerId && modes[p.id] === mode && stockKey(p.name) === key
        && (mode === 'unit' || recipes.some(r => r.target === 'product' && r.product_id === p.id))) : undefined;
    const unit = same('unit');
    if (unit) return { kind: 'unit', product: unit };
    const option = normalizeName(name);
    if (recipes.some(r => r.target === 'option' && r.option_key === option && (!ownerId || !r.product_id || r.product_id === ownerId))) return { kind: 'recipe' };
    const recipe = same('recipe');
    return recipe ? { kind: 'product', product: recipe } : { kind: 'none' };
};

/** Ficha do próprio produto: a cadastrada nele ou a de mesmo nome. */
export const ownRecipe = (product: { id: string; name: string }, recipes: StockRecipe[]): StockRecipe[] => {
    const own = recipes.filter(r => r.target === 'product' && r.product_id === product.id);
    return own.length ? own : recipes.filter(r => r.target === 'option' && !r.product_id && r.option_key === normalizeName(product.name));
};

export const optionNames = (product: MenuItem): string[] =>
    Array.from(new Set((Array.isArray(product.groups) ? product.groups : []).flatMap(g => g.options || []).map(o => (o.name || '').trim()).filter(Boolean)));

export const recipeCost = (recipes: StockRecipe[], items: InventoryItem[]) =>
    recipes.reduce((sum, r) => sum + r.amount * (items.find(i => i.id === r.inventory_item_id)?.costPrice || 0), 0);

// ---------------------------------------------------------------- banco
const call = async <T,>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await supabase.rpc(fn, args);
    if (error) {
        const missing = error.code === 'PGRST202' || error.code === '42883';
        throw new Error(missing ? 'O controle de estoque ainda não foi ativado no banco. Execute o SQL de estoque.' : error.message);
    }
    return data as T;
};

export const fetchInventoryItems = async (companyId: string): Promise<InventoryItem[]> => {
    const { data, error } = await supabase.from('inventory_items').select('*').eq('company_id', companyId).order('name');
    if (error) throw new Error(error.message);
    return (data || []).map((i: any) => ({
        id: String(i.id), name: i.name || '', category: i.category || '', unit: i.unit || 'UN',
        currentStock: Number(i.current_stock) || 0, minStock: Number(i.min_stock) || 0, costPrice: Number(i.cost_price) || 0,
    }));
};

export const fetchRecipes = async (companyId: string): Promise<StockRecipe[]> => {
    const { data, error } = await supabase.from('stock_recipes').select('*').eq('company_id', companyId).order('id');
    if (error) throw new Error(error.message);
    return (data || []).map((r: any) => ({ ...r, amount: Number(r.amount) }));
};

export const fetchMovements = async (companyId: string, itemId?: string): Promise<StockMovement[]> => {
    let query = supabase.from('stock_movements').select('*').eq('company_id', companyId);
    if (itemId) query = query.eq('inventory_item_id', itemId);
    const { data, error } = await query.order('id', { ascending: false }).limit(200);
    if (error) throw new Error(error.message);
    return (data || []).map((m: any) => ({ ...m, quantity: Number(m.quantity), balance_after: Number(m.balance_after) }));
};

export const fetchStockErrorCount = async (companyId: string): Promise<number> => {
    const { count, error } = await supabase.from('stock_orders').select('order_id', { count: 'exact', head: true })
        .eq('company_id', companyId).not('last_error', 'is', null);
    return error ? 0 : count || 0;
};

export const retryStockErrors = (companyId: string) => call<number>('stock_retry_errors', { p_company: companyId });

export const moveStock = (companyId: string, itemId: string, type: MoveType, qty: number, note?: string, unitCost?: number | null) =>
    call<number>('stock_move', { p_company: companyId, p_item: itemId, p_type: type, p_qty: qty, p_note: note || null, p_unit_cost: unitCost ?? null });

export const changeItemUnit = (companyId: string, itemId: string, from: string, to: string, factor: number) =>
    call<void>('stock_change_unit', { p_company: companyId, p_item: itemId, p_from: from, p_to: to, p_factor: factor });

export const saveOptionRecipe = (companyId: string, optionName: string, productId: string | null, lines: { item: string; amount: number }[]) =>
    call<void>('stock_save_recipe', { p_company: companyId, p_target: 'option', p_product_id: productId, p_option_name: optionName, p_lines: lines });

export const fetchAvailability = async (companyId: string): Promise<AvailabilityMap> => {
    const rows = await call<any[]>('stock_availability', { p_company: companyId });
    const map: AvailabilityMap = {};
    (rows || []).forEach(r => { map[String(r.product_id)] = { mode: r.mode, block: !!r.block, available: r.available === null ? null : Number(r.available) || 0 }; });
    return map;
};

/** Quanto ainda pode ser vendido. Infinity = sem limite (não controla ou não bloqueia). */
export const sellLimit = (map: AvailabilityMap, productId: string): number => {
    const a = map[String(productId)];
    return a && a.block && a.available !== null ? a.available : Infinity;
};

interface MenuProduct { id: string; companyId: string; name: string; }
interface CartLine { product: MenuProduct; quantity: number; selectedOptions?: { optionName?: string; name?: string }[]; }

/** Produto por quantidade que tem o mesmo nome da opção (ex: "Coca 1L" dentro de um combo). */
const unitProductFor = (map: AvailabilityMap, products: MenuProduct[], owner: MenuProduct, optionName: string) => {
    if (map[owner.id]?.mode !== 'recipe') return undefined; // só quem está "Por ficha técnica" desconta as opções
    const find = (key: string) => key ? products.find(p => p.companyId === owner.companyId && p.id !== owner.id && map[p.id]?.mode === 'unit' && stockKey(p.name) === key) : undefined;
    return find(stockKey(optionName)) || find(stockKey(String(optionName).replace(/^\s*\d{1,2}\s*\/\s*\d{1,2}\s*/, '')));
};

/** Unidades de cada produto na sacola, somando as que entram como opção de combo. */
export const cartUsage = (map: AvailabilityMap, products: MenuProduct[], cart: CartLine[]): Record<string, number> => {
    const used: Record<string, number> = {};
    const add = (id: string, quantity: number) => { used[id] = (used[id] || 0) + quantity; };
    cart.forEach(line => {
        add(line.product.id, line.quantity);
        (line.selectedOptions || []).forEach(o => {
            const linked = unitProductFor(map, products, line.product, o.optionName || o.name || '');
            if (linked) add(linked.id, line.quantity);
        });
    });
    return used;
};

/** Quantas unidades de um produto, com as opções escolhidas, ainda cabem na sacola (Infinity = sem limite). */
export const unitsLeft = (map: AvailabilityMap, products: MenuProduct[], cart: CartLine[], product: MenuProduct, optionNames: string[] = []): number => {
    const used = cartUsage(map, products, cart);
    const ids = [product.id, ...optionNames.map(n => unitProductFor(map, products, product, n)?.id).filter((id): id is string => !!id)];
    return Math.min(...ids.map(id => sellLimit(map, id) - (used[id] || 0)));
};

/** Quantas unidades de uma opção ainda cabem na sacola. */
export const optionLeft = (map: AvailabilityMap, products: MenuProduct[], cart: CartLine[], product: MenuProduct, optionName: string): number => {
    const linked = unitProductFor(map, products, product, optionName);
    return linked ? sellLimit(map, linked.id) - (cartUsage(map, products, cart)[linked.id] || 0) : Infinity;
};

/** Mantém o saldo dos produtos atualizado na tela. Se o estoque não estiver ativo, fica vazio e nada muda. */
export const useStockAvailability = (companyId: string | null | undefined, enabled = true) => {
    const [availability, setAvailability] = useState<AvailabilityMap>({});

    const refresh = useCallback(async () => {
        if (!companyId) return;
        try { setAvailability(await fetchAvailability(companyId)); } catch { /* mantém o último valor conhecido */ }
    }, [companyId]);

    useEffect(() => {
        setAvailability({});
        if (!companyId || !enabled) return;
        refresh();
        const timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 20000);
        return () => clearInterval(timer);
    }, [companyId, enabled, refresh]);

    return { availability, refresh };
};

// ---------------------------------------------------------------- formulário do produto
export interface ProductStockForm {
    /** 'loading' e 'error' impedem que um salvamento apague a configuração existente. */
    status: 'loading' | 'ready' | 'error';
    error?: string;
    mode: StockMode;
    block: boolean;
    itemId: string;        // '' = criar item novo com o nome do produto
    qty: string;
    qtyChanged: boolean;   // só grava contagem se o usuário mexeu no campo
    min: string;
    cost: string;
    lines: RecipeLine[];   // ficha do próprio produto (editada só na tela de Estoque)
    percent: string;       // quanto da ficha das opções este produto gasta
    items: InventoryItem[];
    config: StockConfig;
}

export const emptyLine = (): RecipeLine => ({ itemId: '', amount: '', unit: '' });

const toText = (n: number) => String(n).replace('.', ',');

export const blankStockForm = (status: ProductStockForm['status'] = 'ready'): ProductStockForm => ({
    status, mode: 'none', block: true, itemId: '', qty: '', qtyChanged: false, min: '', cost: '', lines: [emptyLine()], percent: '100', items: [], config: { modes: {}, recipes: [] },
});

export const withStockItem = (form: ProductStockForm, itemId: string): ProductStockForm => {
    const item = form.items.find(i => i.id === itemId);
    return {
        ...form, itemId, qtyChanged: false,
        qty: item ? toText(item.currentStock) : '', min: item ? toText(item.minStock) : '', cost: item ? toText(item.costPrice) : '',
    };
};

export const loadStockForm = async (companyId: string, productId: string | null): Promise<ProductStockForm> => {
    const base = blankStockForm();
    try {
        const [items, settings, recipes] = await Promise.all([
            fetchInventoryItems(companyId),
            supabase.from('stock_product_settings').select('*').eq('company_id', companyId),
            fetchRecipes(companyId),
        ]);
        if (settings.error) throw new Error(settings.error.message);

        const rows = (settings.data || []) as any[];
        const modes = Object.fromEntries(rows.map(s => [String(s.product_id), s.mode as StockMode]));
        const form = { ...base, items, config: { modes, recipes } };
        const own = recipes.filter(r => r.target === 'product' && r.product_id === productId);
        const config = productId ? rows.find(s => String(s.product_id) === productId) : undefined;
        if (config?.mode === 'unit') {
            return withStockItem({ ...form, mode: 'unit', block: !!config.block_when_empty }, String(config.stock_item_id ?? own[0]?.inventory_item_id ?? ''));
        }
        return {
            ...form,
            mode: config ? 'recipe' : 'none',
            block: config ? !!config.block_when_empty : form.block,
            percent: toText(Number(config?.recipe_percent) || 100),
            lines: own.length ? own.map(r => toRecipeLine(r.inventory_item_id, r.amount, items.find(i => i.id === r.inventory_item_id)?.unit || 'UN')) : form.lines,
        };
    } catch (e: any) {
        return { ...base, status: 'error', error: e?.message || 'Não foi possível carregar o estoque.' };
    }
};

/** Monta os parâmetros de gravação; lança erro amigável se algo estiver inválido. */
export const buildStockArgs = (form: ProductStockForm, withLines = false) => {
    const number = (text: string, label: string) => {
        if (!text.trim()) return null;
        const n = parseDecimal(text);
        if (n === null || n < 0) throw new Error(`Valor inválido em "${label}".`);
        return n;
    };
    if (form.mode === 'unit') {
        const qty = number(form.qty, 'Quantidade em estoque');
        if (!form.itemId && qty === null) throw new Error('Informe a quantidade em estoque.');
        return {
            p_mode: 'unit', p_block: form.block, p_item_id: form.itemId || null,
            p_qty: form.itemId && !form.qtyChanged ? null : qty,
            p_min: number(form.min, 'Avisar quando chegar em'), p_cost: number(form.cost, 'Custo por unidade'),
        };
    }
    if (form.mode === 'recipe') {
        const percent = number(form.percent, 'Quanto da ficha este produto gasta');
        if (!percent) throw new Error('A porcentagem da ficha precisa ser maior que zero.');
        return { p_mode: 'recipe', p_block: form.block, p_percent: percent, ...(withLines ? { p_lines: linesToPayload(form.lines, form.items) } : {}) };
    }
    return { p_mode: 'none' };
};

export const saveStockForm = (companyId: string, productId: string, productName: string, form: ProductStockForm, withLines = false) =>
    call<string | null>('stock_set_product', { p_company: companyId, p_product_id: productId, p_item_name: productName, ...buildStockArgs(form, withLines) });
