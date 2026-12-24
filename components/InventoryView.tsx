import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Plus, Search, Edit, Trash2, AlertTriangle, ShoppingCart, Package, X, Save, Printer, BookOpen, ListChecks, Clock, ArrowDownCircle, ArrowUpCircle, ClipboardCheck, History, Loader2 } from 'lucide-react';
import { supabase } from '../services/supabaseClient';
import { Product } from '../types';
import ProductStockSection, { RecipeLinesEditor } from './ProductStockSection';
import {
    InventoryItem, MoveType, ProductStockForm, RecipeLine, StockMode, StockMovement, StockRecipe, blankStockForm, buildStockArgs, emptyLine,
    fetchInventoryItems, fetchMovements, fetchRecipes, fetchStockErrorCount, formatQty, linesToPayload, loadStockForm, moveStock,
    normalizeName, parseDecimal, recipeCost, changeItemUnit, unitChange, retryStockErrors, saveOptionRecipe, saveStockForm, optionNames, optionSource as findSource, ownRecipe, toRecipeLine,
} from '../services/stockService';

/**
 * ESTOQUE: itens, fichas técnicas, movimentações e lista de compras.
 * Esta tela só mostra e cadastra. A baixa das vendas é feita no banco, com a tela aberta ou não.
 */

interface SavedList {
    id: string;
    companyId: string;
    itens: { id: string, name: string, unit: string, amount: string }[];
    data: string;
}

interface InventoryViewProps {
    companyId: string;
    products: Product[];
}

type Tab = 'itens' | 'fichas' | 'movimentos' | 'checklist';

const MOVE_INFO: Record<MoveType, { title: string; label: string; button: string }> = {
    entrada: { title: 'Registrar entrada', label: 'Quantidade que chegou', button: 'Registrar entrada' },
    perda: { title: 'Registrar perda', label: 'Quantidade perdida', button: 'Registrar perda' },
    ajuste: { title: 'Fazer contagem', label: 'Quantidade contada agora', button: 'Salvar contagem' },
};

const TYPE_LABEL: Record<StockMovement['type'], { text: string; cls: string }> = {
    entrada: { text: 'Entrada', cls: 'bg-green-50 text-green-700' },
    venda: { text: 'Venda', cls: 'bg-blue-50 text-blue-700' },
    estorno: { text: 'Devolução', cls: 'bg-purple-50 text-purple-700' },
    perda: { text: 'Perda', cls: 'bg-red-50 text-red-700' },
    ajuste: { text: 'Contagem', cls: 'bg-amber-50 text-amber-800' },
};

const MODE_LABEL: Record<StockMode, { text: string; cls: string }> = {
    none: { text: 'Sem controle', cls: 'bg-amber-50 text-amber-800' },
    unit: { text: 'Por quantidade', cls: 'bg-green-50 text-green-700' },
    recipe: { text: 'Ficha técnica', cls: 'bg-blue-50 text-blue-700' },
};

const FIELD = 'w-full px-4 py-3 rounded-xl border border-gray-200 focus:ring-2 focus:ring-red-500 outline-none';
const LABEL = 'block text-sm font-bold text-gray-700 mb-1';
const PRIMARY = 'bg-red-600 text-white px-6 py-3 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-red-700 transition-colors disabled:opacity-50';
const BLANK_ITEM = { name: '', category: 'Ingredientes', unit: 'KG', stock: '', min: '', cost: '', keepNumbers: false, unitAnswer: '' };

const Modal: React.FC<{ title: string; onClose: () => void; onSave: () => void; saveLabel: string; busy: boolean; children: React.ReactNode }> = ({ title, onClose, onSave, saveLabel, busy, children }) => (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-3xl w-full max-w-lg overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
            <div className="p-6 border-b flex justify-between items-center gap-3 bg-gray-50 shrink-0">
                <h2 className="text-xl font-black text-gray-900 min-w-0 break-words">{title}</h2>
                <button onClick={onClose} aria-label="Fechar" className="p-2 hover:bg-gray-200 rounded-full shrink-0"><X className="w-6 h-6" /></button>
            </div>
            <div className="p-6 space-y-4 overflow-y-auto">{children}</div>
            <div className="p-6 bg-gray-50 flex gap-3 shrink-0">
                <button onClick={onClose} className="flex-1 py-3 font-bold text-gray-500 hover:bg-gray-200 rounded-xl">Cancelar</button>
                <button onClick={onSave} disabled={busy} className={`flex-1 ${PRIMARY}`}>{busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Save className="w-5 h-5" />} {saveLabel}</button>
            </div>
        </div>
    </div>
);

