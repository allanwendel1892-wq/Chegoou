import React, { useState } from 'react';
import { X } from 'lucide-react';
import { Product } from '../types';
import { hasOption, isMissing, shortGroup } from '../services/menuService';

interface Props {
    product: Product;
    products: Product[];
    onToggle: (name: string, available: boolean, productIds: string[]) => Promise<boolean>;
    onClose: () => void;
}

/** Cardápio > Itens do grupo: tira de venda um sabor ou adicional sem mexer no grupo nem no produto. */
const MenuItemsModal: React.FC<Props> = ({ product, products, onToggle, onClose }) => {
    const [everywhere, setEverywhere] = useState(true);
    const [busy, setBusy] = useState(false);
    const short = shortGroup(product);
    const others = (name: string) => products.filter(p => p.id !== product.id && hasOption(p, name));
    const shared = (product.groups || []).some(g => (g.options || []).some(o => others(o.name).length > 0));

    const toggle = async (name: string, available: boolean) => {
        if (busy) return;
        setBusy(true);
        const ok = await onToggle(name, available, [product.id, ...(everywhere ? others(name).map(p => p.id) : [])]);
        setBusy(false);
        if (!ok) alert('Não foi possível salvar. Verifique a conexão e tente de novo.');
    };

    return (
        <div className="fixed inset-0 !mt-0 z-[60] flex items-end sm:items-center justify-center bg-black/60 sm:p-4" onClick={onClose}>
            <div role="dialog" aria-modal="true" aria-label={`Itens de ${product.name}`} onClick={e => e.stopPropagation()} className="bg-white w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl shadow-2xl flex flex-col max-h-[90vh]">
                <div className="p-5 border-b border-gray-200 flex items-start justify-between gap-3">
                    <div className="min-w-0"><h2 className="text-xl font-bold text-gray-900 break-words">{product.name}</h2><p className="text-sm text-gray-600 mt-1">Desligue o que está em falta. O cliente deixa de ver na hora em que abrir o cardápio.</p></div>
                    <button onClick={onClose} aria-label="Fechar" className="p-2 bg-gray-100 hover:bg-gray-200 rounded-full shrink-0"><X className="w-5 h-5" /></button>
                </div>
                {shared && (
                    <label className="px-5 py-3 border-b border-gray-200 flex items-center gap-3 text-sm font-bold text-gray-800 cursor-pointer">
                        <input type="checkbox" checked={everywhere} onChange={e => setEverywhere(e.target.checked)} className="w-5 h-5 accent-red-600 shrink-0" />
                        Mudar também nos outros produtos com o mesmo item
                    </label>
                )}
                {short && <p role="status" className="mx-5 mt-4 text-sm font-bold text-amber-900 bg-amber-50 border border-amber-300 rounded-lg p-3">"{short.name}" ficou sem opções suficientes. Enquanto isso, o produto inteiro não aparece para o cliente.</p>}
                <div className="overflow-y-auto px-5 pb-5">
                    {(product.groups || []).map((g, i) => (
                        <div key={g.id || i} className="mt-5">
                            <h3 className="font-bold text-gray-900">{g.name}</h3>
                            {(g.options || []).map((o, k) => {
                                const on = !isMissing(o), also = others(o.name);
                                return (
                                    <label key={o.id || k} className="flex items-center gap-3 py-3 border-b border-gray-100 cursor-pointer">
                                        <span className="flex-1 min-w-0">
                                            <span className={`block font-medium break-words ${on ? 'text-gray-900' : 'text-gray-500 line-through'}`}>{o.name || 'Sem nome'}</span>
                                            {also.length > 0 && <span className="block text-xs text-gray-600 break-words">Também em {also.length > 2 ? `${also.length} produtos` : also.map(p => p.name).join(' e ')}</span>}
                                        </span>
                                        {!on && <span className="text-xs font-bold text-red-700 shrink-0">Em falta</span>}
                                        <span className="relative shrink-0">
                                            <input type="checkbox" role="switch" aria-label={`${o.name} disponível`} checked={on} disabled={busy} onChange={() => toggle(o.name, !on)} className="sr-only peer" />
                                            <span className="block w-11 h-6 rounded-full bg-gray-300 peer-checked:bg-green-600 peer-disabled:opacity-60 peer-focus-visible:ring-2 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-gray-900 after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-5 after:h-5 after:bg-white after:rounded-full after:transition-transform peer-checked:after:translate-x-5" />
                                        </span>
                                    </label>
                                );
                            })}
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
};
export default MenuItemsModal;
