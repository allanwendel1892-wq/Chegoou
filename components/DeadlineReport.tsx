import React, { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Loader2, MessageCircle } from 'lucide-react';
import { supabase } from '../services/supabaseClient';
import { businessDay, businessDayStart, formatMinutes } from '../services/timesService';
import { prepTimeMinutes } from '../services/salonService';
import { CourierRank, MIN_RANK, Measured, STAGE_LABEL, Stage, isDelivery, measure, rankCouriers } from '../services/deadlineService';
import OrderDetailModal from './OrderDetailModal';

/** Painel Analítico > Atrasos e > Entregadores. Regras em services/deadlineService.ts */

const PERIODS = [
    { id: 'today', label: 'Hoje', days: 1, back: 0 }, { id: 'yesterday', label: 'Ontem', days: 1, back: 1 },
    { id: '7d', label: 'Últimos 7 dias', days: 7, back: 0 }, { id: '30d', label: 'Últimos 30 dias', days: 30, back: 0 },
];
const COLUMNS = 'id,status,origin,timestamp,queuedAt,kitchenReadyAt,readyAt,dispatchedAt,courierDeliveredAt,completedAt,promisedMinutes,travelMinutes,deliveryMethod,deliveryLat,deliveryLng,deliveryAddress,courierId,tripId,customerName,customerPhone,total';
const PAGE = 1000;
const panel = 'bg-white p-5 rounded-xl border border-gray-200';
const parse = (v: any) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const clean = (v: any) => String(v || '').replace(/\(.*?\)/g, '').trim() || 'Cliente sem nome';
const when = (o: any) => new Date(o.queuedAt || o.timestamp).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
const STAGE_COLOR: Record<Stage, string> = { kitchen: 'bg-blue-100 text-blue-900', wait: 'bg-amber-100 text-amber-950', street: 'bg-orange-100 text-orange-950', unknown: 'bg-gray-100 text-gray-800' };
const average = (list: number[]) => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;

const load = async (companyId: string, days: number, back: number) => {
    const first = businessDay(Date.now()) - back - days + 1;
    const from = new Date(businessDayStart(first)).toISOString(), to = new Date(businessDayStart(first + days)).toISOString();
    const rows: any[] = [];
    for (let start = 0; ; start += PAGE) {
        const { data, error } = await supabase.from('orders').select(COLUMNS).eq('companyId', companyId).gte('timestamp', from).lt('timestamp', to).order('id').range(start, start + PAGE - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < PAGE) break;
    }
    const [company, users] = await Promise.all([
        supabase.from('companies').select('estimativaTempo').eq('id', companyId).maybeSingle(),
        supabase.from('users').select('id,name').eq('companyId', companyId).eq('role', 'courier')]);
    // a conta da mesa não tem cozinha própria: quem mede mesa é Cozinha x Entrega
    return { list: measure(rows.filter(o => String(o.origin || '').toLowerCase() !== 'salon'), prepTimeMinutes(company.data)), couriers: new Map<string, string>((users.data || []).map((u: any) => [String(u.id), u.name])) };
};

const Figure: React.FC<{ label: string; value: string; hint?: string }> = ({ label, value, hint }) => (
    <div className={panel}><p className="text-sm text-gray-600">{label}</p><p className="text-3xl font-black text-gray-900 mt-1">{value}</p>{hint && <p className="text-sm text-gray-600 mt-1">{hint}</p>}</div>
);

