import React, { useEffect, useRef, useState } from 'react';
import { ImagePlus, Loader2, MonitorPlay, Trash2 } from 'lucide-react';
import { supabase } from '../services/supabaseClient';
import { uploadImage } from '../services/imageUpload';
import { isMissingSql } from '../services/salonService';

export interface ScreensaverConfig { images: string[]; idleSeconds: number; }
const SLIDE_MS = 8000;
const MAX_IMAGES = 20;

export const loadScreensaver = async (companyId: string) =>
    supabase.from('salon_screensavers').select('images, idleSeconds').eq('companyId', companyId).maybeSingle();

/** Tablet da mesa: passa as imagens quando ninguém toca na tela. O primeiro toque só volta ao cardápio. */
export const Screensaver: React.FC<{ config: ScreensaverConfig | null }> = ({ config }) => {
    const [showing, setShowing] = useState(false);
    const [index, setIndex] = useState(0);
    const [broken, setBroken] = useState<string[]>([]);
    const images = (config?.images || []).filter(url => !broken.includes(url));
    const enabled = images.length > 0;
    const idleMs = (config?.idleSeconds || 120) * 1000;

    // Conta o tempo sem toque. Com o descanso na tela, quem encerra é o toque nele.
    useEffect(() => {
        if (!enabled || showing) return;
        const start = () => { setIndex(0); setShowing(true); };
        let timer = window.setTimeout(start, idleMs);
        const reset = () => { clearTimeout(timer); timer = window.setTimeout(start, idleMs); };
        const events = ['pointerdown', 'pointermove', 'keydown', 'input', 'scroll'];
        events.forEach(e => window.addEventListener(e, reset, true));
        return () => { clearTimeout(timer); events.forEach(e => window.removeEventListener(e, reset, true)); };
    }, [enabled, showing, idleMs]);

    useEffect(() => {
        if (!showing) return;
        if (!enabled) { setShowing(false); return; }
        (document.activeElement as HTMLElement | null)?.blur?.(); // fecha o teclado
        const timer = setInterval(() => setIndex(i => i + 1), SLIDE_MS);
        return () => clearInterval(timer);
    }, [showing, enabled]);

    if (!showing || !enabled) return null;
    // Encerra no "click", e não no toque inicial, para não acionar o botão que está por baixo
    return (
        <button onClick={() => setShowing(false)} aria-label="Voltar ao cardápio" className="fixed inset-0 z-[120] w-full h-full bg-black cursor-pointer">
            {images.map((url, i) => (
                <img key={url} src={url} alt="" draggable={false} onError={() => setBroken(prev => [...prev, url])}
                    className={`absolute inset-0 w-full h-full object-contain transition-opacity duration-1000 ${i === index % images.length ? 'opacity-100' : 'opacity-0'}`} />
            ))}
            <span className="absolute bottom-6 left-1/2 -translate-x-1/2 bg-black/70 text-white text-lg font-bold rounded-full px-6 py-3 whitespace-nowrap">Toque para fazer seu pedido</span>
        </button>
    );
};

