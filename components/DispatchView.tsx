import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, Bike, ChefHat, Crosshair, Loader2, MapPin, Route } from 'lucide-react';
import { Company, Order } from '../types';
import { supabase } from '../services/supabaseClient';
import { isMissingSql } from '../services/salonService';
import { notifyCustomerWhatsApp } from '../services/notifyService';
import { Point, findAddress, isDeliveryOrder, orderPoint, routeLine, travelMinutes, useTravelTimes } from '../services/mapsService';
import { MAX_ORDERS, STOP_MINUTES, TURNAROUND, planTrips, simulate } from '../services/dispatchPlan';
import { prepTimeMinutes } from '../services/salonService';
import { Metric, OrderTime, average, businessDay, businessDayStart, fetchTimes, formatMinutes, useTodayTimes } from '../services/timesService';
import type { MapPin } from './RouteMap';

const RouteMap = lazy(() => import('./RouteMap'));

/** Fila de entregadores, sugestão de quem sai com quais pedidos e mapa. Regras em services/dispatchPlan.ts */

export type ShiftStatus = 'available' | 'out' | 'returning' | 'off';
export interface QueueCourier { id: string; name: string; status: ShiftStatus; queuedAt: string | null; lat: number | null; lng: number | null; positionAge: number | null; }
interface Board { store: Point | null; couriers: QueueCourier[]; }

const FRESH = 180; // segundos: mais velha que isso, a posição não serve para prever chegada
const queuedMs = (o: Order) => Date.parse((o as any).queuedAt || '') || new Date(o.timestamp).getTime();
const shortId = (o: Order) => '#' + o.id.slice(-4);
const customer = (o: Order) => String(o.customerName || '').replace(/\(.*?\)/g, '').trim();
const district = (o: Order) => o.deliveryAddress?.neighborhood || 'bairro não informado';
const plainText = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const ago = (s: number) => s < 60 ? 'agora' : s < 3600 ? `há ${Math.floor(s / 60)} min` : `há ${Math.floor(s / 3600)} h`;

export const useDispatchBoard = (companyId: string, secret: string, enabled: boolean) => {
    const [board, setBoard] = useState<Board | null>(null);
    const [error, setError] = useState<'nosql' | string | null>(null);
    const load = useCallback(async () => {
        const { data, error } = await supabase.rpc('dispatch_board', { p_company: companyId, p_secret: secret });
        if (error) { setError(isMissingSql(error) ? 'nosql' : error.message); return; }
        setBoard(data as Board); setError(null);
    }, [companyId, secret]);
    useEffect(() => {
        if (!enabled) return;
        load();
        const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 8000);
        return () => clearInterval(t);
    }, [load, enabled]);
    return { board, error, reload: load };
};

const card = 'bg-white rounded-xl border border-gray-200';

