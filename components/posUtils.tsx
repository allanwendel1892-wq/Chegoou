import { isMissing } from '../services/menuService';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, Camera, CheckCircle, AlertCircle } from 'lucide-react';
import QuantityStepper from './QuantityStepper';
import { Availability, formatQty } from '../services/stockService';

/**
 * Utilitários compartilhados entre o PDV (POSView) e o Salão (SalonView).
 */

// ---------------------------------------------------------------------------
// BIPAGEM (código de barras)
// ---------------------------------------------------------------------------

/** Aceita "7891234567890", "3*7891234567890" ou "3x7891234567890". */
export const parseScanInput = (raw: string): { qty: number; code: string } => {
    const text = (raw || '').trim();
    const m = text.match(/^(\d{1,3})\s*[*xX]\s*(.+)$/);
    if (m) {
        const qty = Math.min(999, Math.max(1, parseInt(m[1], 10) || 1));
        return { qty, code: m[2].trim() };
    }
    return { qty: 1, code: text };
};

/** Procura por código de barras; depois por id; depois por nome exato. */
export const findProductByScan = <T extends { id: string; name: string }>(products: T[], code: string): T | undefined => {
    const c = (code || '').trim();
    if (!c) return undefined;
    const lower = c.toLowerCase();
    return (
        products.find(p => String((p as any).barcode || '').trim() === c) ||
        products.find(p => String(p.id) === c) ||
        products.find(p => p.name.trim().toLowerCase() === lower)
    );
};

let audioCtx: AudioContext | null = null;
/** Bip curto de confirmação (ok) ou grave (erro). Nunca quebra a tela se o áudio estiver bloqueado. */
export const beep = (ok: boolean) => {
    try {
        const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtx) audioCtx = new Ctx();
        const ctx = audioCtx!;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'square';
        osc.frequency.value = ok ? 1400 : 300;
        gain.gain.value = 0.05;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + (ok ? 0.08 : 0.25));
    } catch { /* áudio indisponível */ }
};

/** Saldo do produto nos cards do PDV e das mesas. Não aparece para quem não controla estoque. */
export const StockTag: React.FC<{ stock?: Availability }> = ({ stock }) => !stock || stock.available === null ? null : (
    <span className={`block mt-1 text-[11px] font-bold ${stock.available > 0 ? 'text-gray-500' : 'text-red-600'}`}>
        {stock.available > 0 ? (stock.mode === 'recipe' ? `Dá para fazer ${formatQty(stock.available)}` : `${formatQty(stock.available)} em estoque`) : 'Sem estoque'}
    </span>
);

// ---------------------------------------------------------------------------
// OPÇÕES / COMPLEMENTOS (mesma regra de preço do PDV: grupos "dividePrice")
// ---------------------------------------------------------------------------

export const processGroupedOptions = (options: any[]) => {
    let optionsTotal = 0;
    const formattedOptions: any[] = [];

    const optionsByGroup = options.reduce((acc, opt) => {
        const key = opt.groupIndex !== undefined ? opt.groupIndex : 'default';
        if (!acc[key]) acc[key] = [];
        acc[key].push(opt);
        return acc;
    }, {} as Record<string, any[]>);

    Object.values(optionsByGroup).forEach((groupOptions: any[]) => {
        const isDivided = groupOptions[0]?.dividePrice;
        const numItems = groupOptions.length;
        const groupSum = groupOptions.reduce((sum, o) => sum + (o.price || 0), 0);

        if (isDivided && numItems > 0) {
            optionsTotal += groupSum / numItems;
            const fraction = numItems > 1 ? `1/${numItems}` : '';
            groupOptions.forEach(o => {
                formattedOptions.push({
                    ...o,
                    name: `${fraction} ${o.name}`.trim(),
                    optionName: `${fraction} ${o.name}`.trim(),
                    price: (o.price || 0) / numItems,
                });
            });
        } else {
            optionsTotal += groupSum;
            groupOptions.forEach(o => formattedOptions.push(o));
        }
    });

    return { optionsTotal, formattedOptions };
};

// ---------------------------------------------------------------------------
// MODAL DE OPÇÕES
// ---------------------------------------------------------------------------

