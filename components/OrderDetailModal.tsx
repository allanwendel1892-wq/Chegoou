import React, { useEffect, useState } from 'react';
import { X, User, Phone, MapPin, Bike, Store, Utensils, MessageSquare, ShoppingBag, StickyNote, Wallet, Clock, Ticket } from 'lucide-react';
import { supabase } from '../services/supabaseClient';

/**
 * Tela com tudo de um pedido do histórico: itens com opções e observações,
 * cliente, entrega, pagamento, valores e horários de cada etapa.
 * Recebe a linha do banco como veio (camelCase ou snake_case).
 */

type Kind = 'app' | 'pdv' | 'mesa' | 'whatsapp';

/** Agrupa as origens gravadas no banco: o PDV grava 'pos' e o fechamento de mesa grava 'salon'. */
export const originKind = (origin?: string): Kind => {
    const o = (origin || '').toLowerCase();
    if (o === 'pos' || o === 'pdv') return 'pdv';
    if (o.startsWith('salon')) return 'mesa';
    if (o === 'whatsapp') return 'whatsapp';
    return 'app';
};

const ORIGIN: Record<Kind, { label: string; icon: React.ElementType; cls: string }> = {
    app: { label: 'App / Cardápio', icon: ShoppingBag, cls: 'bg-blue-50 text-blue-700 border-blue-100' },
    pdv: { label: 'Balcão (PDV)', icon: Store, cls: 'bg-purple-50 text-purple-700 border-purple-100' },
    mesa: { label: 'Mesa', icon: Utensils, cls: 'bg-amber-50 text-amber-700 border-amber-100' },
    whatsapp: { label: 'WhatsApp', icon: MessageSquare, cls: 'bg-green-50 text-green-700 border-green-100' },
};

const STATUS: Record<string, { label: string; cls: string }> = {
    waiting_payment: { label: 'Aguardando pagamento', cls: 'bg-yellow-50 text-yellow-700 border-yellow-100' },
    pending: { label: 'Pendente', cls: 'bg-yellow-50 text-yellow-700 border-yellow-100' },
    preparing: { label: 'Em preparo', cls: 'bg-orange-50 text-orange-700 border-orange-100' },
    ready: { label: 'Pronto', cls: 'bg-blue-50 text-blue-700 border-blue-100' },
    waiting_courier: { label: 'Aguardando entregador', cls: 'bg-blue-50 text-blue-700 border-blue-100' },
    delivering: { label: 'Em rota', cls: 'bg-indigo-50 text-indigo-700 border-indigo-100' },
    delivered: { label: 'Concluído', cls: 'bg-green-50 text-green-700 border-green-100' },
    cancelled: { label: 'Cancelado', cls: 'bg-red-50 text-red-700 border-red-100' },
};

const PAYMENT_STATUS: Record<string, string> = { pending: 'Pendente', approved: 'Aprovado', rejected: 'Recusado', refunded: 'Estornado' };

const pick = (o: any, ...keys: string[]) => {
    for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== '') return o[k];
    return undefined;
};
const parseJson = (v: any) => {
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { return v; }
};
const money = (n: any) => `R$ ${(Number(n) || 0).toFixed(2).replace('.', ',')}`;
const dateTime = (v: any) => {
    const d = new Date(v);
    return isNaN(d.getTime()) ? '' : d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
};

const paymentLabel = (method?: string) => {
    const m = (method || '').toLowerCase().trim();
    if (!m) return '—';
    if (m === 'cash' || m === 'dinheiro') return 'Dinheiro';
    if (m === 'card' || m === 'cartao' || m === 'cartão') return 'Cartão';
    if (m === 'pix') return 'PIX';
    if (m === 'mesa') return 'Conta da mesa';
    return method!.charAt(0).toUpperCase() + method!.slice(1);
};

