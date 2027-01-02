import { useEffect, useRef, useState } from 'react';
import { Company, Order } from '../types';
import { supabase } from './supabaseClient';

/**
 * LOCALIZAÇÃO DOS PEDIDOS
 * A que o cliente manda no WhatsApp chega pelo banco (20261231_localizacao_pedidos.sql).
 * Sem ela, este arquivo procura o endereço digitado no serviço Chegoou Mapas (pasta /mapas).
 * O serviço roda no Easypanel. Para usar outro endereço, defina VITE_MAPS_URL na Vercel.
 */
export type LocationSource = 'gps' | 'numero' | 'rua' | 'bairro';

const MAPS_URL = String((import.meta as any).env?.VITE_MAPS_URL || 'https://mapas-mapas.znzrqn.easypanel.host').replace(/\/+$/, '');
const OPEN = ['waiting_payment', 'pending', 'preparing', 'ready', 'waiting_courier', 'delivering'];

export const isDeliveryOrder = (o: Order) => !/pickup|retirada/i.test(o.deliveryMethod || '');

const addressOf = (o: Order): any => {
    const a: any = o.deliveryAddress;
    if (typeof a !== 'string') return a || {};
    try { return JSON.parse(a) || {}; } catch { return {}; }
};

export const LOCATION_LABEL: Record<LocationSource, string> = {
    gps: 'Localização enviada pelo cliente', numero: 'Endereço localizado', rua: 'Posição aproximada na rua', bairro: 'Só o bairro foi localizado',
};

const lookup = async (company: Company, o: Order) => {
    const a = addressOf(o);
    const params = new URLSearchParams({ cidade: a.city || company.address?.city || '', bairro: a.neighborhood || '', rua: a.street || '', numero: String(a.number || '') });
    const res = await fetch(`${MAPS_URL}/geocode?${params}`, { signal: AbortSignal.timeout(15000) });
    return { status: res.status, body: res.ok ? await res.json() : null };
};

/** Procura, um por vez, a posição das entregas abertas que ainda não têm localização. */
export const useOrderLocations = (company: Company, orders: Order[]) => {
    const done = useRef(new Map<string, number>()); // pedido + endereço -> quando pode tentar de novo
    const busy = useRef(false);
    const latest = useRef({ company, orders });
    latest.current = { company, orders };
    const [tick, setTick] = useState(0);

    useEffect(() => {
        if (!MAPS_URL) return;
        const t = setInterval(() => setTick(n => n + 1), 20000); // cidade nova leva alguns segundos para carregar
        return () => clearInterval(t);
    }, []);

    useEffect(() => {
        if (!MAPS_URL || busy.current) return;
        const run = async () => {
            busy.current = true;
            try {
                for (;;) {
                    const { company, orders } = latest.current;
                    const keyOf = (o: Order) => { const a = addressOf(o); return [o.id, a.street, a.number, a.neighborhood, a.city].join('|'); };
                    // locationSource === undefined: o SQL ainda não foi executado
                    const order = orders.find(o => o.locationSource === null && OPEN.includes(o.status) && isDeliveryOrder(o)
                        && (addressOf(o).street || addressOf(o).neighborhood) && (done.current.get(keyOf(o)) ?? 0) <= Date.now());
                    if (!order) return;
                    const key = keyOf(order);
                    done.current.set(key, Date.now() + 20000);
                    const { status, body } = await lookup(company, order);
                    if (status === 404) done.current.set(key, Infinity);
                    if (body?.status === 'ok') {
                        done.current.set(key, Date.now() + 60000);
                        // só grava se a localização do cliente não chegou nesse meio-tempo; a tela atualiza pelo Realtime
                        const { error } = await supabase.from('orders')
                            .update({ deliveryLat: body.lat, deliveryLng: body.lng, locationSource: body.precision })
                            .eq('id', order.id).is('locationSource', null);
                        if (error) console.warn('Localização não gravada:', error.message);
                    }
                }
            } catch (e) { console.warn('Busca de endereço indisponível:', e); } finally { busy.current = false; }
        };
        run();
    }, [orders, tick]);
};

// ------------------------------------------------------------------ rotas
export interface Point { lat: number; lng: number; }
const inBrazil = (p: Point) => p.lat > -34 && p.lat < 6 && p.lng > -74 && p.lng < -28;
const path = (points: Point[]) => points.map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');

export const km = (a: Point, b: Point) => Math.hypot((a.lat - b.lat) * 110.57, (a.lng - b.lng) * 111.32 * Math.cos((a.lat + b.lat) / 2 * Math.PI / 180));
/** Posição do pedido, ou null. Longe demais da loja é sinal de localização errada. */
export const orderPoint = (o: Order, store: Point | null): Point | null => {
    if (typeof o.deliveryLat !== 'number' || typeof o.deliveryLng !== 'number') return null;
    const p = { lat: o.deliveryLat, lng: o.deliveryLng };
    return inBrazil(p) && (!store || km(store, p) <= 40) ? p : null;
};

/** Minutos entre todos os pontos. Sem o serviço de rotas, estima pela distância em linha reta. */
export const travelMinutes = async (points: Point[]): Promise<{ minutes: number[][]; exact: boolean }> => {
    const estimate = points.map(a => points.map(b => km(a, b) * 1.4 / 25 * 60));
    if (points.length < 2 || !MAPS_URL) return { minutes: estimate, exact: false };
    try {
        const res = await fetch(`${MAPS_URL}/table/v1/driving/${path(points)}`, { signal: AbortSignal.timeout(8000) });
        const data = await res.json();
        if (!res.ok || data.durations?.length !== points.length || data.durations.some((row: any) => row?.length !== points.length)) throw new Error(data.code || String(res.status));
        return { minutes: data.durations.map((row: (number | null)[], i: number) => row.map((s, j) => s === null ? estimate[i][j] : s / 60)), exact: true };
    } catch (e) { console.warn('Rotas indisponíveis, usando estimativa:', e); return { minutes: estimate, exact: false }; }
};

