import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BellRing, Check, Loader2, Minus, Plus, Receipt, Send, ShoppingBag, Trash2, X } from 'lucide-react';
import { Product } from '../types';
import { supabase } from '../services/supabaseClient';
import { cartUsage, sellLimit, useStockAvailability } from '../services/stockService';
import { ROUND_LABEL, SalonCall, SalonRound, callStaff, isMissingSql, money, newId, prepTimeLabel, round2, useRoundDraft } from '../services/salonService';
import { goneFromMenu, goneMessage } from '../services/menuService';
import { ProductOptionsModal, processGroupedOptions, useWakeLock } from './posUtils';
import { Screensaver, ScreensaverConfig, loadScreensaver } from './Screensaver';

/**
 * TABLET DA MESA (/mesa/:loja/:mesa)
 * O cliente pede sozinho: o pedido cai no Kanban e entra na conta da mesa.
 * Se a mesa estiver livre, o primeiro pedido abre a comanda.
 */

interface Props { companyId: string; tableId: string; loadProducts: (companyId: string) => Promise<Product[]>; }
interface TableState { tabId: string | null; customerName: string; items: any[]; rounds: SalonRound[]; calls: SalonCall['type'][]; }
const EMPTY: TableState = { tabId: null, customerName: '', items: [], rounds: [], calls: [] };

const Message: React.FC<{ title: string; text: string; onRetry?: () => void }> = ({ title, text, onRetry }) => (
    <div className="min-h-screen flex flex-col items-center justify-center bg-white p-8 text-center">
        <h1 className="text-2xl font-black text-gray-900">{title}</h1>
        <p className="text-gray-600 mt-2 max-w-sm">{text}</p>
        {onRetry && <button onClick={onRetry} className="mt-6 px-8 py-4 rounded-xl bg-red-600 text-white font-bold">Tentar de novo</button>}
    </div>
);