/** Opções do item agrupadas ("Sabores: 1/2 Calabresa, 1/2 Frango"). */
const optionGroups = (item: any) => {
    const options: any[] = Array.isArray(item?.selectedOptions) ? item.selectedOptions : [];
    const groups = new Map<string, { names: string[]; extra: number }>();
    options.forEach(o => {
        const isObj = o && typeof o === 'object';
        const group = isObj ? String(o.groupName || '') : '';
        let name = isObj ? String(o.name || o.optionName || '') : String(o);
        const sameGroup = options.filter(x => (x?.groupName || '') === group).length;
        if (isObj && o.dividePrice && sameGroup > 1 && !/^\d+\/\d+/.test(name)) name = `1/${sameGroup} ${name}`;
        const g = groups.get(group) || { names: [], extra: 0 };
        g.names.push(name);
        g.extra += isObj && !o.dividePrice ? Number(o.price) || 0 : 0;
        groups.set(group, g);
    });
    return Array.from(groups.entries()).map(([group, g]) => ({ group, ...g }));
};

const Section: React.FC<{ title: string; icon: React.ElementType; children: React.ReactNode }> = ({ title, icon: Icon, children }) => (
    <section className="bg-white border border-gray-200 rounded-xl p-4">
        <h3 className="text-xs font-bold text-gray-500 uppercase flex items-center gap-1.5 mb-3"><Icon className="w-4 h-4" /> {title}</h3>
        {children}
    </section>
);

const Row: React.FC<{ label: string; value: React.ReactNode; strong?: boolean; className?: string }> = ({ label, value, strong, className = '' }) => (
    <div className={`flex justify-between gap-3 text-sm ${className}`}>
        <span className={strong ? 'font-bold text-gray-900' : 'text-gray-500'}>{label}</span>
        <span className={`text-right ${strong ? 'font-black text-gray-900' : 'font-medium text-gray-800'}`}>{value}</span>
    </div>
);

interface Props { order: any; onClose: () => void; }