const DispatchView: React.FC<{ company: Company; orders: Order[]; secret: string }> = ({ company, orders, secret }) => {
    const { board, error, reload } = useDispatchBoard(company.id, secret, true);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
    const [courierId, setCourierId] = useState('');             // vazio = o próximo da fila
    const [manual, setManual] = useState<string[] | null>(null); // null = usa a sugestão
    const [travel, setTravel] = useState<{ key: string; ids: string[]; minutes: number[][]; exact: boolean } | null>(null);
    const [eta, setEta] = useState<Record<string, number>>({});
    const [line, setLine] = useState<[number, number][]>([]);
    const [addressPoint, setAddressPoint] = useState<Point | null>(null);

    const deliveries = useMemo(() => orders.filter(isDeliveryOrder), [orders]);
    const isReady = (o: Order) => o.status === 'ready' || o.status === 'waiting_courier';
    // Prontos e em preparo, do mais antigo
    const active = useMemo(() => deliveries.filter(o => isReady(o) || o.status === 'preparing').sort((a, b) => queuedMs(a) - queuedMs(b)), [deliveries]);
    const ready = active.filter(isReady);

    // Os quatro tempos: a estimativa do restaurante é o teto; as médias vêm do controle "Tempo médio hoje".
    // Com menos de 3 pedidos hoje, usa os últimos 7 dias
    const [now, setNow] = useState(Date.now());
    useEffect(() => { const t = setInterval(() => setNow(Date.now()), 20000); return () => clearInterval(t); }, []);
    const { times: today } = useTodayTimes(company.id, active.map(o => o.id + o.status).join(), true);
    const [week, setWeek] = useState<OrderTime[]>([]);
    useEffect(() => {
        let gone = false;
        const start = businessDayStart(businessDay(Date.now()));
        fetchTimes(company.id, start - 7 * 86400000, start).then(list => { if (!gone) setWeek(list); }).catch(() => { /* segue só com as de hoje */ });
        return () => { gone = true; };
    }, [company.id]);
    const ceiling = prepTimeMinutes(company);
    const means = useMemo(() => {
        const of = (metric: Metric) => {
            const a = average(today, metric);
            if (a.count >= 3) return { value: a.avg, today: true };
            const b = average(week, metric);
            return { value: b.count >= 3 ? b.avg : null, today: false };
        };
        // o ritmo da cozinha muda na noite: valem os 10 últimos prontos
        const recent = average(today.filter(o => o.ready).sort((a, b) => Date.parse(b.ready!) - Date.parse(a.ready!)).slice(0, 10), 'kitchen');
        return { kitchen: recent.count >= 3 ? { value: recent.avg, today: true } : of('kitchen'), delivery: of('delivery'), route: of('route'), total: of('total') };
    }, [today, week]);
    const late = means.total.today && means.total.value !== null && means.total.value > ceiling;
    const kitchen = means.kitchen.value ?? ceiling * 0.5;
    const minutesSince = (at: number) => Math.max(0, (now - at) / 60000);
    /** Hora em que chegou + média da cozinha. Passou um pouco: está saindo. Passou muito: não dá para contar com ele. */
    const cookLeft = (o: Order) => {
        if (isReady(o)) return 0;
        const left = Math.ceil(kitchen - minutesSince(queuedMs(o)));
        return left >= 1 ? left : left > -5 ? 2 : 6;
    };
    const readySince = (o: Order) => Date.parse((o as any).kitchenReadyAt || o.readyAt || '') || now;

    // Sem posição válida no cadastro, procura o endereço da loja
    const needsStore = !!board && !board.store;
    useEffect(() => { if (needsStore) findAddress(company.address?.city || '', company.address).then(setAddressPoint); }, [needsStore, company.address?.city, company.address?.street, company.address?.number]);
    const store = board?.store || addressPoint;
    const storeKey = store ? `${store.lat},${store.lng}` : '';

    const couriers = board?.couriers || [];
    const queue = couriers.filter(c => c.status === 'available');
    const returning = couriers.filter(c => c.status === 'returning').sort((a, b) => (eta[a.id] ?? Infinity) - (eta[b.id] ?? Infinity));
    const out = couriers.filter(c => c.status === 'out');
    const off = couriers.filter(c => c.status === 'off');

    // Tempos entre a loja e os pedidos
    const placed = useMemo(() => active.slice(0, 20).map(o => {
        // Sem localização: usa a de outro pedido do mesmo bairro, para poder juntar os dois
        const same = (x: Order) => x !== o && !!o.deliveryAddress?.neighborhood && plainText(x.deliveryAddress?.neighborhood || '') === plainText(o.deliveryAddress.neighborhood);
        const near = orderPoint(o, store) ? null : active.find(x => same(x) && orderPoint(x, store));
        return { id: o.id, point: orderPoint(o, store) || (near && orderPoint(near, store)) };
    }).filter((x): x is { id: string; point: Point } => !!x.point), [active, storeKey]);
    const travelKey = storeKey + '|' + placed.map(p => `${p.id}@${p.point.lat},${p.point.lng}`).join('|');
    useEffect(() => {
        if (!store) { setTravel(null); return; }
        let gone = false;
        travelMinutes([store, ...placed.map(p => p.point)]).then(r => { if (!gone) setTravel({ key: travelKey, ids: placed.map(p => p.id), ...r }); });
        return () => { gone = true; };
    }, [travelKey]);
    const times = travel?.key === travelKey ? travel : null;
    const nodeOf = (id: string) => { const i = times ? times.ids.indexOf(id) : -1; return i < 0 ? null : i + 1; };

    // Em quantos minutos volta quem está na rua ou voltando: pela posição; sem ela, pela hora da saída
    const stopsOf = (c: QueueCourier) => deliveries.filter(o => o.courierId === c.id && o.status === 'delivering' && !o.courierDeliveredAt).sort((a, b) => (a.tripStop ?? 99) - (b.tripStop ?? 99)).slice(0, 4);
    const away = [...out, ...returning].slice(0, 8).map(c => {
        const stops = stopsOf(c), places = stops.map(o => orderPoint(o, store)).filter((p): p is Point => !!p);
        const fresh = c.lat !== null && c.lng !== null && (c.positionAge ?? Infinity) <= FRESH ? { lat: c.lat!, lng: c.lng! } : null;
        const left = Math.min(...stops.map(o => Date.parse((o as any).dispatchedAt || '') || now), now);
        return { id: c.id, returning: c.status === 'returning', stops: stops.length, places, fresh, left };
    });
    const awayKey = storeKey + '|' + away.map(a => `${a.id}:${a.stops}:${a.fresh ? `${a.fresh.lat.toFixed(3)},${a.fresh.lng.toFixed(3)}` : a.left}:${a.places.map(p => `${p.lat},${p.lng}`).join(';')}`).join('|');
    useEffect(() => {
        if (!store || !away.length) { setEta({}); return; }
        let gone = false;
        const at = Date.now();
        Promise.all(away.map(async a => {
            if (!a.fresh && (a.returning || a.places.length < a.stops)) return [a.id, null] as const;
            const points = [a.fresh || store, ...a.places, store];
            const { minutes } = await travelMinutes(points);
            const road = points.slice(1).reduce((sum, _, n) => sum + minutes[n][n + 1], 0) + a.places.length * STOP_MINUTES;
            return [a.id, { until: (a.fresh ? at : a.left) + road * 60000 }] as const;
        })).then(list => { if (!gone) setEta(Object.fromEntries(list.filter(x => x[1]).map(x => [x[0], x[1]!.until]))); });
        return () => { gone = true; };
    }, [awayKey]);
    const backIn = (c: QueueCourier): number => {
        if (eta[c.id]) return Math.max(1, Math.round((eta[c.id] - now) / 60000));
        if (c.status === 'returning') return 5;
        // sem posição nem endereço: média de rua por entrega
        const a = away.find(x => x.id === c.id), street = means.route.value ?? (means.delivery.value ?? 20) * 0.6;
        return Math.max(3, Math.round(street * 1.5 * Math.max(1, a?.stops || 1) - minutesSince(a?.left ?? now)));
    };

    // Próximas saídas. Entregador escolhido na mão vai primeiro
    const waitFor = (c: QueueCourier) => c.status === 'available' ? 0 : backIn(c) + TURNAROUND;
    const idleFor = (c: QueueCourier) => c.status === 'available' && c.queuedAt ? minutesSince(Date.parse(c.queuedAt)) : 0;
    const manualCourier = couriers.find(c => c.id === courierId);
    const team = [...(manualCourier ? [{ id: manualCourier.id, at: 0, idle: idleFor(manualCourier) }] : []), ...[...queue, ...returning, ...out].filter(c => c !== manualCourier).map(c => ({ id: c.id, at: waitFor(c), idle: idleFor(c) }))];
    const trips = planTrips(active.map(o => ({ id: o.id, skipped: !!o.dispatchSkipped && isReady(o), node: nodeOf(o.id), eta: cookLeft(o), readyFor: isReady(o) ? minutesSince(readySince(o)) : 0, left: (o.promisedMinutes || ceiling) - minutesSince(queuedMs(o)) })), times?.minutes || [[0]], team, !late);
    useTravelTimes(orders, board?.store || null);
    const plan = trips[0] || null;
    const chosen = manualCourier || couriers.find(c => c.id === plan?.courier) || queue[0] || returning[0];

    const selected = manual ? manual.filter(id => active.some(o => o.id === id)) : plan?.ids || [];
    const chosenOrders = selected.map(id => active.find(o => o.id === id)!).filter(Boolean);
    const cookingIn = chosenOrders.filter(o => !isReady(o));
    const readyIn = chosenOrders.filter(isReady);
    const onStreet = chosen?.status === 'out' && !manualCourier;   // ninguém livre: o primeiro a voltar
    const leaveIn = Math.max(0, chosen && !manualCourier ? waitFor(chosen) : 0, ...chosenOrders.map(cookLeft));
    const cookIn = Math.max(0, ...chosenOrders.map(cookLeft));
    const located = chosenOrders.every(o => nodeOf(o.id) !== null);
    const trip = times && chosenOrders.length && located ? simulate(chosenOrders.map(o => nodeOf(o.id)!), times.minutes) : null;
    const points = chosenOrders.map(o => orderPoint(o, store)).filter((p): p is Point => !!p);

    const lineKey = storeKey + '>' + points.map(p => `${p.lat},${p.lng}`).join('>');
    useEffect(() => {
        if (!store || !points.length) { setLine([]); return; }
        let gone = false;
        routeLine([store, ...points, store]).then(l => { if (!gone) setLine(l); });
        return () => { gone = true; };
    }, [lineKey]);

    const pins: MapPin[] = useMemo(() => [
        ...(store ? [{ id: 'loja', ...store, label: 'Loja', title: company.name, kind: 'store' as const }] : []),
        ...active.filter(o => !selected.includes(o.id)).map(o => ({ o, p: orderPoint(o, store) })).filter(x => x.p).map(({ o, p }) => ({ id: o.id, ...p!, label: shortId(o), title: `${customer(o)}, ${district(o)}`, kind: 'waiting' as const, faded: !isReady(o) })),
        ...chosenOrders.map((o, i) => ({ o, i, p: orderPoint(o, store) })).filter(x => x.p).map(({ o, i, p }) => ({ id: o.id, ...p!, label: `${i + 1}ª ${shortId(o)}`, title: `${customer(o)}, ${district(o)}`, kind: 'stop' as const })),
        ...couriers.filter(c => c.status !== 'off' && c.lat !== null && c.lng !== null).map(c => ({ id: c.id, lat: c.lat!, lng: c.lng!, label: c.name.split(' ')[0], title: `${c.name}, posição ${ago(c.positionAge || 0)}`, kind: 'courier' as const, faded: (c.positionAge || 0) > FRESH })),
    ], [board, active, selected.join(), storeKey]);

    // Taxa do entregador: pode ser diferente do que o cliente pagou. Não muda o total do pedido
    const [fees, setFees] = useState<Record<string, string>>({});
    const feeOf = (o: Order) => fees[o.id] ?? (Number(o.deliveryFee) || 0).toFixed(2).replace('.', ',');
    const saveFee = async (o: Order): Promise<boolean> => {
        if (fees[o.id] === undefined) return true;
        const value = Number(fees[o.id].replace(',', '.') || 0);
        if (!Number.isFinite(value) || value < 0) { setMessage({ ok: false, text: `Confira a taxa do pedido ${shortId(o)}.` }); return false; }
        if (value === Number(o.deliveryFee || 0)) return true;
        const { data, error } = await supabase.from('orders').update({ deliveryFee: value }).eq('id', o.id).select('id');
        if (error || !data?.length) { setMessage({ ok: false, text: `A taxa do pedido ${shortId(o)} não foi salva. Tente de novo.` }); return false; }
        return true;
    };

    const act = async (fn: () => PromiseLike<{ error: any }>, ok?: string) => {
        if (busy) return false;
        setBusy(true); setMessage(null);
        const { error } = await fn();
        setBusy(false);
        if (error) setMessage({ ok: false, text: error.message }); else if (ok) setMessage({ ok: true, text: ok });
        reload();
        return !error;
    };
    const courierAction = (id: string, action: string) => act(() => supabase.rpc('dispatch_courier', { p_company: company.id, p_secret: secret, p_courier: id, p_action: action }));

    const send = async () => {
        if (!chosen || !chosenOrders.length || cookingIn.length) return;
        const list = [...chosenOrders];
        for (const o of list) if (!await saveFee(o)) return;
        const ok = await act(() => supabase.rpc('dispatch_trip', { p_company: company.id, p_secret: secret, p_courier: chosen.id, p_orders: list.map(o => o.id) }),
            `${chosen.name} saiu com ${list.map(shortId).join(', ')}.`);
        if (!ok) return;
        list.forEach(o => notifyCustomerWhatsApp(o, 'delivering', company.id, company.name));
        setManual(null); setCourierId(''); setFees({});
    };

    // Avisa a cozinha o que fazer primeiro (e desfaz)
    const names = (list: Order[]) => list.map(shortId).join(list.length === 2 ? ' e ' : ', ');
    const rushed = cookingIn.length > 0 && cookingIn.every(o => o.rushWith);
    const rush = async (on: boolean) => {
        if (busy) return;
        setBusy(true); setMessage(null);
        const results = await Promise.all(cookingIn.map(o => {
            const mates = chosenOrders.filter(x => x !== o);
            return supabase.from('orders').update({ rushWith: on ? (mates.length ? `sai junto com ${names(mates)}` : 'é a próxima entrega') : null }).eq('id', o.id).select('id');
        }));
        setBusy(false);
        const failed = results.find(x => x.error || !x.data?.length);
        if (failed) setMessage({ ok: false, text: /rushWith/.test(failed.error?.message || '') ? 'Falta executar no banco o SQL 20261231_zz_prioridade_cozinha.sql.' : 'A cozinha não foi avisada. Tente de novo.' });
        else setMessage({ ok: true, text: on ? `Cozinha avisada: ${names(cookingIn)} primeiro.` : 'Aviso retirado da cozinha.' });
    };

    const toggle = (id: string) => {
        const now = selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id];
        if (now.length <= MAX_ORDERS) setManual(now);
        else setMessage({ ok: false, text: `O máximo é ${MAX_ORDERS} pedidos por entregador.` });
    };

    const setStoreHere = () => {
        if (!navigator.geolocation) { setMessage({ ok: false, text: 'Este aparelho não informa a localização.' }); return; }
        if (!window.confirm('Você está no restaurante agora? A posição deste aparelho será usada como a do restaurante.')) return;
        navigator.geolocation.getCurrentPosition(
            p => act(() => supabase.rpc('dispatch_store_set', { p_company: company.id, p_secret: secret, p_lat: p.coords.latitude, p_lng: p.coords.longitude }), 'Posição do restaurante salva.'),
            () => setMessage({ ok: false, text: 'Permita o acesso à localização e tente de novo.' }), { enableHighAccuracy: true, timeout: 15000 });
    };

    if (error === 'nosql') return <div className="p-6"><p className="text-sm font-bold text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-4">A fila ainda não foi ligada: falta executar no banco o SQL 20261231_z_fila_entregadores.sql.</p></div>;
    if (!board) return <div className="p-10 flex flex-col items-center gap-3 text-gray-700">{error ? <p className="font-bold text-red-700">{error}</p> : <><Loader2 className="w-6 h-6 animate-spin" /> Carregando a fila</>}</div>;

    const outCount = (c: QueueCourier) => {
        const mine = deliveries.filter(o => o.courierId === c.id && o.status === 'delivering');
        return `${mine.filter(o => o.courierDeliveredAt).length} de ${mine.length} entregues`;
    };
    const small = 'px-3 py-2 rounded-lg text-xs font-bold border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40';
    const unlocated = times ? active.filter(o => nodeOf(o.id) === null).length : 0;
    const skipped = !manual ? plan?.skipped || [] : [];
    const isApproximate = (o: Order) => o.locationSource === 'bairro' || o.locationSource === 'rua';

    return (
        <div className="p-4 md:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-2xl font-bold text-gray-900">Entregas</h2>
                <button onClick={setStoreHere} disabled={busy} className={small}><Crosshair className="w-4 h-4 inline mr-1" />{store ? 'Corrigir posição do restaurante' : 'Marcar posição do restaurante'}</button>
            </div>
            {!store && <p className="text-sm font-bold text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">Sem a posição do restaurante não dá para sugerir rotas. No restaurante, toque em "Marcar posição do restaurante".</p>}
            {error && <p role="alert" className="text-sm font-bold text-red-700 bg-red-50 border border-red-200 rounded-xl p-3">Sem atualizar: {error}</p>}
            {message && <p role="status" className={`text-sm font-bold rounded-xl p-3 border ${message.ok ? 'text-green-800 bg-green-50 border-green-200' : 'text-red-700 bg-red-50 border-red-200'}`}>{message.text}</p>}

            <section className={`${card} px-4 py-3`} aria-label="Tempos usados nas sugestões">
                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                    {[['Prazo de entrega', ceiling, true], ['Cozinha', means.kitchen.value, means.kitchen.today], ['Entrega', means.delivery.value, means.delivery.today], ['Geral', means.total.value, means.total.today]].map(([label, value, isToday]: any, i) => (
                        <div key={label}><dt className="text-xs text-gray-600">{label}{i > 0 && value !== null && (isToday ? ', hoje' : ', 7 dias')}</dt><dd className={`text-lg font-bold ${i === 3 && late ? 'text-red-700' : 'text-gray-900'}`}>{formatMinutes(value)}</dd></div>
                    ))}
                </dl>
                {late && <p className="text-sm text-red-800 font-bold mt-2">O tempo geral passou do prazo de entrega. As sugestões só juntam pedidos já prontos. Se o prazo não é mais real, ajuste no Kanban.</p>}
            </section>

            <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-start">
                {/* Próxima saída */}
                <section className={`${card} p-4 lg:order-2`}>
                    <h3 className="font-bold text-gray-900 flex items-center gap-2"><Route className="w-5 h-5 text-red-600" /> Próxima saída</h3>
                    {!active.length ? <p className="text-sm text-gray-600 mt-3">Nenhuma entrega pronta ou em preparo.</p> : (
                        <>
                            <label className="block text-sm font-bold text-gray-700 mt-3">Entregador
                                <select value={courierId || chosen?.id || ''} onChange={e => setCourierId(e.target.value)} className="w-full mt-1 border border-gray-300 rounded-lg px-3 py-2.5 bg-white font-bold text-gray-900">
                                    {!chosen && <option value="">Ninguém na fila</option>}
                                    {[...queue, ...returning, ...out, ...off].map(c => <option key={c.id} value={c.id}>{c.name}{c.status === 'available' ? ` (${queue.indexOf(c) + 1}º da fila)` : c.status === 'returning' ? ' (voltando)' : c.status === 'out' ? ' (na rua)' : ' (fora do turno)'}</option>)}
                                </select>
                            </label>
                            {chosen && !manualCourier && chosen.status !== 'available' && <p className="text-sm text-gray-700 mt-2">Ninguém livre na loja agora. {chosen.name.split(' ')[0]} {onStreet ? 'termina e volta' : 'chega'} em cerca de {backIn(chosen)} min.</p>}

                            {chosenOrders.length > 0 && (
                                <div className={`mt-4 rounded-xl p-3 border ${cookingIn.length ? 'bg-blue-50 border-blue-200' : 'bg-green-50 border-green-200'}`}>
                                    <p className="font-bold text-gray-900">
                                        {manual ? 'Sua escolha' : onStreet && chosenOrders.length > 1 ? 'Próxima viagem: levar juntos' : !cookingIn.length ? (onStreet ? 'Próxima viagem' : chosenOrders.length > 1 ? `Pode sair agora com os ${chosenOrders.length}` : 'Pode sair agora')
                                            : readyIn.length ? `Espere ${names(cookingIn)} e mande junto` : `Faça primeiro ${names(cookingIn)}`}
                                    </p>
                                    <p className="text-sm text-gray-700 mt-0.5">
                                        {cookingIn.length ? `Fica${cookingIn.length > 1 ? 'm' : ''} pronto${cookingIn.length > 1 ? 's' : ''} em cerca de ${cookIn} min.${chosenOrders.length > 1 ? ' Ficam no mesmo caminho.' : ''}`
                                            : chosenOrders.length > 1 ? 'Ficam no mesmo caminho.' : active.length > 1 ? (late ? 'Os outros não ficam no caminho ou ainda estão em preparo.' : 'Os outros são longe, demoram na cozinha ou passariam da estimativa.') : 'É a única entrega no momento.'}
                                    </p>
                                </div>
                            )}
                            <ol className="mt-3 space-y-2">
                                {chosenOrders.map((o, i) => (
                                    <li key={o.id} className="flex items-start gap-3 bg-gray-50 rounded-lg p-3">
                                        <span className="w-7 h-7 rounded-full bg-red-600 text-white text-sm font-bold flex items-center justify-center shrink-0">{i + 1}</span>
                                        <div className="min-w-0 flex-1 text-sm">
                                            <p className="font-bold text-gray-900 break-words">{shortId(o)} {customer(o)}</p>
                                            <p className="text-gray-600 break-words">{district(o)}{trip && `, no cliente em ${Math.max(1, Math.round(leaveIn + trip.arrivals[i]))} min`}</p>
                                            {!isReady(o) && <p className="text-blue-800 font-bold text-xs mt-0.5">Em preparo, cerca de {cookLeft(o)} min{o.rushWith ? ', cozinha avisada' : ''}</p>}
                                            {!orderPoint(o, store) ? <p className="text-amber-800 font-bold text-xs mt-0.5">Sem localização: confira o endereço</p> : isApproximate(o) && <p className="text-amber-800 font-bold text-xs mt-0.5">Posição aproximada</p>}
                                        </div>
                                        <label className="text-xs font-bold text-gray-600 shrink-0">Entregador ganha
                                            <span className="flex items-center gap-1 mt-1 text-sm text-gray-900">R$<input inputMode="decimal" value={feeOf(o)} onFocus={e => e.target.select()}
                                                onChange={e => { const v = e.target.value.replace(/[^\d.,]/g, ''); setFees(f => ({ ...f, [o.id]: v })); }}
                                                onBlur={() => saveFee(o)} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                                className="w-16 border border-gray-300 rounded-lg px-2 py-2 text-sm font-bold text-right bg-white" /></span>
                                        </label>
                                    </li>
                                ))}
                            </ol>
                            {trip && <p className="text-sm text-gray-700 mt-2">A viagem dura cerca de {Math.round(trip.minutes)} min.{!manual && plan && chosenOrders.length > 1 && Math.round(plan.saved) > 0 ? ` Economiza ${Math.round(plan.saved)} min de rua.` : ''}</p>}
                            {skipped.map(s => { const o = active.find(x => x.id === s.id); return o && (
                                <p key={s.id} className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-2.5 mt-2 flex gap-2"><AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /><span><b>{shortId(o)} ({district(o)})</b> fica para outra saída{s.delay > 0 ? `, com cerca de ${s.delay} min a mais` : ', sem atraso previsto'}.</span></p>); })}
                            {unlocated > 0 && <p className="text-sm text-amber-900 mt-2">{unlocated === 1 ? '1 pedido está' : `${unlocated} pedidos estão`} sem localização e {unlocated === 1 ? 'fica' : 'ficam'} fora das sugestões. Para levar junto, marque abaixo.</p>}
                            {times && !times.exact && placed.length > 0 && <p className="text-xs text-gray-600 mt-2">Tempos estimados em linha reta: o serviço de rotas não respondeu.</p>}

                            {cookingIn.length > 0 ? (
                                <div className="mt-4 space-y-2">
                                    {rushed ? <button onClick={() => rush(false)} disabled={busy} className="w-full py-3.5 rounded-xl border border-blue-300 bg-white text-blue-800 font-bold flex items-center justify-center gap-2 disabled:opacity-60"><ChefHat className="w-5 h-5" /> Cozinha avisada. Desfazer</button>
                                        : <button onClick={() => rush(true)} disabled={busy} className="w-full py-3.5 rounded-xl bg-blue-700 text-white font-bold hover:bg-blue-800 flex items-center justify-center gap-2 disabled:opacity-60"><ChefHat className="w-5 h-5" /> Adiantar {names(cookingIn)} na cozinha</button>}
                                    {readyIn.length > 0 && !onStreet && <button onClick={() => setManual(readyIn.map(o => o.id))} className="w-full py-3 rounded-xl border border-gray-300 bg-white text-gray-800 font-bold">Sair agora só com {names(readyIn)}</button>}
                                </div>
                            ) : (
                                <button onClick={send} disabled={busy || !chosen || !chosenOrders.length || onStreet} className="w-full mt-4 py-3.5 rounded-xl bg-red-600 text-white font-bold hover:bg-red-700 disabled:bg-gray-300 disabled:text-gray-600">
                                    {busy ? 'Aguarde...' : !chosen ? 'Escolha um entregador' : onStreet ? `Aguardando ${chosen.name.split(' ')[0]} voltar` : `Confirmar saída de ${chosen.name.split(' ')[0]}`}
                                </button>
                            )}

                            {!manual && trips.length > 1 && (
                                <div className="mt-5 pt-4 border-t border-gray-200">
                                    <p className="text-sm font-bold text-gray-700">Saídas seguintes</p>
                                    {trips.slice(1).map((t, i) => (
                                        <div key={t.ids.join()} className="py-3 border-b border-gray-100 last:border-0 text-sm">
                                            <p className="font-bold text-gray-900">{i + 2}ª saída, em cerca de {Math.max(1, Math.round(t.depart))} min<span className="font-medium text-gray-600"> com {couriers.find(c => c.id === t.courier)?.name.split(' ')[0] || 'quem chegar'}</span></p>
                                            {t.ids.map(id => active.find(o => o.id === id)!).map(o => <p key={o.id} className="text-gray-700 mt-0.5"><b>{shortId(o)}</b> {district(o)}{!isReady(o) && <span className="text-blue-800">, em preparo</span>}</p>)}
                                        </div>
                                    ))}
                                </div>
                            )}

                            <div className="mt-5 pt-4 border-t border-gray-200">
                                <div className="flex items-center justify-between gap-3"><p className="text-sm font-bold text-gray-700">Montar na mão, do mais antigo</p>{manual && <button onClick={() => setManual(null)} className="text-sm font-bold text-red-700 underline">Voltar à sugestão</button>}</div>
                                {active.map(o => (
                                    <label key={o.id} className="flex items-center gap-3 py-2.5 border-b border-gray-100 last:border-0 cursor-pointer text-sm">
                                        <input type="checkbox" checked={selected.includes(o.id)} onChange={() => toggle(o.id)} className="w-5 h-5 accent-red-600 shrink-0" />
                                        <span className="min-w-0 flex-1 break-words"><b className="text-gray-900">{shortId(o)}</b> <span className="text-gray-700">{district(o)}</span>{o.dispatchSkipped && isReady(o) && <span className="block text-xs font-bold text-amber-800">Já ficou para trás uma vez</span>}</span>
                                        <span className={`text-xs font-bold shrink-0 ${isReady(o) ? 'text-green-700' : 'text-blue-800'}`}>{isReady(o) ? 'Pronto' : 'Em preparo'}</span>
                                        <span className={`tabular-nums shrink-0 ${minutesSince(queuedMs(o)) >= (o.promisedMinutes || ceiling) ? 'font-bold text-red-700' : 'text-gray-600'}`}>{Math.round(minutesSince(queuedMs(o)))} min</span>
                                    </label>
                                ))}
                            </div>
                        </>
                    )}
                </section>

                {/* Fila */}
                <section className={`${card} p-4 lg:order-1`}>
                    <h3 className="font-bold text-gray-900 flex items-center gap-2"><Bike className="w-5 h-5 text-red-600" /> Entregadores</h3>
                    {!couriers.length && <p className="text-sm text-gray-600 mt-3">Nenhum entregador vinculado. Vincule em Financeiro.</p>}
                    {couriers.length > 0 && !queue.length && <p className="text-sm text-gray-600 mt-3">Ninguém na fila. Quando o entregador chegar, toque em "Chegou".</p>}
                    {queue.map((c, i) => (
                        <div key={c.id} className="flex items-center gap-2 py-3 border-b border-gray-100">
                            <span className="w-8 h-8 rounded-full bg-green-700 text-white font-bold flex items-center justify-center shrink-0">{i + 1}</span>
                            <div className="flex-1 min-w-0"><p className="font-bold text-gray-900 truncate">{c.name}</p><p className="text-xs text-gray-600">{i === 0 ? 'Próximo a sair' : 'Na fila'}</p></div>
                            <button aria-label={`Subir ${c.name}`} disabled={busy || i === 0} onClick={() => courierAction(c.id, 'up')} className="p-2.5 rounded-lg hover:bg-gray-100 disabled:opacity-30"><ArrowUp className="w-4 h-4" /></button>
                            <button aria-label={`Descer ${c.name}`} disabled={busy || i === queue.length - 1} onClick={() => courierAction(c.id, 'down')} className="p-2.5 rounded-lg hover:bg-gray-100 disabled:opacity-30"><ArrowDown className="w-4 h-4" /></button>
                            <button disabled={busy} onClick={() => courierAction(c.id, 'leave')} className={small}>Tirar</button>
                        </div>
                    ))}
                    {returning.length > 0 && <h4 className="text-sm font-bold text-gray-700 mt-4">Voltando</h4>}
                    {returning.map(c => (
                        <div key={c.id} className="flex items-center gap-2 py-3 border-b border-gray-100">
                            <div className="flex-1 min-w-0"><p className="font-bold text-gray-900 truncate">{c.name}</p><p className="text-xs text-gray-600">{eta[c.id] ? `Chega em cerca de ${backIn(c)} min` : c.positionAge === null ? 'Sem posição do celular' : `Última posição ${ago(c.positionAge)}`}</p></div>
                            <button disabled={busy} onClick={() => courierAction(c.id, 'arrive')} className={small}>Chegou</button>
                        </div>
                    ))}
                    {out.length > 0 && <h4 className="text-sm font-bold text-gray-700 mt-4">Na rua</h4>}
                    {out.map(c => (
                        <div key={c.id} className="py-3 border-b border-gray-100"><p className="font-bold text-gray-900 truncate">{c.name}</p><p className="text-xs text-gray-600">{outCount(c)}, volta em cerca de {backIn(c)} min. {c.positionAge === null ? 'Sem posição do celular' : `Posição ${ago(c.positionAge)}`}</p></div>
                    ))}
                    {off.length > 0 && <h4 className="text-sm font-bold text-gray-700 mt-4">Fora do turno</h4>}
                    <div className="lg:max-h-60 lg:overflow-y-auto">{off.map(c => (
                        <div key={c.id} className="flex items-center gap-2 py-2.5 border-b border-gray-100"><p className="flex-1 text-gray-700 truncate">{c.name}</p><button disabled={busy} onClick={() => courierAction(c.id, 'arrive')} className={small}>Chegou</button></div>
                    ))}</div>
                </section>

                {/* Mapa */}
                <section className={`${card} overflow-hidden lg:col-span-2 lg:order-3`}>
                    <div className="h-[420px] lg:h-[75vh] lg:min-h-[480px]">
                        <Suspense fallback={<div className="h-full flex items-center justify-center text-gray-600"><Loader2 className="w-6 h-6 animate-spin" /></div>}><RouteMap pins={pins} line={line} /></Suspense>
                    </div>
                    <p className="text-xs text-gray-600 p-3 flex items-center gap-1.5"><MapPin className="w-3.5 h-3.5 shrink-0" /> Vermelho: a próxima saída. Cinza: os outros, mais claro quando em preparo. Azul: entregadores, mais claro quando a posição é antiga.</p>
                </section>
            </div>
        </div>
    );
};
export default DispatchView;
