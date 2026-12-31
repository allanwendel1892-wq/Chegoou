import React, { useEffect, useRef, useState } from 'react';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Map as MapType, Marker } from 'maplibre-gl';
import { Point } from '../services/mapsService';

export interface MapPin extends Point { id: string; label: string; title: string; kind: 'store' | 'courier' | 'stop' | 'waiting'; faded?: boolean; }

const COLORS = { store: '#111827', courier: '#1d4ed8', stop: '#dc2626', waiting: '#6b7280' };

/** Mapa gratuito (OpenFreeMap / OpenStreetMap). A biblioteca só é baixada quando o mapa aparece. */
/** follow: mantém este ponto no centro até a pessoa arrastar o mapa. */
const RouteMap: React.FC<{ pins: MapPin[]; line: [number, number][]; follow?: Point | null }> = ({ pins, line, follow }) => {
    const [free, setFree] = useState(false);
    const box = useRef<HTMLDivElement>(null);
    const map = useRef<MapType | null>(null);
    const lib = useRef<any>(null);
    const markers = useRef<Marker[]>([]);
    const fitted = useRef('');
    const [ready, setReady] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let gone = false;
        import('maplibre-gl').then(module => {
            if (gone || !box.current) return;
            const ml: any = (module as any).default || module;
            lib.current = ml;
            const m: MapType = new ml.Map({ container: box.current, style: 'https://tiles.openfreemap.org/styles/liberty', center: [-36.2, -7.96], zoom: 12, attributionControl: { compact: true } });
            m.addControl(new ml.NavigationControl({ showCompass: false }));
            m.on('dragstart', () => setFree(true));
            map.current = m;
            setReady(true);
        }).catch(e => { console.error('Mapa não abriu:', e); if (!gone) setFailed(true); });
        return () => { gone = true; map.current?.remove(); map.current = null; };
    }, []);

    useEffect(() => {
        const m = map.current;
        if (!ready || !m) return;
        markers.current.forEach(x => x.remove());
        markers.current = pins.map(p => {
            const el = document.createElement('div');
            el.textContent = p.label; el.title = p.title;
            el.style.cssText = `background:${COLORS[p.kind]};color:#fff;font:700 13px Inter,sans-serif;min-width:28px;height:28px;padding:0 8px;border-radius:14px;border:2px solid #fff;display:flex;align-items:center;justify-content:center;box-shadow:0 1px 4px rgba(0,0,0,.4);white-space:nowrap;z-index:${p.kind === 'stop' ? 3 : p.kind === 'courier' ? 2 : 1};opacity:${p.faded ? .55 : 1}`;
            return new lib.current.Marker({ element: el }).setLngLat([p.lng, p.lat]).addTo(m);
        });
        // Enquadra quando muda o que está no mapa, não a cada passo de um entregador
        const key = pins.map(p => p.id).sort().join() + (follow ? '' : '/' + line.length);
        if (pins.length && !follow && key !== fitted.current) {
            fitted.current = key;
            const bounds = new lib.current.LngLatBounds();
            pins.forEach(p => bounds.extend([p.lng, p.lat]));
            m.fitBounds(bounds, { padding: 60, maxZoom: 16, duration: 0 });
        }
    }, [pins, line, ready, !follow]);

    useEffect(() => {
        if (ready && follow && !free) map.current?.easeTo({ center: [follow.lng, follow.lat], zoom: Math.max(map.current.getZoom(), 15.5), duration: 600 });
    }, [follow?.lat, follow?.lng, free, ready]);

    useEffect(() => {
        const m = map.current;
        if (!ready || !m) return;
        const draw = () => {
            const data: any = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line } };
            const source: any = m.getSource('rota');
            if (source) { source.setData(data); return; }
            m.addSource('rota', { type: 'geojson', data });
            m.addLayer({ id: 'rota', type: 'line', source: 'rota', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#dc2626', 'line-width': 5, 'line-opacity': 0.8 } });
        };
        if (m.isStyleLoaded() || m.getSource('rota')) draw(); else m.once('load', draw);
        return () => { m.off('load', draw); };
    }, [line, ready]);

    return (
        <div className="relative w-full h-full bg-gray-200">
            <div ref={box} className="w-full h-full" />
            {follow && free && !failed && <button onClick={() => setFree(false)} className="absolute bottom-3 left-3 bg-white border border-gray-300 rounded-full px-4 py-2.5 text-sm font-bold text-gray-900 shadow">Voltar para mim</button>}
            {failed && <p className="absolute inset-0 flex items-center justify-center text-sm font-bold text-gray-700 p-6 text-center">O mapa não abriu neste aparelho. O resto continua funcionando.</p>}
        </div>
    );
};
export default RouteMap;
