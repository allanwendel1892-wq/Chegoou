import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bike, Check, ChefHat, Clock, Play, StickyNote, Store, Utensils } from 'lucide-react';
import { Company, Order } from '../types';
import { SalonRound, isRound, prepTimeMinutes, roundToOrder, useSalonRounds } from '../services/salonService';
import { notifyStatusChange } from '../services/notifyService';
import { chime, useWakeLock } from './posUtils';
import CallAlerts from './CallAlerts';

/**
 * Telas para deixar abertas num monitor ou TV:
 *  /cozinha : o que montar agora, com observações em destaque e conferência item a item
 *  /painel  : senhas em preparo e prontas, para os clientes
 */

interface ScreenProps { company: Company; orders: Order[]; updateOrderStatus: (id: string, status: Order['status']) => void; }

/** Um toque inicial libera o som no navegador, entra em tela cheia e impede a tela de apagar. */
const StartGate: React.FC<{ title: string; text: string; children: React.ReactNode }> = ({ title, text, children }) => {
    const [started, setStarted] = useState(false);
    useWakeLock(started);

    if (started) return <>{children}</>;
    return (
        <div className="min-h-screen bg-gray-900 text-white flex flex-col items-center justify-center p-8 text-center">
            <h1 className="text-4xl font-black">{title}</h1>
            <p className="text-lg text-gray-300 mt-3 max-w-md">{text}</p>
            <button onClick={() => { chime(); document.documentElement.requestFullscreen?.().catch(() => {}); setStarted(true); }} className="mt-8 px-10 py-5 rounded-2xl bg-red-600 text-xl font-black flex items-center gap-3 hover:bg-red-700">
                <Play className="w-6 h-6" /> Iniciar tela
            </button>
        </div>
    );
};

const useNow = (ms: number) => {
    const [now, setNow] = useState(Date.now());
    useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
    return now;
};

/** Pedidos do delivery/balcão e rodadas das mesas numa lista só, do mais antigo para o mais novo. */
const useAllOrders = (company: Company, orders: Order[]) => {
    const { rounds, changeStatus } = useSalonRounds(company.id);
    const all = useMemo(() => [...orders.filter(o => o.origin?.toLowerCase() !== 'salon'), ...rounds.map((r: SalonRound) => roundToOrder(r))]
        .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime()), [orders, rounds]);
    return { all, changeStatus };
};

/** Toca quando aparece um id que não estava na tela. */
const useChimeOnNew = (ids: string[]) => {
    const seen = useRef<Set<string> | null>(null);
    const key = ids.join();
    useEffect(() => {
        if (seen.current && ids.some(id => !seen.current!.has(id))) chime();
        seen.current = new Set([...(seen.current || []), ...ids]);
    }, [key]);
};

const isDelivery = (o: Order) => !isRound(o) && !/pickup|retirada/i.test(o.deliveryMethod || '');
const ticketName = (o: Order) => isRound(o) ? `Mesa ${(o as any).tableNumber}` : `#${o.id.slice(-4)}`;
/** Nome do cliente sem complementos entre parênteses. Vazio quando não foi informado. */
const customerName = (o: Order) => String(isRound(o) ? (o as any).tableCustomer : o.customerName || '').replace(/\(.*?\)/g, '').trim();
const orderNotes = (o: Order): string[] => [(o as any).customerNotes, o.observacoes].filter(Boolean);

/** Opções do item, uma por linha, com a fração dos sabores ("1/2 Calabresa"). */
const optionLines = (item: any): { group: string; name: string }[] => {
    const options: any[] = item.selectedOptions || [];
    return options.map(o => {
        const name = String(o.name || o.optionName || '');
        const sameGroup = options.filter(x => (x.groupName || '') === (o.groupName || '')).length;
        return { group: o.groupName || '', name: o.dividePrice && sameGroup > 1 && !/^\d+\/\d+/.test(name) ? `1/${sameGroup} ${name}` : name };
    });
};

// ---------------------------------------------------------------- cozinha
const CHECK_KEY = '@Cozinha:conferidos';
const readChecks = (): Record<string, number[]> => { try { return JSON.parse(localStorage.getItem(CHECK_KEY) || '{}'); } catch { return {}; } };

