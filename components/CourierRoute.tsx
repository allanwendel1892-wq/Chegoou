import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Bike, Check, ChevronRight, CornerUpLeft, CornerUpRight, Loader2, MapPin, MessageCircle, Navigation, RotateCw } from 'lucide-react';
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
const money = (v: any) => `R$ ${(Number(v) || 0).toFixed(2).replace('.', ',')}`;
const clean = (name: string) => String(name || '').replace(/\(.*?\)/g, '').trim();
const isCash = (o: Order) => /cash|dinheiro/i.test(o.paymentMethod || '');
const distance = (m: number) => m >= 1000 ? `${(m / 1000).toFixed(1).replace('.', ',')} km` : `${Math.max(10, Math.round(m / 10) * 10)} m`;

/** O que cobrar na porta, em uma linha. */
const charge = (o: Order) => {
    if (o.pay) return 'Já está pago';
    const change = Number(o.changeFor) - o.total;
    if (isCash(o)) return `Receber ${money(o.total)} em dinheiro${change > 0 ? `, levar ${money(change)} de troco` : ''}`;
    if (/pix/i.test(o.paymentMethod || '')) return `Pix, ${money(o.total)}: confirme com o restaurante`;
    if (/card|cart/i.test(o.paymentMethod || '')) return `Cartão na maquininha, ${money(o.total)}`;
    return `Total ${money(o.total)}`;
};

