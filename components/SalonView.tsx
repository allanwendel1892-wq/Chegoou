import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Product, Company } from '../types';
import {
    Plus, Minus, Trash2, X, Search, Users, Clock, ArrowLeft, ArrowRightLeft, ChevronUp,
    Settings2, Loader2, Receipt, Banknote, CreditCard, QrCode, CheckCircle, RefreshCw, Printer, Send, DoorOpen, Link2, Check, ExternalLink
} from 'lucide-react';
import { supabase } from '../services/supabaseClient';
import { ProductOptionsModal, processGroupedOptions, findProductByScan, beep, useBarcodeScanner, useToast, Toast, StockTag, DINE_IN_LABEL } from './posUtils';
import { useStockAvailability } from '../services/stockService';
import { ROUND_LABEL, SalonRound, billHtml, isMissingSql, money, newId, removeTabItem, round2, useRoundDraft } from '../services/salonService';
import { printOnCashier } from '../services/printService';

/**
 * SALÃO: mesas, comandas e consumo.
 *
 * A comanda (salon_tabs) fica aberta do início ao fim. Cada "Enviar para a cozinha" cria uma
 * rodada (salon_rounds), que vira um cartão no Kanban, e os itens entram na mesma conta (salon_tab_items).
 *
 * Ao FECHAR a conta, é criado um pedido em `orders` (origin = 'salon', status = 'delivered'), usado por
 * faturamento, histórico e caixa. As rodadas nunca entram no faturamento, para não contar a venda duas vezes.
 */

interface SalonViewProps {
    company: Company;
    products: Product[];
    rounds: SalonRound[];
    missingSql: boolean;
    onRoundsChanged: () => void;
}

interface SalonTable { id: string; companyId: string; number: number; label?: string | null; }
interface SalonTab {
    id: string; companyId: string; tableId: string; tableNumber: number; status: 'open' | 'closed';
    customerName?: string | null; guests?: number | null; openedAt: string; closedAt?: string | null; orderId?: string | null;
}
interface SalonItem {
    id: string; tabId: string; companyId: string; productId: string; productName: string;
    quantity: number; price: number; selectedOptions: any[]; note?: string | null; createdAt: string; roundId?: string | null;
}

const ROUND_COLOR: Record<string, string> = {
    pending: 'bg-orange-100 text-orange-800', preparing: 'bg-blue-100 text-blue-800', ready: 'bg-green-600 text-white', delivered: 'bg-gray-200 text-gray-600',
};