const OrderDetailModal: React.FC<Props> = ({ order, onClose }) => {
    const [courierName, setCourierName] = useState<string>(pick(order, 'courierName', 'courier_name') || '');
    const courierId = pick(order, 'courierId', 'courier_id');

    // Nome do entregador: só busca se o pedido tiver um e o nome não veio junto
    useEffect(() => {
        if (courierName || !courierId) return;
        let alive = true;
        supabase.from('users').select('name').eq('id', courierId).maybeSingle()
            .then(({ data }) => { if (alive && data?.name) setCourierName(data.name); });
        return () => { alive = false; };
    }, [courierId, courierName]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    const items: any[] = parseJson(order.items) || [];
    const address = parseJson(pick(order, 'deliveryAddress', 'delivery_address'));
    const kind = originKind(order.origin);
    const origin = ORIGIN[kind];
    const status = STATUS[order.status] || { label: order.status || '—', cls: 'bg-gray-50 text-gray-700 border-gray-200' };
    const method = String(pick(order, 'deliveryMethod', 'delivery_method') || '').toLowerCase();
    const isDelivery = kind !== 'mesa' && !/pickup|retirada|balc/.test(method) && !!address?.street;

    const subtotal = Number(pick(order, 'subtotal') ?? 0);
    const deliveryFee = Number(pick(order, 'deliveryFee', 'delivery_fee') ?? 0);
    const serviceFee = Number(pick(order, 'serviceFee', 'service_fee') ?? 0);
    const discount = Number(pick(order, 'discountAmount', 'discount_amount') ?? 0);
    const changeFor = Number(pick(order, 'changeFor', 'change_for') ?? 0);
    const total = Number(order.total || 0);
    const coupon = pick(order, 'couponCode', 'coupon_code');
    const paymentStatus = pick(order, 'paymentStatus', 'payment_status');
    const notes = [pick(order, 'customerNotes', 'customer_notes'), pick(order, 'observacoes', 'notes')].filter(Boolean);
    const phone = String(pick(order, 'customerPhone', 'customer_phone') || '');
    const tableNumber = pick(order, 'tableNumber', 'table_number');

    const timeline = [
        { label: 'Pedido feito', at: pick(order, 'timestamp', 'created_at') },
        { label: 'Entrou na fila', at: pick(order, 'queuedAt') },
        { label: 'Ficou pronto', at: pick(order, 'kitchenReadyAt', 'readyAt') },
        { label: 'Saiu para entrega', at: pick(order, 'dispatchedAt') },
        { label: 'Entregue ao cliente', at: pick(order, 'courierDeliveredAt') },
        { label: order.status === 'cancelled' ? 'Cancelado' : 'Concluído', at: pick(order, 'completedAt') },
    ].filter(t => t.at && dateTime(t.at));

    const OriginIcon = origin.icon;

    return (
        <div className="fixed inset-0 z-[80] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4 print:hidden" onClick={onClose}>
            <div className="bg-gray-50 w-full sm:max-w-2xl rounded-t-3xl sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92vh]" onClick={e => e.stopPropagation()}>
                {/* Cabeçalho */}
                <div className="bg-white p-5 border-b border-gray-100 flex justify-between items-start gap-4 shrink-0">
                    <div className="min-w-0">
                        <h2 className="text-xl font-black text-gray-900">Pedido #{String(order.id).slice(-4)}</h2>
                        <p className="text-sm text-gray-500 mt-0.5">{dateTime(pick(order, 'timestamp', 'created_at'))}</p>
                        <div className="flex flex-wrap gap-2 mt-2">
                            <span className={`px-2 py-1 rounded text-[11px] font-bold uppercase border ${status.cls}`}>{status.label}</span>
                            <span className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-bold border ${origin.cls}`}><OriginIcon className="w-3 h-3" /> {origin.label}{tableNumber ? ` ${tableNumber}` : ''}</span>
                            <span className="px-2 py-1 rounded text-[11px] font-bold border bg-gray-50 text-gray-600 border-gray-200">{isDelivery ? 'Entrega' : kind === 'mesa' ? 'Consumo no local' : 'Retirada'}</span>
                        </div>
                    </div>
                    <button onClick={onClose} className="p-2 bg-gray-100 hover:bg-gray-200 rounded-full shrink-0" title="Fechar"><X className="w-5 h-5" /></button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
                    {/* Itens */}
                    <Section title={`Itens (${items.reduce((n, i) => n + (Number(i.quantity) || 0), 0)})`} icon={ShoppingBag}>
                        {items.length === 0 ? <p className="text-sm text-gray-400">Nenhum item registrado.</p> : (
                            <ul className="divide-y divide-gray-100">
                                {items.map((item, idx) => {
                                    const qty = Number(item.quantity) || 1;
                                    const unit = Number(item.price ?? item.finalPrice ?? 0);
                                    const note = item.note || item.observation || item.observacao;
                                    return (
                                        <li key={idx} className="py-3 first:pt-0 last:pb-0">
                                            <div className="flex justify-between gap-3">
                                                <p className="text-sm font-bold text-gray-900"><span className="text-red-600">{qty}x</span> {item.productName || item.name || 'Item'}</p>
                                                <p className="text-sm font-bold text-gray-900 whitespace-nowrap">{money(unit * qty)}</p>
                                            </div>
                                            {optionGroups(item).map((g, i) => (
                                                <p key={i} className="text-xs text-gray-600 mt-1 pl-5">
                                                    {g.group && <span className="font-bold text-gray-700">{g.group}: </span>}{g.names.join(', ')}
                                                    {g.extra > 0 && <span className="text-gray-400"> (+{money(g.extra)})</span>}
                                                </p>
                                            ))}
                                            {note && <p className="text-xs mt-1.5 ml-5 bg-amber-50 text-amber-800 border border-amber-100 rounded px-2 py-1 inline-block">Obs: {note}</p>}
                                            {qty > 1 && <p className="text-[11px] text-gray-400 mt-1 pl-5">{money(unit)} cada</p>}
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </Section>

                    {notes.length > 0 && (
                        <Section title="Observações do pedido" icon={StickyNote}>
                            {notes.map((n, i) => <p key={i} className="text-sm text-gray-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2 mb-2 last:mb-0 whitespace-pre-wrap">{n}</p>)}
                        </Section>
                    )}

                    <div className="grid sm:grid-cols-2 gap-4">
                        {/* Cliente */}
                        <Section title="Cliente" icon={User}>
                            <p className="text-sm font-bold text-gray-900">{pick(order, 'customerName', 'customer_name') || 'Cliente sem nome'}</p>
                            {phone && (
                                <a href={`https://wa.me/${phone.replace(/\D/g, '')}`} target="_blank" rel="noreferrer" className="text-sm text-green-700 hover:underline flex items-center gap-1 mt-1">
                                    <Phone className="w-3.5 h-3.5" /> {phone}
                                </a>
                            )}
                        </Section>

                        {/* Entrega */}
                        <Section title={isDelivery ? 'Entrega' : 'Retirada / Local'} icon={isDelivery ? MapPin : Store}>
                            {isDelivery ? (
                                <div className="text-sm text-gray-800 space-y-0.5">
                                    <p className="font-medium">{address.street}{address.number ? `, ${address.number}` : ''}</p>
                                    {address.complement && <p className="text-gray-600">{address.complement}</p>}
                                    <p className="text-gray-600">{[address.neighborhood, address.city].filter(Boolean).join(' - ')}</p>
                                    {address.reference && <p className="text-gray-500 text-xs">Ref.: {address.reference}</p>}
                                    {address.zipCode && <p className="text-gray-400 text-xs">CEP {address.zipCode}</p>}
                                    {(courierName || courierId) && (
                                        <p className="flex items-center gap-1 text-gray-700 pt-2"><Bike className="w-3.5 h-3.5" /> {courierName || 'Entregador vinculado'}</p>
                                    )}
                                </div>
                            ) : (
                                <p className="text-sm text-gray-700">{kind === 'mesa' ? `Consumo no local${tableNumber ? ` — Mesa ${tableNumber}` : ''}` : 'Cliente retira na loja'}</p>
                            )}
                        </Section>
                    </div>

                    <div className="grid sm:grid-cols-2 gap-4">
                        {/* Pagamento e valores */}
                        <Section title="Pagamento" icon={Wallet}>
                            <div className="space-y-1.5">
                                <Row label="Forma" value={paymentLabel(pick(order, 'paymentMethod', 'payment_method'))} />
                                {paymentStatus && <Row label="Situação" value={PAYMENT_STATUS[paymentStatus] || paymentStatus} />}
                                {changeFor > 0 && <Row label="Troco para" value={`${money(changeFor)} (troco ${money(Math.max(0, changeFor - total))})`} />}
                                <div className="border-t border-gray-100 my-2" />
                                <Row label="Subtotal" value={money(subtotal || total)} />
                                {deliveryFee > 0 && <Row label="Taxa de entrega" value={money(deliveryFee)} />}
                                {serviceFee > 0 && <Row label="Taxa de serviço" value={money(serviceFee)} />}
                                {discount > 0 && <Row label={coupon ? `Desconto (${coupon})` : 'Desconto'} value={`- ${money(discount)}`} className="text-green-700" />}
                                <Row label="Total" value={money(total)} strong className="pt-1" />
                            </div>
                        </Section>

                        {/* Horários */}
                        <Section title="Horários" icon={Clock}>
                            <ol className="space-y-2">
                                {timeline.map((t, i) => (
                                    <li key={i} className="flex justify-between gap-3 text-sm">
                                        <span className="text-gray-500">{t.label}</span>
                                        <span className="font-medium text-gray-800">{dateTime(t.at)}</span>
                                    </li>
                                ))}
                            </ol>
                            {coupon && !discount && <p className="text-xs text-gray-500 mt-3 flex items-center gap-1"><Ticket className="w-3.5 h-3.5" /> Cupom: {coupon}</p>}
                            <p className="text-[11px] text-gray-400 mt-3 break-all">Código completo: {order.id}</p>
                        </Section>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default OrderDetailModal;
