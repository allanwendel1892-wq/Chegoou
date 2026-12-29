import { useCallback, useEffect, useRef, useState } from 'react';
import { Order } from '../types';
import { supabase } from './supabaseClient';

/**
 * SALÃO - pedidos por rodada e chamados de mesa.
 * Ver supabase/migrations/20261228_salao_rodadas_chamados_caixa.sql
 */

export type RoundStatus = 'pending' | 'preparing' | 'ready' | 'delivered' | 'cancelled';

/** Item escolhido e ainda não enviado para a cozinha. */
export interface DraftItem {
    key: string; productId: string; productName: string; quantity: number; price: number; selectedOptions: any[]; note?: string | null;
}
export interface SalonRound {
    id: string; companyId: string; tabId: string; tableId: string; tableNumber: number; customerName?: string | null;
    number: number; status: RoundStatus; source: 'waiter' | 'tablet'; note?: string | null;
    items: any[]; createdAt: string;
}
export interface SalonCall { id: string; tableId: string; tableNumber: number; type: 'waiter' | 'bill'; createdAt: string; }

export const ROUND_LABEL: Record<RoundStatus, string> = {
    pending: 'Aguardando cozinha', preparing: 'Em preparo', ready: 'Pronto', delivered: 'Entregue', cancelled: 'Cancelado',
};

export const newId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const money = (n: number) => `R$ ${n.toFixed(2).replace('.', ',')}`;

/** O SQL do salão ainda não foi executado no banco. */
export const isMissingSql = (error: any) => ['PGRST202', 'PGRST205', '42883', '42P01'].includes(error?.code);

export const sendRound = async (args: {
    companyId: string; tableId: string; tabId: string | null; roundId: string; items: DraftItem[]; note?: string; source: 'waiter' | 'tablet';
}): Promise<string> => {
    const { data, error } = await supabase.rpc('salon_send_round', {
        p_company: args.companyId, p_table: args.tableId, p_tab: args.tabId, p_round: args.roundId,
        p_items: args.items.map(({ key: _key, ...item }) => item), p_note: args.note || null, p_source: args.source,
    });
    if (error) throw error;
    return data as string;
};

const run = async (fn: string, args: Record<string, unknown>) => {
    const { error } = await supabase.rpc(fn, args);
    if (error) throw error;
};
export const setRoundStatus = (companyId: string, id: string, status: RoundStatus) => run('salon_round_status', { p_company: companyId, p_round: id, p_status: status });
export const removeTabItem = (companyId: string, id: string, qty: number) => run('salon_remove_item', { p_company: companyId, p_item: id, p_qty: qty });
export const callStaff = (companyId: string, tableId: string, type: SalonCall['type']) => run('salon_call', { p_company: companyId, p_table: tableId, p_type: type });
export const finishCall = (companyId: string, id: string) => run('salon_call_done', { p_company: companyId, p_call: id });

/** Rodada no formato de pedido, para usar os mesmos cartões, telas e impressão do Kanban. */
export const roundToOrder = (r: SalonRound): Order => {
    // Quem mostra o pedido acrescenta "1/2" nos grupos divididos; aqui sai a fração já gravada para não repetir
    const plain = (o: any) => String(o.name || o.optionName || '').replace(/^1\/\d+ /, '');
    const items = r.items.map(i => ({
        ...i, selectedOptions: (i.selectedOptions || []).map((o: any) => o.dividePrice ? { ...o, name: plain(o), optionName: plain(o) } : o),
    }));
    const total = round2(r.items.reduce((sum, i) => sum + Number(i.price) * Number(i.quantity), 0));
    return {
        id: r.id, companyId: r.companyId, companyName: '', customerName: `Mesa ${r.tableNumber}${r.customerName ? ` - ${r.customerName}` : ''}`,
        customerPhone: '', items, total, subtotal: total, deliveryFee: 0, serviceFee: 0, status: r.status, paymentMethod: 'mesa',
        timestamp: new Date(r.createdAt), deliveryCode: '', pickupAddress: {} as any, deliveryType: 'own', deliveryMethod: 'pickup',
        origin: 'salon-round', customerNotes: r.note || null, tableNumber: r.tableNumber, roundNumber: r.number, roundSource: r.source, tableCustomer: r.customerName || '',
    } as any;
};
export const isRound = (o: { origin?: string }) => o.origin === 'salon-round';