interface ProductOptionsModalProps {
    product: any;
    onConfirm: (options: any[], quantity: number, note: string) => void;
    /** Quantas unidades ainda podem ser pedidas (sem limite quando não informado). */
    max?: number;
    onClose: () => void;
}

export const ProductOptionsModal: React.FC<ProductOptionsModalProps> = ({ product, onConfirm, onClose, max }) => {
    const [note, setNote] = useState('');
    const [current, setCurrent] = useState<any[]>([]);
    const [quantity, setQuantity] = useState(1);

    const price = useMemo(() => {
        const { optionsTotal } = processGroupedOptions(current);
        return (product.price || 0) + optionsTotal;
    }, [current, product]);

    const toggle = (group: any, gIdx: number, opt: any, checked: boolean) => {
        const toSave = {
            name: opt.name,
            optionName: opt.name,
            price: opt.price || 0,
            groupIndex: gIdx,
            groupName: group.name,
            dividePrice: group.dividePrice || false,
        };
        if (checked) {
            if (group.max === 1) {
                setCurrent(prev => [...prev.filter(c => c.groupIndex !== gIdx), toSave]);
            } else {
                setCurrent(prev => {
                    const inGroup = prev.filter(c => c.groupIndex === gIdx);
                    return inGroup.length < group.max ? [...prev, toSave] : prev;
                });
            }
        } else {
            setCurrent(prev => prev.filter(c => !(c.name === opt.name && c.groupIndex === gIdx)));
        }
    };

    const confirm = () => {
        for (let i = 0; i < (product.groups || []).length; i++) {
            const g = product.groups[i];
            const count = current.filter(c => c.groupIndex === i).length;
            if (count < (g.min || 0)) {
                alert(`Escolha pelo menos ${g.min} opção(ões) em "${g.name}".`);
                return;
            }
        }
        onConfirm(current, quantity, note.trim());
    };

    return (
        <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4">
            <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
                <div className="p-5 border-b border-gray-100 flex justify-between items-start shrink-0">
                    <div className="pr-4">
                        <h2 className="text-xl font-black text-gray-900 leading-tight">{product.name}</h2>
                        <p className="text-lg font-bold text-red-600 mt-1">R$ {(product.price || 0).toFixed(2)}</p>
                        {product.description && <p className="text-sm text-gray-500 mt-1">{product.description}</p>}
                    </div>
                    <button onClick={onClose} className="p-2 bg-gray-100 hover:bg-gray-200 rounded-full shrink-0"><X className="w-5 h-5" /></button>
                </div>

                <div className="flex-1 overflow-y-auto p-5 bg-gray-50 space-y-5">
                    {(product.groups || []).map((group: any, idx: number) => (
                        <div key={idx} className="bg-white border border-gray-200 rounded-xl overflow-hidden">
                            <div className="bg-gray-100 px-4 py-3 border-b border-gray-200">
                                <h4 className="font-bold text-gray-800 text-sm uppercase">{group.name}</h4>
                                <p className="text-xs text-gray-500">Escolha até {group.max} opção(ões)</p>
                            </div>
                            <div className="divide-y divide-gray-100">
                                {group.options.map((opt: any, oIdx: number) => {
                                    const isSelected = current.some(c => c.name === opt.name && c.groupIndex === idx);
                                    const missing = isMissing(opt);
                                    return (
                                        <label key={oIdx} className={`flex items-center justify-between p-4 transition-colors ${missing ? 'bg-gray-100 cursor-not-allowed' : isSelected ? 'bg-red-50/50 cursor-pointer' : 'hover:bg-gray-50 cursor-pointer'}`}>
                                            <div className="flex items-center gap-3">
                                                <input
                                                    type={group.max === 1 ? 'radio' : 'checkbox'}
                                                    name={`opt-group-${idx}`}
                                                    checked={isSelected}
                                                    disabled={missing}
                                                    onChange={e => toggle(group, idx, opt, e.target.checked)}
                                                    className={`w-5 h-5 text-red-600 border-gray-300 focus:ring-red-500 ${group.max === 1 ? 'rounded-full' : 'rounded'}`}
                                                />
                                                <span className="text-sm font-medium text-gray-800">{opt.name}{opt.description && <span className="block text-xs text-gray-500">{opt.description}</span>}</span>
                                            </div>
                                            {missing ? <span className="text-xs font-bold text-red-700 shrink-0">Em falta</span> : opt.price
                                                ? <span className="text-sm text-gray-500 font-medium">+ R$ {opt.price.toFixed(2)}</span>
                                                : <span className="text-xs text-gray-400 bg-gray-100 px-2 py-0.5 rounded">Grátis</span>}
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    ))}
                    <div className="bg-white border border-gray-200 rounded-xl p-4">
                        <label htmlFor="item-note" className="font-bold text-gray-800 text-sm uppercase block mb-2">Observação</label>
                        <textarea id="item-note" value={note} onChange={e => setNote(e.target.value.slice(0, 200))} rows={2} placeholder="Ex: sem cebola, bem passada"
                            className="w-full bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 text-base outline-none focus:border-red-400 resize-none select-text" />
                    </div>
                </div>

                <div className="p-4 bg-white border-t border-gray-200 shrink-0 flex items-center gap-3">
                    <QuantityStepper value={quantity} onChange={setQuantity} max={max} />
                    <button onClick={confirm} className="flex-1 bg-red-600 text-white font-bold py-4 rounded-xl flex justify-between items-center px-6 hover:bg-red-700 active:scale-95 transition-all shadow-lg shadow-red-200">
                        <span>Adicionar</span>
                        <span>R$ {(price * quantity).toFixed(2)}</span>
                    </button>
                </div>
            </div>
        </div>
    );
};


// ---------------------------------------------------------------------------
// NOME DO MÓDULO DE MESAS (troque aqui para mudar em todas as telas)
// ---------------------------------------------------------------------------
export const DINE_IN_LABEL = 'Dine-in';

// ---------------------------------------------------------------------------
// LEITOR DE CÓDIGO DE BARRAS AUTOMÁTICO (sem campo na tela)
// ---------------------------------------------------------------------------
/**
 * Leitores USB/Bluetooth funcionam como um teclado que "digita" o código muito rápido e termina com Enter.
 * Este hook escuta o teclado da janela inteira e só considera "bipagem" quando as teclas chegam em rajada
 * (menos de 80 ms entre uma e outra) e terminam em Enter. Digitação humana é mais lenta e é ignorada.
 * Não reage enquanto o foco está em um campo de texto (busca, nome do cliente etc.).
 */
export const useBarcodeScanner = (onScan: (code: string) => void, enabled = true) => {
    const cb = useRef(onScan);
    cb.current = onScan;

    useEffect(() => {
        if (!enabled) return;
        let buffer = '';
        let last = 0;

        const onKey = (e: KeyboardEvent) => {
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            const el = e.target as HTMLElement | null;
            const tag = el?.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) { buffer = ''; return; }

            const now = Date.now();
            if (now - last > 80) buffer = '';
            last = now;

            if (e.key === 'Enter' || e.key === 'Tab') {
                if (buffer.length >= 4) {
                    e.preventDefault(); // evita "clicar" no botão que estiver com foco
                    const code = buffer;
                    buffer = '';
                    cb.current(code);
                } else {
                    buffer = '';
                }
                return;
            }
            if (e.key.length === 1) buffer += e.key;
        };

        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [enabled]);
};

// ---------------------------------------------------------------------------
// AVISO RÁPIDO (toast) discreto, no topo da tela
// ---------------------------------------------------------------------------
export type ToastState = { type: 'ok' | 'error'; text: string } | null;

export const useToast = () => {
    const [toast, setToast] = useState<ToastState>(null);
    const timer = useRef<number | null>(null);

    const showToast = useCallback((type: 'ok' | 'error', text: string) => {
        setToast({ type, text });
        if (timer.current) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setToast(null), type === 'ok' ? 1800 : 3500);
    }, []);

    useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
    return { toast, showToast };
};

export const Toast: React.FC<{ toast: ToastState }> = ({ toast }) => {
    if (!toast) return null;
    const ok = toast.type === 'ok';
    return (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[120] pointer-events-none w-[calc(100%-2rem)] max-w-sm">
            <div className={`flex items-center gap-2 px-4 py-3 rounded-xl shadow-xl text-sm font-bold text-white ${ok ? 'bg-green-600' : 'bg-red-600'}`}>
                {ok ? <CheckCircle className="w-4 h-4 shrink-0" /> : <AlertCircle className="w-4 h-4 shrink-0" />}
                <span className="truncate">{toast.text}</span>
            </div>
        </div>
    );
};

// ---------------------------------------------------------------------------
// LER CÓDIGO PELA CÂMERA DO CELULAR (cadastro de produto)
// Só aparece em navegadores que suportam BarcodeDetector (Chrome no Android, por exemplo).
// ---------------------------------------------------------------------------
export const BarcodeCameraButton: React.FC<{ onDetected: (code: string) => void }> = ({ onDetected }) => {
    const supported = typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;
    const [open, setOpen] = useState(false);
    const [error, setError] = useState('');
    const videoRef = useRef<HTMLVideoElement>(null);
    const onDetectedRef = useRef(onDetected);
    onDetectedRef.current = onDetected;

    useEffect(() => {
        if (!open) return;
        setError('');
        let stream: MediaStream | null = null;
        let stopped = false;
        let timer: number | undefined;

        (async () => {
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
                if (stopped) { stream.getTracks().forEach(t => t.stop()); return; }
                const video = videoRef.current;
                if (!video) return;
                video.srcObject = stream;
                await video.play();
                const detector = new (window as any).BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'] });
                const tick = async () => {
                    if (stopped) return;
                    try {
                        const found = await detector.detect(video);
                        if (found.length > 0 && found[0].rawValue) {
                            stopped = true;
                            beep(true);
                            onDetectedRef.current(String(found[0].rawValue));
                            setOpen(false);
                            return;
                        }
                    } catch { /* quadro sem código: tenta de novo */ }
                    timer = window.setTimeout(tick, 250);
                };
                tick();
            } catch {
                setError('Não foi possível abrir a câmera. Verifique a permissão do navegador.');
            }
        })();

        return () => {
            stopped = true;
            if (timer) window.clearTimeout(timer);
            stream?.getTracks().forEach(t => t.stop());
        };
    }, [open]);

    if (!supported) return null;

    return (
        <>
            <button type="button" onClick={() => setOpen(true)} className="shrink-0 w-12 h-12 mt-1 rounded-xl bg-gray-900 text-white flex items-center justify-center active:scale-95" title="Ler com a câmera">
                <Camera className="w-5 h-5" />
            </button>
            {open && (
                <div className="fixed inset-0 z-[130] bg-black flex flex-col">
                    <div className="p-4 flex justify-between items-center text-white">
                        <span className="font-bold">Aponte para o código de barras</span>
                        <button type="button" onClick={() => setOpen(false)} className="p-2 rounded-full bg-white/20"><X className="w-5 h-5" /></button>
                    </div>
                    <div className="flex-1 relative flex items-center justify-center">
                        <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
                        <div className="absolute w-3/4 h-32 border-2 border-red-500 rounded-xl pointer-events-none" />
                    </div>
                    {error && <p className="p-4 text-center text-sm font-bold text-red-300">{error}</p>}
                </div>
            )}
        </>
    );
};

/** Impede a tela do aparelho de apagar enquanto estiver aberta. */
export const useWakeLock = (enabled = true) => {
    useEffect(() => {
        if (!enabled) return;
        let lock: any;
        const keepAwake = async () => {
            if (document.visibilityState !== 'visible') return;
            try { lock = await (navigator as any).wakeLock?.request('screen'); } catch { /* aparelho sem suporte */ }
        };
        keepAwake();
        document.addEventListener('visibilitychange', keepAwake);
        return () => { document.removeEventListener('visibilitychange', keepAwake); lock?.release?.(); };
    }, [enabled]);
};

/** Aviso sonoro para telas de cozinha, painel e chamados. */
export const chime = () => {
    try {
        const Ctx = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtx) audioCtx = new Ctx();
        const ctx = audioCtx!;
        ctx.resume?.();
        [880, 1175, 1568].forEach((frequency, i) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            const at = ctx.currentTime + i * 0.18;
            osc.frequency.value = frequency;
            gain.gain.setValueAtTime(0.35, at);
            gain.gain.exponentialRampToValueAtTime(0.001, at + 0.5);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(at);
            osc.stop(at + 0.5);
        });
    } catch { /* áudio indisponível */ }
};
