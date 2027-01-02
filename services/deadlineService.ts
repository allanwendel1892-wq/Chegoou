import { STOP_MINUTES, TURNAROUND } from './dispatchPlan';

/**
 * PRAZO DOS PEDIDOS (só contas)
 * Prazo = hora em que o pedido chegou + estimativa de saída que valia naquele momento.
 * Entrega termina quando o cliente recebe; retirada e mesa, quando fica pronto.
 */
export interface Timed {
    id: string; status: string; deliveryMethod?: string | null; origin?: string | null; isRound?: boolean;
    timestamp: any; queuedAt?: any; kitchenReadyAt?: any; readyAt?: any; dispatchedAt?: any; courierDeliveredAt?: any; completedAt?: any;
    promisedMinutes?: number | null; travelMinutes?: number | null; courierId?: string | null; tripId?: string | null;
    deliveryLat?: number | null; deliveryLng?: number | null;
}
const MIN = 60000;
const ms = (v: any): number | null => { if (!v) return null; const t = v instanceof Date ? v.getTime() : Date.parse(v); return Number.isFinite(t) ? t : null; };
const table = (o: Timed) => !!o.isRound;
export const isDelivery = (o: Timed) => !table(o) && !/pickup|retirada/i.test(o.deliveryMethod || '');

export const stages = (o: Timed) => {
    const start = ms(o.queuedAt) ?? ms(o.timestamp) ?? 0;
    const ready = ms(o.kitchenReadyAt) ?? (table(o) ? ms(o.readyAt) : null);
    const out = ms(o.dispatchedAt), marked = ms(o.courierDeliveredAt);
    const done = o.status === 'delivered' ? ms(o.completedAt) ?? ms(o.readyAt) : null;
    return { start, ready, out, marked, end: isDelivery(o) ? marked ?? done : ready ?? done };
};
export const promiseOf = (o: Timed, estimate: number) => o.promisedMinutes || estimate;
const plural = (n: number) => `${Math.max(1, Math.round(n))} min`;

export type Level = 'ok' | 'soon' | 'late';
/** Situação para o Kanban. Antes da entrega desconta o tempo de rua, para avisar enquanto ainda dá para agir. */
export const deadline = (o: Timed, estimate: number, now: number): { level: Level; text: string } | null => {
    if (['waiting_payment', 'cancelled'].includes(o.status)) return null;
    const promise = promiseOf(o, estimate), s = stages(o);
    const limit = s.start + promise * MIN;
    if (s.end !== null) {
        const over = (s.end - limit) / MIN;
        return over >= 1 ? { level: 'late', text: `Terminou ${plural(over)} depois do prazo` } : { level: 'ok', text: 'Cumpriu o prazo' };
    }
    if (o.status === 'delivered') return null;
    const left = (limit - now) / MIN;
    if (left < 0) return { level: 'late', text: `Atrasado ${plural(-left)}` };
    const travel = isDelivery(o) && o.travelMinutes ? o.travelMinutes : 0;
    const road = s.out !== null && o.status === 'delivering' ? Math.max(0, travel - (now - s.out) / MIN) : travel;
    const slack = left - road, warn = Math.max(5, promise * 0.25);
    if (slack < 0) return { level: 'late', text: `Vai atrasar ${plural(-slack)}` };
    const verb = travel && o.status !== 'delivering' ? 'Sair em até' : 'Faltam';
    return { level: slack <= warn ? 'soon' : 'ok', text: `${verb} ${plural(slack)}` };
};

// ------------------------------------------------------------------ relatório
export type Stage = 'kitchen' | 'wait' | 'street' | 'unknown';
export const STAGE_LABEL: Record<Stage, string> = { kitchen: 'Cozinha', wait: 'Espera para sair', street: 'Na rua', unknown: 'Sem registro' };

export interface Measured<T extends Timed = Timed> {
    order: T; promise: number; took: number; late: number; stage: Stage | null;
    kitchen: number | null; wait: number | null; street: number | null;
    /** rua prevista até este cliente, contando as paradas anteriores da mesma viagem */ expected: number | null;
    /** do cliente anterior (ou da loja) até este */ leg: number | null; legExpected: number | null;
    /** marcado pelo entregador; sem isso a hora é a da conclusão no caixa */ exact: boolean;
}
const median = (list: number[]) => list.length ? [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)] : null;
/** Minutos entre dois clientes, estimados pela distância. */
const hop = (a: Timed, b: Timed) => {
    if ([a.deliveryLat, a.deliveryLng, b.deliveryLat, b.deliveryLng].some(v => typeof v !== 'number')) return null;
    const y = (a.deliveryLat! - b.deliveryLat!) * 110.57, x = (a.deliveryLng! - b.deliveryLng!) * 111.32 * Math.cos(a.deliveryLat! * Math.PI / 180);
    return Math.hypot(x, y) * 1.4 / 25 * 60;
};

