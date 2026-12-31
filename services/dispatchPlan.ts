/**
 * PLANO DE SAÍDAS (só contas, sem banco nem tela)
 *
 * Olha os pedidos prontos E os que estão em preparo, e monta as próximas viagens na ordem dos entregadores.
 *  - A viagem começa pelo pedido pronto mais antigo (sem nenhum pronto, pelo que fica pronto primeiro).
 *  - Outro entra junto quando está no caminho. Se ainda está em preparo, só espera quando isso
 *    entrega mais rápido, no total, do que fazer duas viagens.
 *  - Ninguém recebe mais de MAX_DELAY minutos depois do que receberia saindo sozinho, contando a espera.
 *  - Quem é passado para trás não atrasa mais de MAX_DELAY minutos, e nunca é passado duas vezes.
 *
 * "No caminho" é proporcional, não em minutos: em cidade pequena, dois vizinhos perto da loja
 * economizam só um ou dois minutos, e mesmo assim devem sair juntos.
 */
export const MAX_ORDERS = 3;
export const MAX_DELAY = 10;       // minutos
export const STOP_MINUTES = 3;     // tempo parado em cada cliente
const TURNAROUND = 5;              // entre chegar na loja e sair de novo: pegar pedido, acertar, conferir
const ON_THE_WAY = 0.7;            // o desvio custa no máximo 70% de uma ida e volta só para ele
const SAME_SAVING = 0.85;          // economias parecidas: vence quem espera e passa menos gente para trás
const LOOK_AT = 12;                // os mais antigos

export interface PlanOrder {
    id: string; skipped: boolean;
    /** posição na matriz; null = sem localização */ node: number | null;
    /** minutos até ficar pronto; 0 = pronto */ eta: number;
}
export interface PlanCourier { id: string; /** minutos até poder sair */ at: number; }
export interface Trip {
    courier: string; ids: string[];
    depart: number;                // daqui a quantos minutos sai
    wait: number;                  // quanto do depart é espera da cozinha por quem vai junto
    arrivals: number[];            // daqui a quantos minutos chega em cada cliente
    minutes: number;               // duração até voltar à loja
    saved: number;                 // minutos de rua economizados
    skipped: { id: string; delay: number }[];
}

const permutations = <T,>(list: T[]): T[][] => list.length < 2 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map(p => [x, ...p]));
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

/** Chegada em cada parada e duração até voltar à loja (nó 0 da matriz). */
export const simulate = (nodes: number[], t: number[][]) => {
    let clock = 0, at = 0;
    const arrivals = nodes.map(n => { clock += t[at][n]; at = n; const arrival = clock; clock += STOP_MINUTES; return arrival; });
    return { arrivals, minutes: clock + t[at][0] };
};

