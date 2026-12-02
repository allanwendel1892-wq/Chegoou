import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Company } from '../types';
import { supabase } from '../services/supabase'; // <-- AJUSTE para o caminho do seu client
import { Wallet, Lock, Unlock, Printer, RefreshCw, Banknote, CreditCard, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface CashRegisterViewProps {
    company: Company;
}

interface CheckoutOrder {
    id: string;
    paymentMethod: 'cash' | 'pix' | 'card' | string;
    total: number;
}

// ---------- helpers ----------
// Aceita "1200,00", "1200.00", "1.200,00" e number
const parseMoney = (v: any): number => {
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'number') return v;
    let s = String(v).trim();
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    const n = parseFloat(s);
    return isNaN(n) ? 0 : n;
};
// Grava no padrão do banco: "1600,00"
const toDbMoney = (n: number) => n.toFixed(2).replace('.', ',');
const brl = (n: number) => `R$ ${n.toFixed(2).replace('.', ',')}`;

const CashRegisterView: React.FC<CashRegisterViewProps> = ({ company }) => {
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // null = caixa fechado | number = caixa aberto com esse valor inicial
    const [openingAmount, setOpeningAmount] = useState<number | null>(null);
    const [orders, setOrders] = useState<CheckoutOrder[]>([]);

    const [openInput, setOpenInput] = useState('');
    const [showCloseForm, setShowCloseForm] = useState(false);
    const [counted, setCounted] = useState({ cash: '', pix: '', card: '' });
    const [lastClosing, setLastClosing] = useState<any | null>(null);

    const isOpen = openingAmount !== null;

    // ---------- carregamento ----------
    const loadOrders = useCallback(async () => {
        // Sempre filtrando pelo companyId do restaurante logado.
        // registerCheckout: TRUE fica de fora; NULL ou FALSE entram na soma.
        const { data, error } = await supabase
            .from('orders')
            .select('id, paymentMethod, total, status')
            .eq('companyId', company.id)
            .or('registerCheckout.is.null,registerCheckout.eq.false');

        if (error) throw error;

        const valid = (data || []).filter(
            (o: any) => !['cancelled', 'canceled', 'cancelado'].includes(String(o.status || '').toLowerCase())
        );
        setOrders(valid.map((o: any) => ({ id: o.id, paymentMethod: o.paymentMethod, total: parseMoney(o.total) })));
    }, [company.id]);

    const loadCompany = useCallback(async () => {
        const { data, error } = await supabase
            .from('companies')
            .select('operationalCheckout')
            .eq('id', company.id)
            .single();

        if (error) throw error;
        const raw = data?.operationalCheckout;
        setOpeningAmount(raw === null || raw === undefined || String(raw).trim() === '' ? null : parseMoney(raw));
    }, [company.id]);

    const refresh = useCallback(async () => {
        try {
            setError(null);
            await Promise.all([loadCompany(), loadOrders()]);
        } catch (e: any) {
            setError(e?.message || 'Erro ao carregar dados do caixa.');
        } finally {
            setLoading(false);
        }
    }, [loadCompany, loadOrders]);

    useEffect(() => {
        refresh();
        const t = setInterval(() => { loadOrders().catch(() => {}); }, 15000);
        return () => clearInterval(t);
    }, [refresh, loadOrders]);

    // ---------- totais ----------
    const totals = useMemo(() => {
        const t = { cash: 0, pix: 0, card: 0, other: 0 };
        orders.forEach(o => {
            if (o.paymentMethod === 'cash') t.cash += o.total;
            else if (o.paymentMethod === 'pix') t.pix += o.total;
            else if (o.paymentMethod === 'card') t.card += o.total;
            else t.other += o.total;
        });
        const sales = t.cash + t.pix + t.card + t.other;
        return { ...t, sales };
    }, [orders]);

    const expectedCash = (openingAmount || 0) + totals.cash;

    // ---------- abrir caixa ----------
    const handleOpen = async () => {
        const value = parseMoney(openInput);
        if (openInput.trim() === '' || value < 0) return setError('Informe um valor inicial válido (pode ser 0).');
        setBusy(true);
        setError(null);
        try {
            const { error } = await supabase
                .from('companies')
                .update({ operationalCheckout: toDbMoney(value) })
                .eq('id', company.id);
            if (error) throw error;
            setOpeningAmount(value);
            setOpenInput('');
            setLastClosing(null);
            await loadOrders();
        } catch (e: any) {
            setError(e?.message || 'Não foi possível abrir o caixa.');
        } finally {
            setBusy(false);
        }
    };

    // ---------- fechar caixa ----------
    const diff = (key: 'cash' | 'pix' | 'card') => {
        const c = counted[key];
        if (c.trim() === '') return null;
        const expected = key === 'cash' ? expectedCash : totals[key];
        return parseMoney(c) - expected;
    };

    const handleClose = async () => {
        if (orders.length === 0 && !window.confirm('Não há pedidos para fechar. Deseja fechar o caixa mesmo assim?')) return;
        if (!window.confirm('Confirmar o fechamento do caixa? Essa ação não pode ser desfeita.')) return;

        setBusy(true);
        setError(null);

        // Congela exatamente os pedidos que o operador conferiu
        const idsToClose = orders.map(o => o.id);
        const closingSales = totals.sales;
        const snapshot = {
            closedAt: new Date(),
            openingAmount: openingAmount || 0,
            cash: totals.cash,
            pix: totals.pix,
            card: totals.card,
            other: totals.other,
            sales: closingSales,
            expectedCash,
            orderCount: idsToClose.length,
            counted: { ...counted },
        };

        try {
            // 1) Lê o generalCheckout ATUAL (fresco) e SOMA — nunca sobrescreve
            const { data: fresh, error: readErr } = await supabase
                .from('companies')
                .select('generalCheckout')
                .eq('id', company.id)
                .single();
            if (readErr) throw readErr;

            const newGeneral = parseMoney(fresh?.generalCheckout) + closingSales;

            // 2) Atualiza a empresa: acumula no geral e zera (null = caixa fechado) o operacional
            const { error: compErr } = await supabase
                .from('companies')
                .update({ generalCheckout: toDbMoney(newGeneral), operationalCheckout: null })
                .eq('id', company.id);
            if (compErr) throw compErr;

            // 3) Marca somente os pedidos conferidos, desta empresa, como registerCheckout = TRUE
            const CHUNK = 200;
            for (let i = 0; i < idsToClose.length; i += CHUNK) {
                const { error: ordErr } = await supabase
                    .from('orders')
                    .update({ registerCheckout: true })
                    .eq('companyId', company.id)
                    .in('id', idsToClose.slice(i, i + CHUNK));
                if (ordErr) throw new Error(
                    'O caixa foi fechado, mas houve falha ao marcar alguns pedidos. Avise o suporte antes de abrir um novo caixa. Detalhe: ' + ordErr.message
                );
            }

            setLastClosing(snapshot);
            setOpeningAmount(null);
            setShowCloseForm(false);
            setCounted({ cash: '', pix: '', card: '' });
            await loadOrders();
        } catch (e: any) {
            setError(e?.message || 'Erro ao fechar o caixa.');
        } finally {
            setBusy(false);
        }
    };

    // ---------- impressão da guia ----------
    const printSlip = (s: any) => {
        const line = (l: string, v: string) => `<div class="row"><span>${l}</span><span>${v}</span></div>`;
        const cnt = (k: 'cash' | 'pix' | 'card') =>
            s.counted?.[k] && String(s.counted[k]).trim() !== '' ? brl(parseMoney(s.counted[k])) : '—';
        const html = `
        <html><head><title>Guia de Fechamento</title>
        <style>
            @page { margin: 4mm; }
            body { font-family: monospace; width: 72mm; font-size: 12px; margin: 0 auto; }
            h2 { text-align: center; margin: 4px 0; font-size: 14px; }
            .c { text-align: center; }
            .row { display: flex; justify-content: space-between; margin: 2px 0; }
            hr { border: 0; border-top: 1px dashed #000; margin: 6px 0; }
            .b { font-weight: bold; }
        </style></head><body>
            <h2>FECHAMENTO DE CAIXA</h2>
            <div class="c">${company.name}</div>
            <div class="c">${new Date(s.closedAt).toLocaleString('pt-BR')}</div>
            <hr/>
            ${line('Valor inicial', brl(s.openingAmount))}
            ${line('Pedidos', String(s.orderCount))}
            <hr/>
            ${line('Vendas Dinheiro', brl(s.cash))}
            ${line('Vendas PIX', brl(s.pix))}
            ${line('Vendas Cartão', brl(s.card))}
            ${s.other > 0 ? line('Outros', brl(s.other)) : ''}
            <hr/>
            <div class="row b"><span>TOTAL FATURADO</span><span>${brl(s.sales)}</span></div>
            <hr/>
            <div class="b">Conferência</div>
            ${line('Dinheiro esperado', brl(s.expectedCash))}
            ${line('Dinheiro contado', cnt('cash'))}
            ${line('PIX contado', cnt('pix'))}
            ${line('Cartão contado', cnt('card'))}
            <hr/>
            <br/><br/>
            <div class="c">______________________________</div>
            <div class="c">Assinatura do operador</div>
        </body></html>`;
        const w = window.open('', '_blank', 'width=400,height=700');
        if (!w) return alert('Permita pop-ups para imprimir a guia.');
        w.document.write(html);
        w.document.close();
        w.focus();
        setTimeout(() => { w.print(); }, 300);
    };

    // ---------- UI ----------
    const DiffBadge = ({ k }: { k: 'cash' | 'pix' | 'card' }) => {
        const d = diff(k);
        if (d === null) return null;
        const ok = Math.abs(d) < 0.005;
        return (
            <span className={`text-xs font-bold flex items-center gap-1 ${ok ? 'text-green-600' : 'text-red-600'}`}>
                {ok ? <CheckCircle2 className="w-3 h-3" /> : <AlertTriangle className="w-3 h-3" />}
                {ok ? 'Confere' : `${d > 0 ? 'Sobra' : 'Falta'} ${brl(Math.abs(d))}`}
            </span>
        );
    };

    if (loading) {
        return <div className="p-10 text-center text-gray-400">Carregando caixa...</div>;
    }

    return (
        <div className="h-[calc(100vh-4rem-3.5rem)] overflow-y-auto bg-gray-100 p-4 sm:p-6">
            <div className="max-w-2xl mx-auto space-y-4">

                {error && (
                    <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl p-3 flex gap-2">
                        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> <span>{error}</span>
                    </div>
                )}

                {/* Status */}
                <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 flex items-center justify-between">
                    <div className="flex items-center gap-3">
                        <div className={`w-11 h-11 rounded-full flex items-center justify-center ${isOpen ? 'bg-green-100 text-green-600' : 'bg-gray-100 text-gray-500'}`}>
                            {isOpen ? <Unlock className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
                        </div>
                        <div>
                            <h2 className="font-black text-gray-900 text-lg leading-tight">Caixa {isOpen ? 'Aberto' : 'Fechado'}</h2>
                            {isOpen && <p className="text-xs text-gray-500">Valor inicial: <b>{brl(openingAmount!)}</b></p>}
                        </div>
                    </div>
                    <button onClick={() => refresh()} className="p-2 rounded-lg hover:bg-gray-100 text-gray-500" title="Atualizar">
                        <RefreshCw className="w-5 h-5" />
                    </button>
                </div>

                {/* CAIXA FECHADO */}
                {!isOpen && (
                    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 space-y-4">
                        <h3 className="font-bold text-gray-800 text-sm uppercase tracking-wide flex items-center gap-2">
                            <Wallet className="w-4 h-4 text-red-600" /> Abrir caixa
                        </h3>
                        <input
                            type="text" inputMode="decimal" value={openInput}
                            onChange={e => setOpenInput(e.target.value)}
                            placeholder="Valor inicial em R$ (Ex: 100,00)"
                            className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl text-lg font-bold outline-none focus:border-red-500"
                        />
                        <button onClick={handleOpen} disabled={busy}
                            className="w-full py-4 rounded-xl font-black text-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-all">
                            {busy ? 'Abrindo...' : 'Abrir Caixa'}
                        </button>
                    </div>
                )}

                {/* Último fechamento */}
                {!isOpen && lastClosing && (
                    <div className="bg-green-50 border border-green-200 rounded-2xl p-5 space-y-3">
                        <p className="font-bold text-green-800 flex items-center gap-2"><CheckCircle2 className="w-5 h-5" /> Caixa fechado com sucesso</p>
                        <p className="text-sm text-green-700">Total faturado: <b>{brl(lastClosing.sales)}</b> em {lastClosing.orderCount} pedido(s).</p>
                        <button onClick={() => printSlip(lastClosing)}
                            className="w-full py-3 rounded-xl font-bold bg-gray-900 text-white flex items-center justify-center gap-2 hover:bg-gray-800">
                            <Printer className="w-4 h-4" /> Imprimir guia
                        </button>
                    </div>
                )}

                {/* CAIXA ABERTO */}
                {isOpen && (
                    <>
                        <div className="grid grid-cols-3 gap-3">
                            <div className="bg-white rounded-2xl border border-green-200 p-4">
                                <p className="text-[11px] font-bold text-gray-500 uppercase flex items-center gap-1"><Banknote className="w-3 h-3" /> Dinheiro</p>
                                <p className="text-lg font-black text-green-700 mt-1">{brl(totals.cash)}</p>
                            </div>
                            <div className="bg-white rounded-2xl border border-teal-200 p-4">
                                <p className="text-[11px] font-bold text-gray-500 uppercase">PIX</p>
                                <p className="text-lg font-black text-teal-700 mt-1">{brl(totals.pix)}</p>
                            </div>
                            <div className="bg-white rounded-2xl border border-blue-200 p-4">
                                <p className="text-[11px] font-bold text-gray-500 uppercase flex items-center gap-1"><CreditCard className="w-3 h-3" /> Cartão</p>
                                <p className="text-lg font-black text-blue-700 mt-1">{brl(totals.card)}</p>
                            </div>
                        </div>

                        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 space-y-2">
                            <div className="flex justify-between text-sm text-gray-600"><span>Pedidos no turno</span><b>{orders.length}</b></div>
                            <div className="flex justify-between text-sm text-gray-600"><span>Valor inicial</span><b>{brl(openingAmount!)}</b></div>
                            <div className="flex justify-between text-sm text-gray-600"><span>Dinheiro esperado na gaveta</span><b>{brl(expectedCash)}</b></div>
                            {totals.other > 0 && (
                                <div className="flex justify-between text-sm text-amber-600"><span>Outros métodos</span><b>{brl(totals.other)}</b></div>
                            )}
                            <div className="flex justify-between items-center pt-3 border-t border-gray-100">
                                <span className="text-sm font-bold text-gray-500 uppercase">Total faturado</span>
                                <span className="text-2xl font-black text-gray-900">{brl(totals.sales)}</span>
                            </div>
                        </div>

                        {!showCloseForm ? (
                            <button onClick={() => setShowCloseForm(true)}
                                className="w-full py-4 rounded-xl font-black text-lg bg-gray-900 text-white hover:bg-gray-800 flex items-center justify-center gap-2">
                                <Lock className="w-5 h-5" /> Fechar Caixa
                            </button>
                        ) : (
                            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 space-y-4">
                                <h3 className="font-bold text-gray-800 text-sm uppercase tracking-wide">Conferência de valores</h3>
                                <p className="text-xs text-gray-500">Informe quanto foi contado em cada categoria para comparar com o apurado pelo sistema.</p>

                                {([
                                    ['cash', 'Dinheiro na gaveta', expectedCash],
                                    ['pix', 'PIX recebido', totals.pix],
                                    ['card', 'Cartão (maquininha)', totals.card],
                                ] as const).map(([key, label, expected]) => (
                                    <div key={key} className="space-y-1">
                                        <div className="flex justify-between text-xs font-bold text-gray-600">
                                            <span>{label}</span><span>Esperado: {brl(expected)}</span>
                                        </div>
                                        <input
                                            type="text" inputMode="decimal" value={counted[key]}
                                            onChange={e => setCounted(c => ({ ...c, [key]: e.target.value }))}
                                            placeholder="0,00"
                                            className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm font-bold outline-none focus:border-red-500"
                                        />
                                        <DiffBadge k={key} />
                                    </div>
                                ))}

                                <div className="flex gap-2 pt-2">
                                    <button onClick={() => setShowCloseForm(false)} disabled={busy}
                                        className="flex-1 py-3 rounded-xl font-bold bg-gray-100 text-gray-600 hover:bg-gray-200">Cancelar</button>
                                    <button onClick={handleClose} disabled={busy}
                                        className="flex-[2] py-3 rounded-xl font-black bg-red-600 text-white hover:bg-red-700 disabled:opacity-50">
                                        {busy ? 'Fechando...' : 'Confirmar Fechamento'}
                                    </button>
                                </div>
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
    );
};

export default CashRegisterView;
