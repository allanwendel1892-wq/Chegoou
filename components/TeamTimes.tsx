import React, { useEffect, useMemo, useState } from 'react';
import { Bike, CheckCircle2, ChefHat, Clock, Loader2, Timer, TriangleAlert } from 'lucide-react';
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { supabase } from '../services/supabaseClient';
import { isMissingSql } from '../services/salonService';
import { Metric, OrderTime, average, businessDay, businessDayLabel, businessDayStart, fetchTimes, formatMinutes, localHour } from '../services/timesService';

/** Painel Analítico > Cozinha x Entrega: mostra qual equipe está segurando os pedidos. */

const KITCHEN = '#2563eb', DELIVERY = '#ea580c';
const PERIODS = [
    { id: 'today', label: 'Hoje', days: 1, back: 0 },
    { id: 'yesterday', label: 'Ontem', days: 1, back: 1 },
    { id: '7d', label: 'Últimos 7 dias', days: 7, back: 0 },
    { id: '30d', label: 'Últimos 30 dias', days: 30, back: 0 },
];
const KIND_LABEL = { delivery: 'Entrega', pickup: 'Retirada e balcão', table: 'Mesa' } as const;
interface Goals { kitchen: number; delivery: number; }
const MIN_ORDERS = 5; // menos que isso não sustenta conclusão

const panel = 'bg-white p-5 rounded-xl border border-gray-200';

/** Meta do geral: na entrega soma as duas equipes; nos outros, só a cozinha. */
const goalFor = (o: OrderTime, metric: Metric, g: Goals) => metric === 'kitchen' ? g.kitchen : metric === 'delivery' ? g.delivery : o.kind === 'delivery' ? g.kitchen + g.delivery : g.kitchen;
const withinGoal = (list: OrderTime[], metric: Metric, g: Goals) => {
    const valid = list.filter(o => average([o], metric).count === 1);
    return valid.length ? Math.round(valid.filter(o => o[metric]! <= goalFor(o, metric, g)).length / valid.length * 100) : null;
};

const diagnose = (list: OrderTime[], g: Goals): { ok: boolean | null; title: string; text: string } => {
    const kitchen = average(list, 'kitchen'), delivery = average(list, 'delivery'), wait = average(list, 'wait'), route = average(list, 'route');
    if (kitchen.count < MIN_ORDERS && delivery.count < MIN_ORDERS) return { ok: null, title: 'Ainda não dá para concluir', text: `São necessários pelo menos ${MIN_ORDERS} pedidos medidos no período.` };
    const over = (avg: number | null, count: number, goal: number) => avg !== null && count >= MIN_ORDERS ? avg / goal - 1 : 0;
    const k = over(kitchen.avg, kitchen.count, g.kitchen), d = over(delivery.avg, delivery.count, g.delivery);
    const kText = `A cozinha leva ${formatMinutes(kitchen.avg)}, para uma meta de ${g.kitchen} min.`;
    const cause = wait.avg === null || route.avg === null ? ''
        : wait.avg > route.avg ? ` O pedido pronto espera ${formatMinutes(wait.avg)} para sair, mais do que os ${formatMinutes(route.avg)} na rua. Isso indica falta de entregador ou demora no despacho.`
            : ` A maior parte é na rua (${formatMinutes(route.avg)}). Vale rever rotas, distância e quantos pedidos saem por viagem.`;
    const dText = `A entrega leva ${formatMinutes(delivery.avg)} depois de pronto, para uma meta de ${g.delivery} min.${cause}`;
    if (k <= 0 && d <= 0) return { ok: true, title: 'Dentro da meta', text: [kitchen.count >= MIN_ORDERS ? kText : 'Há poucos pedidos medidos na cozinha para avaliar.', delivery.count >= MIN_ORDERS ? `A entrega leva ${formatMinutes(delivery.avg)}, para uma meta de ${g.delivery} min.` : 'Há poucas entregas medidas para avaliar.'].join(' ') };
    if (k > 0 && d > 0) return { ok: false, title: k >= d ? 'As duas equipes estão acima da meta. Comece pela cozinha' : 'As duas equipes estão acima da meta. Comece pela entrega', text: `${kText} ${dText}` };
    return k > 0 ? { ok: false, title: 'Reforce a cozinha', text: kText } : { ok: false, title: 'Reforce a entrega', text: dText };
};