const TableKioskView: React.FC<Props> = ({ companyId, tableId, loadProducts }) => {
    const [company, setCompany] = useState<any>(null);
    const [table, setTable] = useState<{ number: number } | null>(null);
    const [products, setProducts] = useState<Product[]>([]);
    const [status, setStatus] = useState<'loading' | 'ready' | 'notfound' | 'error'>('loading');
    const [state, setState] = useState<TableState>(EMPTY);
    const [category, setCategory] = useState('');
    const [picking, setPicking] = useState<Product | null>(null);
    const [panel, setPanel] = useState<'order' | 'bill'>('order');
    const [drawer, setDrawer] = useState(false); // painel em telas estreitas
    const [sending, setSending] = useState(false);
    const [sent, setSent] = useState(false);
    const [name, setName] = useState('');
    const [askName, setAskName] = useState(false);
    const [saver, setSaver] = useState<ScreensaverConfig | null>(null);
    useWakeLock();
    const draft = useRoundDraft(`@Mesa:draft:${tableId}`);
    const { availability, refresh: refreshStock } = useStockAvailability(companyId);
    const lastTab = useRef<string | null>(null);

    const loadMenu = useCallback(async () => {
        try {
            const [c, t, p] = await Promise.all([
                // Só o necessário: este aparelho fica na mão do cliente
                supabase.from('companies').select('id, name, logo, status, estimativaTempo').eq('id', companyId).maybeSingle(),
                supabase.from('salon_tables').select('id, number').eq('id', tableId).eq('companyId', companyId).maybeSingle(),
                loadProducts(companyId),
            ]);
            if (c.error || t.error) throw c.error || t.error;
            if (!c.data || !t.data) { setStatus('notfound'); return; }
            setCompany(c.data); setTable(t.data); setProducts(p.filter(x => x.isAvailable)); setStatus('ready');
            const s = await loadScreensaver(companyId);
            // Compara antes de trocar para não reiniciar a contagem de tempo parado
            if (!s.error) setSaver(prev => JSON.stringify(prev) === JSON.stringify(s.data) ? prev : s.data as ScreensaverConfig | null);
        } catch { setStatus(prev => prev === 'ready' ? prev : 'error'); }
    }, [companyId, tableId, loadProducts]);

    const loadTable = useCallback(async () => {
        const [tab, calls] = await Promise.all([
            supabase.from('salon_tabs').select('id, customerName').eq('tableId', tableId).eq('status', 'open').limit(1),
            supabase.from('salon_calls').select('type').eq('tableId', tableId).is('resolvedAt', null),
        ]);
        if (tab.error) return; // sem internet: mantém o que está na tela
        const tabId = tab.data?.[0]?.id || null;
        let items: any[] = [], rounds: SalonRound[] = [];
        if (tabId) {
            const [i, r] = await Promise.all([
                supabase.from('salon_tab_items').select('*').eq('tabId', tabId).order('createdAt'),
                supabase.from('salon_rounds').select('*').eq('tabId', tabId).order('number', { ascending: false }),
            ]);
            if (i.error) return;
            items = i.data || []; rounds = (r.data || []) as SalonRound[];
        }
        // Conta fechada: o próximo cliente começa do zero
        if (lastTab.current && lastTab.current !== tabId) { draft.clear(); setPanel('order'); setDrawer(false); setPicking(null); setSent(false); setName(''); setAskName(false); }
        lastTab.current = tabId;
        setState({ tabId, customerName: tab.data?.[0]?.customerName || '', items, rounds, calls: (calls.data || []).map((c: any) => c.type) });
    }, [tableId, draft.clear]);

    useEffect(() => {
        loadMenu(); loadTable();
        const a = setInterval(loadMenu, 120000), b = setInterval(loadTable, 6000);
        return () => { clearInterval(a); clearInterval(b); };
    }, [loadMenu, loadTable]);
    useEffect(() => { if (!sent) return; const t = setTimeout(() => setSent(false), 6000); return () => clearTimeout(t); }, [sent]);

    const categories = useMemo(() => Array.from(new Set(products.map(p => p.category))), [products]);
    const current = categories.includes(category) ? category : categories[0];

    if (status === 'loading') return <div className="min-h-screen flex items-center justify-center"><Loader2 className="w-12 h-12 animate-spin text-red-600" /></div>;
    if (status === 'notfound') return <Message title="Mesa não encontrada" text="Peça ajuda a um atendente. O link desta mesa pode ter sido trocado." />;
    if (status === 'error') return <Message title="Sem conexão" text="Não foi possível abrir o cardápio." onRetry={() => { setStatus('loading'); loadMenu(); }} />;

    const closed = company.status !== 'open';
    const asCart = (items: typeof draft.items) => items.map(i => ({ product: { id: i.productId, name: i.productName }, quantity: i.quantity, selectedOptions: i.selectedOptions })) as any[];
    const overLimit = (items: typeof draft.items) => Object.entries(cartUsage(availability, products, asCart(items)))
        .find(([id, quantity]) => (quantity as number) > sellLimit(availability, id))?.[0];

    const add = (product: Product, options: any[], quantity: number, note: string) => {
        const { optionsTotal, formattedOptions } = processGroupedOptions(options);
        const item = { productId: product.id, productName: product.name, quantity, price: round2((product.price || 0) + optionsTotal), selectedOptions: formattedOptions, note: note || null };
        const short = overLimit([...draft.items, { ...item, key: 'novo' }]);
        if (short) { alert(`Quantidade indisponível: ${products.find(p => p.id === short)?.name || product.name}.`); return; }
        draft.add(item);
        setPicking(null);
        setPanel('order');
        setSent(false);
    };

    /** Grava o nome na comanda antes do pedido, para a cozinha já receber com ele. */
    const saveName = async (customerName: string) => {
        const setOnOpenTab = () => supabase.from('salon_tabs').update({ customerName }).eq('tableId', tableId).eq('status', 'open');
        if (state.tabId) { await setOnOpenTab(); return; }
        const { data } = await supabase.from('salon_tabs').select('id').eq('tableId', tableId).eq('status', 'open').limit(1);
        if (data?.length) { await setOnOpenTab(); return; }
        const { error } = await supabase.from('salon_tabs').insert({
            id: newId('tab'), companyId, tableId, tableNumber: table?.number, status: 'open', customerName, openedAt: new Date().toISOString(),
        });
        if (error) await setOnOpenTab(); // o garçom abriu a mesa neste instante
    };

    const send = async () => {
        if (sending || draft.items.length === 0) return;
        const short = overLimit(draft.items);
        if (short) { alert(`Quantidade indisponível: ${products.find(p => p.id === short)?.name || 'produto'}. Ajuste o pedido.`); return; }
        if (!state.customerName && !name.trim()) { setAskName(true); document.getElementById('table-customer')?.focus(); return; }
        setSending(true);
        try {
            // Confere o que acabou depois que o cliente montou o pedido; sem resposta, não trava a venda
            const { data: fresh } = await supabase.from('products').select('id, isAvailable, groups').eq('companyId', companyId);
            const gone = goneFromMenu((fresh || []) as Product[], draft.items.map(i => ({ productId: i.productId, productName: i.productName, options: i.selectedOptions || [] })));
            if (gone.length) { alert(goneMessage(gone)); loadMenu(); return; }
            if (!state.customerName) await saveName(name.trim());
            lastTab.current = await draft.send({ companyId, tableId, tabId: null, source: 'tablet' });
            setSent(true);
        } catch (e: any) {
            alert(isMissingSql(e) ? 'O pedido pelo tablet ainda não está ativo. Chame um atendente.' : 'Não consegui confirmar o envio. Toque em enviar de novo (não duplica) ou chame um atendente.');
        }
        await loadTable();
        refreshStock();
        setSending(false);
    };

    const call = async (type: SalonCall['type']) => {
        try { await callStaff(companyId, tableId, type); setState(s => ({ ...s, calls: [...s.calls, type] })); }
        catch { alert('Não foi possível avisar. Fale com um atendente.'); }
    };

    const total = round2(state.items.reduce((sum, i) => sum + i.price * i.quantity, 0));
    const count = draft.items.reduce((sum, i) => sum + i.quantity, 0);
    const waiterCalled = state.calls.includes('waiter'), billCalled = state.calls.includes('bill');

    const sidePanel = (
        <>
            <div className="flex border-b border-gray-200 shrink-0">
                <button onClick={() => setPanel('order')} className={`flex-1 py-4 font-bold ${panel === 'order' ? 'text-red-600 border-b-4 border-red-600' : 'text-gray-600'}`}>Novo pedido{count > 0 ? ` (${count})` : ''}</button>
                <button onClick={() => setPanel('bill')} className={`flex-1 py-4 font-bold ${panel === 'bill' ? 'text-red-600 border-b-4 border-red-600' : 'text-gray-600'}`}>Minha conta</button>
                <button onClick={() => setDrawer(false)} aria-label="Fechar" className="lg:hidden px-4"><X className="w-6 h-6" /></button>
            </div>
            {panel === 'order' ? (
                <>
                    <div className="flex-1 overflow-y-auto p-4 space-y-4">
                        {sent && <p role="status" className="bg-green-50 border border-green-200 text-green-800 font-bold rounded-xl p-4 flex gap-2"><Check className="w-6 h-6 shrink-0" /> Pedido enviado para a cozinha. Quer mais alguma coisa? É só escolher.</p>}
                        {draft.items.length === 0 && !sent && <p className="text-gray-600 text-center mt-10">Toque nos produtos para montar seu pedido.</p>}
                        {draft.items.map(i => (
                            <div key={i.key} className="flex justify-between gap-3 border-b border-gray-100 pb-3">
                                <div className="min-w-0">
                                    <p className="font-bold text-gray-900">{i.productName}</p>
                                    {i.selectedOptions.length > 0 && <p className="text-sm text-gray-600">{i.selectedOptions.map((o: any) => o.name || o.optionName).join(', ')}</p>}
                                    {i.note && <p className="text-sm font-bold text-amber-800">Obs: {i.note}</p>}
                                    <p className="font-bold text-red-600 mt-1">{money(i.price * i.quantity)}</p>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                    <button onClick={() => draft.setQuantity(i.key, i.quantity - 1)} aria-label={i.quantity === 1 ? 'Remover' : 'Diminuir'} className="w-11 h-11 rounded-lg bg-gray-100 flex items-center justify-center">{i.quantity === 1 ? <Trash2 className="w-5 h-5 text-red-600" /> : <Minus className="w-5 h-5" />}</button>
                                    <span className="w-8 text-center font-black text-lg">{i.quantity}</span>
                                    <button onClick={() => draft.setQuantity(i.key, i.quantity + 1)} aria-label="Aumentar" className="w-11 h-11 rounded-lg bg-gray-100 flex items-center justify-center"><Plus className="w-5 h-5" /></button>
                                </div>
                            </div>
                        ))}
                    </div>
                    {draft.items.length > 0 && (
                        <div className="p-4 border-t border-gray-200 shrink-0 space-y-3">
                            {!state.customerName && (
                                <div>
                                    <label htmlFor="table-customer" className="block font-bold text-gray-800 mb-1">Seu nome</label>
                                    <input id="table-customer" value={name} autoComplete="off" onChange={e => { setName(e.target.value.slice(0, 40)); setAskName(false); }} placeholder="Para chamarmos quando ficar pronto"
                                        className={`w-full border rounded-lg px-3 py-3 text-base outline-none select-text focus:border-red-500 ${askName ? 'border-red-600' : 'border-gray-300'}`} />
                                    {askName && <p role="alert" className="mt-1 text-sm font-bold text-red-600">Digite seu nome para enviar o pedido.</p>}
                                </div>
                            )}
                            <div>
                                <label htmlFor="table-note" className="block font-bold text-gray-800 mb-1">Observação do pedido (opcional)</label>
                                <textarea id="table-note" value={draft.note} rows={2} onChange={e => draft.setNote(e.target.value.slice(0, 200))} placeholder="Ex: trazer as bebidas primeiro"
                                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-base outline-none resize-none select-text focus:border-red-500" />
                            </div>
                            <button onClick={send} disabled={sending} className="w-full py-5 rounded-xl bg-red-600 text-white text-lg font-black flex items-center justify-center gap-3 disabled:opacity-60">
                                {sending ? <Loader2 className="w-6 h-6 animate-spin" /> : <Send className="w-6 h-6" />} Enviar pedido ({money(draft.total)})
                            </button>
                        </div>
                    )}
                </>
            ) : (
                <>
                    <div className="flex-1 overflow-y-auto p-4 space-y-4">
                        {state.items.length === 0 && <p className="text-gray-600 text-center mt-10">Nenhum pedido nesta mesa ainda.</p>}
                        {state.rounds.filter(r => r.status !== 'cancelled').map(r => (
                            <div key={r.id} className="border border-gray-200 rounded-xl p-3">
                                <p className="flex justify-between text-sm font-bold text-gray-600 mb-2"><span>{r.number}º pedido</span><span className={r.status === 'ready' ? 'text-green-700' : ''}>{ROUND_LABEL[r.status]}</span></p>
                                {r.note && <p className="text-sm font-bold text-amber-800 mb-1">Obs: {r.note}</p>}
                                {r.items.map((i: any) => <p key={i.id} className="flex justify-between gap-3 text-gray-900"><span>{i.quantity}x {i.productName}{i.note && <span className="block text-sm font-bold text-amber-800">Obs: {i.note}</span>}</span><span className="font-bold whitespace-nowrap">{money(i.price * i.quantity)}</span></p>)}
                            </div>
                        ))}
                        {state.items.filter(i => !i.roundId).map(i => <p key={i.id} className="flex justify-between gap-3 text-gray-900"><span>{i.quantity}x {i.productName}</span><span className="font-bold whitespace-nowrap">{money(i.price * i.quantity)}</span></p>)}
                    </div>
                    {state.items.length > 0 && (
                        <div className="p-4 border-t border-gray-200 shrink-0 space-y-3">
                            <p className="flex justify-between items-baseline"><span className="font-bold text-gray-600">Consumo</span><span className="text-3xl font-black">{money(total)}</span></p>
                            <p className="text-sm text-gray-600">Taxa de serviço, se houver, é somada no fechamento.</p>
                            <button onClick={() => call('bill')} disabled={billCalled} className="w-full py-4 rounded-xl bg-gray-900 text-white font-black flex items-center justify-center gap-2 disabled:bg-green-700">{billCalled ? <><Check className="w-5 h-5" /> Conta pedida</> : <><Receipt className="w-5 h-5" /> Pedir a conta</>}</button>
                        </div>
                    )}
                </>
            )}
        </>
    );

    return (
        <div className="h-[100dvh] flex flex-col bg-gray-50 font-sans select-none">
            <header className="bg-white border-b border-gray-200 px-4 py-3 flex items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                    {company.logo && <img src={company.logo} alt="" className="w-12 h-12 rounded-full object-cover shrink-0" />}
                    <div className="min-w-0">
                        <h1 className="text-xl font-black text-gray-900 truncate leading-tight">Mesa {table?.number}{state.customerName ? `, ${state.customerName}` : ''}</h1>
                        <p className="text-sm text-gray-600 truncate">{company.name}{prepTimeLabel(company) ? `, preparo em ${prepTimeLabel(company)}` : ''}</p>
                    </div>
                </div>
                <button onClick={() => call('waiter')} disabled={waiterCalled} className="shrink-0 px-5 py-3.5 rounded-xl font-black bg-amber-300 text-gray-900 flex items-center gap-2 disabled:bg-green-100 disabled:text-green-800">
                    {waiterCalled ? <><Check className="w-5 h-5" /> Garçom avisado</> : <><BellRing className="w-5 h-5" /> Chamar garçom</>}
                </button>
            </header>

            {closed ? <p className="p-10 text-center text-lg font-bold text-gray-700">A loja está fechada para pedidos no momento.</p> : (
                <div className="flex-1 min-h-0 flex">
                    <div className="flex-1 min-w-0 flex flex-col">
                        <nav className="flex gap-2 overflow-x-auto no-scrollbar p-4 pb-2 shrink-0">
                            {categories.map(c => <button key={c} onClick={() => setCategory(c)} className={`px-5 py-3 rounded-xl font-bold whitespace-nowrap ${c === current ? 'bg-gray-900 text-white' : 'bg-white border border-gray-200 text-gray-700'}`}>{c}</button>)}
                        </nav>
                        <div className="flex-1 overflow-y-auto p-4 pt-2 pb-28 lg:pb-4 grid grid-cols-2 md:grid-cols-3 gap-4 content-start">
                            {products.filter(p => p.category === current).map(p => {
                                const soldOut = sellLimit(availability, p.id) <= 0;
                                return (
                                    <button key={p.id} onClick={() => setPicking(p)} disabled={soldOut} className="bg-white border border-gray-200 rounded-2xl overflow-hidden text-left flex flex-col disabled:opacity-50 active:scale-[0.98] transition-transform">
                                        {p.image && <img src={p.image} alt="" className="w-full h-32 object-cover bg-gray-100" />}
                                        <span className="p-3 flex-1 flex flex-col">
                                            <span className="font-bold text-gray-900 leading-tight">{p.name}</span>
                                            {p.description && <span className="text-sm text-gray-600 line-clamp-2 mt-1">{p.description}</span>}
                                            <span className="mt-auto pt-2 font-black text-red-600">{soldOut ? 'Esgotado' : p.price > 0 ? money(p.price) : 'Ver opções'}</span>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                    <aside className="hidden lg:flex w-96 bg-white border-l border-gray-200 flex-col">{sidePanel}</aside>
                </div>
            )}

            {!closed && !drawer && (
                <button onClick={() => { setPanel(count > 0 ? 'order' : 'bill'); setDrawer(true); }} className={`lg:hidden fixed bottom-4 inset-x-4 z-20 py-4 px-5 rounded-xl text-white font-black flex justify-between ${count > 0 ? 'bg-red-600' : 'bg-gray-900'}`}>
                    <span className="flex items-center gap-2">{count > 0 ? <><ShoppingBag className="w-5 h-5" /> Ver pedido ({count})</> : <><Receipt className="w-5 h-5" /> Minha conta</>}</span><span>{money(count > 0 ? draft.total : total)}</span>
                </button>
            )}
            {drawer && <div className="lg:hidden fixed inset-0 z-40 bg-white flex flex-col">{sidePanel}</div>}
            {picking && <ProductOptionsModal product={picking} max={Math.max(1, sellLimit(availability, picking.id))} onClose={() => setPicking(null)} onConfirm={(options, quantity, note) => add(picking, options, quantity, note)} />}
            <Screensaver config={saver} />
        </div>
    );
};

export default TableKioskView;