/** Configurações: imagens e tempo do descanso de tela. Salva a cada mudança. */
export const ScreensaverSettings: React.FC<{ companyId: string; savedManagerPin: string }> = ({ companyId, savedManagerPin }) => {
    const [config, setConfig] = useState<ScreensaverConfig>({ images: [], idleSeconds: 120 });
    const [status, setStatus] = useState<'loading' | 'ready' | 'nosql' | 'error'>('loading');
    const [busy, setBusy] = useState('');
    const input = useRef<HTMLInputElement>(null);

    const load = async () => {
        const { data, error } = await loadScreensaver(companyId);
        if (error) { setStatus(isMissingSql(error) ? 'nosql' : 'error'); return; }
        if (data) setConfig(data as ScreensaverConfig);
        setStatus('ready');
    };
    useEffect(() => { load(); }, [companyId]);

    const save = async (next: ScreensaverConfig) => {
        const { error } = await supabase.rpc('salon_screensaver_save', { p_company: companyId, p_manager: savedManagerPin, p_images: next.images, p_idle: next.idleSeconds });
        if (error) throw error;
        setConfig(next);
    };
    const change = async (next: ScreensaverConfig) => {
        setBusy('Salvando...');
        try { await save(next); } catch (e: any) { alert('Não foi possível salvar: ' + (e?.message || 'verifique a conexão.')); }
        setBusy('');
    };

    const upload = async (files: File[]) => {
        const room = MAX_IMAGES - config.images.length;
        if (files.length > room) alert(`Cabem até ${MAX_IMAGES} imagens. Vou enviar as primeiras ${room}.`);
        const list = files.slice(0, room);
        const urls: string[] = [], failed: string[] = [];
        for (let i = 0; i < list.length; i++) {
            setBusy(`Enviando ${i + 1} de ${list.length}...`);
            try { urls.push(await uploadImage(list[i], 'tablets', `${companyId}/${i}`, 1920)); }
            catch (e: any) { failed.push(`${list[i].name}: ${e?.message || 'falha no envio'}`); }
        }
        if (urls.length) await change({ ...config, images: [...config.images, ...urls] });
        setBusy('');
        if (failed.length) alert('Estas imagens não foram enviadas:\n' + failed.join('\n'));
    };

    return (
        <section className="bg-gray-50 border border-gray-200 rounded-xl p-6">
            <h3 className="font-bold text-gray-900 flex items-center gap-2"><MonitorPlay className="w-5 h-5" /> Descanso de tela dos tablets</h3>
            <p className="text-sm text-gray-600 mt-1 mb-4">As imagens passam nos tablets das mesas quando ninguém toca na tela. Prefira imagens deitadas (1920 x 1080).</p>
            {status === 'loading' && <Loader2 className="w-6 h-6 animate-spin text-red-600" />}
            {status === 'nosql' && <p className="text-sm font-bold text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">Falta executar no banco o SQL 20261229_descanso_tela_tablets.sql.</p>}
            {status === 'error' && <button type="button" onClick={load} className="px-4 py-2.5 rounded-xl bg-gray-900 text-white font-bold text-sm">Sem conexão. Tentar de novo</button>}
            {status === 'ready' && (
                <>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        {config.images.map((url, i) => (
                            <div key={url} className="relative aspect-video bg-black rounded-lg overflow-hidden">
                                <img src={url} alt={`Imagem ${i + 1}`} className="w-full h-full object-contain" />
                                <button type="button" disabled={!!busy} onClick={() => window.confirm('Remover esta imagem?') && change({ ...config, images: config.images.filter(x => x !== url) })} aria-label={`Remover imagem ${i + 1}`}
                                    className="absolute top-1.5 right-1.5 p-2 rounded-lg bg-white text-red-600 hover:bg-red-50"><Trash2 className="w-4 h-4" /></button>
                            </div>
                        ))}
                        {config.images.length < MAX_IMAGES && (
                            <button type="button" disabled={!!busy} onClick={() => input.current?.click()} className="aspect-video rounded-lg border-2 border-dashed border-gray-300 text-gray-700 font-bold text-sm flex flex-col items-center justify-center gap-1 hover:border-red-400 disabled:opacity-60">
                                {busy ? <><Loader2 className="w-6 h-6 animate-spin" /> {busy}</> : <><ImagePlus className="w-6 h-6" /> Enviar imagens</>}
                            </button>
                        )}
                    </div>
                    <input ref={input} type="file" accept="image/*" multiple className="hidden" aria-label="Imagens do descanso de tela"
                        onChange={e => { const files = Array.from(e.target.files || []) as File[]; e.target.value = ''; if (files.length) upload(files); }} />
                    <label className="mt-4 flex flex-wrap items-center gap-2 text-sm font-bold text-gray-700">
                        Começar depois de
                        <select value={config.idleSeconds} disabled={!!busy} onChange={e => change({ ...config, idleSeconds: Number(e.target.value) })} className="border border-gray-300 rounded-lg px-3 py-2 bg-white">
                            {[[30, '30 segundos'], [60, '1 minuto'], [120, '2 minutos'], [180, '3 minutos'], [300, '5 minutos'], [600, '10 minutos']].map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                        </select>
                        sem toque
                    </label>
                </>
            )}
        </section>
    );
};
