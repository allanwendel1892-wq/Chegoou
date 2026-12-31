import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Bike, Check, CheckCircle, ChevronDown, ChevronUp, Clock, CornerUpLeft, CornerUpRight, CreditCard, Crosshair, DollarSign, Loader2, MapPin, MessageCircle, Package, RotateCw, Search } from 'lucide-react';
import { Order } from '../types';
import { Guide, Point, guideRoute, km, orderPoint } from '../services/mapsService';
import { useWakeLock } from './posUtils';
import type { MapPin as Pin } from './RouteMap';

const RouteMap = lazy(() => import('./RouteMap'));

interface Props {
    orders: Order[];                                  // já na ordem das paradas, entregues no fim
    position: Point | null;
    onMark: (id: string, delivered: boolean) => void;
    markingId: string | null;
}

const parse = (v: any): any => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const addressOf = (o: Order): any => parse(o.deliveryAddress) || {};
const itemsOf = (o: Order): any[] => { const list = parse(o.items); return Array.isArray(list) ? list : []; };
const money = (v: any) => `R$ ${(Number(v) || 0).toFixed(2).replace('.', ',')}`;
const clean = (name: string) => String(name || '').replace(/\(.*?\)/g, '').trim() || 'Cliente';
const isCash = (o: Order) => /cash|dinheiro/i.test(o.paymentMethod || '');
const payment = (o: Order) => isCash(o) ? 'Dinheiro' : /pix/i.test(o.paymentMethod || '') ? 'Pix' : /card|cart/i.test(o.paymentMethod || '') ? 'Cartão' : o.paymentMethod || 'A combinar';
const distance = (m: number) => m >= 1000 ? `${(m / 1000).toFixed(1).replace('.', ',')} km` : `${Math.max(10, Math.round(m / 10) * 10)} m`;

/** Opções juntas pelo nome do grupo ("Bebida: Coca, Guaraná"). */
const optionGroups = (item: any): { group: string; names: string[] }[] => {
    const groups = new Map<string, string[]>();
    (Array.isArray(item?.selectedOptions) ? item.selectedOptions : []).forEach((o: any) => {
        const group = o && typeof o === 'object' ? String(o.groupName || '') : '', name = o && typeof o === 'object' ? String(o.optionName || o.name || '') : String(o || '');
        if (name) groups.set(group, [...(groups.get(group) || []), name]);
    });
    if (Array.isArray(item?.options)) item.options.forEach((name: any) => typeof name === 'string' && groups.set('', [...(groups.get('') || []), name]));
    return Array.from(groups, ([group, names]) => ({ group, names }));
};

const CHECK_KEY = '@Entregador:conferidos';
const readChecks = (): Record<string, number[]> => { try { return JSON.parse(localStorage.getItem(CHECK_KEY) || '{}'); } catch { return {}; } };

const TurnIcon: React.FC<{ turn: Guide['turn'] }> = ({ turn }) => {
    const Icon = turn === 'left' ? CornerUpLeft : turn === 'right' ? CornerUpRight : turn === 'around' ? RotateCw : turn === 'arrive' ? MapPin : ArrowUp;
    return <Icon className="w-7 h-7 shrink-0" aria-hidden="true" />;
};

const Info: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
    <div className="min-w-0"><p className="text-xs text-gray-500 font-medium">{label}</p><div className="font-bold text-gray-900 break-words">{children}</div></div>
);

interface CardProps {
    order: Order; stop?: number; current: boolean; guide: Guide | null; located: boolean;
    checks: number[]; onCheck: (index: number) => void; onFirst: () => void;
    onMark: Props['onMark']; markingId: string | null;
}