const minutesSince = (iso: string) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
const fmtElapsed = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}` : `${m} min`);

const SalonView: React.FC<SalonViewProps> = ({ company, products, rounds, missingSql, onRoundsChanged }) => {
    const [tables, setTables] = useState<SalonTable[]>([]);
    const [tabs, setTabs] = useState<SalonTab[]>([]);
    const [items, setItems] = useState<SalonItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
    const [openingTable, setOpeningTable] = useState<SalonTable | null>(null);
    const [openName, setOpenName] = useState('');
    const [openGuests, setOpenGuests] = useState<number | ''>('');
    const [configOpen, setConfigOpen] = useState(false);
    const [addCount, setAddCount] = useState<number | ''>(5);
    const [closing, setClosing] = useState(false);
    const [transferring, setTransferring] = useState(false);

    const [search, setSearch] = useState('');
    const [category, setCategory] = useState('Todos');
    const [optionsProduct, setOptionsProduct] = useState<Product | null>(null);
    const { availability, refresh: refreshStock } = useStockAvailability(company.id);
    const { toast, showToast } = useToast();
    const [consumoOpen, setConsumoOpen] = useState(false);
    const [, forceTick] = useState(0);
    const [copiedTable, setCopiedTable] = useState<string | null>(null);
    const draft = useRoundDraft(selectedTabId ? `@Salon:draft:${selectedTabId}` : null);

    // ------------------------------------------------------------------ dados
    const load = useCallback(async () => {
        try {
            const [t, tb] = await Promise.all([
                supabase.from('salon_tables').select('*').eq('companyId', company.id).order('number', { ascending: true }),
                supabase.from('salon_tabs').select('*').eq('companyId', company.id).eq('status', 'open'),
            ]);
            if (t.error) throw t.error;
            if (tb.error) throw tb.error;
            const openTabs = (tb.data || []) as SalonTab[];
            setTables((t.data || []) as SalonTable[]);
            setTabs(openTabs);

            if (openTabs.length > 0) {
                const it = await supabase.from('salon_tab_items').select('*').in('tabId', openTabs.map(x => x.id)).order('createdAt', { ascending: true });
                if (it.error) throw it.error;
                setItems((it.data || []) as SalonItem[]);
            } else {
                setItems([]);
            }
            setLoadError(null);
        } catch (e: any) {
            console.error('Erro ao carregar salão:', e);
            setLoadError(e?.message || 'Não foi possível carregar as mesas. Confirme se o SQL do Salão foi executado.');
        } finally {
            setLoading(false);
        }
    }, [company.id]);

    useEffect(() => {
        load();
        const poll = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 8000);
        const tick = setInterval(() => forceTick(n => n + 1), 30000); // atualiza o "tempo de mesa"
        return () => { clearInterval(poll); clearInterval(tick); };
    }, [load]);

    // Rodada nova ou alterada (ex: feita no tablet) atualiza a conta na hora
    useEffect(() => { load(); }, [rounds, load]);

    const itemsByTab = useMemo(() => {
        const map: Record<string, SalonItem[]> = {};
        items.forEach(i => { (map[i.tabId] = map[i.tabId] || []).push(i); });
        return map;
    }, [items]);

    const tabTotal = (tabId: string) => round2((itemsByTab[tabId] || []).reduce((a, i) => a + i.price * i.quantity, 0));
    const tabByTable = useMemo(() => {
        const map: Record<string, SalonTab> = {};
        tabs.forEach(t => { map[t.tableId] = t; });
        return map;
    }, [tabs]);

    const selectedTab = tabs.find(t => t.id === selectedTabId) || null;
    const selectedItems = selectedTab ? (itemsByTab[selectedTab.id] || []) : [];
    const selectedSubtotal = selectedTab ? tabTotal(selectedTab.id) : 0;

    // se a comanda selecionada sumiu (fechada em outro aparelho), volta ao mapa
    useEffect(() => {
        if (selectedTabId && !loading && !tabs.some(t => t.id === selectedTabId)) setSelectedTabId(null);
    }, [tabs, selectedTabId, loading]);

    // ------------------------------------------------------------------ mesas
    const handleAddTables = async () => {
        const qty = Math.min(100, Number(addCount) || 0);
        if (qty <= 0) return;
        setBusy(true);
        const start = (tables.reduce((m, t) => Math.max(m, t.number), 0)) + 1;
        const rows = Array.from({ length: qty }, (_, i) => ({ id: newId('mesa'), companyId: company.id, number: start + i, label: null }));
        const { error } = await supabase.from('salon_tables').insert(rows);
        setBusy(false);
        if (error) { alert('Erro ao criar mesas: ' + error.message); return; }
        await load();
    };

    const handleDeleteTable = async (t: SalonTable) => {
        if (tabByTable[t.id]) { alert('Essa mesa tem uma comanda aberta. Feche ou transfira antes de excluir.'); return; }
        if (!window.confirm(`Excluir a mesa ${t.number}?`)) return;
        const { error } = await supabase.from('salon_tables').delete().eq('id', t.id);
        if (error) { alert('Erro ao excluir mesa: ' + error.message); return; }
        await load();
    };

    const handleRenameTable = async (t: SalonTable, label: string) => {
        setTables(prev => prev.map(x => x.id === t.id ? { ...x, label } : x));
        await supabase.from('salon_tables').update({ label: label.trim() || null }).eq('id', t.id);
    };

    const tableLink = (t: SalonTable) => `${window.location.origin}/mesa/${encodeURIComponent(company.id)}/${encodeURIComponent(t.id)}`;
    const copyTableLink = async (t: SalonTable) => {
        try {
            await navigator.clipboard.writeText(tableLink(t));
            setCopiedTable(t.id);
            setTimeout(() => setCopiedTable(null), 2000);
        } catch { window.prompt('Copie o link da mesa:', tableLink(t)); }
    };

    // ------------------------------------------------------------------ comanda
    const handleOpenTab = async () => {
        if (!openingTable) return;
        if (tabByTable[openingTable.id]) { setOpeningTable(null); return; }
        setBusy(true);
        // O cliente pode ter aberto a comanda pelo tablet neste instante
        const { data: already } = await supabase.from('salon_tabs').select('id').eq('tableId', openingTable.id).eq('status', 'open').limit(1);
        if (already && already.length > 0) {
            await load();
            setBusy(false); setOpeningTable(null); setSelectedTabId(already[0].id);
            return;
        }
        const tab: SalonTab = {
            id: newId('tab'), companyId: company.id, tableId: openingTable.id, tableNumber: openingTable.number,
            status: 'open', customerName: openName.trim() || null, guests: openGuests ? Number(openGuests) : null,
            openedAt: new Date().toISOString(), closedAt: null, orderId: null,
        };
        const { error } = await supabase.from('salon_tabs').insert([tab]);
        setBusy(false);
        if (error) { alert('Erro ao abrir mesa: ' + error.message); return; }
        setOpeningTable(null); setOpenName(''); setOpenGuests('');
        setTabs(prev => [...prev, tab]);
        setSelectedTabId(tab.id);
    };

    /** Entra no pedido que está sendo montado; só vai para a cozinha e para a conta ao enviar. */
    const addItem = (product: Product, options: any[], qty = 1, note = '') => {
        if (!selectedTab) return;
        const { optionsTotal, formattedOptions } = processGroupedOptions(options);
        draft.add({ productId: product.id, productName: product.name, quantity: qty, price: round2((product.price || 0) + optionsTotal), selectedOptions: formattedOptions, note: note || null });
        showToast('ok', `${qty > 1 ? qty + 'x ' : ''}${product.name} no pedido`);
    };

    const repeatItem = (item: SalonItem) => {
        draft.add({ productId: item.productId, productName: item.productName, quantity: 1, price: item.price, selectedOptions: item.selectedOptions || [], note: item.note || null });
        showToast('ok', `${item.productName} no pedido`);
    };

    const handleSendRound = async () => {
        if (!selectedTab || draft.items.length === 0 || busy) return;
        setBusy(true);
        try {
            await draft.send({ companyId: company.id, tableId: selectedTab.tableId, tabId: selectedTab.id, source: 'waiter' });
            showToast('ok', 'Pedido enviado para a cozinha');
        } catch (e: any) {
            if (isMissingSql(e)) await saveWithoutKitchen(selectedTab);
            else alert(e?.code ? 'O pedido NÃO foi enviado: ' + e.message : 'A internet falhou e não consegui confirmar o envio. Toque em enviar de novo: o pedido não será duplicado.');
        }
        await load();
        onRoundsChanged();
        refreshStock();
        setBusy(false);
    };

    /** Enquanto o SQL do salão não for executado: lança na conta como antes, avisando que a cozinha não recebeu. */
    const saveWithoutKitchen = async (tab: SalonTab) => {
        const rows = draft.items.map(i => ({
            id: newId('si'), tabId: tab.id, companyId: company.id, productId: i.productId, productName: i.productName,
            quantity: i.quantity, price: i.price, selectedOptions: i.selectedOptions, note: i.note || null, createdAt: new Date().toISOString(),
        }));
        const { error } = await supabase.from('salon_tab_items').insert(rows);
        if (error) { alert('Erro ao lançar os itens: ' + error.message); return; }
        draft.clear();
        alert('Os itens entraram na conta, mas a cozinha NÃO recebeu. Falta executar o SQL do salão no banco. Avise a cozinha.');
    };

    const removeItem = async (item: SalonItem, qty: number) => {
        const sent = item.roundId ? ' A cozinha será atualizada.' : '';
        if (!window.confirm(`Tirar ${qty}x "${item.productName}" da conta?${sent}`)) return;
        try {
            await removeTabItem(company.id, item.id, qty);
        } catch (e: any) {
            const table = supabase.from('salon_tab_items');
            const { error } = !isMissingSql(e) ? { error: e }
                : qty >= item.quantity ? await table.delete().eq('id', item.id) : await table.update({ quantity: item.quantity - qty }).eq('id', item.id);
            if (error) alert('Erro ao remover item: ' + error.message);
        }
        await load();
        onRoundsChanged();
        refreshStock();
    };

    const handleProductClick = (product: Product) => {
        if (!product.isAvailable) return;
        if (product.groups && product.groups.length > 0) setOptionsProduct(product);
        else addItem(product, [], 1);
    };

    const handleScan = (rawCode: string) => {
        if (!selectedTab) { beep(false); showToast('error', 'Abra uma mesa para lançar itens'); return; }
        const product = findProductByScan(products, rawCode);
        if (!product) { beep(false); showToast('error', `Código não encontrado: ${rawCode}`); return; }
        if (!product.isAvailable) { beep(false); showToast('error', `${product.name} está indisponível`); return; }
        beep(true);
        if (product.groups && product.groups.length > 0) { setOptionsProduct(product); return; }
        addItem(product, [], 1); // cai direto no consumo da mesa
    };

    /** Cliente foi embora sem consumir: libera a mesa sem registrar venda. */
    const handleReleaseTable = async () => {
        if (!selectedTab) return;
        const { data, error: readError } = await supabase.from('salon_tab_items').select('id').eq('tabId', selectedTab.id).limit(1);
        if (readError) { alert('Erro: ' + readError.message); return; }
        if (data && data.length > 0) {
            await load();
            alert('Esta mesa já tem consumo lançado. Se o cliente desistiu, remova os itens; se consumiu, feche a conta.');
            return;
        }
        const extra = draft.items.length > 0 ? ' O pedido que ainda não foi enviado será descartado.' : '';
        if (!window.confirm(`Liberar a mesa ${selectedTab.tableNumber} sem consumo?${extra}`)) return;
        const { error } = await supabase.from('salon_tabs').update({ status: 'closed', closedAt: new Date().toISOString() }).eq('id', selectedTab.id);
        if (error) { alert('Erro: ' + error.message); return; }
        draft.clear();
        setConsumoOpen(false);
        setSelectedTabId(null);
        await load();
    };

    const handleTransfer = async (target: SalonTable) => {
        if (!selectedTab) return;
        if (tabByTable[target.id]) { alert('A mesa de destino está ocupada.'); return; }
        const { error } = await supabase.from('salon_tabs').update({ tableId: target.id, tableNumber: target.number }).eq('id', selectedTab.id);
        if (error) { alert('Erro ao transferir: ' + error.message); return; }
        setTransferring(false);
        await load();
        onRoundsChanged();
    };

    // ------------------------------------------------------------------ fechamento
    const [serviceOn, setServiceOn] = useState<boolean>(() => {
        try { return localStorage.getItem('@Salon:serviceOn') !== '0'; } catch { return true; }
    });
    const [servicePct, setServicePct] = useState<number>(() => {
        try { return Number(localStorage.getItem('@Salon:servicePct')) || 10; } catch { return 10; }
    });
    const [discount, setDiscount] = useState<number | ''>('');
    const [payMethod, setPayMethod] = useState<'cash' | 'pix' | 'card'>('card');
    const [receivedAmount, setReceivedAmount] = useState<number | ''>('');
    const [splitCount, setSplitCount] = useState<number | ''>('');

    const serviceFee = serviceOn ? round2(selectedSubtotal * (servicePct / 100)) : 0;
    const discountValue = Math.min(selectedSubtotal, Number(discount) || 0);
    const grandTotal = Math.max(0, round2(selectedSubtotal + serviceFee - discountValue));
    const people = Number(splitCount) || selectedTab?.guests || 0;

    const handlePrintBill = () => {
        if (!selectedTab || selectedItems.length === 0) return;
        printOnCashier(billHtml({
            companyName: company.name, tableNumber: selectedTab.tableNumber, customerName: selectedTab.customerName, openedAt: selectedTab.openedAt,
            items: selectedItems, subtotal: selectedSubtotal, servicePct, serviceFee, discount: discountValue, total: grandTotal, people,
        }));
    };

    const openCloseModal = () => {
        if (draft.items.length > 0) { alert('Há itens que ainda não foram enviados para a cozinha. Envie ou remova antes de fechar a conta.'); return; }
        setConsumoOpen(false);
        setDiscount(''); setReceivedAmount(''); setSplitCount(selectedTab?.guests || ''); setPayMethod('card');
        setClosing(true);
    };

    const handleConfirmClose = async () => {
        if (!selectedTab || selectedItems.length === 0) return;
        if (payMethod === 'cash' && receivedAmount !== '' && Number(receivedAmount) < grandTotal) {
            alert('O valor recebido é menor que o total da conta.');
            return;
        }
        try { localStorage.setItem('@Salon:serviceOn', serviceOn ? '1' : '0'); localStorage.setItem('@Salon:servicePct', String(servicePct)); } catch { /* ignora */ }

        setBusy(true);
        // Confere se entrou pedido (outro garçom ou tablet) depois que a conta foi aberta na tela
        const fresh = await supabase.from('salon_tab_items').select('*').eq('tabId', selectedTab.id);
        const signature = (list: SalonItem[]) => list.map(i => `${i.id}:${i.quantity}`).sort().join();
        if (fresh.error || signature((fresh.data || []) as SalonItem[]) !== signature(selectedItems)) {
            await load();
            setBusy(false);
            alert(fresh.error ? 'Não consegui conferir a conta: ' + fresh.error.message : 'A conta mudou agora há pouco. Confira o novo total e confirme de novo.');
            return;
        }
        const orderId = `ord-salon-${selectedTab.id}`; // determinístico: refazer o fechamento não duplica a venda
        const label = `Mesa ${selectedTab.tableNumber}${selectedTab.customerName ? ` - ${selectedTab.customerName}` : ''}`;
        const order: any = {
            id: orderId,
            companyId: company.id,
            companyName: company.name,
            customerId: 'salon-local',
            customerName: label,
            customerPhone: 'Não informado',
            items: selectedItems.map(i => ({
                id: i.id,
                productId: i.productId,
                name: i.productName,
                productName: i.productName,
                quantity: i.quantity,
                price: i.price,
                options: i.selectedOptions,
                selectedOptions: i.selectedOptions,
                complements: i.selectedOptions,
            })),
            subtotal: selectedSubtotal,
            deliveryFee: 0,
            serviceFee,
            total: grandTotal,
            deliveryMethod: 'pickup',
            paymentMethod: payMethod,
            changeFor: payMethod === 'cash' && receivedAmount !== '' ? Number(receivedAmount) : undefined,
            status: 'delivered',
            paymentStatus: 'approved',
            repasseStatus: 'ignored',
            timestamp: selectedTab.openedAt,
            readyAt: new Date().toISOString(),
            origin: 'salon',
            couponCode: undefined,
            discountAmount: discountValue || undefined,
        };

        const { error } = await supabase.from('orders').upsert([order]);
        if (error) { setBusy(false); alert('Erro ao registrar a venda: ' + error.message); return; }

        const { error: tabErr } = await supabase.from('salon_tabs')
            .update({ status: 'closed', closedAt: new Date().toISOString(), orderId })
            .eq('id', selectedTab.id);
        setBusy(false);
        if (tabErr) {
            alert('A venda foi registrada, mas não consegui liberar a mesa. Toque em "Fechar conta" de novo (não duplica a venda). Erro: ' + tabErr.message);
            return;
        }
        setClosing(false);
        setDiscount('');
        setSelectedTabId(null);
        await load();
    };

    // ------------------------------------------------------------------ UI
    const categories = useMemo(() => ['Todos', ...Array.from(new Set(products.map(p => p.category)))], [products]);
    const filteredProducts = useMemo(() => products.filter(p => {
        const q = search.toLowerCase();
        return (category === 'Todos' || p.category === category) && (!q || p.name.toLowerCase().includes(q));
    }), [products, search, category]);

    useBarcodeScanner(handleScan, !optionsProduct && !closing && !transferring && !openingTable && !configOpen);

    if (loading) {
        return <div className="flex-1 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-red-600" /></div>;
    }

    // ----------------------- tela da comanda (mesa selecionada)
    if (selectedTab) {
        const itemCount = selectedItems.reduce((a, i) => a + i.quantity, 0);
        // Itens agrupados por rodada, a mais nova primeiro. Lançamentos antigos não têm rodada.
        const itemGroups = Array.from(new Set(selectedItems.map(i => i.roundId || ''))).map(key => ({
            key: key || 'antigos', round: rounds.find(r => r.id === key), items: selectedItems.filter(i => (i.roundId || '') === key),
        })).sort((a, b) => (b.round?.number || 0) - (a.round?.number || 0));
        const unfinished = rounds.some(r => r.tabId === selectedTab.id && (r.status === 'pending' || r.status === 'preparing'));

        const consumptionHeader = (onClose?: () => void) => (
            <div className="p-4 border-b border-gray-100 flex items-center justify-between shrink-0">
                <h3 className="font-bold text-gray-900 flex items-center gap-2"><Receipt className="w-5 h-5 text-red-600" /> Consumo • Mesa {selectedTab.tableNumber}</h3>
                <div className="flex gap-2">
                    <button onClick={() => setTransferring(true)} className="p-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-600" title="Transferir de mesa"><ArrowRightLeft className="w-4 h-4" /></button>
                    <button onClick={load} className="p-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-600" title="Atualizar"><RefreshCw className="w-4 h-4" /></button>
                    {onClose && <button onClick={onClose} className="p-2 rounded-lg bg-gray-900 text-white" title="Fechar"><X className="w-4 h-4" /></button>}
                </div>
            </div>
        );

        const consumptionBody = (
            <>
                <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-gray-50 min-h-[120px]">
                    {draft.items.length > 0 && (
                        <section className="bg-white rounded-xl border-2 border-red-300 p-3 space-y-3">
                            <h4 className="text-sm font-black text-red-700">Novo pedido (ainda não enviado)</h4>
                            {draft.items.map(i => (
                                <div key={i.key} className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <p className="font-bold text-gray-800 text-sm leading-tight">{i.productName}</p>
                                        {i.selectedOptions.length > 0 && <p className="text-xs text-gray-500 mt-0.5">{i.selectedOptions.map((o: any) => o.name || o.optionName).join(', ')}</p>}
                                        {i.note && <p className="text-xs font-bold text-amber-800 mt-0.5">Obs: {i.note}</p>}
                                        <p className="text-sm font-bold text-red-600 mt-1">{money(i.price * i.quantity)}</p>
                                    </div>
                                    <div className="flex items-center gap-2 bg-gray-50 border border-gray-200 rounded-lg p-1 shrink-0">
                                        <button onClick={() => draft.setQuantity(i.key, i.quantity - 1)} aria-label={i.quantity === 1 ? 'Remover' : 'Diminuir'} className="p-2 hover:bg-white rounded">{i.quantity === 1 ? <Trash2 className="w-4 h-4 text-red-500" /> : <Minus className="w-4 h-4" />}</button>
                                        <span className="text-sm font-bold w-5 text-center">{i.quantity}</span>
                                        <button onClick={() => draft.setQuantity(i.key, i.quantity + 1)} aria-label="Aumentar" className="p-2 hover:bg-white rounded"><Plus className="w-4 h-4" /></button>
                                    </div>
                                </div>
                            ))}
                            <input value={draft.note} onChange={e => draft.setNote(e.target.value.slice(0, 200))} placeholder="Observação para a cozinha (opcional)" className="w-full bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-base sm:text-sm outline-none focus:border-red-400" />
                            <button onClick={handleSendRound} disabled={busy} className="w-full py-3.5 rounded-xl bg-red-600 text-white font-black hover:bg-red-700 disabled:opacity-50 flex items-center justify-center gap-2">
                                {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />} Enviar para a cozinha ({money(draft.total)})
                            </button>
                        </section>
                    )}

                    {selectedItems.length === 0 && draft.items.length === 0 && (
                        <p className="text-center text-gray-500 mt-8 text-sm">Nenhum item lançado. Toque nos produtos para montar o pedido.</p>
                    )}
                    {itemGroups.map(group => (
                        <section key={group.key} className="bg-white rounded-xl border border-gray-200">
                            {group.round && (
                                <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-gray-100">
                                    <span className="text-xs font-bold text-gray-600">{group.round.number}º pedido, {new Date(group.round.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}{group.round.source === 'tablet' ? ' (tablet)' : ''}</span>
                                    <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${ROUND_COLOR[group.round.status] || ''}`}>{ROUND_LABEL[group.round.status]}</span>
                                </div>
                            )}
                            {group.items.map(i => (
                                <div key={i.id} className="px-3 py-2.5 border-b border-gray-50 last:border-0 flex items-start justify-between gap-2">
                                    <div className="min-w-0">
                                        <p className="font-bold text-gray-800 text-sm leading-tight">{i.quantity}x {i.productName}</p>
                                        {i.selectedOptions?.length > 0 && <p className="text-xs text-gray-500 mt-0.5">{i.selectedOptions.map((o: any) => o.name || o.optionName).join(', ')}</p>}
                                        {i.note && <p className="text-xs font-bold text-amber-800 mt-0.5">Obs: {i.note}</p>}
                                        <p className="text-sm font-bold text-gray-700 mt-1">{money(i.price * i.quantity)}</p>
                                    </div>
                                    <div className="flex items-center gap-1 shrink-0">
                                        <button onClick={() => repeatItem(i)} className="px-2.5 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-700">Repetir</button>
                                        <button onClick={() => removeItem(i, 1)} aria-label={`Tirar 1 ${i.productName}`} className="p-2 rounded-lg text-gray-500 hover:text-red-600 hover:bg-red-50"><Trash2 className="w-4 h-4" /></button>
                                    </div>
                                </div>
                            ))}
                        </section>
                    ))}
                </div>

                <div className="p-4 border-t border-gray-200 bg-white shrink-0 space-y-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
                    <div className="flex justify-between items-center">
                        <span className="text-sm font-bold text-gray-500 uppercase">Subtotal</span>
                        <span className="text-2xl font-black text-gray-900">{money(selectedSubtotal)}</span>
                    </div>
                    {selectedItems.length === 0 ? (
                        <button onClick={handleReleaseTable} className="w-full py-3.5 rounded-xl bg-gray-900 text-white font-black hover:bg-black flex items-center justify-center gap-2">
                            <DoorOpen className="w-5 h-5" /> Liberar mesa sem consumo
                        </button>
                    ) : (
                        <div className="flex gap-2">
                            <button onClick={handlePrintBill} className="px-4 py-3.5 rounded-xl bg-gray-100 text-gray-800 font-bold hover:bg-gray-200 flex items-center gap-2 whitespace-nowrap"><Printer className="w-5 h-5" /> Imprimir conta</button>
                            <button onClick={openCloseModal} className="flex-1 py-3.5 rounded-xl font-black bg-green-600 text-white hover:bg-green-700">Fechar conta</button>
                        </div>
                    )}
                </div>
            </>
        );

        return (
            <div className="flex flex-col md:flex-row flex-1 min-h-0 bg-gray-100 overflow-hidden">
                <Toast toast={toast} />

                <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
                    {/* Cabeçalho compacto */}
                    <div className="bg-white px-3 py-3 sm:p-4 border-b border-gray-200 space-y-2 shrink-0">
                        <div className="flex items-center gap-2">
                            <button onClick={() => setSelectedTabId(null)} className="p-2 bg-gray-100 hover:bg-gray-200 rounded-xl shrink-0"><ArrowLeft className="w-5 h-5" /></button>
                            <div className="min-w-0 flex-1">
                                <h2 className="text-base sm:text-lg font-black text-gray-900 leading-tight truncate">Mesa {selectedTab.tableNumber}{selectedTab.customerName ? ` • ${selectedTab.customerName}` : ''}</h2>
                                <p className="text-xs text-gray-500 flex items-center gap-3">
                                    <span className="flex items-center gap-1"><Clock className="w-3 h-3" /> {fmtElapsed(minutesSince(selectedTab.openedAt))}</span>
                                    {selectedTab.guests ? <span className="flex items-center gap-1"><Users className="w-3 h-3" /> {selectedTab.guests} pessoas</span> : null}
                                </p>
                            </div>
                            <button onClick={() => setTransferring(true)} className="md:hidden p-2 bg-gray-100 rounded-xl text-gray-600 shrink-0" title="Transferir de mesa"><ArrowRightLeft className="w-5 h-5" /></button>
                        </div>
                        <div className="flex flex-col sm:flex-row gap-2">
                            <div className="relative sm:flex-1">
                                <Search className="absolute left-3 top-2.5 w-5 h-5 text-gray-400" />
                                <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar produto..." className="w-full bg-gray-100 rounded-xl pl-10 pr-4 py-2.5 text-base sm:text-sm font-medium outline-none focus:ring-2 focus:ring-red-500" />
                            </div>
                            <div className="overflow-x-auto flex items-center gap-2 no-scrollbar">
                                {categories.map(c => (
                                    <button key={c} onClick={() => setCategory(c)} className={`whitespace-nowrap px-4 py-2 rounded-xl text-sm font-bold shrink-0 ${category === c ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}>{c}</button>
                                ))}
                            </div>
                        </div>
                    </div>

                    <div className="flex-1 overflow-y-auto p-3 sm:p-4 pb-28 md:pb-4">
                        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
                            {filteredProducts.map(p => (
                                <button
                                    key={p.id}
                                    onClick={() => handleProductClick(p)}
                                    disabled={!p.isAvailable}
                                    className={`text-left bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden hover:shadow-md hover:border-red-200 active:scale-95 transition-all ${!p.isAvailable ? 'opacity-40 grayscale cursor-not-allowed' : ''}`}
                                >
                                    <div className="h-20 sm:h-24 bg-gray-100"><img src={p.image} alt={p.name} className="w-full h-full object-cover" /></div>
                                    <div className="p-3">
                                        <h3 className="font-bold text-gray-800 text-xs sm:text-sm line-clamp-2 leading-tight min-h-[2rem]">{p.name}</h3>
                                        <div className="mt-2 flex justify-between items-center">
                                            <span><span className="font-black text-gray-900 text-sm">{money(p.price)}</span><StockTag stock={availability[p.id]} /></span>
                                            <span className="w-7 h-7 rounded-full bg-red-50 text-red-600 flex items-center justify-center"><Plus className="w-4 h-4" /></span>
                                        </div>
                                    </div>
                                </button>
                            ))}
                        </div>
                    </div>
                </div>

                {/* Consumo: painel fixo no PC */}
                <div className="hidden md:flex w-96 bg-white border-l border-gray-200 shadow-xl flex-col min-h-0">
                    {consumptionHeader()}
                    {consumptionBody}
                </div>

                {/* Consumo: botão fixo + gaveta no celular */}
                <div className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white border-t border-gray-200 px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-10px_20px_rgba(0,0,0,0.1)]">
                    <button onClick={() => setConsumoOpen(true)} className={`w-full text-white rounded-xl px-4 py-3.5 flex justify-between items-center font-bold active:scale-95 transition-transform ${draft.items.length > 0 ? 'bg-red-600' : 'bg-gray-900'}`}>
                        {draft.items.length > 0
                            ? <span className="flex items-center gap-2"><Send className="w-5 h-5" /> Revisar e enviar ({draft.items.reduce((a, i) => a + i.quantity, 0)})</span>
                            : <span className="flex items-center gap-2"><Receipt className="w-5 h-5" /> Conta <span className="bg-white/20 px-2 py-0.5 rounded text-sm">{itemCount}</span></span>}
                        <span className="flex items-center gap-1">{money(draft.items.length > 0 ? draft.total : selectedSubtotal)} <ChevronUp className="w-5 h-5" /></span>
                    </button>
                </div>

                {consumoOpen && (
                    <div className="md:hidden fixed inset-0 z-50 flex items-end bg-black/50" onClick={() => setConsumoOpen(false)}>
                        <div className="bg-white w-full rounded-t-3xl max-h-[85vh] flex flex-col overflow-hidden animate-slide-up" onClick={e => e.stopPropagation()}>
                            <div className="pt-2 flex justify-center shrink-0"><span className="w-10 h-1.5 rounded-full bg-gray-300" /></div>
                            {consumptionHeader(() => setConsumoOpen(false))}
                            {consumptionBody}
                        </div>
                    </div>
                )}

                {optionsProduct && (
                    <ProductOptionsModal
                        product={optionsProduct}
                        onClose={() => setOptionsProduct(null)}
                        onConfirm={(opts, qty, note) => { addItem(optionsProduct, opts, qty, note); setOptionsProduct(null); }}
                    />
                )}

                {transferring && (
                    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4">
                        <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl">
                            <div className="flex justify-between items-center mb-4">
                                <h3 className="font-bold text-lg">Transferir para qual mesa?</h3>
                                <button onClick={() => setTransferring(false)} className="p-2 bg-gray-100 rounded-full"><X className="w-4 h-4" /></button>
                            </div>
                            <div className="grid grid-cols-4 gap-2 max-h-64 overflow-y-auto">
                                {tables.filter(t => !tabByTable[t.id]).map(t => (
                                    <button key={t.id} onClick={() => handleTransfer(t)} className="py-3 rounded-xl bg-green-50 border border-green-200 text-green-800 font-black hover:bg-green-100">{t.number}</button>
                                ))}
                            </div>
                            {tables.filter(t => !tabByTable[t.id]).length === 0 && <p className="text-sm text-gray-500">Não há mesas livres.</p>}
                        </div>
                    </div>
                )}

                {closing && (
                    <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/60 sm:p-4">
                        <div className="bg-white rounded-t-3xl sm:rounded-2xl w-full max-w-md shadow-2xl max-h-[92vh] overflow-y-auto">
                            <div className="p-5 border-b border-gray-100 flex justify-between items-center">
                                <h3 className="font-black text-xl">Fechar conta • Mesa {selectedTab.tableNumber}</h3>
                                <button onClick={() => setClosing(false)} className="p-2 bg-gray-100 rounded-full"><X className="w-4 h-4" /></button>
                            </div>
                            <div className="p-5 space-y-4">
                                {unfinished && <p className="text-sm font-bold text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-3">Esta mesa ainda tem pedido na cozinha.</p>}
                                <div className="flex justify-between text-sm"><span className="text-gray-600">Consumo</span><span className="font-bold">{money(selectedSubtotal)}</span></div>

                                <div className="flex items-center justify-between gap-3 bg-gray-50 border border-gray-200 rounded-xl p-3">
                                    <label className="flex items-center gap-2 text-sm font-bold text-gray-700 cursor-pointer">
                                        <input type="checkbox" checked={serviceOn} onChange={e => setServiceOn(e.target.checked)} className="w-4 h-4 text-red-600 rounded" />
                                        Taxa de serviço
                                    </label>
                                    <div className="flex items-center gap-1">
                                        <input type="number" min={0} max={30} value={servicePct} onChange={e => setServicePct(Math.max(0, Number(e.target.value) || 0))} disabled={!serviceOn} className="w-16 border border-gray-200 rounded-lg px-2 py-1 text-sm font-bold text-right disabled:opacity-40" />
                                        <span className="text-sm text-gray-500">%</span>
                                        <span className="ml-2 font-bold text-sm">{money(serviceFee)}</span>
                                    </div>
                                </div>

                                <div className="flex items-center justify-between gap-3">
                                    <label className="text-sm font-bold text-gray-700">Desconto (R$)</label>
                                    <input type="number" min={0} step="0.01" value={discount} onChange={e => setDiscount(e.target.value === '' ? '' : Math.max(0, Number(e.target.value)))} placeholder="0.00" className="w-28 border border-gray-200 rounded-lg px-3 py-2 text-sm font-bold text-right" />
                                </div>

                                <div className="flex justify-between items-center border-t border-gray-100 pt-3">
                                    <span className="font-bold text-gray-500 uppercase text-sm">Total</span>
                                    <span className="text-3xl font-black text-gray-900">{money(grandTotal)}</span>
                                </div>

                                <div className="flex items-center justify-between gap-3 text-sm">
                                    <label className="font-bold text-gray-700 flex items-center gap-1"><Users className="w-4 h-4" /> Dividir por</label>
                                    <div className="flex items-center gap-2">
                                        <input type="number" min={1} value={splitCount} onChange={e => setSplitCount(e.target.value === '' ? '' : Math.max(1, Number(e.target.value)))} placeholder="pessoas" className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm font-bold text-right" />
                                        {people > 1 && <span className="font-black text-gray-800">{money(grandTotal / people)} cada</span>}
                                    </div>
                                </div>

                                <div>
                                    <p className="font-bold text-gray-800 text-xs uppercase tracking-wide mb-2">Forma de pagamento</p>
                                    <div className="grid grid-cols-3 gap-2">
                                        <button onClick={() => setPayMethod('cash')} className={`py-3 flex flex-col items-center gap-1 border-2 rounded-xl text-xs font-bold ${payMethod === 'cash' ? 'bg-green-50 border-green-500 text-green-700' : 'border-gray-200 text-gray-500'}`}><Banknote className="w-5 h-5" />Dinheiro</button>
                                        <button onClick={() => setPayMethod('pix')} className={`py-3 flex flex-col items-center gap-1 border-2 rounded-xl text-xs font-bold ${payMethod === 'pix' ? 'bg-teal-50 border-teal-500 text-teal-700' : 'border-gray-200 text-gray-500'}`}><QrCode className="w-5 h-5" />PIX</button>
                                        <button onClick={() => setPayMethod('card')} className={`py-3 flex flex-col items-center gap-1 border-2 rounded-xl text-xs font-bold ${payMethod === 'card' ? 'bg-blue-50 border-blue-500 text-blue-700' : 'border-gray-200 text-gray-500'}`}><CreditCard className="w-5 h-5" />Cartão</button>
                                    </div>
                                    {payMethod === 'cash' && (
                                        <div className="mt-3">
                                            <input type="number" min={0} step="0.01" value={receivedAmount} onChange={e => setReceivedAmount(e.target.value === '' ? '' : Number(e.target.value))} placeholder="Valor recebido (opcional)" className="w-full border border-green-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-green-500" />
                                            {receivedAmount !== '' && (
                                                <p className={`mt-1 text-sm font-black ${Number(receivedAmount) >= grandTotal ? 'text-green-700' : 'text-red-600'}`}>
                                                    {Number(receivedAmount) >= grandTotal ? `Troco: ${money(Number(receivedAmount) - grandTotal)}` : 'Valor menor que o total'}
                                                </p>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>
                            <div className="p-5 border-t border-gray-100 space-y-2">
                                <button onClick={handlePrintBill} className="w-full py-3 rounded-xl bg-gray-100 text-gray-800 font-bold hover:bg-gray-200 flex items-center justify-center gap-2"><Printer className="w-5 h-5" /> Imprimir conta</button>
                                <button onClick={handleConfirmClose} disabled={busy} className={`w-full py-4 rounded-xl font-black text-lg flex items-center justify-center gap-2 ${busy ? 'bg-gray-300 text-gray-500' : 'bg-green-600 text-white hover:bg-green-700 shadow-lg shadow-green-200'}`}>
                                    {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <CheckCircle className="w-5 h-5" />} Confirmar pagamento
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        );
    }

    // ----------------------- mapa de mesas
    const occupiedCount = tabs.length;
    const openTotal = tabs.reduce((a, t) => a + tabTotal(t.id), 0);

    return (
        <div className="flex-1 min-h-0 overflow-y-auto bg-gray-100 p-4 sm:p-6">
            <Toast toast={toast} />
            <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
                <div>
                    <h2 className="text-2xl font-black text-gray-900">{DINE_IN_LABEL}</h2>
                    <p className="text-sm text-gray-500">{occupiedCount} de {tables.length} mesas ocupadas • {money(openTotal)} em consumo aberto</p>
                </div>
                <div className="flex gap-2">
                    <button onClick={load} className="p-3 rounded-xl bg-white border border-gray-200 text-gray-600 hover:bg-gray-50" title="Atualizar"><RefreshCw className="w-4 h-4" /></button>
                    <button onClick={() => setConfigOpen(true)} className="px-4 py-3 rounded-xl bg-white border border-gray-200 text-gray-700 font-bold text-sm flex items-center gap-2 hover:bg-gray-50"><Settings2 className="w-4 h-4" /> Mesas</button>
                </div>
            </div>

            {loadError && (
                <div className="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm font-medium rounded-xl p-4">{loadError}</div>
            )}

            {missingSql && (
                <div className="mb-4 bg-amber-50 border border-amber-300 text-amber-900 text-sm font-medium rounded-xl p-4">Os pedidos das mesas ainda não chegam à cozinha: falta executar no banco o SQL <b>20261228_salao_rodadas_chamados_caixa.sql</b>.</div>
            )}

            {tables.length === 0 && !loadError ? (
                <div className="bg-white rounded-2xl border border-dashed border-gray-300 p-10 text-center">
                    <p className="font-bold text-gray-700 mb-1">Nenhuma mesa cadastrada</p>
                    <p className="text-sm text-gray-500 mb-4">Crie as mesas do seu estabelecimento para começar a abrir comandas.</p>
                    <button onClick={() => setConfigOpen(true)} className="px-5 py-3 rounded-xl bg-gray-900 text-white font-bold text-sm">Cadastrar mesas</button>
                </div>
            ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
                    {tables.map(t => {
                        const tab = tabByTable[t.id];
                        const occupied = !!tab;
                        const ready = !!tab && rounds.some(r => r.tabId === tab.id && r.status === 'ready');
                        return (
                            <button
                                key={t.id}
                                onClick={() => occupied ? setSelectedTabId(tab.id) : (setOpeningTable(t), setOpenName(''), setOpenGuests(''))}
                                className={`rounded-2xl p-4 text-left border-2 transition-all active:scale-95 hover:shadow-md ${occupied ? 'bg-red-50 border-red-300' : 'bg-white border-green-200 hover:border-green-400'}`}
                            >
                                <div className="flex justify-between items-start">
                                    <span className="text-3xl font-black text-gray-900 leading-none">{t.number}</span>
                                    <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full ${occupied ? 'bg-red-600 text-white' : 'bg-green-100 text-green-700'}`}>{occupied ? 'Ocupada' : 'Livre'}</span>
                                </div>
                                {ready && <p className="mt-2 text-xs font-black bg-green-600 text-white rounded-lg px-2 py-1 w-fit">Pedido pronto</p>}
                                {t.label && <p className="text-xs text-gray-500 mt-1 truncate">{t.label}</p>}
                                {occupied ? (
                                    <div className="mt-3 space-y-0.5">
                                        {tab.customerName && <p className="text-xs font-bold text-gray-700 truncate">{tab.customerName}</p>}
                                        <p className="text-lg font-black text-red-700">{money(tabTotal(tab.id))}</p>
                                        <p className="text-[11px] text-gray-500 flex items-center gap-1"><Clock className="w-3 h-3" /> {fmtElapsed(minutesSince(tab.openedAt))}{tab.guests ? ` • ${tab.guests}p` : ''}</p>
                                    </div>
                                ) : (
                                    <p className="mt-3 text-xs text-gray-400">Toque para abrir</p>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}

            {openingTable && (
                <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4">
                    <div className="bg-white rounded-2xl p-6 w-full max-w-sm shadow-2xl">
                        <div className="flex justify-between items-center mb-4">
                            <h3 className="font-black text-xl">Abrir mesa {openingTable.number}</h3>
                            <button onClick={() => setOpeningTable(null)} className="p-2 bg-gray-100 rounded-full"><X className="w-4 h-4" /></button>
                        </div>
                        <div className="space-y-3">
                            <input value={openName} onChange={e => setOpenName(e.target.value)} placeholder="Nome do cliente (opcional)" className="w-full border border-gray-200 rounded-xl px-4 py-3 text-sm outline-none focus:border-red-400" />
                            <input type="number" min={1} value={openGuests} onChange={e => setOpenGuests(e.target.value === '' ? '' : Math.max(1, Number(e.target.value)))} placeholder="Nº de pessoas (opcional)" className="w-full border border-gray-200 rounded-xl px-4 py-3 text-sm outline-none focus:border-red-400" />
                        </div>
                        <button onClick={handleOpenTab} disabled={busy} className="mt-5 w-full py-3.5 rounded-xl bg-red-600 text-white font-black hover:bg-red-700 disabled:opacity-50 flex items-center justify-center gap-2">
                            {busy && <Loader2 className="w-4 h-4 animate-spin" />} Abrir comanda
                        </button>
                    </div>
                </div>
            )}

            {configOpen && (
                <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4">
                    <div className="bg-white rounded-2xl w-full max-w-md shadow-2xl max-h-[90vh] flex flex-col">
                        <div className="p-5 border-b border-gray-100 flex justify-between items-center shrink-0">
                            <h3 className="font-black text-xl">Configurar mesas</h3>
                            <button onClick={() => setConfigOpen(false)} className="p-2 bg-gray-100 rounded-full"><X className="w-4 h-4" /></button>
                        </div>
                        <div className="p-5 border-b border-gray-100 shrink-0">
                            <label className="text-xs font-bold text-gray-500 uppercase">Adicionar mesas</label>
                            <div className="flex gap-2 mt-2">
                                <input type="number" min={1} max={100} value={addCount} onChange={e => setAddCount(e.target.value === '' ? '' : Number(e.target.value))} className="w-24 border border-gray-200 rounded-xl px-3 py-2.5 text-sm font-bold" />
                                <button onClick={handleAddTables} disabled={busy} className="flex-1 py-2.5 rounded-xl bg-gray-900 text-white font-bold text-sm disabled:opacity-50">Criar (numeração automática)</button>
                            </div>
                        </div>
                        <div className="p-5 overflow-y-auto space-y-2">
                            {tables.length === 0 && <p className="text-sm text-gray-400 text-center">Nenhuma mesa ainda.</p>}
                            {tables.map(t => (
                                <div key={t.id} className="flex flex-wrap items-center gap-2 bg-gray-50 border border-gray-200 rounded-xl p-2">
                                    <span className="w-10 h-10 rounded-lg bg-white border border-gray-200 flex items-center justify-center font-black">{t.number}</span>
                                    <input
                                        defaultValue={t.label || ''}
                                        onBlur={e => { if ((e.target.value || '') !== (t.label || '')) handleRenameTable(t, e.target.value); }}
                                        placeholder="Apelido (ex: Varanda)"
                                        className="flex-1 min-w-0 bg-white border border-gray-200 rounded-lg px-3 py-2 text-sm outline-none"
                                    />
                                    <button onClick={() => handleDeleteTable(t)} className="p-2 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg" aria-label={`Excluir mesa ${t.number}`}><Trash2 className="w-4 h-4" /></button>
                                    <div className="w-full flex gap-2">
                                        <button onClick={() => copyTableLink(t)} className="flex-1 py-2 rounded-lg bg-white border border-gray-200 text-sm font-bold text-gray-700 hover:bg-gray-100 flex items-center justify-center gap-2">
                                            {copiedTable === t.id ? <><Check className="w-4 h-4 text-green-600" /> Link copiado</> : <><Link2 className="w-4 h-4" /> Copiar link do tablet</>}
                                        </button>
                                        <a href={tableLink(t)} target="_blank" rel="noreferrer" className="px-4 py-2 rounded-lg bg-white border border-gray-200 text-sm font-bold text-gray-700 hover:bg-gray-100 flex items-center gap-2"><ExternalLink className="w-4 h-4" /> Abrir</a>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default SalonView;
