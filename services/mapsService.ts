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
