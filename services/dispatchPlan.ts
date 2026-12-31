/**
 * SUGESTÃO DE SAÍDA (só contas, sem banco nem tela)
 *
 * O pedido mais antigo sempre vai. Outros entram junto quando economizam rua, desde que
 *  - ninguém da viagem receba mais de MAX_DELAY minutos depois do que receberia indo direto;
 *  - quem foi passado para trás não atrase mais de MAX_DELAY minutos, e nunca seja passado duas vezes.
 */
export const MAX_ORDERS = 3;
export const MAX_DELAY = 10;       // minutos
export const STOP_MINUTES = 3;     // tempo parado em cada cliente
const MIN_SAVING = 3;              // minutos de rua que justificam juntar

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

    const limit = free >= orders.length ? MIN_SAVING : MAX_DELAY; // sobrando entregador, quase não vale segurar pedido
    const best = (members: PlanOrder[], strict: boolean) => {
        let found: { order: PlanOrder[]; arrivals: number[]; minutes: number } | null = null;
        for (const order of permutations(members)) {
            const sim = simulate(order.map(o => o.node!), t);
            if (strict && order.some((o, i) => sim.arrivals[i] - t[0][o.node!] > limit)) continue;
            if (!found || sim.minutes < found.minutes - 0.01) found = { order, ...sim };
        }
        return found;
    };
    const alone = (o: PlanOrder) => t[0][o.node!] + STOP_MINUTES + t[o.node!][0];
    const savedBy = (members: PlanOrder[]) => { const trip = best(members, true); return trip ? members.reduce((sum, o) => sum + alone(o), 0) - trip.minutes : -Infinity; };

    const pool = orders.slice(0, 12);
    const others = pool.slice(1).filter(o => o.node !== null);
    const groups: PlanOrder[][] = [[]];
    others.forEach((a, i) => { groups.push([a]); others.slice(i + 1).forEach(b => groups.push([a, b])); });

    let plan: Plan | null = null, bestValue = -Infinity;
    for (const extra of groups) {
        const members = [first, ...extra];
        const trip = best(members, true);
        if (!trip) continue;
        const saved = savedBy(members);
        if (extra.length > 0 && saved < MIN_SAVING) continue;
        if (extra.some(o => saved - savedBy(members.filter(m => m !== o)) < 2)) continue; // cada um precisa valer a pena

        const last = Math.max(...members.map(m => pool.indexOf(m)));
        const passed = pool.slice(0, last).filter(o => !members.includes(o));
        if (passed.some(o => o.skipped)) continue;
        const firstPassed = passed.length ? pool.indexOf(passed[0]) : Infinity;
        const without = members.filter(m => pool.indexOf(m) < firstPassed);
        // com outro entregador livre para cada um, o passado para trás sai logo em seguida
        const delays = passed.map((o, i) => ({ id: o.id, delay: free - 1 > i ? 0 : Math.round(trip.minutes - best(without, false)!.minutes) }));
        if (delays.some(d => d.delay > MAX_DELAY)) continue;
        // na dúvida respeita a ordem: passar alguém para trás precisa render bem mais
        const value = saved - delays.reduce((sum, d) => sum + 3 + d.delay / 2, 0);
        if (value > bestValue + 0.01) bestValue = value; else continue;
        plan = { ids: trip.order.map(o => o.id), arrivals: trip.arrivals.map(Math.round), minutes: Math.round(trip.minutes), saved, skipped: delays };
    }
    const done = plan as Plan | null;
    return done && { ...done, saved: Math.max(0, Math.round(done.saved)) };
};