/** Consulta a cada poucos segundos e também quando o banco avisa (Realtime). */
const useLiveTable = (table: string, companyId: string, load: () => void, everyMs: number) => {
    useEffect(() => {
        load();
        const timer = setInterval(load, everyMs);
        const channel = supabase.channel(`${table}:${companyId}:${Math.random().toString(36).slice(2)}`)
            .on('postgres_changes', { event: '*', schema: 'public', table, filter: `companyId=eq.${companyId}` }, load)
            .subscribe();
        const onVisible = () => { if (document.visibilityState === 'visible') load(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => { clearInterval(timer); supabase.removeChannel(channel); document.removeEventListener('visibilitychange', onVisible); };
    }, [table, companyId, load, everyMs]);
};

/** Rodadas em andamento e as encerradas nas últimas 12 horas. onNew recebe só as que chegaram com a tela aberta. */
export const useSalonRounds = (companyId: string, onNew?: (round: SalonRound) => void) => {
    const [rounds, setRounds] = useState<SalonRound[]>([]);
    const [missingSql, setMissingSql] = useState(false);
    const seen = useRef<Set<string> | null>(null);
    const latest = useRef(0);
    const onNewRef = useRef(onNew);
    onNewRef.current = onNew;

    const refresh = useCallback(async () => {
        const request = ++latest.current;
        const since = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
        const { data, error } = await supabase.from('salon_rounds').select('*').eq('companyId', companyId)
            .or(`status.in.(pending,preparing,ready),createdAt.gte.${since}`).order('createdAt', { ascending: false });
        if (request !== latest.current) return; // chegou uma resposta mais nova antes
        if (error) { setMissingSql(isMissingSql(error)); return; }
        const list = (data || []) as SalonRound[];
        const known = seen.current;
        seen.current = new Set(list.map(r => r.id));
        setMissingSql(false);
        setRounds(prev => JSON.stringify(prev) === JSON.stringify(list) ? prev : list);
        if (known) list.filter(r => r.status === 'pending' && !known.has(r.id)).reverse().forEach(r => onNewRef.current?.(r));
    }, [companyId]);

    useLiveTable('salon_rounds', companyId, refresh, 6000);

    const changeStatus = useCallback(async (id: string, status: RoundStatus) => {
        latest.current++; // descarta consulta em andamento com a etapa antiga
        setRounds(prev => prev.map(r => r.id === id ? { ...r, status } : r));
        try { await setRoundStatus(companyId, id, status); }
        catch (e: any) { alert('Não foi possível mudar a etapa: ' + (e?.message || 'verifique a conexão.')); }
        await refresh();
    }, [companyId, refresh]);

    return { rounds, missingSql, changeStatus, refresh };
};

export const useSalonCalls = (companyId: string) => {
    const [calls, setCalls] = useState<SalonCall[]>([]);
    const refresh = useCallback(async () => {
        const { data, error } = await supabase.from('salon_calls').select('*').eq('companyId', companyId).is('resolvedAt', null).order('createdAt');
        if (!error) setCalls(prev => JSON.stringify(prev) === JSON.stringify(data) ? prev : (data || []) as SalonCall[]);
    }, [companyId]);
    useLiveTable('salon_calls', companyId, refresh, 5000);

    const finish = useCallback(async (id: string) => {
        setCalls(prev => prev.filter(c => c.id !== id));
        try { await finishCall(companyId, id); } catch { /* reaparece na próxima consulta */ }
        refresh();
    }, [companyId, refresh]);
    return { calls, finish };
};

// ---------------------------------------------------------------- pedido sendo montado
interface Draft { items: DraftItem[]; note: string; attempt?: { id: string; keys: string[] }; }
const EMPTY_DRAFT: Draft = { items: [], note: '' };
const readDraft = (key: string | null): Draft => {
    try { return key ? { ...EMPTY_DRAFT, ...JSON.parse(localStorage.getItem(key) || '{}') } : EMPTY_DRAFT; } catch { return EMPTY_DRAFT; }
};

/** Pedido ainda não enviado. Fica salvo no aparelho, para não se perder ao trocar de mesa ou recarregar. */
export const useRoundDraft = (storageKey: string | null) => {
    const [state, setState] = useState<{ key: string | null; draft: Draft }>(() => ({ key: storageKey, draft: readDraft(storageKey) }));
    // Trocou de mesa: carrega o rascunho dela já neste render
    const draft = state.key === storageKey ? state.draft : readDraft(storageKey);
    const current = useRef(draft);
    current.current = draft;

    const save = useCallback((next: Draft) => {
        current.current = next;
        try {
            if (storageKey) {
                if (next.items.length || next.note) localStorage.setItem(storageKey, JSON.stringify(next));
                else localStorage.removeItem(storageKey);
            }
        } catch { /* sem armazenamento: segue na memória */ }
        setState({ key: storageKey, draft: next });
    }, [storageKey]);

    const add = useCallback((item: Omit<DraftItem, 'key'>) => {
        const d = current.current;
        const same = (i: DraftItem) => i.productId === item.productId && i.price === item.price && (i.note || '') === (item.note || '')
            && JSON.stringify(i.selectedOptions) === JSON.stringify(item.selectedOptions);
        const exists = d.items.some(same);
        save({ ...d, items: exists ? d.items.map(i => same(i) ? { ...i, quantity: i.quantity + item.quantity } : i) : [...d.items, { ...item, key: newId('it') }] });
    }, [save]);
    const setQuantity = useCallback((key: string, quantity: number) => {
        const d = current.current;
        save({ ...d, items: quantity <= 0 ? d.items.filter(i => i.key !== key) : d.items.map(i => i.key === key ? { ...i, quantity } : i) });
    }, [save]);
    const setNote = useCallback((note: string) => save({ ...current.current, note }), [save]);
    const clear = useCallback(() => save(EMPTY_DRAFT), [save]);

    /** Se a internet cair no meio do envio, o próximo toque confere se o pedido já chegou antes de mandar de novo. */
    const send = useCallback(async (args: { companyId: string; tableId: string; tabId: string | null; source: 'waiter' | 'tablet' }) => {
        const previous = current.current.attempt;
        if (previous) {
            const { data, error } = await supabase.from('salon_rounds').select('tabId').eq('id', previous.id).maybeSingle();
            if (error) throw error;
            if (data) {
                const left = current.current.items.filter(i => !previous.keys.includes(i.key));
                save(left.length ? { ...current.current, items: left, attempt: undefined } : EMPTY_DRAFT);
                if (left.length === 0) return data.tabId as string;
            }
        }
        const { items, note } = current.current;
        const attempt = { id: newId('rod'), keys: items.map(i => i.key) };
        save({ items, note, attempt });
        try {
            const tabId = await sendRound({ ...args, roundId: attempt.id, items, note });
            save(EMPTY_DRAFT);
            return tabId;
        } catch (e: any) {
            // Recusa do banco (tem código) não gravou nada; só a queda de conexão deixa dúvida
            if (e?.code) save({ items, note });
            throw e;
        }
    }, [save]);

    return { items: draft.items, note: draft.note, total: round2(draft.items.reduce((sum, i) => sum + i.price * i.quantity, 0)), add, setQuantity, setNote, clear, send };
};

// ---------------------------------------------------------------- tempo de preparo
/** Tempo definido no Kanban (companies.estimativaTempo). Vazio quando a loja não definiu. */
export const prepTimeLabel = (company: any): string => {
    const text = String(company?.estimativaTempo ?? '').trim();
    if (!text) return '';
    return /[a-z]/i.test(text) ? text : `${text} min`;
};
/** Maior número informado ("35-45" vira 45). */
export const prepTimeMinutes = (company: any, fallback = 45): number => {
    const numbers = String(company?.estimativaTempo ?? '').match(/\d+/g)?.map(Number) || [];
    return Math.max(0, ...numbers) || fallback;
};

// ---------------------------------------------------------------- conta impressa
const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const billHtml = (b: {
    companyName: string; tableNumber: number; customerName?: string | null; openedAt: string;
    items: { productName: string; quantity: number; price: number; selectedOptions?: any[] }[];
    subtotal: number; servicePct: number; serviceFee: number; discount: number; total: number; people: number;
}) => {
    // Junta itens iguais pedidos em rodadas diferentes
    const lines = new Map<string, { name: string; options: string; quantity: number; price: number }>();
    b.items.forEach(i => {
        const options = (i.selectedOptions || []).map(o => o.name || o.optionName).join(', ');
        const key = `${i.productName}|${options}|${i.price}`;
        const line = lines.get(key) || { name: i.productName, options, quantity: 0, price: i.price };
        line.quantity += i.quantity;
        lines.set(key, line);
    });
    const row = (label: string, value: string, cls = '') => `<div class="row ${cls}"><span>${label}</span><span>${value}</span></div>`;
    return `<html><head><meta charset="utf-8"><title>Conta Mesa ${b.tableNumber}</title><style>
        @page { margin: 0; size: 80mm auto; }
        body { font-family: 'Courier New', monospace; width: 72mm; margin: 0; padding: 3mm; font-size: 13px; color: #000; }
        .c { text-align: center; } .row { display: flex; justify-content: space-between; gap: 8px; margin: 3px 0; }
        .row span:last-child { white-space: nowrap; } .opt { font-size: 11px; margin: 0 0 4px 12px; }
        hr { border: 0; border-top: 1px dashed #000; margin: 8px 0; } .total { font-size: 19px; font-weight: 900; } h2 { margin: 4px 0; font-size: 22px; }
    </style></head><body>
        <div class="c"><b>${esc(b.companyName)}</b><h2>MESA ${b.tableNumber}</h2>${b.customerName ? `<div>${esc(b.customerName)}</div>` : ''}
        <div>Abertura: ${new Date(b.openedAt).toLocaleString('pt-BR')}</div><div>Impresso: ${new Date().toLocaleString('pt-BR')}</div></div><hr>
        ${Array.from(lines.values()).map(l => `${row(`${l.quantity}x ${esc(l.name)}`, money(l.price * l.quantity))}${l.options ? `<div class="opt">${esc(l.options)}</div>` : ''}`).join('')}
        <hr>${row('Subtotal', money(b.subtotal))}
        ${b.serviceFee > 0 ? row(`Taxa de serviço (${b.servicePct}%)`, money(b.serviceFee)) : ''}
        ${b.discount > 0 ? row('Desconto', `- ${money(b.discount)}`) : ''}
        ${row('TOTAL', money(b.total), 'total')}
        ${b.people > 1 ? row(`Por pessoa (${b.people})`, money(b.total / b.people)) : ''}
        <hr><div class="c">CONFERÊNCIA DE CONSUMO<br>NÃO É DOCUMENTO FISCAL</div>
    </body></html>`;
};