/** Cartão de uma entrega. O da vez vem aberto; os outros mostram o resumo e abrem com um toque. */
const DeliveryCard: React.FC<CardProps> = ({ order: o, stop, current, guide, located, checks, onCheck, onFirst, onMark, markingId }) => {
    const [open, setOpen] = useState(current);
    useEffect(() => { setOpen(current); }, [current]);
    const items = itemsOf(o);
    const checked = checks.filter(i => i < items.length).length;
    const complete = items.length > 0 && checked === items.length;
    const [showItems, setShowItems] = useState(!complete);
    useEffect(() => { if (complete) setShowItems(false); }, [complete]);   // conferiu tudo: recolhe sozinho

    const a = addressOf(o);
    const phone = String(o.customerPhone || '').replace(/\D/g, '');
    const deliveredAt = o.courierDeliveredAt ? new Date(o.courierDeliveredAt) : null;
    const held = o.status !== 'delivering';
    const change = isCash(o) && Number(o.changeFor) > o.total ? Number(o.changeFor) - o.total : 0;
    const exact = typeof o.deliveryLat === 'number' && typeof o.deliveryLng === 'number' && (o.locationSource === 'gps' || o.locationSource === 'numero');
    const text = [a.street, a.number, a.neighborhood, a.city].filter(Boolean).join(', ');
    const link = 'flex items-center justify-center gap-2 font-bold py-3 px-2 rounded-xl border text-sm whitespace-nowrap';

    return (
        <article className={`bg-white rounded-2xl shadow-md border-l-4 overflow-hidden ${deliveredAt ? 'border-gray-300' : current ? 'border-green-500' : 'border-blue-400'}`}>
            <div className="p-4 flex justify-between items-start gap-3">
                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                        {deliveredAt ? <CheckCircle className="w-6 h-6 text-green-600 shrink-0" /> : !!stop && <span className={`w-7 h-7 rounded-full text-white text-sm font-bold flex items-center justify-center shrink-0 ${current ? 'bg-red-600' : 'bg-gray-500'}`}>{stop}</span>}
                        <h3 className="font-bold text-lg text-gray-900 break-words min-w-0">{clean(o.customerName)}</h3>
                        {phone && !deliveredAt && <a href={`https://wa.me/${phone}`} target="_blank" rel="noopener noreferrer" aria-label={`Chamar ${clean(o.customerName)} no WhatsApp`} className="p-2.5 bg-green-100 text-green-700 rounded-full"><MessageCircle className="w-4 h-4" /></a>}
                    </div>
                    <p className="text-gray-700 text-sm mt-1.5 flex items-start gap-1.5">
                        <MapPin className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                        <span className="min-w-0 break-words">{[a.street, a.number].filter(Boolean).join(', ') || 'Endereço não informado'}<br />{a.neighborhood}{open && a.complement && <><br /><b className="text-gray-900">{a.complement}</b></>}</span>
                    </p>
                    {current && located && guide && <p className="text-sm font-bold text-blue-700 mt-1.5 flex items-center gap-1.5"><Clock className="w-4 h-4" /> {Math.max(1, Math.round(guide.minutes))} min, {distance(guide.meters)}</p>}
                </div>
                <div className="bg-green-50 px-3 py-1.5 rounded-xl border border-green-200 text-center shrink-0">
                    <p className="text-xs text-green-700 font-bold">Você ganha</p>
                    <p className="font-black text-green-700">{money(o.deliveryFee)}</p>
                </div>
            </div>

            {deliveredAt ? (
                <div className="mx-4 mb-4 bg-green-50 border border-green-200 rounded-xl p-3">
                    <p className="font-bold text-green-800">Entregue às {deliveredAt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</p>
                    <p className={`text-sm mt-0.5 ${isCash(o) && !o.pay ? 'font-bold text-amber-800' : 'text-gray-700'}`}>{o.pay ? 'Pagamento acertado. O restaurante vai concluir.' : isCash(o) ? 'Entregue no caixa todo o dinheiro recebido.' : 'Falta o caixa confirmar o pagamento.'}</p>
                    <button onClick={() => onMark(o.id, false)} disabled={markingId !== null} className="mt-1 py-2 text-sm font-bold text-gray-600 underline disabled:opacity-50">Marquei errado, desfazer</button>
                </div>
            ) : open ? (
                <div className="px-4 pb-4 space-y-3">
                    {o.locationSource && !exact && <p className="text-sm font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">Posição aproximada no mapa. Confira o endereço.</p>}
                    {!o.locationSource && <p className="text-sm font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">Sem posição no mapa. Siga pelo endereço.</p>}

                    <div className="bg-gray-50 rounded-xl border border-gray-200 text-sm overflow-hidden">
                        <div className={`px-3 py-2.5 flex items-center justify-between gap-3 ${o.pay ? 'bg-green-100 text-green-900' : 'bg-amber-100 text-amber-950'}`}>
                            <span className="font-bold">{o.pay ? 'Já está pago' : 'Receber do cliente'}</span>
                            <span className="text-xl font-black">{o.pay ? 'R$ 0,00' : money(o.total)}</span>
                        </div>
                        <div className="grid grid-cols-2 gap-3 p-3">
                            <Info label="Forma de pagamento"><span className="flex items-center gap-1.5">{isCash(o) ? <DollarSign className="w-4 h-4 text-green-600" /> : <CreditCard className="w-4 h-4 text-blue-600" />}{payment(o)}</span></Info>
                            <Info label="Situação"><span className={o.pay ? 'text-green-700' : 'text-amber-800'}>{o.pay ? 'Acertado' : 'Pendente'}</span></Info>
                            {change > 0 && <><Info label="Cliente paga com">{money(o.changeFor)}</Info><Info label="Leve de troco"><span className="text-red-700">{money(change)}</span></Info></>}
                            {o.pay && <Info label="Valor total">{money(o.total)}</Info>}
                        </div>
                    </div>

                    {items.length > 0 && (
                        <div className="bg-gray-50 rounded-xl border border-gray-200">
                            <button onClick={() => setShowItems(v => !v)} aria-expanded={showItems} className="w-full flex items-center gap-2 px-3 py-3 text-sm font-bold text-gray-800">
                                <Package className="w-4 h-4 text-gray-500" /> {complete ? 'Itens conferidos' : 'Conferir itens'}
                                <span className={`ml-auto px-2 py-0.5 rounded-full text-xs ${complete ? 'bg-green-600 text-white' : 'bg-gray-200 text-gray-800'}`}>{checked} de {items.length}</span>
                                {showItems ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                            </button>
                            {showItems && (
                                <div className="px-3 pb-3 space-y-2">
                                    {items.map((item, i) => (
                                        <label key={i} className="flex items-start gap-3 p-3 bg-white rounded-lg border border-gray-200 cursor-pointer">
                                            <input type="checkbox" checked={checks.includes(i)} onChange={() => onCheck(i)} className="mt-0.5 w-5 h-5 accent-green-600 shrink-0" />
                                            <span className={`min-w-0 text-sm ${checks.includes(i) ? 'opacity-60' : ''}`}>
                                                <span className="block font-bold text-gray-900 break-words"><span className="text-green-700">{item.quantity}x</span> {item.name || item.productName}</span>
                                                {optionGroups(item).map((g, k) => <span key={k} className="block text-gray-600 mt-0.5 break-words"><b className="text-gray-800">{g.group ? `${g.group}: ` : '+ '}</b>{g.names.join(', ')}</span>)}
                                                {(item.note || item.observation || item.observations) && <span className="block mt-1 font-bold text-amber-900 bg-amber-100 rounded px-2 py-1 break-words">{item.note || item.observation || item.observations}</span>}
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                        {exact && <a href={`https://www.google.com/maps/dir/?api=1&destination=${o.deliveryLat},${o.deliveryLng}`} target="_blank" rel="noopener noreferrer" className={`${link} bg-green-50 text-green-800 border-green-200`}><Crosshair className="w-4 h-4 shrink-0" /> Google Maps</a>}
                        {(text || a.mapLink) && <a href={a.mapLink || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(text)}`} target="_blank" rel="noopener noreferrer" className={`${link} bg-blue-50 text-blue-800 border-blue-200 ${exact ? '' : 'col-span-2'}`}><Search className="w-4 h-4 shrink-0" /> Ver endereço</a>}
                    </div>

                    {held ? <p className="text-sm font-bold text-gray-700 text-center py-2">Aguardando o restaurante liberar a saída.</p> : (
                        <button onClick={() => onMark(o.id, true)} disabled={markingId !== null} className="w-full bg-green-600 text-white py-4 text-lg font-bold rounded-xl flex items-center justify-center gap-2 disabled:bg-gray-300 disabled:text-gray-600">
                            {markingId === o.id ? <Loader2 className="w-5 h-5 animate-spin" /> : <Check className="w-5 h-5" />} Entreguei ao cliente
                        </button>
                    )}
                    {!current && !held && <button onClick={onFirst} className="w-full py-3 rounded-xl border border-gray-300 text-sm font-bold text-gray-800">Entregar este primeiro</button>}
                </div>
            ) : null}

            {!deliveredAt && !current && (
                <button onClick={() => setOpen(v => !v)} aria-expanded={open} className="w-full px-4 py-3 border-t border-gray-100 flex items-center justify-between text-sm font-bold text-gray-700">
                    <span className={o.pay ? 'text-green-700' : ''}>{o.pay ? 'Já está pago' : `${payment(o)}, ${money(o.total)}`}</span>
                    <span className="flex items-center gap-1">{open ? <>Fechar <ChevronUp className="w-4 h-4" /></> : <>Ver detalhes <ChevronDown className="w-4 h-4" /></>}</span>
                </button>
            )}
        </article>
    );
};

/** Rota do entregador: mapa em cima e um cartão por entrega. */
const CourierRoute: React.FC<Props> = ({ orders, position, onMark, markingId }) => {
    const pending = orders.filter(o => o.status === 'delivering' && !o.courierDeliveredAt);
    const [chosen, setChosen] = useState('');         // o entregador pode trocar a ordem
    const current = pending.find(o => o.id === chosen) || pending[0];
    const route = current ? [current, ...pending.filter(o => o !== current)] : [];
    const rest = [...orders.filter(o => o.status !== 'delivering'), ...orders.filter(o => o.status === 'delivering' && o.courierDeliveredAt)];
    const [checks, setChecks] = useState(readChecks);
    const [guide, setGuide] = useState<Guide | null>(null);
    const last = useRef<{ key: string; at: number; from: Point | null }>({ key: '', at: 0, from: null });
    useWakeLock(pending.length > 0);                  // tela apagada desliga a localização

    const toggle = (id: string, index: number) => setChecks(prev => {
        const active = new Set(orders.map(o => o.id)), list = prev[id] || [];
        const next = Object.fromEntries(Object.entries(prev).filter(([k]) => active.has(k)));
        next[id] = list.includes(index) ? list.filter(i => i !== index) : [...list, index];
        try { localStorage.setItem(CHECK_KEY, JSON.stringify(next)); } catch { /* segue na memória */ }
        return next;
    });

    const stops = route.map((o, i) => ({ o, n: i + 1, p: orderPoint(o, null) })).filter((x): x is { o: Order; n: number; p: Point } => !!x.p);
    const located = !!current && !!position && stops[0]?.o.id === current.id;
    const key = stops.map(s => `${s.o.id}@${s.p.lat},${s.p.lng}`).join('|');

    // Refaz a rota quando muda a parada ou quando ele anda, no máximo a cada 6 segundos
    useEffect(() => {
        if (!stops.length) { setGuide(null); last.current = { key: '', at: 0, from: null }; return; }
        const l = last.current;
        // sem posição ainda: espera; primeira posição: refaz na hora
        if (l.key === key && (!position || (l.from && (km(l.from, position) * 1000 < 25 || Date.now() - l.at < 6000)))) return;
        const request = { key, at: Date.now(), from: position };
        last.current = request;
        const points = [...(position ? [position] : []), ...stops.map(s => s.p)];
        guideRoute(points).then(g => { if (last.current === request) setGuide(g); });
    }, [key, position]);

    const pins: Pin[] = useMemo(() => [
        ...stops.map(({ o, n, p }) => ({ id: o.id, ...p, label: String(n), title: clean(o.customerName), kind: n === 1 ? 'stop' as const : 'waiting' as const })),
        ...(position ? [{ id: 'eu', ...position, label: 'Você', title: 'Sua posição', kind: 'courier' as const }] : []),
    ], [key, position]);

    if (!orders.length) return (
        <div className="text-center py-10 bg-white rounded-2xl border border-dashed border-gray-300">
            <Bike className="w-12 h-12 text-gray-400 mx-auto mb-3" />
            <p className="text-gray-700 font-medium">Nenhuma entrega com você agora.</p>
        </div>
    );

    const card = (o: Order, stop?: number) => (
        <DeliveryCard key={o.id} order={o} stop={stop} current={o === current} guide={guide} located={located} checks={checks[o.id] || []}
            onCheck={i => toggle(o.id, i)} onFirst={() => { setChosen(o.id); window.scrollTo({ top: 0, behavior: 'smooth' }); }} onMark={onMark} markingId={markingId} />
    );

    return (
        <div className="space-y-4">
            {stops.length > 0 && (
                <div className="relative h-[36vh] min-h-[240px] rounded-2xl overflow-hidden shadow-md">
                    <Suspense fallback={<div className="h-full flex items-center justify-center bg-gray-100"><Loader2 className="w-6 h-6 animate-spin text-gray-500" /></div>}>
                        <RouteMap pins={pins} line={guide?.line || []} follow={position} />
                    </Suspense>
                    {located && guide?.text && (
                        <div className="absolute top-2 left-2 right-14 bg-gray-900 text-white rounded-xl px-3 py-2.5 flex items-center gap-3" role="status">
                            <TurnIcon turn={guide.turn} />
                            <p className="font-bold leading-tight min-w-0"><span className="block text-lg">{distance(guide.next)}</span><span className="block text-sm font-medium">{guide.text}</span></p>
                        </div>
                    )}
                </div>
            )}
            {route.map((o, i) => card(o, i + 1))}
            {rest.map(o => card(o))}
        </div>
    );
};
export default CourierRoute;