const Note: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <p className="kitchen-note mt-2 bg-amber-300 text-gray-900 rounded-lg px-3 py-2 text-xl font-black leading-snug flex gap-2 break-words"><StickyNote className="w-6 h-6 shrink-0 mt-0.5" /><span className="min-w-0">{children}</span></p>
);

const KitchenBoard: React.FC<ScreenProps> = ({ company, orders, updateOrderStatus }) => {
    const { all, changeStatus } = useAllOrders(company, orders);
    const now = useNow(10000);
    const pending = all.filter(o => o.status === 'pending');
    // Adiantados pelo painel de Entregas vêm primeiro; entre eles, o mais antigo
    const preparing = all.filter(o => o.status === 'preparing').sort((a, b) => Number(!!b.rushWith) - Number(!!a.rushWith));
    const limit = prepTimeMinutes(company);
    const [checks, setChecks] = useState(readChecks);
    useChimeOnNew([...pending, ...preparing].flatMap(o => o.rushWith ? [o.id, `${o.id}:adiantar`] : [o.id]));

    const move = (order: Order, status: 'preparing' | 'ready') => {
        if (isRound(order)) { changeStatus(order.id, status); return; }
        updateOrderStatus(order.id, status);
        notifyStatusChange(order, status, company.id, company.name);
    };

    const toggle = (orderId: string, index: number) => setChecks(prev => {
        const list = prev[orderId] || [];
        const active = new Set(preparing.map(o => o.id));
        const next = Object.fromEntries(Object.entries(prev).filter(([id]) => active.has(id)));
        next[orderId] = list.includes(index) ? list.filter(i => i !== index) : [...list, index];
        try { localStorage.setItem(CHECK_KEY, JSON.stringify(next)); } catch { /* segue na memória */ }
        return next;
    });

    return (
        <div className="min-h-screen bg-gray-900 text-white">
            <style>{`@keyframes kitchenNote { 0%, 100% { background-color: #fcd34d; } 50% { background-color: #fff; } }
                .kitchen-note { animation: kitchenNote 1.4s ease-in-out infinite; }
                @media (prefers-reduced-motion: reduce) { .kitchen-note { animation: none; } }`}</style>
            <CallAlerts companyId={company.id} />
            <header className="px-5 py-3 flex items-center justify-between gap-4 border-b border-gray-700">
                <h1 className="text-2xl font-black flex items-center gap-3"><ChefHat className="w-8 h-8 text-red-500" /> Cozinha</h1>
                <p className="text-lg font-bold">{preparing.length} em preparo</p>
                <p className="text-2xl font-black tabular-nums">{new Date(now).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</p>
            </header>

            {pending.length > 0 && (
                <section className="px-5 py-3 bg-red-700 flex items-center gap-3 overflow-x-auto">
                    <h2 className="font-black text-lg whitespace-nowrap">{pending.length} {pending.length === 1 ? 'pedido novo' : 'pedidos novos'}</h2>
                    {pending.map(o => (
                        <button key={o.id} onClick={() => move(o, 'preparing')} className="shrink-0 bg-white text-gray-900 rounded-xl px-4 py-2 text-left hover:bg-gray-100">
                            <span className="block text-xl font-black leading-tight">{customerName(o) || ticketName(o)}</span>
                            {customerName(o) && <span className="block text-sm font-bold text-gray-600">{ticketName(o)}</span>}
                            {[...orderNotes(o), ...(Array.isArray(o.items) ? o.items : []).map((i: any) => i.note || i.observation).filter(Boolean)].map((n, i) => (
                                <span key={i} className="block max-w-xs mt-1 bg-amber-300 rounded px-2 py-0.5 text-sm font-bold break-words">{n}</span>
                            ))}
                            <span className="block text-sm font-bold text-red-700 mt-1">Iniciar preparo</span>
                        </button>
                    ))}
                </section>
            )}

            {preparing.length === 0 ? (
                <p className="text-center text-2xl font-bold text-gray-300 mt-32">Nenhum pedido em preparo.</p>
            ) : (
                <main className="p-4 grid gap-4 items-start grid-cols-[repeat(auto-fill,minmax(min(100%,340px),1fr))]">
                    {preparing.map(o => {
                        const items: any[] = Array.isArray(o.items) ? o.items : [];
                        const done = (checks[o.id] || []).filter(i => i < items.length);
                        const minutes = Math.max(0, Math.floor((now - o.timestamp.getTime()) / 60000));
                        const late = minutes >= limit;
                        const soon = !late && minutes >= limit * 0.7;
                        const notes = orderNotes(o);
                        const name = customerName(o);
                        const complete = done.length === items.length;
                        return (
                            <article key={o.id} className={`bg-white text-gray-900 rounded-2xl overflow-hidden flex flex-col ${o.rushWith ? 'ring-4 ring-blue-500' : ''}`}>
                                {o.rushWith && <p className="bg-blue-700 text-white px-4 py-2 text-xl font-black">Fazer agora: {o.rushWith}</p>}
                                <div className={`px-4 py-3 flex items-center justify-between gap-2 ${late ? 'bg-red-600 text-white' : soon ? 'bg-orange-400' : 'bg-gray-200'}`}>
                                    <div className="min-w-0">
                                        <h2 className="text-3xl font-black leading-tight break-words">{name || ticketName(o)}</h2>
                                        <p className="text-base font-bold mt-1 flex flex-wrap items-center gap-x-1.5">
                                            {name && <span className="mr-1">{ticketName(o)}</span>}
                                            {isRound(o) ? <><Utensils className="w-4 h-4 shrink-0" /> {(o as any).roundNumber}º pedido</> : isDelivery(o) ? <><Bike className="w-4 h-4 shrink-0" /> Entrega</> : <><Store className="w-4 h-4 shrink-0" /> Retirada</>}
                                        </p>
                                    </div>
                                    <p className="text-2xl font-black flex items-center gap-1.5 whitespace-nowrap"><Clock className="w-6 h-6" /> {minutes} min</p>
                                </div>
                                <div className="p-4 flex-1">
                                    {notes.map((n, i) => <Note key={i}>{n}</Note>)}
                                    {items.length === 0 && <p className="text-xl font-bold whitespace-pre-wrap mt-2">{o.raw_description || 'Sem descrição'}</p>}
                                    <ul className="divide-y divide-gray-200">
                                        {items.map((item, i) => {
                                            const checked = done.includes(i);
                                            return (
                                                <li key={i} className="py-3">
                                                    <button onClick={() => toggle(o.id, i)} aria-pressed={checked} className="w-full text-left flex gap-3">
                                                        <span className={`w-9 h-9 rounded-lg border-2 flex items-center justify-center shrink-0 ${checked ? 'bg-green-600 border-green-600 text-white' : 'border-gray-400'}`}>{checked && <Check className="w-6 h-6" />}</span>
                                                        <span className={`flex-1 min-w-0 ${checked ? 'opacity-50' : ''}`}>
                                                            <span className="block text-2xl font-black leading-tight break-words">{item.quantity}x {item.productName || item.name}</span>
                                                            {optionLines(item).map((line, k, lines) => (
                                                                <span key={k} className="block text-xl font-bold text-gray-700 leading-snug">
                                                                    {line.group && line.group !== lines[k - 1]?.group && <span className="block text-sm text-gray-500 mt-1">{line.group}</span>}
                                                                    {line.name}
                                                                </span>
                                                            ))}
                                                        </span>
                                                    </button>
                                                    {(item.note || item.observation) && <Note>{item.note || item.observation}</Note>}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                </div>
                                <button onClick={() => move(o, 'ready')} disabled={!complete} className={`py-4 text-xl font-black ${complete ? 'bg-green-600 text-white hover:bg-green-700' : 'bg-gray-200 text-gray-600'}`}>
                                    {complete ? 'Pedido pronto' : `Confira os itens (${done.length} de ${items.length})`}
                                </button>
                            </article>
                        );
                    })}
                </main>
            )}
        </div>
    );
};

export const KitchenScreen: React.FC<ScreenProps> = props => (
    <StartGate title="Tela da cozinha" text="Toque para ligar o som dos pedidos novos e manter a tela acesa."><KitchenBoard {...props} /></StartGate>
);

// ---------------------------------------------------------------- painel de senhas
const PanelBoard: React.FC<Omit<ScreenProps, 'updateOrderStatus'>> = ({ company, orders }) => {
    const { all } = useAllOrders(company, orders);
    const now = useNow(10000);
    const [showDelivery, setShowDelivery] = useState(() => { try { return localStorage.getItem('@Painel:entregas') === '1'; } catch { return false; } });
    const visible = all.filter(o => showDelivery || !isDelivery(o));
    const preparing = visible.filter(o => o.status === 'preparing');
    const ready = visible.filter(o => o.status === 'ready' || o.status === 'waiting_courier').reverse(); // o último a ficar pronto costuma ser o mais novo
    useChimeOnNew(ready.map(o => o.id));

    // Só senha e primeiro nome: a tela fica à vista de todos
    const firstName = (o: Order) => customerName(o).split(' ')[0];
    const toggleDelivery = () => setShowDelivery(v => { try { localStorage.setItem('@Painel:entregas', v ? '0' : '1'); } catch { /* ignora */ } return !v; });

    return (
        <div className="h-screen flex flex-col bg-white overflow-hidden">
            <header className="px-8 py-4 flex items-center justify-between gap-4 bg-gray-900 text-white">
                <div className="flex items-center gap-4 min-w-0">
                    {company.logo && <img src={company.logo} alt="" className="w-14 h-14 rounded-full object-cover bg-white" />}
                    <h1 className="text-3xl font-black truncate">{company.name}</h1>
                </div>
                <div className="flex items-center gap-6">
                    <button onClick={toggleDelivery} className="text-sm font-bold text-gray-300 hover:text-white">{showDelivery ? 'Ocultar entregas' : 'Mostrar entregas'}</button>
                    <p className="text-4xl font-black tabular-nums">{new Date(now).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</p>
                </div>
            </header>
            <div className="flex-1 min-h-0 grid grid-cols-2">
                <section className="min-h-0 flex flex-col bg-gray-100">
                    <h2 className="px-8 py-5 text-[clamp(1.5rem,3.5vw,3.5rem)] font-black text-gray-700 leading-none">Em preparo</h2>
                    <div className="flex-1 min-h-0 overflow-y-auto px-8 pb-6 grid grid-cols-1 lg:grid-cols-2 gap-4 content-start">
                        {preparing.map(o => (
                            <p key={o.id} className="text-[clamp(1.5rem,3vw,3.25rem)] font-black text-gray-800 leading-tight break-words">{firstName(o) || ticketName(o)}{firstName(o) && <span className="block text-[clamp(1rem,1.4vw,1.5rem)] font-bold text-gray-600">{ticketName(o)}</span>}</p>
                        ))}
                    </div>
                </section>
                <section className="min-h-0 flex flex-col bg-green-700 text-white">
                    <h2 className="px-8 py-5 text-[clamp(1.5rem,3.5vw,3.5rem)] font-black leading-none">Pronto</h2>
                    <div className="flex-1 min-h-0 overflow-y-auto px-8 pb-6 grid grid-cols-1 lg:grid-cols-2 gap-4 content-start">
                        {ready.map(o => (
                            <p key={o.id} className="bg-white text-green-800 rounded-2xl px-5 py-4 text-[clamp(1.75rem,3.75vw,4rem)] font-black leading-tight break-words">{firstName(o) || ticketName(o)}{firstName(o) && <span className="block text-[clamp(1rem,1.4vw,1.5rem)] font-bold text-gray-700">{ticketName(o)}</span>}</p>
                        ))}
                    </div>
                </section>
            </div>
        </div>
    );
};

export const PanelScreen: React.FC<Omit<ScreenProps, 'updateOrderStatus'>> = props => (
    <StartGate title="Painel de senhas" text="Toque para ligar o aviso sonoro e manter a tela acesa."><PanelBoard {...props} /></StartGate>
);