const TeamTimes: React.FC<{ companyId: string; managerPin: string }> = ({ companyId, managerPin }) => {
    const [period, setPeriod] = useState('today');
    const [data, setData] = useState<{ current: OrderTime[]; previous: OrderTime[]; first: number; days: number } | null>(null);
    const [status, setStatus] = useState<'loading' | 'ready' | 'nosql' | 'error'>('loading');
    const [attempt, setAttempt] = useState(0);
    const [goals, setGoals] = useState<Goals>({ kitchen: 30, delivery: 30 });
    const [form, setForm] = useState({ kitchen: '30', delivery: '30' });
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        supabase.from('time_goals').select('kitchen, delivery').eq('companyId', companyId).maybeSingle().then(({ data }) => {
            if (data) { setGoals(data as Goals); setForm({ kitchen: String(data.kitchen), delivery: String(data.delivery) }); }
        });
    }, [companyId]);

    useEffect(() => {
        let cancelled = false;
        const { days, back } = PERIODS.find(p => p.id === period)!;
        const first = businessDay(Date.now()) - back - days + 1;
        setStatus('loading');
        fetchTimes(companyId, businessDayStart(first - days), businessDayStart(first + days)).then(list => {
            if (cancelled) return;
            const cut = businessDayStart(first);
            setData({ first, days, current: list.filter(o => Date.parse(o.started) >= cut), previous: list.filter(o => Date.parse(o.started) < cut) });
            setStatus('ready');
        }).catch(e => { if (!cancelled) setStatus(isMissingSql(e) ? 'nosql' : 'error'); });
        return () => { cancelled = true; };
    }, [companyId, period, attempt]);

    const saveGoals = async (e: React.FormEvent) => {
        e.preventDefault();
        const next = { kitchen: Number(form.kitchen), delivery: Number(form.delivery) };
        if (!Object.values(next).every(v => Number.isInteger(v) && v >= 1 && v <= 240)) { alert('Use minutos inteiros, de 1 a 240.'); return; }
        setSaving(true);
        const { error } = await supabase.rpc('time_goals_save', { p_company: companyId, p_manager: managerPin, p_kitchen: next.kitchen, p_delivery: next.delivery });
        setSaving(false);
        if (error) alert('Não foi possível salvar as metas: ' + error.message); else setGoals(next);
    };

    const current = data?.current || [];
    // Um dia: por hora do pedido, começando às 5h. Vários dias: por dia de trabalho
    const byHour = useMemo(() => Array.from({ length: 24 }, (_, i) => (i + 5) % 24).map(h => {
        const list = current.filter(o => localHour(o.started) === h);
        return { label: `${String(h).padStart(2, '0')}h`, orders: list.length, kitchen: average(list, 'kitchen').avg, delivery: average(list, 'delivery').avg };
    }).filter(r => r.orders > 0), [current]);
    const byDay = useMemo(() => !data ? [] : Array.from({ length: data.days }, (_, i) => data.first + i).map(day => {
        const list = current.filter(o => businessDay(Date.parse(o.started)) === day);
        return { label: businessDayLabel(day), orders: list.length, kitchen: average(list, 'kitchen').avg, delivery: average(list, 'delivery').avg };
    }), [data, current]);

    if (status === 'nosql') return <p className="text-sm font-bold text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-4">Os tempos por equipe ainda não são gravados: falta executar no banco o SQL 20261230_tempos_cozinha_entrega.sql.</p>;

    const diagnosis = diagnose(current, goals);
    const chart = data && data.days > 1 ? byDay : byHour;
    const skipped = current.filter(o => o.done && !o.ready).length;
    const wait = average(current, 'wait'), route = average(current, 'route');
    const cards: { metric: Metric; title: string; hint: string; Icon: any; goal: string }[] = [
        { metric: 'kitchen', title: 'Cozinha', hint: 'Do pedido até ficar pronto', Icon: ChefHat, goal: `${goals.kitchen} min` },
        { metric: 'delivery', title: 'Entrega', hint: 'De pronto até concluído', Icon: Bike, goal: `${goals.delivery} min` },
        { metric: 'total', title: 'Geral', hint: 'Quanto o cliente esperou: entrega até concluir, retirada e mesa até ficar pronto', Icon: Timer, goal: `${goals.kitchen + goals.delivery} min na entrega, ${goals.kitchen} min nos demais` },
    ];
    const cell = (value: number | null, goal: number) => (
        <td className={`py-2.5 text-right tabular-nums ${value !== null && value > goal ? 'font-bold text-red-700' : 'text-gray-800'}`}>{formatMinutes(value)}{value !== null && value > goal && <span className="sr-only"> acima da meta</span>}</td>
    );

    return (
        <div className="space-y-6">
            <div className={`${panel} flex flex-wrap items-end justify-between gap-4`}>
                <div>
                    <label htmlFor="times-period" className="block text-sm font-bold text-gray-700 mb-1">Período</label>
                    <select id="times-period" value={period} onChange={e => setPeriod(e.target.value)} className="border border-gray-300 rounded-lg px-3 py-2 text-sm bg-white">
                        {PERIODS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                    </select>
                    <p className="text-xs text-gray-600 mt-1">O dia vai das 5h às 5h do dia seguinte.</p>
                </div>
                <form onSubmit={saveGoals} className="flex flex-wrap items-end gap-3">
                    {([['kitchen', 'Meta da cozinha'], ['delivery', 'Meta da entrega']] as const).map(([key, label]) => (
                        <label key={key} className="text-sm font-bold text-gray-700">{label}
                            <span className="flex items-center gap-1 mt-1 font-normal"><input inputMode="numeric" value={form[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value.replace(/\D/g, '') }))} className="w-20 border border-gray-300 rounded-lg px-3 py-2 text-sm font-bold" /> min</span>
                        </label>
                    ))}
                    <button disabled={saving || (Number(form.kitchen) === goals.kitchen && Number(form.delivery) === goals.delivery)} className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-bold disabled:opacity-40">Salvar metas</button>
                </form>
            </div>

            {status === 'loading' && <div className="py-16 flex justify-center"><Loader2 className="w-8 h-8 animate-spin text-red-600" /></div>}
            {status === 'error' && <div className={panel}><p className="text-sm text-gray-700 mb-3">Não foi possível carregar os tempos.</p><button onClick={() => setAttempt(a => a + 1)} className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm font-bold">Tentar de novo</button></div>}
            {status === 'ready' && (
                <>
                    <div className={`rounded-xl border p-5 flex gap-3 ${diagnosis.ok === null ? 'bg-gray-50 border-gray-200' : diagnosis.ok ? 'bg-green-50 border-green-200' : 'bg-amber-50 border-amber-300'}`}>
                        {diagnosis.ok === null ? <Clock className="w-6 h-6 shrink-0 text-gray-600" /> : diagnosis.ok ? <CheckCircle2 className="w-6 h-6 shrink-0 text-green-700" /> : <TriangleAlert className="w-6 h-6 shrink-0 text-amber-700" />}
                        <div><h3 className="font-bold text-lg text-gray-900">{diagnosis.title}</h3><p className="text-sm text-gray-700 mt-1 max-w-3xl">{diagnosis.text}</p></div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        {cards.map(({ metric, title, hint, Icon, goal }) => {
                            const now = average(current, metric), before = average(data!.previous, metric), inGoal = withinGoal(current, metric, goals);
                            const diff = now.avg !== null && before.avg !== null ? Math.round(now.avg - before.avg) : null;
                            return (
                                <div key={metric} className={panel}>
                                    <h3 className="font-bold text-gray-800 flex items-center gap-2"><Icon className="w-5 h-5 text-gray-600" /> {title}</h3>
                                    <p className="text-3xl font-black text-gray-900 mt-2">{formatMinutes(now.avg)}</p>
                                    <p className="text-sm text-gray-700 mt-1">{now.count} {now.count === 1 ? 'pedido medido' : 'pedidos medidos'}{inGoal !== null && <>, <b>{inGoal}% dentro da meta</b></>}</p>
                                    {diff !== null && <p className={`text-sm font-bold mt-1 ${diff > 0 ? 'text-red-700' : diff < 0 ? 'text-green-700' : 'text-gray-600'}`}>{diff === 0 ? 'Igual ao período anterior' : `${Math.abs(diff)} min mais ${diff > 0 ? 'lento' : 'rápido'} que o período anterior`}</p>}
                                    <p className="text-xs text-gray-600 mt-3">{hint}. Meta: {goal}.</p>
                                </div>
                            );
                        })}
                    </div>
                    {skipped > 0 && <p className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-xl p-3">{skipped === 1 ? '1 pedido foi concluído' : `${skipped} pedidos foram concluídos`} sem hora de "Pronto" e não {skipped === 1 ? 'entra' : 'entram'} na média da cozinha. São pedidos anteriores a esta medição ou que pularam essa etapa no Kanban.</p>}

                    <div className={panel}>
                        <h3 className="font-bold text-gray-800">{data!.days > 1 ? 'Tempo médio por dia' : 'Tempo médio por hora do pedido'}</h3>
                        <p className="text-sm text-gray-600 mb-4">Em minutos</p>
                        {chart.some(r => r.kitchen !== null || r.delivery !== null) ? (
                            <ResponsiveContainer width="100%" height={280}>
                                <LineChart data={chart} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                                    <CartesianGrid vertical={false} stroke="#e5e7eb" />
                                    <XAxis dataKey="label" tick={{ fontSize: 12, fill: '#4b5563' }} tickLine={false} axisLine={{ stroke: '#d1d5db' }} />
                                    <YAxis tick={{ fontSize: 12, fill: '#4b5563' }} tickLine={false} axisLine={false} width={36} allowDecimals={false} />
                                    <Tooltip formatter={(v: any) => formatMinutes(Number(v))} labelFormatter={(l, p: any) => `${l}: ${p?.[0]?.payload?.orders ?? 0} pedidos`} />
                                    <Legend formatter={v => <span style={{ color: '#374151' }}>{v}</span>} />
                                    <Line dataKey="kitchen" name="Cozinha" stroke={KITCHEN} strokeWidth={2} dot={{ r: 4, fill: KITCHEN }} connectNulls isAnimationActive={false} />
                                    <Line dataKey="delivery" name="Entrega" stroke={DELIVERY} strokeWidth={2} dot={{ r: 4, fill: DELIVERY }} connectNulls isAnimationActive={false} />
                                </LineChart>
                            </ResponsiveContainer>
                        ) : <p className="py-10 text-center text-sm text-gray-600">Nenhum pedido medido neste período.</p>}
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
                        <div className={panel}>
                            <h3 className="font-bold text-gray-800">Onde reforçar por horário</h3>
                            <p className="text-sm text-gray-600 mb-3">Em vermelho, acima da meta.</p>
                            <table className="w-full text-sm">
                                <thead><tr className="text-gray-600 border-b border-gray-200"><th className="py-2 text-left">Hora do pedido</th><th className="text-right">Pedidos</th><th className="text-right">Cozinha</th><th className="text-right">Entrega</th></tr></thead>
                                <tbody className="divide-y divide-gray-100">{byHour.map(r => <tr key={r.label}><td className="py-2.5 font-bold text-gray-800">{r.label}</td><td className="text-right tabular-nums">{r.orders}</td>{cell(r.kitchen, goals.kitchen)}{cell(r.delivery, goals.delivery)}</tr>)}</tbody>
                            </table>
                        </div>
                        <div className="space-y-4">
                            <div className={panel}>
                                <h3 className="font-bold text-gray-800 mb-3">O que compõe a entrega</h3>
                                <dl className="text-sm divide-y divide-gray-100">
                                    <div className="flex justify-between gap-4 py-2.5"><dt className="text-gray-700">Pronto, esperando sair</dt><dd className="font-bold">{formatMinutes(wait.avg)}</dd></div>
                                    <div className="flex justify-between gap-4 py-2.5"><dt className="text-gray-700">Na rua, até concluir</dt><dd className="font-bold">{formatMinutes(route.avg)}</dd></div>
                                </dl>
                            </div>
                            <div className={panel}>
                                <h3 className="font-bold text-gray-800 mb-3">Cozinha por tipo de pedido</h3>
                                <dl className="text-sm divide-y divide-gray-100">
                                    {(Object.keys(KIND_LABEL) as OrderTime['kind'][]).map(kind => {
                                        const a = average(current.filter(o => o.kind === kind), 'kitchen');
                                        return <div key={kind} className="flex justify-between gap-4 py-2.5"><dt className="text-gray-700">{KIND_LABEL[kind]} ({a.count})</dt><dd className="font-bold">{formatMinutes(a.avg)}</dd></div>;
                                    })}
                                </dl>
                            </div>
                        </div>
                    </div>
                </>
            )}
        </div>
    );
};

export default TeamTimes;
