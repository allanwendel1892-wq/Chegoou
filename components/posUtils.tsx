import React, { useMemo, useState } from 'react';
import { X } from 'lucide-react';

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
    onConfirm: (options: any[]) => void;
    onClose: () => void;
}

export const ProductOptionsModal: React.FC<ProductOptionsModalProps> = ({ product, onConfirm, onClose }) => {
    const [current, setCurrent] = useState<any[]>([]);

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
        onConfirm(current);
    };

    return (
        <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4">
            <div className="bg-white w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
                <div className="p-5 border-b border-gray-100 flex justify-between items-start shrink-0">
                    <div className="pr-4">
                        <h2 className="text-xl font-black text-gray-900 leading-tight">{product.name}</h2>
                        <p className="text-lg font-bold text-red-600 mt-1">R$ {(product.price || 0).toFixed(2)}</p>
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
                                    return (
                                        <label key={oIdx} className={`flex items-center justify-between p-4 cursor-pointer transition-colors ${isSelected ? 'bg-red-50/50' : 'hover:bg-gray-50'}`}>
                                            <div className="flex items-center gap-3">
                                                <input
                                                    type={group.max === 1 ? 'radio' : 'checkbox'}
                                                    name={`opt-group-${idx}`}
                                                    checked={isSelected}
                                                    onChange={e => toggle(group, idx, opt, e.target.checked)}
                                                    className={`w-5 h-5 text-red-600 border-gray-300 focus:ring-red-500 ${group.max === 1 ? 'rounded-full' : 'rounded'}`}
                                                />
                                                <span className="text-sm font-medium text-gray-800">{opt.name}</span>
                                            </div>
                                            {opt.price
                                                ? <span className="text-sm text-gray-500 font-medium">+ R$ {opt.price.toFixed(2)}</span>
                                                : <span className="text-xs text-gray-400 bg-gray-100 px-2 py-0.5 rounded">Grátis</span>}
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    ))}
                </div>

                <div className="p-4 bg-white border-t border-gray-200 shrink-0">
                    <button onClick={confirm} className="w-full bg-red-600 text-white font-bold py-4 rounded-xl flex justify-between items-center px-6 hover:bg-red-700 active:scale-95 transition-all shadow-lg shadow-red-200">
                        <span>Adicionar Item</span>
                        <span>R$ {price.toFixed(2)}</span>
                    </button>
                </div>
            </div>
        </div>
    );
};
