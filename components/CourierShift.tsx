import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, MapPin } from 'lucide-react';
import { supabase } from '../services/supabaseClient';
import { isMissingSql } from '../services/salonService';

interface ShiftState { status: 'available' | 'out' | 'returning' | 'off'; position?: number | null; }
const SEND_EVERY = 15000;

/** Turno do entregador: entra na fila, mostra o lugar dele e envia a posição enquanto o app está aberto. */
const CourierShift: React.FC<{ courierId: string; secret: string; ordersKey: string; onPosition?: (p: { lat: number; lng: number } | null) => void }> = ({ courierId, secret, ordersKey, onPosition }) => {
    const [state, setState] = useState<ShiftState | null>(null);
    const [error, setError] = useState('');
    const [missing, setMissing] = useState(false);
    const [busy, setBusy] = useState(false);
    const [gps, setGps] = useState<'waiting' | 'on' | 'denied'>('waiting');
    const position = useRef<{ lat: number; lng: number; at: number } | null>(null);

    const args = { p_courier: courierId, p_secret: secret };
    const apply = useCallback(({ data, error }: { data: any; error: any }) => {
        if (error) { if (isMissingSql(error)) setMissing(true); else setError(error.message); return; }
        setState(data as ShiftState); setError('');
    }, []);

    // Posição recente: envia. Sem posição: só consulta a fila
    const refresh = useCallback(async () => {
        const p = position.current;
        apply(p && Date.now() - p.at < 60000 ? await supabase.rpc('courier_ping', { ...args, p_lat: p.lat, p_lng: p.lng }) : await supabase.rpc('courier_state', args));
    }, [courierId, secret, apply]);

    useEffect(() => { refresh(); }, [refresh, ordersKey]);
    useEffect(() => {
        const t = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, SEND_EVERY);
        const back = () => { if (document.visibilityState === 'visible') refresh(); };
        document.addEventListener('visibilitychange', back);
        return () => { clearInterval(t); document.removeEventListener('visibilitychange', back); };
    }, [refresh]);

    const working = !!state && state.status !== 'off';
    useEffect(() => {
        if (!working) { position.current = null; onPosition?.(null); return; }          // fora do turno não lê a posição
        if (!navigator.geolocation) { setGps('denied'); return; }
        const id = navigator.geolocation.watchPosition(
            p => { const first = !position.current; position.current = { lat: p.coords.latitude, lng: p.coords.longitude, at: Date.now() }; onPosition?.({ lat: p.coords.latitude, lng: p.coords.longitude }); setGps('on'); if (first) refresh(); },
            e => { if (e.code === e.PERMISSION_DENIED) setGps('denied'); },
            { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
        return () => navigator.geolocation.clearWatch(id);
    }, [working, refresh]);

    const act = async (action: 'arrive' | 'leave') => {
        if (busy) return;
        if (action === 'leave' && !window.confirm('Encerrar o turno? Você sai da fila.')) return;
        setBusy(true);
        apply(await supabase.rpc('courier_shift', { ...args, p_action: action }));
        setBusy(false);
    };

    if (missing || (!state && !error)) return null;
    const title = !state || state.status === 'off' ? 'Você está fora do turno'
        : state.status === 'available' ? (state.position === 1 ? 'Você é o próximo a sair' : `Você é o ${state.position}º da fila`)
        : state.status === 'out' ? 'Em entrega' : 'Voltando para o restaurante';

    // Na rua, só uma linha: o que importa é a rota
    if (state?.status === 'out' && !error) return gps === 'on' ? null : (
        <p className={`text-sm mb-3 flex items-start gap-1.5 ${gps === 'denied' ? 'font-bold text-red-700' : 'text-gray-700'}`} role="status"><MapPin className="w-4 h-4 shrink-0 mt-0.5" />
            {gps === 'denied' ? 'Localização bloqueada. Libere nas permissões do navegador para ver a rota.' : 'Buscando sua posição.'}</p>
    );

    return (
        <div className="bg-white border border-gray-200 rounded-2xl p-4 mb-4">
            <p className="font-bold text-lg text-gray-900" role="status">{title}</p>
            {working && (
                <p className={`text-sm mt-1 flex items-start gap-1.5 ${gps === 'denied' ? 'text-red-700 font-bold' : 'text-gray-600'}`}><MapPin className="w-4 h-4 shrink-0 mt-0.5" />
                    {gps === 'on' ? 'O restaurante vê sua posição enquanto este app está aberto.' : gps === 'denied' ? 'Localização bloqueada. Libere nas permissões do navegador. Enquanto isso, use o botão "Cheguei".' : 'Buscando sua posição.'}</p>
            )}
            {error && <p role="alert" className="text-sm font-bold text-red-700 mt-2">{error}</p>}
            <div className="flex gap-2 mt-3">
                {state?.status !== 'available' && state?.status !== 'out' && (
                    <button onClick={() => act('arrive')} disabled={busy} className="flex-1 py-3.5 rounded-xl bg-green-700 text-white font-bold flex items-center justify-center gap-2 disabled:opacity-60">{busy && <Loader2 className="w-4 h-4 animate-spin" />} Cheguei no restaurante</button>
                )}
                {(state?.status === 'available' || state?.status === 'returning') && <button onClick={() => act('leave')} disabled={busy} className="px-4 py-3.5 rounded-xl bg-gray-100 text-gray-700 font-bold">Encerrar turno</button>}
            </div>
        </div>
    );
};
export default CourierShift;