const InventoryView: React.FC<InventoryViewProps> = ({ companyId, products }) => {
    const [activeTab, setActiveTab] = useState<Tab>('itens');
    const [searchTerm, setSearchTerm] = useState('');
    const [busy, setBusy] = useState(false);
    const [loadError, setLoadError] = useState('');

    const [items, setItems] = useState<InventoryItem[]>([]);
    const [recipes, setRecipes] = useState<StockRecipe[]>([]);
    const [modes, setModes] = useState<Record<string, StockMode>>({});
    const [unitItems, setUnitItems] = useState<Record<string, string>>({});
    const [errorCount, setErrorCount] = useState(0);
    const [movements, setMovements] = useState<StockMovement[]>([]);
    const [movementItem, setMovementItem] = useState('');
    const [onlyUncontrolled, setOnlyUncontrolled] = useState(false);

    const [itemForm, setItemForm] = useState<(typeof BLANK_ITEM & { id?: string }) | null>(null);
    const [move, setMove] = useState<{ item: InventoryItem; type: MoveType; qty: string; cost: string; note: string } | null>(null);
    const [productForm, setProductForm] = useState<{ product: Product; form: ProductStockForm } | null>(null);
    const [optionForm, setOptionForm] = useState<{ name: string; key: string; products: Product[]; scope: string; lines: RecipeLine[]; isNew?: boolean } | null>(null);

    // Checklist e histórico de listas
    const [checklistState, setChecklistState] = useState<Record<string, { selected: boolean, amount: string }>>({});
    const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
    const [historyLists, setHistoryLists] = useState<SavedList[]>([]);
    const [selectedHistoryList, setSelectedHistoryList] = useState<SavedList | null>(null);

    // ------------------------------------------------------------------ dados
    const load = useCallback(async () => {
        try {
            const [inv, rec, settings, errors] = await Promise.all([
                fetchInventoryItems(companyId),
                fetchRecipes(companyId),
                supabase.from('stock_product_settings').select('*').eq('company_id', companyId),
                fetchStockErrorCount(companyId),
            ]);
            if (settings.error) throw new Error(settings.error.message);
            setItems(inv);
            setRecipes(rec);
            setModes(Object.fromEntries((settings.data || []).map((s: any) => [String(s.product_id), s.mode as StockMode])));
            setUnitItems(Object.fromEntries((settings.data || []).filter((s: any) => s.stock_item_id).map((s: any) => [String(s.product_id), String(s.stock_item_id)])));
            setErrorCount(errors);
            setLoadError('');
        } catch (e: any) {
            console.error('Erro ao carregar estoque:', e);
            setLoadError(e?.message || 'erro desconhecido');
        }
    }, [companyId]);

    useEffect(() => {
        load();
        const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 10000);
        return () => clearInterval(timer);
    }, [load]);

    useEffect(() => {
        if (activeTab !== 'movimentos') return;
        let current = true;
        fetchMovements(companyId, movementItem || undefined)
            .then(rows => { if (current) setMovements(rows); })
            .catch(e => { if (current) setLoadError(e.message); });
        return () => { current = false; };
    }, [activeTab, companyId, movementItem, items]);

    /** Executa uma gravação, mostra o erro se houver e recarrega a tela. */
    const run = async (action: () => Promise<unknown>, done?: () => void) => {
        setBusy(true);
        try {
            await action();
            done?.();
            await load();
        } catch (e: any) {
            alert(e?.message || 'Não foi possível salvar. Tente novamente.');
        } finally {
            setBusy(false);
        }
    };

    const search = normalizeName(searchTerm);
    const visibleItems = items.filter(i => normalizeName(`${i.name} ${i.category}`).includes(search));
    const shoppingList = useMemo(() => items.filter(i => i.currentStock <= i.minStock), [items]);
    const stockValue = useMemo(() => items.reduce((sum, i) => sum + Math.max(0, i.currentStock) * i.costPrice, 0), [items]);

    const optionSource = (name: string, ownerId?: string) => findSource(name, ownerId, products, { modes, recipes });

    /** Quantos sabores/bebidas do produto o sistema sabe descontar. */
    const optionStats = (p: Product) => {
        const names = optionNames(p);
        return { total: names.length, controlled: names.filter(n => optionSource(n, p.id).kind !== 'none').length };
    };

    const visibleProducts = products.filter(p => {
        if (!normalizeName(p.name).includes(search)) return false;
        if (!onlyUncontrolled) return true;
        if (modes[p.id] !== 'recipe') return !modes[p.id];
        const { total, controlled } = optionStats(p);
        return controlled < total || (total === 0 && ownRecipe(p, recipes).length === 0);
    });

    // Opções do cardápio agrupadas por nome + fichas de opções que não existem mais no cardápio
    const optionRows = useMemo(() => {
        const map = new Map<string, { name: string; key: string; products: Product[] }>();
        products.forEach(p => (Array.isArray(p.groups) ? p.groups : []).forEach(g => (g.options || []).forEach(o => {
            const key = normalizeName(o.name);
            if (!key) return;
            const row = map.get(key) || { name: o.name, key, products: [] };
            if (!row.products.some(x => x.id === p.id)) row.products.push(p);
            map.set(key, row);
        })));
        recipes.forEach(r => {
            if (r.target === 'option' && r.option_key && !map.has(r.option_key)) map.set(r.option_key, { name: r.option_name || r.option_key, key: r.option_key, products: [] });
        });
        return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    }, [products, recipes]);
    const visibleOptions = optionRows.filter(o => o.name && normalizeName(o.name).includes(search)
        && (!onlyUncontrolled || optionSource(o.name, o.products.length === 1 ? o.products[0].id : undefined).kind === 'none'));

    const describe = (list: StockRecipe[]) => list.map(r => {
        const item = items.find(i => i.id === r.inventory_item_id);
        if (!item) return 'item removido';
        const line = toRecipeLine(item.id, r.amount, item.unit);
        return `${line.amount} ${line.unit} ${item.name}`;
    }).join(', ');

    // ------------------------------------------------------------------ itens
    const editedItem = itemForm?.id ? items.find(i => i.id === itemForm.id) : undefined;
    const soldByUnit = !!editedItem && Object.values(unitItems).includes(editedItem.id);
    const converting = !!editedItem && !!itemForm && itemForm.unit !== editedItem.unit && recipes.some(r => r.inventory_item_id === editedItem.id);
    const conversion = converting ? unitChange(editedItem!.unit, itemForm!.unit) : null;
    const unitAnswer = parseDecimal(itemForm?.unitAnswer);
    const unitFactor = !conversion ? null : itemForm!.keepNumbers ? 1 : conversion.factor ?? (unitAnswer && unitAnswer > 0 ? conversion.toFactor!(unitAnswer) : null);

    const openItem = (item?: InventoryItem) => setItemForm(item
        ? { ...BLANK_ITEM, id: item.id, name: item.name, category: item.category, unit: item.unit, stock: '', min: String(item.minStock).replace('.', ','), cost: String(item.costPrice).replace('.', ',') }
        : { ...BLANK_ITEM });

    const saveItem = () => {
        if (!itemForm) return;
        const name = itemForm.name.trim();
        if (!name) { alert('Informe o nome do item.'); return; }
        const values = { stock: parseDecimal(itemForm.stock || '0'), min: parseDecimal(itemForm.min || '0'), cost: parseDecimal(itemForm.cost || '0') };
        if (Object.values(values).some(v => v === null || v < 0)) { alert('Confira os números: use apenas valores positivos.'); return; }

        const fields = { name, category: itemForm.category, unit: itemForm.unit, min_stock: values.min, cost_price: values.cost };
        // Troca de unidade em item já usado: o banco converte saldo, mínimo, custo, fichas e histórico juntos
        if (converting && editedItem) {
            if (!unitFactor) { alert(`Responda: ${conversion!.question}`); return; }
            run(async () => {
                await changeItemUnit(companyId, editedItem.id, editedItem.unit, itemForm.unit, unitFactor);
                const { error } = await supabase.from('inventory_items').update({ name, category: itemForm.category }).eq('id', editedItem.id).eq('company_id', companyId);
                if (error) throw new Error(error.message);
            }, () => setItemForm(null));
            return;
        }
        run(async () => {
            if (itemForm.id) {
                const { error } = await supabase.from('inventory_items').update(fields).eq('id', itemForm.id).eq('company_id', companyId);
                if (error) throw new Error(error.message);
            } else {
                const id = self.crypto.randomUUID();
                const { error } = await supabase.from('inventory_items').insert([{ id, company_id: companyId, current_stock: 0, ...fields }]);
                if (error) throw new Error(error.message);
                if (values.stock) await moveStock(companyId, id, 'ajuste', values.stock, 'Estoque inicial');
            }
        }, () => setItemForm(null));
    };

    const deleteItem = (item: InventoryItem) => {
        const used = [
            ...recipes.filter(r => r.inventory_item_id === item.id).map(r => r.target === 'product' ? products.find(p => p.id === r.product_id)?.name : r.option_name),
            ...products.filter(p => unitItems[p.id] === item.id).map(p => p.name),
        ].filter(Boolean);
        if (used.length > 0) { alert(`"${item.name}" é usado em: ${used.join(', ')}. Retire o item desses cadastros antes de excluir.`); return; }
        if (!window.confirm(`Excluir "${item.name}" do estoque? O saldo atual será perdido.`)) return;
        run(async () => {
            const { error } = await supabase.from('inventory_items').delete().eq('id', item.id).eq('company_id', companyId);
            if (error) throw new Error(error.message);
        });
    };

    const openMove = (item: InventoryItem, type: MoveType) => setMove({ item, type, qty: '', cost: '', note: '' });

    const saveMove = () => {
        if (!move) return;
        const qty = parseDecimal(move.qty);
        const cost = move.type === 'entrada' ? parseDecimal(move.cost) : null;
        if (qty === null || qty < 0 || (qty === 0 && move.type !== 'ajuste')) { alert('Informe uma quantidade válida.'); return; }
        if (move.type === 'entrada' && move.cost.trim() && (cost === null || cost < 0)) { alert('Informe um custo válido.'); return; }
        run(() => moveStock(companyId, move.item.id, move.type, qty, move.note, cost), () => setMove(null));
    };

    // ------------------------------------------------------------------ fichas
    const openProduct = async (product: Product) => {
        setProductForm({ product, form: blankStockForm('loading') });
        const form = await loadStockForm(companyId, product.id);
        setProductForm(prev => prev && prev.product.id === product.id ? { product, form } : prev);
    };

    const saveProduct = () => {
        if (!productForm) return;
        if (productForm.form.status !== 'ready') { alert('O estoque deste produto ainda não carregou.'); return; }
        try { buildStockArgs(productForm.form, true); } catch (e: any) { alert(e.message); return; }
        run(() => saveStockForm(companyId, productForm.product.id, productForm.product.name, productForm.form, true), () => setProductForm(null));
    };

    const optionLines = (key: string, scope: string): RecipeLine[] => {
        const list = recipes.filter(r => r.target === 'option' && r.option_key === key && (r.product_id || '') === scope);
        return list.length ? list.map(r => toRecipeLine(r.inventory_item_id, r.amount, items.find(i => i.id === r.inventory_item_id)?.unit || 'UN')) : [emptyLine()];
    };

    const saveOption = () => {
        if (!optionForm) return;
        const name = optionForm.name.trim();
        if (!name) { alert('Informe o nome do sabor ou opção.'); return; }
        if (optionForm.isNew) {
            const source = optionSource(name);
            if (source.kind === 'unit') { alert(`"${name}" já é controlado por quantidade no produto "${source.product!.name}". Não precisa de ficha.`); return; }
            if (recipes.some(r => r.target === 'option' && r.option_key === normalizeName(name))) { alert(`Já existe uma ficha para "${name}". Use o botão Editar na lista.`); return; }
        }
        let lines: { item: string; amount: number }[];
        try { lines = linesToPayload(optionForm.lines, items); } catch (e: any) { alert(e.message); return; }
        if (optionForm.isNew && lines.length === 0) { alert('Adicione pelo menos um insumo.'); return; }
        run(() => saveOptionRecipe(companyId, name, optionForm.scope || null, lines), () => setOptionForm(null));
    };

    const deleteOrphan = (row: { name: string; key: string }) => {
        if (!window.confirm(`Excluir a ficha de "${row.name}"?`)) return;
        const scopes = Array.from(new Set(recipes.filter(r => r.target === 'option' && r.option_key === row.key).map(r => r.product_id)));
        run(async () => { for (const scope of scopes) await saveOptionRecipe(companyId, row.name, scope, []); });
    };

    // ------------------------------------------------------------------ checklist
    const toggleChecklistItem = (id: string) => {
        setChecklistState(prev => ({ ...prev, [id]: { selected: !prev[id]?.selected, amount: prev[id]?.amount || '' } }));
    };

    const updateChecklistAmount = (id: string, amount: string) => {
        setChecklistState(prev => ({ ...prev, [id]: { ...prev[id], selected: true, amount } }));
    };

    const handleSaveChecklist = async () => {
        const itemsToSave = items
            .filter(item => checklistState[item.id]?.selected)
            .map(item => ({
                id: item.id,
                name: item.name,
                unit: item.unit,
                amount: checklistState[item.id].amount || ''
            }));

        if (itemsToSave.length === 0) {
            alert('Selecione pelo menos um item para salvar.');
            return;
        }

        const payload = {
            id: self.crypto.randomUUID(),
            companyId: companyId,
            itens: itemsToSave,
            data: new Date().toISOString()
        };

        try {
            const { error } = await supabase.from('shopping_lists').insert([payload]);
            if (error) throw error;
            alert('Lista salva com sucesso!');
            setChecklistState({}); // Limpa o checklist após salvar
        } catch (err: any) {
            alert(`Erro ao salvar lista: ${err.message}`);
        }
    };

    const openHistoryModal = async () => {
        setIsHistoryModalOpen(true);
        try {
            const { data, error } = await supabase
                .from('shopping_lists')
                .select('*')
                .eq('companyId', companyId)
                .order('data', { ascending: false });
            if (error) throw error;
            setHistoryLists(data || []);
        } catch (err: any) {
            alert(`Erro ao carregar histórico: ${err.message}`);
        }
    };

    const handlePrintChecklist = (customItems?: any[], customDate?: string) => {
        const isHistory = !!customItems;
        const itemsToPrint = isHistory ? customItems : items.filter(item => checklistState[item.id]?.selected).map(item => ({
            name: item.name, unit: item.unit, amount: checklistState[item.id].amount
        }));

        if (!itemsToPrint || itemsToPrint.length === 0) {
            alert('A lista está vazia.');
            return;
        }

        const printWindow = window.open('', '', 'width=400,height=600');
        if (!printWindow) return;

        let dataString = new Date().toLocaleDateString('pt-BR') + ' às ' + new Date().toLocaleTimeString('pt-BR');
        if (customDate) {
            const d = new Date(customDate);
            dataString = d.toLocaleDateString('pt-BR') + ' às ' + d.toLocaleTimeString('pt-BR');
        }

        const htmlContent = `
            <html>
            <head>
                <title>Checklist de Compras</title>
                <style>
                    body { font-family: 'Courier New', Courier, monospace; font-size: 14px; max-width: 300px; margin: 0 auto; padding: 10px; color: #000; }
                    h2 { text-align: center; font-size: 16px; margin-bottom: 5px; border-bottom: 1px dashed #000; padding-bottom: 10px; }
                    .date { text-align: center; font-size: 12px; margin-bottom: 15px; }
                    table { width: 100%; border-collapse: collapse; margin-top: 10px; }
                    th { border-bottom: 1px dashed #000; text-align: left; padding-bottom: 5px; font-size: 12px; }
                    td { padding: 5px 0; font-size: 14px; vertical-align: top; }
                    .name-col { width: 65%; word-wrap: break-word; font-weight: bold; }
                    .qty-col { width: 35%; text-align: right; }
                    .footer { text-align: center; margin-top: 20px; font-size: 12px; border-top: 1px dashed #000; padding-top: 10px; }
                    @media print { body { width: 100%; max-width: 100%; margin: 0; padding: 0; } @page { margin: 0; } }
                </style>
            </head>
            <body>
                <h2>LISTA DE COMPRAS${isHistory ? '<br><small>(Histórico)</small>' : ''}</h2>
                <div class="date">${dataString}</div>
                <table>
                    <thead>
                        <tr><th>Insumo</th><th style="text-align: right;">Qtd.</th></tr>
                    </thead>
                    <tbody>
                        ${itemsToPrint.map((item: any) => `
                            <tr>
                                <td class="name-col">[ ] ${item.name}</td>
                                <td class="qty-col">${item.amount ? item.amount : '_____'} ${item.unit}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
                <div class="footer">--- Fim da Lista ---</div>
                <script>window.onload = () => { window.print(); window.close(); };</script>
            </body>
            </html>
        `;
        printWindow.document.write(htmlContent);
        printWindow.document.close();
    };

    const handlePrintList = () => {
        const printWindow = window.open('', '', 'width=800,height=600');
        if (!printWindow) return;
        const htmlContent = `<html><head><title>Lista de Compras (Alerta)</title><style>body { font-family: Arial, sans-serif; padding: 20px; color: #333; }h1 { color: #dc2626; border-bottom: 2px solid #dc2626; padding-bottom: 10px; }table { width: 100%; border-collapse: collapse; margin-top: 20px; }th, td { border: 1px solid #ddd; padding: 12px; text-align: left; }th { background-color: #f8f9fa; font-weight: bold; }.urgent { color: #dc2626; font-weight: bold; }</style></head><body><h1>Lista de Compras</h1><p>Gerado em: ${new Date().toLocaleDateString('pt-BR')} às ${new Date().toLocaleTimeString('pt-BR')}</p><table><thead><tr><th>Insumo</th><th>Estoque Atual</th><th>Mínimo Exigido</th><th>Comprar Aprox.</th></tr></thead><tbody>${shoppingList.map(item => {const toBuy = Math.max(0, item.minStock - item.currentStock);return `<tr><td><strong>${item.name}</strong></td><td>${item.currentStock} ${item.unit}</td><td>${item.minStock} ${item.unit}</td><td class="urgent">${toBuy} ${item.unit}</td></tr>`;}).join('')}</tbody></table><script>window.onload = () => { window.print(); window.close(); };</script></body></html>`;
        printWindow.document.write(htmlContent);
        printWindow.document.close();
    };

    // ------------------------------------------------------------------ tela
    const tabs: { id: Tab; label: string; Icon: any }[] = [
        { id: 'itens', label: 'Estoque', Icon: Package },
        { id: 'fichas', label: 'Fichas técnicas', Icon: BookOpen },
        { id: 'movimentos', label: 'Movimentações', Icon: History },
        { id: 'checklist', label: 'Lista de compras', Icon: ListChecks },
    ];

    const searchBox = (placeholder: string) => (
        <div className="relative flex-1">
            <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input type="text" placeholder={placeholder} value={searchTerm} onChange={e => setSearchTerm(e.target.value)} className="w-full pl-10 pr-4 py-3 bg-gray-50 rounded-xl border-none outline-none focus:ring-2 focus:ring-red-500" />
        </div>
    );

    return (
        <div className="p-2 sm:p-6 max-w-7xl mx-auto">
            <div className="flex flex-col mb-8 gap-4">
                <div>
                    <h1 className="text-3xl font-black text-gray-900 flex items-center gap-3"><Package className="w-8 h-8 text-red-600" /> Controle de Estoque</h1>
                    <p className="text-gray-500 font-medium">Cada venda dá baixa sozinha, em qualquer canal</p>
                </div>
                <div className="flex bg-gray-100 p-1 rounded-xl w-full md:w-fit overflow-x-auto whitespace-nowrap hide-scrollbar">
                    {tabs.map(({ id, label, Icon }) => (
                        <button key={id} onClick={() => { setActiveTab(id); setSearchTerm(''); }} className={`px-4 py-2.5 rounded-lg font-bold transition-all flex items-center gap-2 ${activeTab === id ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}><Icon className="w-5 h-5" /> {label}</button>
                    ))}
                </div>
            </div>

            {loadError && (
                <div className="mb-6 bg-red-50 border border-red-200 text-red-800 rounded-xl p-4 text-sm flex items-start gap-3">
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                    <p><strong>Não foi possível carregar o estoque.</strong> Confirme se o SQL de estoque foi executado no Supabase. Detalhe: {loadError}</p>
                </div>
            )}
            {errorCount > 0 && (
                <div className="mb-6 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-4 text-sm flex flex-wrap items-center gap-3">
                    <AlertTriangle className="w-5 h-5 shrink-0" />
                    <p className="flex-1">{errorCount === 1 ? '1 pedido ficou' : `${errorCount} pedidos ficaram`} sem baixa no estoque por causa de um erro.</p>
                    <button disabled={busy} onClick={() => run(() => retryStockErrors(companyId))} className="px-4 py-2 bg-white border border-amber-300 rounded-lg font-bold disabled:opacity-50">Refazer baixa</button>
                </div>
            )}

            {/* ABA ESTOQUE */}
            {activeTab === 'itens' && (
                <>
                    {shoppingList.length > 0 && (
                        <div className="mb-6 bg-white border border-red-200 rounded-2xl overflow-hidden">
                            <div className="bg-red-50 px-6 py-4 flex flex-wrap items-center justify-between gap-3">
                                <h2 className="text-red-800 font-black flex items-center gap-2"><ShoppingCart className="w-5 h-5" /> Precisa comprar ({shoppingList.length})</h2>
                                <button onClick={handlePrintList} className="bg-white border border-red-200 text-red-700 px-4 py-2 rounded-lg font-bold flex items-center gap-2 hover:bg-red-100"><Printer className="w-4 h-4" /> Imprimir</button>
                            </div>
                            <div className="px-6 py-4 flex flex-wrap gap-2">
                                {shoppingList.map(i => (
                                    <button key={i.id} onClick={() => openMove(i, 'entrada')} className="text-sm border border-gray-200 rounded-lg px-3 py-2 hover:border-red-300 text-left">
                                        <strong className="text-gray-900">{i.name}</strong> <span className="text-red-600 font-bold">{formatQty(i.currentStock)} {i.unit}</span> <span className="text-gray-500">(mín. {formatQty(i.minStock)})</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}

                    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
                        <div className="p-4 flex flex-col md:flex-row md:items-center gap-4">
                            {searchBox('Buscar no estoque...')}
                            <p className="text-sm text-gray-500 whitespace-nowrap">Valor em estoque: <strong className="text-gray-900">R$ {stockValue.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></p>
                            <button onClick={() => openItem()} className={PRIMARY}><Plus className="w-5 h-5" /> Novo item</button>
                        </div>
                        <div className="overflow-x-auto">
                            <table className="w-full text-left">
                                <thead className="bg-gray-50 text-gray-500 text-xs uppercase font-bold">
                                    <tr><th className="px-6 py-4">Item</th><th className="px-6 py-4">Categoria</th><th className="px-6 py-4 text-right">Saldo</th><th className="px-6 py-4 text-right">Mínimo</th><th className="px-6 py-4 text-right">Ações</th></tr>
                                </thead>
                                <tbody className="divide-y divide-gray-50">
                                    {visibleItems.map(item => (
                                        <tr key={item.id} className="hover:bg-gray-50/50">
                                            <td className="px-6 py-4"><div className="font-bold text-gray-900">{item.name}</div><div className="text-xs text-gray-500">R$ {item.costPrice.toFixed(2)} / {item.unit}</div></td>
                                            <td className="px-6 py-4 text-sm text-gray-600">{item.category}</td>
                                            <td className={`px-6 py-4 text-right font-black whitespace-nowrap tabular-nums ${item.currentStock <= item.minStock ? 'text-red-600' : 'text-gray-900'}`}>{formatQty(item.currentStock)} {item.unit}</td>
                                            <td className="px-6 py-4 text-right text-gray-500 whitespace-nowrap tabular-nums">{formatQty(item.minStock)} {item.unit}</td>
                                            <td className="px-6 py-4">
                                                <div className="flex justify-end gap-1">
                                                    <button onClick={() => openMove(item, 'entrada')} className="px-3 py-2 text-sm font-bold text-green-700 hover:bg-green-50 rounded-lg flex items-center gap-1"><ArrowDownCircle className="w-4 h-4" /> Entrada</button>
                                                    <button onClick={() => openMove(item, 'perda')} className="px-3 py-2 text-sm font-bold text-red-700 hover:bg-red-50 rounded-lg flex items-center gap-1"><ArrowUpCircle className="w-4 h-4" /> Perda</button>
                                                    <button onClick={() => openMove(item, 'ajuste')} className="px-3 py-2 text-sm font-bold text-gray-700 hover:bg-gray-100 rounded-lg flex items-center gap-1"><ClipboardCheck className="w-4 h-4" /> Contagem</button>
                                                    <button onClick={() => openItem(item)} title="Editar" aria-label={`Editar ${item.name}`} className="p-2 text-gray-500 hover:bg-gray-100 rounded-lg"><Edit className="w-4 h-4" /></button>
                                                    <button onClick={() => deleteItem(item)} title="Excluir" aria-label={`Excluir ${item.name}`} className="p-2 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded-lg"><Trash2 className="w-4 h-4" /></button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                            {visibleItems.length === 0 && <p className="text-center text-gray-500 py-10">{items.length ? 'Nenhum item encontrado.' : 'Nenhum item cadastrado. Comece pelos insumos que você compra.'}</p>}
                        </div>
                    </div>
                </>
            )}

            {/* ABA FICHAS TÉCNICAS */}
            {activeTab === 'fichas' && (
                <div className="space-y-6">
                    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-4 flex flex-col md:flex-row md:items-center gap-4">
                        {searchBox('Buscar produto ou opção...')}
                        <label className="flex items-center gap-2 text-sm font-bold text-gray-700 cursor-pointer whitespace-nowrap">
                            <input type="checkbox" checked={onlyUncontrolled} onChange={e => setOnlyUncontrolled(e.target.checked)} className="w-5 h-5 accent-red-600" /> Só os sem controle
                        </label>
                        <button onClick={() => setOptionForm({ name: '', key: '', products: [], scope: '', lines: [emptyLine()], isNew: true })} className={`${PRIMARY} whitespace-nowrap`}><Plus className="w-5 h-5" /> Nova ficha técnica</button>
                    </div>

                    <section className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
                        <h2 className="px-6 py-4 font-black text-gray-900 border-b border-gray-100">Produtos do cardápio</h2>
                        <div className="divide-y divide-gray-50">
                            {visibleProducts.map(p => {
                                const mode = modes[p.id] || 'none';
                                const list = mode === 'recipe' ? ownRecipe(p, recipes) : [];
                                const unitItem = mode === 'unit' ? items.find(i => i.id === (unitItems[p.id] || recipes.find(r => r.target === 'product' && r.product_id === p.id)?.inventory_item_id)) : undefined;
                                const stats = mode === 'recipe' ? optionStats(p) : { total: 0, controlled: 0 };
                                const cost = unitItem ? unitItem.costPrice : stats.total === 0 ? recipeCost(list, items) : 0;
                                return (
                                    <div key={p.id} className="px-6 py-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                                        <div className="flex-1 min-w-[12rem]">
                                            <p className="font-bold text-gray-900">{p.name}</p>
                                            {list.length > 0 && <p className="text-sm text-gray-500">{describe(list)}</p>}
                                            {mode === 'unit' && <p className="text-sm text-gray-500">Sai 1 {unitItem?.name || 'item removido'} por venda</p>}
                                            {stats.total > 0 && <p className="text-sm text-gray-500">Desconta os sabores e opções escolhidos{stats.controlled < stats.total && <span className="text-amber-800">. Ainda sem controle: {stats.total - stats.controlled} de {stats.total}</span>}</p>}
                                            {mode === 'recipe' && stats.total === 0 && list.length === 0 && <p className="text-sm text-amber-800">Nenhuma ficha com este nome. Clique em Editar para cadastrar os insumos.</p>}
                                        </div>
                                        {cost > 0 && <span className="text-sm text-gray-600 whitespace-nowrap">Custo R$ {cost.toFixed(2)}{p.price > 0 && ` (${Math.round(cost / p.price * 100)}% do preço)`}</span>}
                                        <span className={`px-3 py-1 rounded-full text-xs font-bold ${MODE_LABEL[mode].cls}`}>{MODE_LABEL[mode].text}</span>
                                        <button onClick={() => openProduct(p)} className="px-3 py-2 text-sm font-bold text-blue-700 hover:bg-blue-50 rounded-lg">{mode === 'none' ? 'Configurar' : 'Editar'}</button>
                                    </div>
                                );
                            })}
                            {visibleProducts.length === 0 && <p className="text-center text-gray-500 py-8">Nenhum produto encontrado.</p>}
                        </div>
                    </section>

                    <section className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
                        <div className="px-6 py-4 border-b border-gray-100">
                            <h2 className="font-black text-gray-900">Sabores, adicionais e opções</h2>
                            <p className="text-sm text-gray-500">Saem do estoque junto com o produto. Sabor meio a meio desconta metade da ficha.</p>
                        </div>
                        <div className="divide-y divide-gray-50">
                            {visibleOptions.map(o => {
                                const general = recipes.filter(r => r.target === 'option' && r.option_key === o.key && !r.product_id);
                                const specific = new Set(recipes.filter(r => r.target === 'option' && r.option_key === o.key && r.product_id).map(r => r.product_id)).size;
                                const orphan = o.products.length === 0;
                                const source = optionSource(o.name, o.products.length === 1 ? o.products[0].id : undefined);
                                const has = source.kind === 'recipe';
                                const label = MODE_LABEL[source.kind === 'unit' ? 'unit' : source.kind === 'none' ? 'none' : 'recipe'];
                                return (
                                    <div key={o.key} className="px-6 py-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                                        <div className="flex-1 min-w-[12rem]">
                                            <p className="font-bold text-gray-900">{o.name}</p>
                                            {source.kind === 'unit' && <p className="text-sm text-gray-500">Usa o mesmo saldo do produto {source.product!.name}</p>}
                                            {source.kind === 'product' && <p className="text-sm text-gray-500">Usa a ficha do produto {source.product!.name}</p>}
                                            {has && general.length > 0 && <p className="text-sm text-gray-500">{describe(general)}</p>}
                                            {has && specific > 0 && <p className="text-sm text-gray-500">Ficha própria em {specific} {specific === 1 ? 'produto' : 'produtos'}</p>}
                                            {orphan && <p className="text-sm text-amber-800">Ainda não está no cardápio. Adicione uma opção com este mesmo nome no produto.</p>}
                                        </div>
                                        <span className={`px-3 py-1 rounded-full text-xs font-bold ${label.cls}`}>{label.text}</span>
                                        {orphan && <button onClick={() => deleteOrphan(o)} className="px-3 py-2 text-sm font-bold text-red-700 hover:bg-red-50 rounded-lg">Excluir</button>}
                                        <button
                                            onClick={() => {
                                                if (source.kind === 'unit') { openProduct(source.product!); return; }
                                                const scope = general.length === 0 && specific > 0 ? recipes.find(r => r.option_key === o.key && r.product_id)!.product_id! : '';
                                                setOptionForm({ ...o, scope, lines: optionLines(o.key, scope) });
                                            }}
                                            className="px-3 py-2 text-sm font-bold text-blue-700 hover:bg-blue-50 rounded-lg"
                                        >{source.kind === 'none' ? 'Configurar' : 'Editar'}</button>
                                    </div>
                                );
                            })}
                            {visibleOptions.length === 0 && <p className="text-center text-gray-500 py-8">Nenhuma opção encontrada.</p>}
                        </div>
                    </section>
                </div>
            )}

            {/* ABA MOVIMENTAÇÕES */}
            {activeTab === 'movimentos' && (
                <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
                    <div className="p-4 flex flex-col sm:flex-row sm:items-center gap-3">
                        <select aria-label="Filtrar por item" value={movementItem} onChange={e => setMovementItem(e.target.value)} className={`${FIELD} sm:max-w-sm`}>
                            <option value="">Todos os itens</option>
                            {items.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}
                        </select>
                        <p className="text-sm text-gray-500">Últimas 200 movimentações</p>
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-sm">
                            <thead className="bg-gray-50 text-gray-500 text-xs uppercase font-bold">
                                <tr><th className="px-6 py-4">Data</th><th className="px-6 py-4">Item</th><th className="px-6 py-4">Tipo</th><th className="px-6 py-4 text-right">Quantidade</th><th className="px-6 py-4 text-right">Saldo</th><th className="px-6 py-4">Origem</th></tr>
                            </thead>
                            <tbody className="divide-y divide-gray-50">
                                {movements.map(m => (
                                    <tr key={m.id}>
                                        <td className="px-6 py-3 text-gray-500 whitespace-nowrap">{new Date(m.created_at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}</td>
                                        <td className="px-6 py-3 font-bold text-gray-900">{m.item_name}</td>
                                        <td className="px-6 py-3"><span className={`px-3 py-1 rounded-full text-xs font-bold ${TYPE_LABEL[m.type].cls}`}>{TYPE_LABEL[m.type].text}</span></td>
                                        <td className={`px-6 py-3 text-right font-bold whitespace-nowrap tabular-nums ${m.quantity < 0 ? 'text-red-600' : 'text-green-700'}`}>{m.quantity > 0 ? '+' : ''}{formatQty(m.quantity)} {m.unit}</td>
                                        <td className="px-6 py-3 text-right whitespace-nowrap tabular-nums">{formatQty(m.balance_after)} {m.unit}</td>
                                        <td className="px-6 py-3 text-gray-500">{m.order_id ? (m.order_id.startsWith('ord-salon-') ? 'Mesa' : `Pedido #${m.order_id.slice(-4)}`) : m.note || 'Manual'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        {movements.length === 0 && <p className="text-center text-gray-500 py-10">Nenhuma movimentação ainda.</p>}
                    </div>
                </div>
            )}

            {/* ABA CHECKLIST MANUAL */}
            {activeTab === 'checklist' && (
                <div className="space-y-6">
                    <div className="flex flex-col md:flex-row justify-between gap-4 bg-white p-4 rounded-2xl shadow-sm border border-gray-100">
                        <div className="relative flex-1">
                            <Search className="w-5 h-5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                            <input type="text" placeholder="Buscar insumos para adicionar na lista..." className="w-full pl-10 pr-4 py-3 bg-gray-50 rounded-xl border-none focus:ring-2 focus:ring-red-500" value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
                        </div>
                        <div className="flex gap-2 overflow-x-auto hide-scrollbar">
                            <button onClick={openHistoryModal} className="bg-white border-2 border-gray-200 text-gray-700 px-4 py-3 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-gray-50 transition-colors shadow-sm whitespace-nowrap">
                                <Clock className="w-5 h-5" /> Histórico
                            </button>
                            <button onClick={handleSaveChecklist} className="bg-blue-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-blue-700 transition-colors shadow-lg whitespace-nowrap">
                                <Save className="w-5 h-5" /> Salvar Lista
                            </button>
                            <button onClick={() => handlePrintChecklist()} className="bg-gray-900 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-black transition-colors shadow-lg whitespace-nowrap">
                                <Printer className="w-5 h-5" /> Imprimir
                            </button>
                        </div>
                    </div>

                    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden p-2">
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 p-2">
                            {visibleItems.map(item => {
                                const isSelected = checklistState[item.id]?.selected || false;
                                const amount = checklistState[item.id]?.amount || '';

                                return (
                                    <div key={item.id} className={`p-4 rounded-xl border-2 transition-all flex items-center justify-between gap-3 ${isSelected ? 'border-red-500 bg-red-50' : 'border-gray-100 bg-gray-50'}`}>
                                        <div className="flex items-center gap-3 flex-1 cursor-pointer" onClick={() => toggleChecklistItem(item.id)}>
                                            <input type="checkbox" checked={isSelected} readOnly className="w-5 h-5 text-red-600 rounded focus:ring-red-500 accent-red-600 pointer-events-none" />
                                            <div>
                                                <p className="font-bold text-gray-900 leading-tight">{item.name}</p>
                                                <p className="text-xs text-gray-500 mt-1">No estoque: {formatQty(item.currentStock)} {item.unit}</p>
                                            </div>
                                        </div>
                                        {isSelected && (
                                            <div className="w-24 shrink-0">
                                                <input type="text" placeholder={`Qtd. ${item.unit}`} value={amount} onChange={(e) => updateChecklistAmount(item.id, e.target.value)} className="w-full px-2 py-2 rounded-lg border border-red-200 bg-white text-center font-bold text-sm outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500" />
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL DE HISTÓRICO DE LISTAS */}
            {isHistoryModalOpen && (
                <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl w-full max-w-2xl overflow-hidden shadow-2xl flex flex-col max-h-[80vh]">
                        <div className="p-6 border-b flex justify-between items-center bg-gray-50">
                            <h2 className="text-xl font-black text-gray-900 flex items-center gap-2"><Clock className="w-6 h-6 text-blue-600"/> Histórico de Listas</h2>
                            <button onClick={() => setIsHistoryModalOpen(false)} className="p-2 hover:bg-gray-200 rounded-full"><X className="w-6 h-6"/></button>
                        </div>
                        
                        <div className="p-6 overflow-y-auto flex-1 space-y-4">
                            {historyLists.length === 0 ? (
                                <p className="text-center text-gray-500 py-10 font-medium">Você ainda não salvou nenhuma lista de compras.</p>
                            ) : (
                                historyLists.map(list => {
                                    const dateObj = new Date(list.data);
                                    const isExpanded = selectedHistoryList?.id === list.id;
                                    
                                    return (
                                        <div key={list.id} className="border-2 border-gray-100 rounded-2xl bg-white overflow-hidden transition-all">
                                            <div className="p-4 bg-gray-50 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                                                <div>
                                                    <p className="font-black text-gray-900 text-lg">{dateObj.toLocaleDateString('pt-BR')} <span className="text-gray-400 font-medium text-sm">às {dateObj.toLocaleTimeString('pt-BR')}</span></p>
                                                    <p className="text-sm text-blue-600 font-bold">{list.itens?.length || 0} itens salvos</p>
                                                </div>
                                                <div className="flex gap-2 w-full sm:w-auto">
                                                    <button onClick={() => setSelectedHistoryList(isExpanded ? null : list)} className="flex-1 sm:flex-none px-4 py-2 bg-white border-2 border-gray-200 rounded-xl text-sm font-bold hover:bg-gray-100">
                                                        {isExpanded ? 'Ocultar Itens' : 'Ver Itens'}
                                                    </button>
                                                    <button onClick={() => handlePrintChecklist(list.itens, list.data)} className="flex-1 sm:flex-none px-4 py-2 bg-gray-900 text-white rounded-xl text-sm font-bold flex justify-center items-center gap-2 hover:bg-black">
                                                        <Printer className="w-4 h-4"/> Imprimir
                                                    </button>
                                                </div>
                                            </div>
                                            
                                            {isExpanded && (
                                                <div className="p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-gray-100 bg-white">
                                                    {list.itens.map((item, idx) => (
                                                        <div key={idx} className="bg-gray-50 p-3 rounded-xl flex justify-between items-center border border-gray-100">
                                                            <span className="font-bold text-gray-800 text-sm">{item.name}</span>
                                                            <span className="font-black text-gray-900 bg-white px-2 py-1 rounded-lg border border-gray-200 text-sm">
                                                                {item.amount ? item.amount : '___'} {item.unit}
                                                            </span>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    )
                                })
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL DE ITEM */}
            {itemForm && (
                <Modal title={itemForm.id ? 'Editar item' : 'Novo item de estoque'} onClose={() => setItemForm(null)} onSave={saveItem} saveLabel="Salvar" busy={busy}>
                    <div><label className={LABEL}>Nome</label><input value={itemForm.name} onChange={e => setItemForm({ ...itemForm, name: e.target.value })} className={FIELD} placeholder="Ex: Carne moída, Coca-Cola lata" /></div>
                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className={LABEL}>Categoria</label>
                            <input list="stock-categories" value={itemForm.category} onChange={e => setItemForm({ ...itemForm, category: e.target.value })} className={FIELD} />
                            <datalist id="stock-categories">{Array.from(new Set(['Ingredientes', 'Bebidas', 'Embalagens', 'Revenda', 'Limpeza', ...items.map(i => i.category)])).filter(Boolean).map(c => <option key={c} value={c} />)}</datalist>
                        </div>
                        <div>
                            <label className={LABEL}>Unidade</label>
                            <select value={itemForm.unit} disabled={soldByUnit} onChange={e => setItemForm({ ...itemForm, unit: e.target.value, unitAnswer: '', keepNumbers: false })} className={`${FIELD} disabled:bg-gray-100`}>
                                {Array.from(new Map([['KG', 'Quilo (KG)'], ['LT', 'Litro (LT)'], ['UN', 'Unidade (UN)'], ['GR', 'Grama (GR)'], ...(['KG', 'LT', 'UN', 'GR'].includes(itemForm.unit) ? [] : [[itemForm.unit, itemForm.unit]])] as [string, string][])).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                            </select>
                        </div>
                    </div>
                    {soldByUnit && <p className="text-xs text-gray-500">A unidade não pode mudar porque um produto do cardápio vende este item por quantidade.</p>}
                    {converting && editedItem && conversion && (
                        <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 space-y-3 text-sm">
                            <p className="font-bold text-gray-900">Este item já está em fichas técnicas. O que fazer com os números?</p>
                            <label className="flex items-start gap-2 cursor-pointer"><input type="radio" name="unitMode" checked={!itemForm.keepNumbers} onChange={() => setItemForm({ ...itemForm, keepNumbers: false })} className="mt-1 accent-red-600" /><span><strong>Converter</strong> de {editedItem.unit} para {itemForm.unit}</span></label>
                            <label className="flex items-start gap-2 cursor-pointer"><input type="radio" name="unitMode" checked={itemForm.keepNumbers} onChange={() => setItemForm({ ...itemForm, keepNumbers: true })} className="mt-1 accent-red-600" /><span><strong>Manter os números</strong>, a unidade estava errada</span></label>
                            {!itemForm.keepNumbers && conversion.factor === null && (
                                <div>
                                    <label className={LABEL}>{conversion.question} ({conversion.answerUnit})</label>
                                    <input inputMode="decimal" value={itemForm.unitAnswer} onChange={e => setItemForm({ ...itemForm, unitAnswer: e.target.value })} className={`${FIELD} bg-white`} placeholder="Ex: 170" />
                                </div>
                            )}
                            {unitFactor && (
                                <ul className="space-y-1 text-gray-700">
                                    <li>Saldo: {formatQty(editedItem.currentStock)} {editedItem.unit} → <strong>{formatQty(editedItem.currentStock * unitFactor)} {itemForm.unit}</strong></li>
                                    <li>Mínimo: {formatQty(editedItem.minStock)} {editedItem.unit} → <strong>{formatQty(editedItem.minStock * unitFactor)} {itemForm.unit}</strong></li>
                                    <li>Custo: R$ {editedItem.costPrice.toFixed(2)} → <strong>R$ {(editedItem.costPrice / unitFactor).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} por {itemForm.unit}</strong></li>
                                    {recipes.filter(r => r.inventory_item_id === editedItem.id).slice(0, 5).map(r => {
                                        const before = toRecipeLine(editedItem.id, r.amount, editedItem.unit);
                                        const after = toRecipeLine(editedItem.id, r.amount * unitFactor, itemForm.unit);
                                        return <li key={r.id}>{r.option_name || products.find(p => p.id === r.product_id)?.name || 'Ficha'}: {before.amount} {before.unit} → <strong>{after.amount} {after.unit}</strong></li>;
                                    })}
                                    {recipes.filter(r => r.inventory_item_id === editedItem.id).length > 5 && <li className="text-gray-500">e mais {recipes.filter(r => r.inventory_item_id === editedItem.id).length - 5} fichas</li>}
                                </ul>
                            )}
                        </div>
                    )}
                    {!converting && <div className={`grid gap-4 ${itemForm.id ? 'grid-cols-2' : 'grid-cols-3'}`}>
                        {!itemForm.id && <div><label className={LABEL}>Saldo inicial</label><input inputMode="decimal" value={itemForm.stock} onChange={e => setItemForm({ ...itemForm, stock: e.target.value })} className={FIELD} placeholder="0" /></div>}
                        <div><label className={LABEL}>Mínimo</label><input inputMode="decimal" value={itemForm.min} onChange={e => setItemForm({ ...itemForm, min: e.target.value })} className={FIELD} placeholder="0" /></div>
                        <div><label className={LABEL}>Custo (R$)</label><input inputMode="decimal" value={itemForm.cost} onChange={e => setItemForm({ ...itemForm, cost: e.target.value })} className={FIELD} placeholder="0,00" /></div>
                    </div>}
                    {itemForm.id && !converting && <p className="text-sm text-gray-500">Para mudar o saldo, use Entrada, Perda ou Contagem na lista.</p>}
                </Modal>
            )}

            {/* MODAL DE MOVIMENTAÇÃO */}
            {move && (
                <Modal title={`${MOVE_INFO[move.type].title}: ${move.item.name}`} onClose={() => setMove(null)} onSave={saveMove} saveLabel={MOVE_INFO[move.type].button} busy={busy}>
                    <p className="text-gray-600">Saldo atual: <strong className="text-gray-900">{formatQty(move.item.currentStock)} {move.item.unit}</strong></p>
                    <div><label className={LABEL}>{MOVE_INFO[move.type].label} ({move.item.unit})</label><input autoFocus inputMode="decimal" value={move.qty} onChange={e => setMove({ ...move, qty: e.target.value })} className={`${FIELD} text-xl font-black`} /></div>
                    {move.type === 'entrada' && <div><label className={LABEL}>Custo por {move.item.unit} nesta compra (opcional)</label><input inputMode="decimal" value={move.cost} onChange={e => setMove({ ...move, cost: e.target.value })} className={FIELD} placeholder="Atualiza o custo médio do item" /></div>}
                    <div><label className={LABEL}>Observação (opcional)</label><input value={move.note} onChange={e => setMove({ ...move, note: e.target.value })} className={FIELD} placeholder={move.type === 'perda' ? 'Ex: venceu, caiu no chão' : move.type === 'entrada' ? 'Ex: fornecedor, nota fiscal' : 'Ex: contagem de segunda'} /></div>
                </Modal>
            )}

            {/* MODAL DE ESTOQUE DO PRODUTO */}
            {productForm && (
                <Modal title={productForm.product.name} onClose={() => setProductForm(null)} onSave={saveProduct} saveLabel="Salvar" busy={busy}>
                    <ProductStockSection editRecipe product={productForm.product} products={products} form={productForm.form} onChange={form => setProductForm({ ...productForm, form })} />
                </Modal>
            )}

            {/* MODAL DE FICHA DA OPÇÃO */}
            {optionForm && (
                <Modal title={optionForm.isNew ? 'Nova ficha técnica' : optionForm.name} onClose={() => setOptionForm(null)} onSave={saveOption} saveLabel="Salvar ficha" busy={busy}>
                    {optionForm.isNew ? (
                        <div>
                            <label className={LABEL}>Nome do sabor ou opção</label>
                            <input list="menu-options" value={optionForm.name} onChange={e => setOptionForm({ ...optionForm, name: e.target.value })} className={FIELD} placeholder="Ex: Calabresa com Catupiry" />
                            <datalist id="menu-options">{optionRows.filter(o => optionSource(o.name).kind === 'none').map(o => <option key={o.key} value={o.name} />)}</datalist>
                            <p className="text-xs text-gray-500 mt-1">Use o mesmo nome que aparece no cardápio.</p>
                        </div>
                    ) : (
                    <div>
                        <label className={LABEL}>Esta ficha vale para</label>
                        <select value={optionForm.scope} onChange={e => setOptionForm({ ...optionForm, scope: e.target.value, lines: optionLines(optionForm.key, e.target.value) })} className={FIELD}>
                            <option value="">Todos os produtos com esta opção</option>
                            {optionForm.products.map(p => <option key={p.id} value={p.id}>Somente {p.name}</option>)}
                        </select>
                        <p className="text-xs text-gray-500 mt-1">Use uma ficha por produto quando a quantidade muda com o tamanho.</p>
                    </div>
                    )}
                    <RecipeLinesEditor lines={optionForm.lines} items={items} onChange={lines => setOptionForm({ ...optionForm, lines })} />
                    {!optionForm.isNew && <p className="text-xs text-gray-500">Para parar de controlar, remova todos os insumos e salve.</p>}
                </Modal>
            )}
        </div>
    );
};

export default InventoryView;