const DeadlineReport: React.FC<{ companyId: string; mode: 'delays' | 'couriers' }> = ({ companyId, mode }) => {
    const [period, setPeriod] = useState('today');
    const [data, setData] = useState<Awaited<ReturnType<typeof load>> | null>(null);
    const [error, setError] = useState<'nosql' | 'error' | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [stage, setStage] = useState<Stage | 'all'>('all');
    const [sort, setSort] = useState<'pace' | 'time' | 'count'>('pace');
    const [detail, setDetail] = useState<any>(null);

    useEffect(() => {
        let gone = false;
        const p = PERIODS.find(x => x.id === period)!;
        setData(null); setError(null);
        load(companyId, p.days, p.back).then(d => { if (!gone) setData(d); })
            .catch(e => { console.error('Relatório de prazos:', e); if (!gone) setError(/promisedMinutes|travelMinutes/.test(e?.message || '') ? 'nosql' : 'error'); });
        return () => { gone = true; };
    }, [companyId, period, attempt]);

    const list = data?.list || [];
    const late = useMemo(() => list.filter(m => m.late > 0).sort((a, b) => b.late - a.late), [list]);
    const ranks = useMemo(() => rankCouriers(list), [list]);
    const nameOf = (id?: string | null) => id ? data?.couriers.get(String(id)) || 'Entregador removido' : 'Sem entregador';

    const open = async (id: string) => {
        const { data: row, error } = await supabase.from('orders').select('*').eq('id', id).maybeSingle();
        if (error || !row) alert('Não foi possível abrir o pedido. Tente de novo.'); else setDetail(row);
    };

    const delays = () => {
        if (!list.length) return <p className={`${panel} text-sm text-gray-700`}>Nenhum pedido terminado neste período.</p>;
        const causes = (Object.keys(STAGE_LABEL) as Stage[]).map(s => ({ s, n: late.filter(m => m.stage === s).length })).filter(x => x.n).sort((a, b) => b.n - a.n);
        const shown = stage === 'all' ? late : late.filter(m => m.stage === stage);
        return (
            <>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <Figure label="Pedidos atrasados" value={`${late.length} de ${list.length}`} hint={`${Math.round(late.length / list.length * 100)}% dos pedidos terminados`} />
                    <Figure label="Atraso médio" value={formatMinutes(average(late.map(m => m.late)))} hint={late.length ? 'Só entre os atrasados' : undefined} />
                    <Figure label="Maior atraso" value={late.length ? formatMinutes(late[0].late) : '--'} hint={late.length ? `#${late[0].order.id.slice(-4)}, ${clean((late[0].order as any).customerName)}` : undefined} />
                </div>
                {late.length === 0 ? <p className="text-sm font-bold text-green-900 bg-green-50 border border-green-200 rounded-xl p-4">Nenhum pedido passou do prazo neste período.</p> : (
                    <>
                        <div className={panel}>
                            <h3 className="font-bold text-gray-900">Em que etapa atrasou</h3>
                            <p className="text-sm text-gray-600 mt-0.5">A etapa que mais passou da parte dela no prazo. Toque para filtrar a lista.</p>
                            <div className="mt-3 space-y-2">
                                {causes.map(({ s, n }) => (
                                    <button key={s} onClick={() => setStage(v => v === s ? 'all' : s)} aria-pressed={stage === s} className={`w-full flex items-center gap-3 rounded-lg p-2 text-left text-sm ${stage === s ? 'bg-gray-100 ring-1 ring-gray-400' : 'hover:bg-gray-50'}`}>
                                        <span className="w-32 shrink-0 font-bold text-gray-800">{STAGE_LABEL[s]}</span>
                                        <span className="flex-1 h-3 bg-gray-100 rounded-full overflow-hidden"><span className="block h-full bg-red-600 rounded-full" style={{ width: `${n / causes[0].n * 100}%` }} /></span>
                                        <span className="w-24 shrink-0 text-right tabular-nums text-gray-800"><b>{n}</b> ({Math.round(n / late.length * 100)}%)</span>
                                    </button>
                                ))}
                            </div>
                        </div>
                        <div className={panel}>
                            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                                <h3 className="font-bold text-gray-900">{stage === 'all' ? 'Pedidos atrasados' : `Atrasados: ${STAGE_LABEL[stage]}`} ({shown.length})</h3>
                                {stage !== 'all' && <button onClick={() => setStage('all')} className="text-sm font-bold text-red-700 underline py-1">Ver todos</button>}
                            </div>
                            <ul className="divide-y divide-gray-200">{shown.map(m => <LateRow key={m.order.id} m={m} courier={nameOf(m.order.courierId)} onOpen={() => open(m.order.id)} />)}</ul>
                        </div>
                    </>
                )}
            </>
        );
    };

    const couriers = () => {
        const rank = ranks.filter(r => r.measured >= MIN_RANK), few = ranks.filter(r => r.measured < MIN_RANK);
        const value = (r: CourierRank) => sort === 'count' ? -r.deliveries : sort === 'time' ? r.perDelivery ?? Infinity : r.pace ?? Infinity;
        rank.sort((a, b) => value(a) - value(b) || (a.perDelivery ?? 0) - (b.perDelivery ?? 0));
        if (!ranks.length) return <p className={`${panel} text-sm text-gray-700`}>Nenhuma entrega com entregador neste período.</p>;
        const pace = (r: CourierRank) => r.pace === null ? 'Sem previsão para comparar' : Math.abs(r.pace - 1) < 0.05 ? 'No tempo previsto' : `${Math.round(Math.abs(r.pace - 1) * 100)}% mais ${r.pace < 1 ? 'rápido' : 'lento'} que o previsto`;
        return (
            <div className={panel}>
                <div className="flex flex-wrap items-end justify-between gap-3">
                    <h3 className="font-bold text-gray-900">Ranking de entregadores</h3>
                    <label className="text-sm font-bold text-gray-700">Ordenar por
                        <select value={sort} onChange={e => setSort(e.target.value as any)} className="ml-2 border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white font-normal">
                            <option value="pace">Ritmo, pela distância</option><option value="time">Tempo médio por entrega</option><option value="count">Mais entregas</option>
                        </select>
                    </label>
                </div>
                <ol className="mt-3 divide-y divide-gray-200">
                    {rank.map((r, i) => (
                        <li key={r.id} className="py-4 flex items-start gap-3">
                            <span className={`w-9 h-9 rounded-full font-black flex items-center justify-center shrink-0 ${i === 0 ? 'bg-amber-300 text-amber-950' : 'bg-gray-200 text-gray-800'}`}>{i + 1}</span>
                            <div className="min-w-0 flex-1">
                                <p className="font-bold text-gray-900 break-words">{nameOf(r.id)}</p>
                                <p className={`text-sm font-bold ${r.pace === null || Math.abs(r.pace - 1) < 0.05 ? 'text-gray-700' : r.pace < 1 ? 'text-green-700' : 'text-red-700'}`}>{pace(r)}</p>
                                <dl className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm">
                                    {[['Entregas', r.deliveries], ['Tempo médio por entrega', formatMinutes(r.perDelivery)], ['Chegaram no prazo', `${r.onTime} de ${r.marked}`], ['Atrasos na rua', r.streetLate]].map(([k, v]) => <div key={k}><dt className="text-gray-600">{k}</dt><dd className="font-bold text-gray-900">{v}</dd></div>)}
                                </dl>
                                {r.unreliable > 0 && <p className="text-sm text-amber-900 mt-2">{r.unreliable === 1 ? '1 entrega ficou' : `${r.unreliable} entregas ficaram`} fora da média: não marcou, ou marcou fora de hora.</p>}
                            </div>
                        </li>
                    ))}
                </ol>
                {rank.length === 0 && <p className="text-sm text-gray-700 mt-2">Ainda não há entregador com {MIN_RANK} entregas marcadas neste período. Escolha um período maior.</p>}
                {few.length > 0 && <div className="mt-4 pt-4 border-t border-gray-200"><h4 className="text-sm font-bold text-gray-700">Poucas entregas para comparar</h4>{few.map(r => <p key={r.id} className="text-sm text-gray-700 mt-1"><b>{nameOf(r.id)}</b>: {r.measured} de {r.deliveries} com horário válido{r.perDelivery !== null && `, média de ${formatMinutes(r.perDelivery)}`}</p>)}</div>}
                <p className="text-sm text-gray-600 mt-4 pt-4 border-t border-gray-200">O tempo de cada entrega vai da saída, ou do cliente anterior, até ele marcar "Entreguei ao cliente". O ritmo compara com o caminho previsto, para quem pega bairro longe não sair prejudicado. Atraso da cozinha não conta contra o entregador no ritmo.</p>
            </div>
        );
    };

    return (
        <div className="space-y-4">
            <div className={panel}>
                <label htmlFor="deadline-period" className="block text-sm font-bold text-gray-700 mb-1">Período</label>
                <select id="deadline-period" value={period} onChange={e => { setPeriod(e.target.value); setStage('all'); }} className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">{PERIODS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</select>
                <p className="text-sm text-gray-600 mt-2">O dia vai das 5h às 5h. O prazo é o "Prazo de entrega" do Kanban que valia quando o pedido chegou{list.some(m => !m.order.promisedMinutes) ? '. Pedidos anteriores a este controle usam o prazo atual' : ''}.</p>
            </div>
            {error === 'nosql' ? <p className="text-sm font-bold text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-4">Falta executar no banco o SQL 20270102_prazos_pedidos.sql.</p>
                : error ? <div className={panel}><p className="text-sm text-gray-700 mb-3">Não foi possível carregar o relatório.</p><button onClick={() => setAttempt(a => a + 1)} className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-bold">Tentar de novo</button></div>
                    : !data ? <div className="py-16 flex justify-center"><Loader2 className="w-8 h-8 animate-spin text-red-600" /></div> : mode === 'delays' ? delays() : couriers()}
            {detail && <OrderDetailModal order={detail} onClose={() => setDetail(null)} />}
        </div>
    );
};