const googleLink = (o: Order) => {
    const a = addressOf(o);
    if (a.mapLink) return a.mapLink;
    const exact = typeof o.deliveryLat === 'number' && (o.locationSource === 'gps' || o.locationSource === 'numero');
    const to = exact ? `${o.deliveryLat},${o.deliveryLng}` : [a.street, a.number, a.neighborhood, a.city].filter(Boolean).join(', ');
    return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(to)}`;
};

const TurnIcon: React.FC<{ turn: Guide['turn'] }> = ({ turn }) => {
    const Icon = turn === 'left' ? CornerUpLeft : turn === 'right' ? CornerUpRight : turn === 'around' ? RotateCw : turn === 'arrive' ? MapPin : ArrowUp;
    return <Icon className="w-7 h-7 shrink-0" aria-hidden="true" />;
};

/** Rota do entregador: mapa, a entrega da vez e, abaixo, só o nome das próximas. */
const CourierRoute: React.FC<Props> = ({ orders, position, onMark, markingId }) => {
    const pending = orders.filter(o => o.status === 'delivering' && !o.courierDeliveredAt);
    const delivered = orders.filter(o => o.status === 'delivering' && o.courierDeliveredAt);
    const held = orders.filter(o => o.status !== 'delivering');
    const [chosen, setChosen] = useState('');         // o entregador pode trocar a ordem
    const current = pending.find(o => o.id === chosen) || pending[0];
    const route = current ? [current, ...pending.filter(o => o !== current)] : [];
    const [guide, setGuide] = useState<Guide | null>(null);
    const last = useRef<{ key: string; at: number; from: Point | null }>({ key: '', at: 0, from: null });
    useWakeLock(pending.length > 0);                  // tela apagada desliga a localização

    const stops = route.map(o => ({ o, p: orderPoint(o, null) })).filter((x): x is { o: Order; p: Point } => !!x.p);
    const located = !!current && stops[0]?.o.id === current.id;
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
        ...stops.map(({ o, p }, i) => ({ id: o.id, ...p, label: String(i + 1), title: clean(o.customerName), kind: i === 0 ? 'stop' as const : 'waiting' as const })),
        ...(position ? [{ id: 'eu', ...position, label: 'Você', title: 'Sua posição', kind: 'courier' as const }] : []),
    ], [key, position]);

    if (!orders.length) return (
        <div className="text-center py-12 bg-white rounded-2xl border border-gray-200">
            <Bike className="w-10 h-10 text-gray-400 mx-auto mb-3" />
            <p className="text-gray-700 font-medium">Nenhuma entrega com você agora.</p>
        </div>
    );

    const a = current ? addressOf(current) : {};
    const items: any[] = current && Array.isArray(parse(current.items)) ? parse(current.items) : [];
    const phone = current ? String(current.customerPhone || '').replace(/\D/g, '') : '';

    return (
        <div className="space-y-3">
            {current && (
                <section className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
                    {stops.length > 0 && (
                        <div className="relative h-[42vh] min-h-[260px]">
                            <Suspense fallback={<div className="h-full flex items-center justify-center bg-gray-100"><Loader2 className="w-6 h-6 animate-spin text-gray-500" /></div>}>
                                <RouteMap pins={pins} line={guide?.line || []} follow={position} />
                            </Suspense>
                            {position && located && guide?.text && (
                                <div className="absolute top-2 left-2 right-14 bg-gray-900 text-white rounded-xl px-3 py-2.5 flex items-center gap-3" role="status">
                                    <TurnIcon turn={guide.turn} />
                                    <p className="font-bold leading-tight min-w-0"><span className="block text-lg">{distance(guide.next)}</span><span className="block text-sm font-medium">{guide.text}</span></p>
                                </div>
                            )}
                        </div>
                    )}
                    <div className="p-4">
                        <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                                <h2 className="text-xl font-bold text-gray-900 break-words">{clean(current.customerName) || 'Cliente'}</h2>
                                <p className="text-base text-gray-800 mt-0.5 break-words">{[a.street, a.number].filter(Boolean).join(', ') || 'Endereço não informado'}</p>
                                <p className="text-sm text-gray-600 break-words">{[a.neighborhood, a.complement].filter(Boolean).join('. ')}</p>
                            </div>
                            {position && located && guide && <p className="text-right shrink-0"><span className="block text-xl font-bold text-gray-900">{Math.max(1, Math.round(guide.minutes))} min</span><span className="block text-sm text-gray-600">{distance(guide.meters)}</span></p>}
                        </div>
                        {(!located || current.locationSource === 'rua' || current.locationSource === 'bairro') && <p className="text-sm font-bold text-amber-800 mt-2">{located ? 'Posição aproximada. Confira o número.' : 'Sem posição no mapa. Siga pelo endereço ou chame o cliente.'}</p>}
                        <p className={`mt-3 text-base font-bold ${current.pay ? 'text-green-700' : 'text-gray-900'}`}>{charge(current)}</p>

                        <button onClick={() => onMark(current.id, true)} disabled={markingId !== null} className="w-full mt-3 bg-green-700 text-white py-4 text-lg font-bold rounded-xl flex items-center justify-center gap-2 disabled:opacity-60">
                            {markingId === current.id ? <Loader2 className="w-5 h-5 animate-spin" /> : <Check className="w-5 h-5" />} Entreguei ao cliente
                        </button>
                        <div className="grid grid-cols-2 gap-2 mt-2">
                            {phone && <a href={`https://wa.me/${phone}`} target="_blank" rel="noopener noreferrer" className="py-3 rounded-xl border border-gray-300 text-sm font-bold text-gray-800 flex items-center justify-center gap-2"><MessageCircle className="w-4 h-4" /> Cliente</a>}
                            <a href={googleLink(current)} target="_blank" rel="noopener noreferrer" className={`py-3 rounded-xl border border-gray-300 text-sm font-bold text-gray-800 flex items-center justify-center gap-2 ${phone ? '' : 'col-span-2'}`}><Navigation className="w-4 h-4" /> Google Maps</a>
                        </div>
                        {items.length > 0 && (
                            <details key={current.id} className="mt-3 border-t border-gray-200 pt-3">
                                <summary className="text-sm font-bold text-gray-700 cursor-pointer py-1">Itens do pedido ({items.reduce((n, i) => n + (Number(i.quantity) || 1), 0)})</summary>
                                <ul className="mt-2 space-y-2 text-sm text-gray-800">
                                    {items.map((item, i) => {
                                        const options = (Array.isArray(item.selectedOptions) ? item.selectedOptions : []).map((o: any) => typeof o === 'string' ? o : o?.optionName || o?.name).filter(Boolean);
                                        return <li key={i}><b>{item.quantity}x {item.name || item.productName}</b>{options.length > 0 && <span className="block text-gray-600">{options.join(', ')}</span>}{(item.note || item.observation || item.observations) && <span className="block text-gray-600">Obs: {item.note || item.observation || item.observations}</span>}</li>;
                                    })}
                                </ul>
                            </details>
                        )}
                    </div>
                </section>
            )}

            {route.length > 1 && (
                <section className="bg-white rounded-2xl border border-gray-200 px-4 py-2">
                    <h3 className="text-sm font-bold text-gray-700 pt-2">Depois</h3>
                    {route.slice(1).map((o, i) => (
                        <button key={o.id} onClick={() => setChosen(o.id)} className="w-full flex items-center gap-3 py-3 text-left border-b border-gray-100 last:border-0" aria-label={`Ir primeiro para ${clean(o.customerName)}`}>
                            <span className="w-7 h-7 rounded-full bg-gray-500 text-white text-sm font-bold flex items-center justify-center shrink-0">{i + 2}</span>
                            <span className="min-w-0 flex-1"><b className="block text-gray-900 truncate">{clean(o.customerName)}</b><span className="block text-sm text-gray-600 truncate">{[addressOf(o).street, addressOf(o).neighborhood].filter(Boolean).join(', ')}</span></span>
                            <span className="text-sm font-bold text-gray-600 flex items-center">Ir antes <ChevronRight className="w-4 h-4" /></span>
                        </button>
                    ))}
                </section>
            )}

            {delivered.length > 0 && (
                <section className="bg-white rounded-2xl border border-gray-200 px-4 py-2">
                    <h3 className="text-sm font-bold text-gray-700 pt-2">Entregues, falta o restaurante concluir</h3>
                    {delivered.map(o => (
                        <div key={o.id} className="flex items-center gap-3 py-3 border-b border-gray-100 last:border-0">
                            <Check className="w-5 h-5 text-green-700 shrink-0" />
                            <div className="min-w-0 flex-1"><p className="font-bold text-gray-900 truncate">{clean(o.customerName)}</p><p className={`text-sm ${isCash(o) && !o.pay ? 'text-amber-800 font-bold' : 'text-gray-600'}`}>{o.pay ? 'Pagamento acertado' : isCash(o) ? 'Entregue o dinheiro no caixa' : 'Aguardando o caixa'}</p></div>
                            <button onClick={() => onMark(o.id, false)} disabled={markingId !== null} className="py-2 text-sm font-bold text-gray-600 underline">Desfazer</button>
                        </div>
                    ))}
                </section>
            )}
            {held.length > 0 && <p className="text-sm text-gray-700 px-1">{held.length === 1 ? '1 pedido espera' : `${held.length} pedidos esperam`} o restaurante liberar a saída.</p>}
        </div>
    );
};
export default CourierRoute;