/** Desenho do caminho pelas ruas; sem o serviço, linhas retas. */
export const routeLine = async (points: Point[]): Promise<[number, number][]> => {
    const straight = points.map(p => [p.lng, p.lat] as [number, number]);
    if (points.length < 2 || !MAPS_URL) return straight;
    try {
        const res = await fetch(`${MAPS_URL}/route/v1/driving/${path(points)}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(8000) });
        const data = await res.json();
        return data.routes?.[0]?.geometry?.coordinates || straight;
    } catch { return straight; }
};

export const findAddress = async (city: string, a: any): Promise<Point | null> => {
    if (!MAPS_URL || !city) return null;
    try {
        const params = new URLSearchParams({ cidade: city, bairro: a?.neighborhood || '', rua: a?.street || '', numero: String(a?.number || '') });
        const res = await fetch(`${MAPS_URL}/geocode?${params}`, { signal: AbortSignal.timeout(15000) });
        const body = res.status === 200 ? await res.json() : null;
        return body?.status === 'ok' && body.precision !== 'bairro' ? { lat: body.lat, lng: body.lng } : null;
    } catch { return null; }
};

/** Rota a partir do primeiro ponto, com a próxima manobra em palavras. minutes e meters valem até a primeira parada. */
export interface Guide { line: [number, number][]; minutes: number; meters: number; next: number; text: string; turn: 'left' | 'right' | 'straight' | 'around' | 'arrive'; }

const TURNS: Record<string, [string, Guide['turn']]> = {
    left: ['Vire à esquerda', 'left'], 'sharp left': ['Vire à esquerda', 'left'], 'slight left': ['Mantenha-se à esquerda', 'left'],
    right: ['Vire à direita', 'right'], 'sharp right': ['Vire à direita', 'right'], 'slight right': ['Mantenha-se à direita', 'right'], uturn: ['Faça o retorno', 'around'],
};

export const nextTurn = (steps: any[]): Pick<Guide, 'next' | 'text' | 'turn'> => {
    let next = Number(steps[0]?.distance) || 0;
    for (const step of steps.slice(1)) {
        const { type, modifier, exit } = step.maneuver || {};
        const onto = step.name ? ` na ${step.name}` : '';
        if (type === 'arrive') return { next, text: 'Você chega ao cliente', turn: 'arrive' };
        if (type === 'roundabout' || type === 'rotary') return { next, text: exit ? `Na rotatória, pegue a ${exit}ª saída` : 'Entre na rotatória', turn: 'around' };
        const known = TURNS[modifier];
        if (known && !['new name', 'exit roundabout', 'exit rotary'].includes(type)) return { next, text: known[0] + onto, turn: known[1] };
        next += Number(step.distance) || 0;           // segue reto: vale a próxima manobra de verdade
    }
    return { next, text: 'Siga em frente', turn: 'straight' };
};

export const guideRoute = async (points: Point[]): Promise<Guide | null> => {
    if (points.length < 2) return null;
    try {
        const res = await fetch(`${MAPS_URL}/route/v1/driving/${path(points)}?overview=full&geometries=geojson&steps=true`, { signal: AbortSignal.timeout(8000) });
        const r = (await res.json()).routes?.[0];
        if (!r?.legs?.length) throw new Error('sem rota');
        return { line: r.geometry.coordinates, minutes: r.legs[0].duration / 60, meters: r.legs[0].distance, ...nextTurn(r.legs[0].steps || []) };
    } catch (e) {
        console.warn('Rota indisponível:', e);
        const d = km(points[0], points[1]) * 1.4;
        return { line: points.map(p => [p.lng, p.lat]), minutes: d / 25 * 60, meters: d * 1000, next: 0, text: '', turn: 'straight' };
    }
};

/** Grava em cada entrega aberta o tempo de rua da loja até o cliente, para o prazo no Kanban e os relatórios. */
export const useTravelTimes = (orders: Order[], store: Point | null) => {
    const retry = useRef(new Map<string, number>());
    const busy = useRef(false);
    useEffect(() => {
        if (!store || busy.current) return;
        const keyOf = (o: Order) => `${o.id}@${o.deliveryLat},${o.deliveryLng}`;
        // travelMinutes === undefined: o SQL ainda não foi executado
        const list = orders.filter(o => o.travelMinutes === null && OPEN.includes(o.status) && isDeliveryOrder(o) && orderPoint(o, store) && (retry.current.get(keyOf(o)) ?? 0) <= Date.now()).slice(0, 20);
        if (!list.length) return;
        busy.current = true;
        list.forEach(o => retry.current.set(keyOf(o), Date.now() + 60000));
        (async () => {
            const { minutes, exact } = await travelMinutes([store, ...list.map(o => orderPoint(o, store)!)]);
            if (exact) await Promise.all(list.map((o, i) => supabase.from('orders').update({ travelMinutes: Math.round(minutes[0][i + 1] * 10) / 10 }).eq('id', o.id).is('travelMinutes', null)));
        })().catch(e => console.warn('Tempo de rua não gravado:', e)).finally(() => { busy.current = false; });
    }, [orders, store?.lat, store?.lng]);
};
