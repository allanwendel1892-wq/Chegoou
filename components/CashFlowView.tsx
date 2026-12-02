import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { supabase } from '../services/supabaseClient';
import { Wallet, ArrowDownCircle, ArrowUpCircle, Plus, X, Trash2, Loader2, RefreshCw, AlertTriangle, CalendarCheck } from 'lucide-react';

interface CashFlowViewProps {
    companyId: string;
}

interface FlowRow {
    id: string;
    companyId: string;
    data: string; // yyyy-mm-dd
    saida: string | null; // descrição / para quem (opcional)
    tipo: string | null;
    valor: number;
    movimento: 'saida' | 'entrada';
}

interface FlowType {
    id: string;
    nome: string;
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
// generalCheckout é gravado no padrão "1600,00"
const toDbMoney = (n: number) => n.toFixed(2).replace('.', ',');
const brl = (n: number) => {
    const neg = n < 0;
    const [i, d] = Math.abs(n).toFixed(2).split('.');
    return `${neg ? '-' : ''}R$ ${i.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${d}`;
};
const pad = (n: number) => String(n).padStart(2, '0');
const todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const monthStr = () => todayStr().slice(0, 7);
const fmtDate = (s: string) => {
    const [y, m, d] = (s || '').slice(0, 10).split('-');
    return y ? `${d}/${m}/${y}` : '';
};

const COLORS = ['#dc2626', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#475569', '#ea580c'];

const CashFlowView: React.FC<CashFlowViewProps> = ({ companyId }) => {
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const [caixa, setCaixa] = useState(0);
    const [rows, setRows] = useState<FlowRow[]>([]);
    const [types, setTypes] = useState<FlowType[]>([]);

    // formulário de saída
    const [outDate, setOutDate] = useState(todayStr());
    const [outTipo, setOutTipo] = useState('');
    const [outValor, setOutValor] = useState('');
    const [outDesc, setOutDesc] = useState('');

    // gestão de tipos
    const [showTypeForm, setShowTypeForm] = useState(false);
    const [newType, setNewType] = useState('');

    // entrada rápida
    const [inValor, setInValor] = useState('');
    const [inDesc, setInDesc] = useState('');

    // filtro do período
    const [month, setMonth] = useState(monthStr());
    const [allPeriods, setAllPeriods] = useState(false);

    // ---------- carregamento ----------
    const loadAll = useCallback(async () => {
        try {
            setError(null);
            const [c, t, f] = await Promise.all([
                supabase.from('companies').select('generalCheckout').eq('id', companyId).single(),
                supabase.from('fluxoCaixaTipos').select('id, nome').eq('companyId', companyId).order('nome', { ascending: true }),
                supabase.from('fluxoCaixa').select('*').eq('companyId', companyId)
                    .order('data', { ascending: false }).order('createdAt', { ascending: false }).limit(2000),
            ]);
            if (c.error) throw c.error;
            if (t.error) throw t.error;
            if (f.error) throw f.error;

            setCaixa(parseMoney(c.data?.generalCheckout));
            setTypes((t.data || []) as FlowType[]);
            setRows((f.data || []).map((r: any) => ({ ...r, valor: parseMoney(r.valor), data: String(r.data).slice(0, 10) })) as FlowRow[]);
        } catch (e: any) {
            setError(e?.message || 'Erro ao carregar o fluxo de caixa.');
        } finally {
            setLoading(false);
        }
    }, [companyId]);

    useEffect(() => { loadAll(); }, [loadAll]);

    // ---------- ajuste do generalCheckout (soma/subtrai sobre o valor ATUAL do banco) ----------
    const adjustCaixa = async (delta: number): Promise<number> => {
        const { data, error: readErr } = await supabase
            .from('companies').select('generalCheckout').eq('id', companyId).single();
        if (readErr) throw readErr;

        const novo = Math.round((parseMoney(data?.generalCheckout) + delta) * 100) / 100;
        const { error: upErr } = await supabase
            .from('companies').update({ generalCheckout: toDbMoney(novo) }).eq('id', companyId);
        if (upErr) throw upErr;
        return novo;
    };

    // ---------- lançar (entrada ou saída) ----------
    const launch = async (movimento: 'saida' | 'entrada', p: { data: string; tipo: string | null; valor: number; desc: string }) => {
        setBusy(true);
        setError(null);
        let insertedId: string | null = null;
        try {
            const { data: ins, error: insErr } = await supabase
                .from('fluxoCaixa')
                .insert([{
                    companyId,
                    data: p.data,
                    saida: p.desc.trim() || null,
                    tipo: p.tipo,
                    valor: p.valor,
                    movimento,
                }])
                .select('id')
                .single();
            if (insErr) throw insErr;
            insertedId = ins.id;

            const novo = await adjustCaixa(movimento === 'saida' ? -p.valor : p.valor);
            setCaixa(novo);
            await loadAll();
            return true;
        } catch (e: any) {
            // desfaz o registro se o ajuste do caixa falhou, para não ficar fora de sincronia
            if (insertedId) await supabase.from('fluxoCaixa').delete().eq('id', insertedId).eq('companyId', companyId);
            setError(e?.message || 'Não foi possível concluir o lançamento.');
            return false;
        } finally {
            setBusy(false);
        }
    };

    const handleSaida = async () => {
        const valor = parseMoney(outValor);
        if (!outDate) return setError('Informe a data.');
        if (!outTipo) return setError('Selecione o tipo da saída (ou cadastre um novo).');
        if (valor <= 0) return setError('Informe um valor maior que zero.');
        const ok = await launch('saida', { data: outDate, tipo: outTipo, valor, desc: outDesc });
        if (ok) { setOutValor(''); setOutDesc(''); }
    };

    const handleEntrada = async () => {
        const valor = parseMoney(inValor);
        if (valor <= 0) return setError('Informe um valor de entrada maior que zero.');
        const ok = await launch('entrada', { data: todayStr(), tipo: null, valor, desc: inDesc });
        if (ok) { setInValor(''); setInDesc(''); }
    };

    // ---------- excluir lançamento (reverte o efeito no generalCheckout) ----------
    const handleDelete = async (row: FlowRow) => {
        const verbo = row.movimento === 'saida' ? 'devolvido ao' : 'retirado do';
        if (!window.confirm(`Excluir este lançamento de ${brl(row.valor)}? O valor será ${verbo} caixa.`)) return;
        setBusy(true);
        setError(null);
        try {
            const delta = row.movimento === 'saida' ? row.valor : -row.valor;
            const novo = await adjustCaixa(delta);
            const { error: delErr } = await supabase.from('fluxoCaixa').delete().eq('id', row.id).eq('companyId', companyId);
            if (delErr) {
                await adjustCaixa(-delta); // volta o ajuste
                throw delErr;
            }
            setCaixa(novo);
            await loadAll();
        } catch (e: any) {
            setError(e?.message || 'Não foi possível excluir o lançamento.');
        } finally {
            setBusy(false);
        }
    };

    // ---------- tipos ----------
    const handleAddType = async () => {
        const nome = newType.trim();
        if (!nome) return;
        if (types.some(t => t.nome.toLowerCase() === nome.toLowerCase())) return setError('Esse tipo já existe.');
        setBusy(true);
        setError(null);
        try {
            const { error: e } = await supabase.from('fluxoCaixaTipos').insert([{ companyId, nome }]);
            if (e) throw e;
            setNewType('');
            setShowTypeForm(false);
            await loadAll();
            setOutTipo(nome);
        } catch (e: any) {
            setError(e?.message || 'Não foi possível cadastrar o tipo.');
        } finally {
            setBusy(false);
        }
    };

    const handleRemoveType = async (t: FlowType) => {
        if (!window.confirm(`Remover o tipo "${t.nome}" da lista? Lançamentos antigos continuam com esse nome.`)) return;
        setBusy(true);
        try {
            const { error: e } = await supabase.from('fluxoCaixaTipos').delete().eq('id', t.id).eq('companyId', companyId);
            if (e) throw e;
            if (outTipo === t.nome) setOutTipo('');
            await loadAll();
        } catch (e: any) {
            setError(e?.message || 'Não foi possível remover o tipo.');
        } finally {
            setBusy(false);
        }
    };

    // ---------- derivados ----------
    const periodRows = useMemo(
        () => rows.filter(r => allPeriods || r.data.startsWith(month)),
        [rows, month, allPeriods]
    );

    const periodSaidas = useMemo(() => periodRows.filter(r => r.movimento === 'saida'), [periodRows]);
    const totalSaidas = periodSaidas.reduce((s, r) => s + r.valor, 0);
    const totalEntradas = periodRows.filter(r => r.movimento === 'entrada').reduce((s, r) => s + r.valor, 0);

    const byType = useMemo(() => {
        const m = new Map<string, number>();
        periodSaidas.forEach(r => {
            const k = r.tipo || 'Sem tipo';
            m.set(k, (m.get(k) || 0) + r.valor);
        });
        return Array.from(m.entries())
            .map(([tipo, valor]) => ({ tipo, valor, pct: totalSaidas > 0 ? (valor / totalSaidas) * 100 : 0 }))
            .sort((a, b) => b.valor - a.valor);
    }, [periodSaidas, totalSaidas]);

    // donut
    const R = 40;
    const C = 2 * Math.PI * R;
    let acc = 0;

    if (loading) {
        return <div className="bg-white rounded-2xl border border-gray-100 p-8 text-center text-gray-400"><Loader2 className="w-5 h-5 animate-spin inline mr-2" />Carregando fluxo de caixa...</div>;
    }

    return (
        <div className="space-y-4">
            {error && (
                <div className="bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl p-3 flex gap-2 items-start">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span className="flex-1">{error}</span>
                    <button onClick={() => setError(null)}><X className="w-4 h-4" /></button>
                </div>
            )}

            {/* CAIXA */}
            <div className="bg-gradient-to-br from-gray-900 to-gray-800 text-white rounded-2xl p-6 flex items-center justify-between shadow-sm">
                <div>
                    <p className="text-xs font-bold uppercase tracking-wider text-gray-300 flex items-center gap-2">
                        <Wallet className="w-4 h-4" /> Caixa
                    </p>
                    <h3 className={`text-4xl font-black mt-2 ${caixa < 0 ? 'text-red-400' : 'text-white'}`}>{brl(caixa)}</h3>
                    <p className="text-xs text-gray-400 mt-1">Fechamentos do PDV + entradas rápidas − saídas</p>
                </div>
                <button onClick={loadAll} disabled={busy} className="p-2 rounded-lg hover:bg-white/10" title="Atualizar">
                    <RefreshCw className="w-5 h-5" />
                </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* ENTRADA RÁPIDA */}
                <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5 space-y-3">
                    <h4 className="font-bold text-gray-800 text-sm uppercase tracking-wide flex items-center gap-2">
                        <ArrowUpCircle className="w-4 h-4 text-green-600" /> Entrada rápida
                    </h4>
                    <p className="text-xs text-gray-500">Repasses de aplicativos ou outros valores. Soma direto no caixa, sem precisar abrir o PDV.</p>
                    <input
                        type="text" inputMode="decimal" value={inValor} onChange={e => setInValor(e.target.value)}
                        placeholder="Valor (Ex: 350,00)"
                        className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm font-bold outline-none focus:border-green-500"
                    />
                    <input
                        type="text" value={inDesc} onChange={e => setInDesc(e.target.value)}
                        placeholder="Origem (opcional) — Ex: Repasse iFood"
                        className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:border-green-500"
                    />
                    <button onClick={handleEntrada} disabled={busy}
                        className="w-full py-3 rounded-xl font-bold bg-green-600 text-white hover:bg-green-700 disabled:opacity-50">
                        {busy ? 'Lançando...' : 'Lançar entrada'}
                    </button>
                </div>

                {/* SAÍDA */}
                <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5 space-y-3">
                    <h4 className="font-bold text-gray-800 text-sm uppercase tracking-wide flex items-center gap-2">
                        <ArrowDownCircle className="w-4 h-4 text-red-600" /> Lançar saída
                    </h4>

                    <div className="flex gap-2">
                        <input
                            type="date" value={outDate} onChange={e => setOutDate(e.target.value)}
                            className="flex-1 px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:border-red-500"
                        />
                        <button onClick={() => setOutDate(todayStr())} type="button"
                            className="px-3 py-2.5 rounded-lg text-xs font-bold bg-gray-900 text-white hover:bg-gray-800 flex items-center gap-1">
                            <CalendarCheck className="w-4 h-4" /> Hoje
                        </button>
                    </div>

                    <div className="flex gap-2">
                        <select
                            value={outTipo} onChange={e => setOutTipo(e.target.value)}
                            className="flex-1 px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:border-red-500"
                        >
                            <option value="">{types.length === 0 ? 'Cadastre um tipo →' : 'Selecione o tipo'}</option>
                            {types.map(t => <option key={t.id} value={t.nome}>{t.nome}</option>)}
                        </select>
                        <button onClick={() => setShowTypeForm(s => !s)} type="button" title="Gerenciar tipos"
                            className="px-3 rounded-lg bg-gray-100 text-gray-700 hover:bg-gray-200 flex items-center">
                            <Plus className="w-4 h-4" />
                        </button>
                    </div>

                    {showTypeForm && (
                        <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 space-y-2">
                            <div className="flex gap-2">
                                <input
                                    value={newType} onChange={e => setNewType(e.target.value)}
                                    onKeyDown={e => { if (e.key === 'Enter') handleAddType(); }}
                                    placeholder="Novo tipo (Ex: Insumo, Salário)"
                                    className="flex-1 px-3 py-2 bg-white border border-gray-200 rounded-lg text-sm outline-none focus:border-red-500"
                                />
                                <button onClick={handleAddType} disabled={busy}
                                    className="px-4 rounded-lg text-sm font-bold bg-gray-900 text-white hover:bg-gray-800 disabled:opacity-50">Salvar</button>
                            </div>
                            {types.length > 0 && (
                                <div className="flex flex-wrap gap-1.5">
                                    {types.map(t => (
                                        <span key={t.id} className="inline-flex items-center gap-1 bg-white border border-gray-200 rounded-full pl-3 pr-1.5 py-1 text-xs font-medium text-gray-700">
                                            {t.nome}
                                            <button onClick={() => handleRemoveType(t)} className="p-0.5 rounded-full hover:bg-gray-100 text-gray-400 hover:text-red-600"><X className="w-3 h-3" /></button>
                                        </span>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    <input
                        type="text" inputMode="decimal" value={outValor} onChange={e => setOutValor(e.target.value)}
                        placeholder="Valor (Ex: 120,00)"
                        className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm font-bold outline-none focus:border-red-500"
                    />
                    <input
                        type="text" value={outDesc} onChange={e => setOutDesc(e.target.value)}
                        placeholder="Observação (opcional)"
                        className="w-full px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none focus:border-red-500"
                    />
                    <button onClick={handleSaida} disabled={busy}
                        className="w-full py-3 rounded-xl font-bold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50">
                        {busy ? 'Lançando...' : 'Lançar saída'}
                    </button>
                </div>
            </div>

            {/* PERÍODO + GRÁFICO */}
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-5">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                    <h4 className="font-bold text-gray-800 text-sm uppercase tracking-wide">Saídas por tipo</h4>
                    <div className="flex items-center gap-2">
                        <input
                            type="month" value={month} disabled={allPeriods} onChange={e => setMonth(e.target.value || monthStr())}
                            className="px-3 py-1.5 bg-gray-50 border border-gray-200 rounded-lg text-sm outline-none disabled:opacity-40"
                        />
                        <label className="text-xs font-bold text-gray-600 flex items-center gap-1 cursor-pointer">
                            <input type="checkbox" checked={allPeriods} onChange={e => setAllPeriods(e.target.checked)} /> Tudo
                        </label>
                    </div>
                </div>

                <div className="grid grid-cols-2 gap-3 mb-4">
                    <div className="bg-red-50 rounded-xl p-3">
                        <p className="text-[11px] font-bold text-red-700 uppercase">Saídas no período</p>
                        <p className="text-lg font-black text-red-700">{brl(totalSaidas)}</p>
                    </div>
                    <div className="bg-green-50 rounded-xl p-3">
                        <p className="text-[11px] font-bold text-green-700 uppercase">Entradas rápidas</p>
                        <p className="text-lg font-black text-green-700">{brl(totalEntradas)}</p>
                    </div>
                </div>

                {byType.length === 0 ? (
                    <p className="text-sm text-gray-400 text-center py-6">Nenhuma saída no período.</p>
                ) : (
                    <div className="flex items-center gap-6">
                        <svg viewBox="0 0 100 100" className="w-36 h-36 shrink-0 -rotate-90">
                            <circle cx="50" cy="50" r={R} fill="none" stroke="#f3f4f6" strokeWidth="16" />
                            {byType.map((s, i) => {
                                const len = (s.pct / 100) * C;
                                const el = (
                                    <circle key={s.tipo} cx="50" cy="50" r={R} fill="none"
                                        stroke={COLORS[i % COLORS.length]} strokeWidth="16"
                                        strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-acc} />
                                );
                                acc += len;
                                return el;
                            })}
                        </svg>
                        <ul className="flex-1 space-y-1.5 min-w-0">
                            {byType.map((s, i) => (
                                <li key={s.tipo} className="flex items-center gap-2 text-sm">
                                    <span className="w-3 h-3 rounded-sm shrink-0" style={{ background: COLORS[i % COLORS.length] }} />
                                    <span className="truncate font-medium text-gray-700 flex-1">{s.tipo}</span>
                                    <span className="font-bold text-gray-900">{s.pct.toFixed(1).replace('.', ',')}%</span>
                                    <span className="text-xs text-gray-400 w-24 text-right">{brl(s.valor)}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                )}
            </div>

            {/* LANÇAMENTOS */}
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                <div className="p-5 border-b border-gray-100">
                    <h4 className="font-bold text-gray-800 text-sm uppercase tracking-wide">Lançamentos do período</h4>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full text-left">
                        <thead className="bg-gray-50/50">
                            <tr>
                                <th className="p-3 text-xs font-semibold text-gray-500 uppercase">Data</th>
                                <th className="p-3 text-xs font-semibold text-gray-500 uppercase">Tipo</th>
                                <th className="p-3 text-xs font-semibold text-gray-500 uppercase">Observação</th>
                                <th className="p-3 text-xs font-semibold text-gray-500 uppercase text-right">Valor</th>
                                <th className="p-3"></th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                            {periodRows.length === 0 && (
                                <tr><td colSpan={5} className="p-8 text-center text-gray-400 text-sm">Nenhum lançamento no período.</td></tr>
                            )}
                            {periodRows.map(r => (
                                <tr key={r.id} className="hover:bg-gray-50">
                                    <td className="p-3 text-sm text-gray-600 whitespace-nowrap">{fmtDate(r.data)}</td>
                                    <td className="p-3 text-sm">
                                        {r.movimento === 'entrada'
                                            ? <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-green-100 text-green-700">Entrada</span>
                                            : <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-gray-100 text-gray-700">{r.tipo || 'Sem tipo'}</span>}
                                    </td>
                                    <td className="p-3 text-sm text-gray-500">{r.saida || '—'}</td>
                                    <td className={`p-3 text-sm font-bold text-right whitespace-nowrap ${r.movimento === 'entrada' ? 'text-green-600' : 'text-red-600'}`}>
                                        {r.movimento === 'entrada' ? '+' : '−'} {brl(r.valor)}
                                    </td>
                                    <td className="p-3 text-right">
                                        <button onClick={() => handleDelete(r)} disabled={busy} className="p-1.5 text-gray-300 hover:text-red-600 disabled:opacity-40" title="Excluir e reverter no caixa">
                                            <Trash2 className="w-4 h-4" />
                                        </button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    );
};

export default CashFlowView;
