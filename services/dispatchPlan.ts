/**
 * SUGESTÃO DE SAÍDA (só contas, sem banco nem tela)
 *
 * O pedido mais antigo sempre vai. Outro entra junto quando está no caminho, desde que
 *  - ninguém da viagem receba mais de MAX_DELAY minutos depois do que receberia indo direto;
 *  - quem foi passado para trás não atrase mais de MAX_DELAY minutos, e nunca seja passado duas vezes.
 *
 * "No caminho" é proporcional, não em minutos: em cidade pequena, dois vizinhos perto da loja
 * economizam só um ou dois minutos, e mesmo assim devem sair juntos.
 */
export const MAX_ORDERS = 3;
export const MAX_DELAY = 10;       // minutos
export const STOP_MINUTES = 3;     // tempo parado em cada cliente
const ON_THE_WAY = 0.7;            // o desvio custa no máximo 70% de uma ida e volta só para ele
const SAME_SAVING = 0.85;          // economias parecidas: vence quem passa menos gente para trás

export interface PlanOrder { id: string; skipped: boolean; /** posição na matriz; null = sem localização */ node: number | null; }
export interface Plan { ids: string[]; arrivals: number[]; minutes: number; saved: number; skipped: { id: string; delay: number }[]; }

const permutations = <T,>(list: T[]): T[][] => list.length < 2 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map(p => [x, ...p]));

/** Chegada em cada parada e duração até voltar à loja (nó 0 da matriz). */
export const simulate = (nodes: number[], t: number[][]) => {
    let clock = 0, at = 0;
    const arrivals = nodes.map(n => { clock += t[at][n]; at = n; const arrival = clock; clock += STOP_MINUTES; return arrival; });
    return { arrivals, minutes: clock + t[at][0] };
};

/** orders: prontos, do mais antigo para o mais novo. t: minutos entre os pontos. free: entregadores na fila agora. */
export const suggestTrip = (orders: PlanOrder[], t: number[][], free: number): Plan | null => {
    const first = orders[0];
    if (!first) return null;
    if (first.node === null) return { ids: [first.id], arrivals: [], minutes: 0, saved: 0, skipped: [] };

    const best = (members: PlanOrder[], strict: boolean) => {
        let found: { order: PlanOrder[]; arrivals: number[]; minutes: number } | null = null;
        for (const order of permutations(members)) {
            const sim = simulate(order.map(o => o.node!), t);
            if (strict && order.some((o, i) => sim.arrivals[i] - t[0][o.node!] > MAX_DELAY)) continue;
            if (!found || sim.minutes < found.minutes - 0.01) found = { order, ...sim };
        }
        return found;
    };
    const road = (members: PlanOrder[], strict = true) => { const trip = best(members, strict); return trip ? trip.minutes - members.length * STOP_MINUTES : Infinity; };
    const alone = (o: PlanOrder) => t[0][o.node!] + t[o.node!][0];

    const pool = orders.slice(0, 12);
    const others = pool.slice(1).filter(o => o.node !== null);
    const groups: PlanOrder[][] = [[]];
    others.forEach((a, i) => { groups.push([a]); others.slice(i + 1).forEach(b => groups.push([a, b])); });

    const options: Plan[] = [];
    for (const extra of groups) {
        const members = [first, ...extra];
        const trip = best(members, true);
        if (!trip) continue;
        const total = road(members);
        // 0,3 min de folga: vizinhos de porta da loja
        if (extra.some(o => total - road(members.filter(m => m !== o), false) > alone(o) * ON_THE_WAY + 0.3)) continue;

        const last = Math.max(...members.map(m => pool.indexOf(m)));
        const passed = pool.slice(0, last).filter(o => !members.includes(o));
        if (passed.some(o => o.skipped)) continue;
        const firstPassed = passed.length ? pool.indexOf(passed[0]) : Infinity;
        const without = members.filter(m => pool.indexOf(m) < firstPassed);
        // com outro entregador livre para cada um, o passado para trás sai logo em seguida
        const delays = passed.map((o, i) => ({ id: o.id, delay: free - 1 > i ? 0 : Math.round(trip.minutes - best(without, false)!.minutes) }));
        if (delays.some(d => d.delay > MAX_DELAY)) continue;
        options.push({ ids: trip.order.map(o => o.id), arrivals: trip.arrivals.map(Math.round), minutes: Math.round(trip.minutes),
            saved: members.reduce((sum, o) => sum + alone(o), 0) - total, skipped: delays });
    }
    const most = Math.max(...options.map(p => p.saved));
    const wait = (p: Plan) => p.skipped.length * 100 + p.skipped.reduce((sum, d) => sum + d.delay, 0);
    const [plan] = options.filter(p => p.saved >= most * SAME_SAVING - 0.01).sort((a, b) => wait(a) - wait(b) || b.saved - a.saved);
    return { ...plan, saved: Math.max(0, Math.round(plan.saved)) };
};