/** pool: do mais antigo para o mais novo. others: quando cada um dos outros entregadores pode sair, em ordem. */
const bestTrip = (pool: PlanOrder[], t: number[][], start: number, others: number[]): Omit<Trip, 'courier'> => {
    const ready = pool.filter(o => o.eta <= start);
    const first = ready[0] || pool.reduce((a, b) => b.eta < a.eta ? b : a);
    const own = Math.max(start, first.eta);           // quando o primeiro sairia sozinho
    if (first.node === null) return { ids: [first.id], depart: own, wait: 0, arrivals: [], minutes: 0, saved: 0, skipped: [] };

    const route = (members: PlanOrder[]) => {
        let found: { order: PlanOrder[]; arrivals: number[]; minutes: number } | null = null;
        for (const order of permutations(members)) {
            const sim = simulate(order.map(o => o.node!), t);
            if (!found || sim.minutes < found.minutes - 0.01) found = { order, ...sim };
        }
        return found!;
    };
    const road = (members: PlanOrder[]) => members.length ? route(members).minutes - members.length * STOP_MINUTES : 0;
    const alone = (o: PlanOrder) => t[0][o.node!] + t[o.node!][0];
    const departs = (members: PlanOrder[]) => Math.max(start, ...members.map(o => o.eta));
    /** Quando o i-ésimo que ficou pode sair, se este entregador volta em `back`. */
    const nextChance = (i: number, back: number) => Math.min(others[i] ?? Infinity, back + TURNAROUND);

    const mates = pool.filter(o => o !== first && o.node !== null);
    const groups: PlanOrder[][] = [[]];
    mates.forEach((a, i) => { groups.push([a]); mates.slice(i + 1).forEach(b => groups.push([a, b])); });

    const options: Omit<Trip, 'courier'>[] = [];
    for (const extra of groups) {
        const members = [first, ...extra];
        const total = road(members);
        // 0,3 min de folga: vizinhos de porta da loja
        if (extra.some(o => total - road(members.filter(m => m !== o)) > alone(o) * ON_THE_WAY + 0.3)) continue;
        const depart = departs(members);

        // melhor ordem em que ninguém passa do limite, contando a espera na cozinha
        let trip: { order: PlanOrder[]; arrivals: number[]; minutes: number } | null = null;
        for (const order of permutations(members)) {
            const sim = simulate(order.map(o => o.node!), t);
            if (extra.length && order.some((o, i) => depart + sim.arrivals[i] - Math.max(start, o.eta) - t[0][o.node!] > MAX_DELAY)) continue;
            if (!trip || sim.minutes < trip.minutes - 0.01) trip = { order, ...sim };
        }
        if (!trip) continue;
        const saved = sum(members.map(alone)) - total;

        // Vale esperar? Compara com sair já com os prontos e buscar os outros depois
        if (depart > own) {
            const now = members.filter(o => o.eta <= own), later = members.filter(o => o.eta > own);
            const a = route(now), b = route(later);
            const leave = Math.max(nextChance(0, own + a.minutes), ...later.map(o => o.eta));
            const twoTrips = sum(a.arrivals) + own * now.length + sum(b.arrivals) + leave * later.length;
            const oneTrip = sum(trip.arrivals) + depart * members.length;
            const spare = others.filter(x => x <= own).length;
            // o tempo de entregador poupado também vale para quem ainda está na fila
            const courierTime = spare >= pool.length - 1 ? 0 : (road(now) + road(later) - total) * (1 + pool.length - members.length);
            if (oneTrip > twoTrips + courierTime) continue;
        }

        const newest = Math.max(...members.map(m => pool.indexOf(m)));
        const passed = pool.slice(0, newest).filter(o => !members.includes(o));
        if (extra.length && passed.some(o => o.skipped)) continue;
        const skipped = passed.map((o, i) => {
            const older = members.filter(m => pool.indexOf(m) < pool.indexOf(o));
            const without = older.length ? Math.max(o.eta, nextChance(i, departs(older) + route(older).minutes)) : Math.max(o.eta, start);
            return { id: o.id, delay: Math.max(0, Math.round(Math.max(o.eta, nextChance(i, depart + trip!.minutes)) - without)) };
        });
        if (extra.length && skipped.some(s => s.delay > MAX_DELAY)) continue;
        options.push({ ids: trip.order.map(o => o.id), depart, wait: depart - own, arrivals: trip.arrivals.map(a => depart + a), minutes: trip.minutes, saved,
            skipped: skipped.filter(s => pool.find(o => o.id === s.id)!.eta <= depart || s.delay > 0) });
    }
    const most = Math.max(...options.map(p => p.saved));
    const cost = (p: Omit<Trip, 'courier'>) => p.skipped.length * 5 + sum(p.skipped.map(s => s.delay)) + p.wait;
    return options.filter(p => p.saved >= most * SAME_SAVING - 0.01).sort((a, b) => cost(a) - cost(b) || b.saved - a.saved)[0];
};

/** Próximas viagens. couriers: na ordem da fila, depois quem está voltando. */
export const planTrips = (orders: PlanOrder[], t: number[][], couriers: PlanCourier[], limit = 5): Trip[] => {
    const team = couriers.length ? couriers.map(c => ({ ...c })) : [{ id: '', at: 0 }];
    let pool = orders.slice(0, LOOK_AT);
    const trips: Trip[] = [];
    while (pool.length && trips.length < limit) {
        const next = team.reduce((a, b) => b.at < a.at ? b : a);     // empate: a ordem da fila
        const others = team.filter(c => c !== next).map(c => c.at).sort((a, b) => a - b);
        const trip = bestTrip(pool, t, next.at, others);
        trips.push({ courier: next.id, ...trip });
        pool = pool.filter(o => !trip.ids.includes(o.id));
        next.at = trip.depart + trip.minutes + TURNAROUND;
    }
    return trips;
};