const LateRow: React.FC<{ m: Measured<any>; courier: string; onOpen: () => void }> = ({ m, courier, onOpen }) => {
    const o = m.order, a = parse(o.deliveryAddress), phone = String(o.customerPhone || '').replace(/\D/g, ''), delivery = isDelivery(o);
    const parts = [['Cozinha', m.kitchen], ...(delivery ? [['Esperando sair', m.wait], ['Na rua', m.street]] : [])] as [string, number | null][];
    return (
        <li className="py-4">
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <p className="font-bold text-gray-900 break-words">#{o.id.slice(-4)} {clean(o.customerName)}</p>
                    <p className="text-sm text-gray-600 break-words">{when(o)}, {delivery ? a?.neighborhood || 'bairro não informado' : 'retirada'}{delivery && `, ${courier}`}</p>
                </div>
                <div className="text-right shrink-0"><p className="text-lg font-black text-red-700">+{formatMinutes(m.late)}</p>{m.stage && <span className={`inline-block px-2 py-0.5 rounded text-xs font-bold ${STAGE_COLOR[m.stage]}`}>{STAGE_LABEL[m.stage]}</span>}</div>
            </div>
            <p className="text-sm text-gray-800 mt-2">Prazo de {m.promise} min, levou <b>{formatMinutes(m.took)}</b>. {parts.map(([k, v]) => `${k}: ${formatMinutes(v)}`).join(', ')}.</p>
            {!m.exact && <p className="text-sm text-amber-900 mt-1">O entregador não marcou a entrega. A hora usada é a da conclusão no caixa, então o atraso real pode ser menor.</p>}
            <div className="flex flex-wrap gap-2 mt-2">
                <button onClick={onOpen} className="px-3 py-2 rounded-lg border border-gray-300 text-sm font-bold text-gray-800 flex items-center gap-1 hover:bg-gray-50">Ver pedido <ChevronRight className="w-4 h-4" /></button>
                {phone.length >= 10 && <a href={`https://wa.me/${phone}`} target="_blank" rel="noopener noreferrer" className="px-3 py-2 rounded-lg border border-gray-300 text-sm font-bold text-gray-800 flex items-center gap-1.5 hover:bg-gray-50"><MessageCircle className="w-4 h-4 text-green-700" /> {phone}</a>}
            </div>
        </li>
    );
};
export default DeadlineReport;
