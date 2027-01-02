import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from './supabaseClient';
import { isMissingSql } from './salonService';

/**
 * TEMPOS DE COZINHA E ENTREGA
 * Quem grava a hora de cada etapa é o banco: supabase/migrations/20261230_tempos_cozinha_entrega.sql
 *
 *  Cozinha: pedido recebido -> Pronto (todos os tipos)
 *  Entrega: Pronto -> Concluído (só entregas) = espera pelo entregador + tempo na rua
 *  Geral:   o que o cliente esperou. Entrega até Concluído; retirada e mesa até Pronto
 */

export interface OrderTime {
    kind: 'delivery' | 'pickup' | 'table'; started: string; ready: string | null; done: boolean;
    kitchen: number | null; wait: number | null; route: number | null; delivery: number | null; total: number | null;
}
export type Metric = 'kitchen' | 'wait' | 'route' | 'delivery' | 'total';

const HOUR = 3600000, DAY = 24 * HOUR;
const UTC_OFFSET = 3 * HOUR;   // Brasília = UTC-3, sem horário de verão
const DAY_START = 5 * HOUR;    // o dia de trabalho vira às 5h
const MAX_MIN = 360;           // cartão esquecido aberto não entra na média

/** Número do dia de trabalho: um pedido de 01h30 pertence à noite anterior. */
export const businessDay = (at: number) => Math.floor((at - UTC_OFFSET - DAY_START) / DAY);
export const businessDayStart = (day: number) => day * DAY + UTC_OFFSET + DAY_START;
export const businessDayLabel = (day: number) => { const [, m, d] = new Date(day * DAY).toISOString().slice(0, 10).split('-'); return `${d}/${m}`; };
export const localHour = (iso: string) => new Date(new Date(iso).getTime() - UTC_OFFSET).getUTCHours();

export const fetchTimes = async (companyId: string, from: number, to: number): Promise<OrderTime[]> => {
    const { data, error } = await supabase.rpc('order_times', { p_company: companyId, p_from: new Date(from).toISOString(), p_to: new Date(to).toISOString() });
    if (error) throw error;
    return (data || []) as OrderTime[];
};

export const average = (list: OrderTime[], metric: Metric) => {
    const values = list.map(o => o[metric]).filter((v): v is number => v !== null && v >= 0 && v <= MAX_MIN);
    return { avg: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null, count: values.length, values };
};

export const formatMinutes = (m: number | null) => {
    if (m === null) return '--';
    const r = Math.round(m);
    return r >= 60 ? `${Math.floor(r / 60)}h ${String(r % 60).padStart(2, '0')}min` : `${r} min`;
};

/**
 * Sugestão para a estimativa de saída, que é o prazo até o cliente receber: média do tempo geral das
 * últimas 10 entregas (até 2 horas atrás), arredondada para cima de 5 em 5. Sem 3 entregas, usa todos os pedidos.
 */
export const suggestPrepTime = (list: OrderTime[], now = Date.now()) => {
    const recent = (only: (o: OrderTime) => boolean) => average(list.filter(o => only(o) && o.ready && o.total !== null && now - Date.parse(o.ready) <= 2 * HOUR)
        .sort((a, b) => Date.parse(b.ready!) - Date.parse(a.ready!)).slice(0, 10), 'total');
    const delivery = recent(o => o.kind === 'delivery');
    const { avg, count } = delivery.count >= 3 ? delivery : recent(() => true);
    return avg === null || count < 3 ? null : { minutes: Math.max(5, Math.ceil(avg / 5) * 5), count };
};

/** Tempos do dia de trabalho atual. refreshKey muda quando algum pedido muda de etapa. */
export const useTodayTimes = (companyId: string, refreshKey: string, enabled: boolean) => {
    const [times, setTimes] = useState<OrderTime[]>([]);
    const [status, setStatus] = useState<'loading' | 'ready' | 'nosql' | 'error'>('loading');
    const latest = useRef(0);
    const load = useCallback(async () => {
        const request = ++latest.current;
        try {
            const list = await fetchTimes(companyId, businessDayStart(businessDay(Date.now())), Date.now() + HOUR);
            if (request === latest.current) { setTimes(list); setStatus('ready'); }
        } catch (e) {
            if (request === latest.current) setStatus(prev => isMissingSql(e) ? 'nosql' : prev === 'ready' ? prev : 'error');
        }
    }, [companyId]);
    useEffect(() => {
        if (!enabled) return;
        const soon = setTimeout(load, 1200); // espera a etapa ser gravada
        const timer = setInterval(load, 60000);
        return () => { clearTimeout(soon); clearInterval(timer); };
    }, [load, refreshKey, enabled]);
    return { times, status };
};