/** Mede os pedidos terminados. estimate vale para os antigos, que não guardaram o prazo. */
export const measure = <T extends Timed>(orders: T[], estimate: number): Measured<T>[] => {
    const finished = orders.filter(o => o.status !== 'cancelled' && stages(o).end !== null);
    const trips = new Map<string, T[]>();
    finished.filter(o => o.tripId && isDelivery(o) && o.courierDeliveredAt).forEach(o => trips.set(o.tripId!, [...(trips.get(o.tripId!) || []), o]));
    trips.forEach(list => list.sort((a, b) => ms(a.courierDeliveredAt)! - ms(b.courierDeliveredAt)!));   // a ordem que ele fez

    const list = finished.map((order): Measured<T> => {
        const s = stages(order), promise = promiseOf(order, estimate), minutes = (a: number | null, b: number | null) => a !== null && b !== null && b >= a ? (b - a) / MIN : null;
        const delivery = isDelivery(order), exact = !delivery || !!order.courierDeliveredAt;
        const took = (s.end! - s.start) / MIN;
        const mates = order.tripId ? trips.get(order.tripId) : undefined, index = mates ? mates.indexOf(order) : -1;
        // cada trecho vai de uma entrega marcada até a próxima: caminho mais o atendimento na porta
        const direct = (o: T) => typeof o.travelMinutes === 'number' ? o.travelMinutes + STOP_MINUTES : null;
        let expected = delivery ? direct(order) : null, leg = delivery && exact ? minutes(s.out, s.end) : null, legExpected = expected;
        if (mates && index > 0) {
            const before = mates[index - 1];
            leg = minutes(ms(before.courierDeliveredAt), s.end);
            const between = hop(before, order);
            legExpected = between === null ? null : between + STOP_MINUTES;
            expected = direct(mates[0]);
            for (let i = 1; i <= index && expected !== null; i++) { const h = hop(mates[i - 1], mates[i]); expected = h === null ? null : expected + h + STOP_MINUTES; }
        }
        return { order, promise, took, late: Math.max(0, took - promise), stage: null, exact, expected, leg, legExpected,
            kitchen: minutes(s.start, s.ready), wait: delivery ? minutes(s.ready, s.out) : null, street: delivery ? minutes(s.out, s.end) : null };
    });

    // Onde atrasou: a etapa que mais passou da sua parte do prazo.
    // Rua = tempo previsto; saída = 5 min; cozinha = o resto, pelo menos 40% do prazo
    const usual = median(list.filter(m => m.exact && m.street !== null).map(m => m.street!)) ?? 15;
    list.forEach(m => {
        if (m.late < 1) { m.late = 0; return; }
        if (m.kitchen === null) { m.stage = 'unknown'; return; }
        if (!isDelivery(m.order)) { m.stage = 'kitchen'; return; }
        const street = m.expected ?? usual;
        const over: [Stage, number][] = [
            ['kitchen', m.kitchen - Math.max(m.promise * 0.4, m.promise - street - TURNAROUND)],
            ['wait', (m.wait ?? 0) - TURNAROUND], ['street', (m.street ?? 0) - street]];
        m.stage = over.sort((a, b) => b[1] - a[1])[0][0];
    });
    return list;
};

export interface CourierRank {
    id: string; deliveries: number; measured: number; unreliable: number; perDelivery: number | null;
    /** tempo real dividido pelo previsto: 1 = no previsto, 0,8 = 20% mais rápido */ pace: number | null;
    /** só com entrega marcada pelo entregador */ marked: number; onTime: number; streetLate: number;
}
export const MIN_RANK = 5;         // menos que isso não sustenta comparação

/** Compara os entregadores pelo tempo de cada trecho, não do pedido inteiro: cozinha e distância não contam contra eles. */
export const rankCouriers = (list: Measured[]): CourierRank[] => {
    const groups = new Map<string, Measured[]>();
    list.filter(m => isDelivery(m.order) && m.order.courierId).forEach(m => groups.set(m.order.courierId!, [...(groups.get(m.order.courierId!) || []), m]));
    return Array.from(groups, ([id, own]) => {
        // marcado em menos de 1 min ou depois de 2 h: tocou o botão fora de hora
        const valid = own.filter(m => m.exact && m.leg !== null && m.leg >= 1 && m.leg <= 120);
        const compared = valid.filter(m => m.legExpected !== null && m.legExpected > 0);
        const total = (f: (m: Measured) => number, l: Measured[]) => l.reduce((n, m) => n + f(m), 0);
        return { id, deliveries: own.length, measured: valid.length, unreliable: own.length - valid.length,
            perDelivery: valid.length ? total(m => m.leg!, valid) / valid.length : null,
            pace: compared.length >= MIN_RANK ? total(m => m.leg!, compared) / total(m => Math.max(2, m.legExpected!), compared) : null,
            marked: own.filter(m => m.exact).length, onTime: own.filter(m => m.exact && m.late === 0).length, streetLate: own.filter(m => m.exact && m.stage === 'street').length };
    });
};
