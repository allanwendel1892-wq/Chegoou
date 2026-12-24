import React from 'react';
import { AlertCircle, CheckCircle, Loader2, Plus, Trash2 } from 'lucide-react';
import {
    InventoryItem, ProductStockForm, RecipeLine, StockMode, emptyLine, optionNames, optionSource, ownRecipe, parseDecimal, toBaseAmount, unitsFor, withStockItem,
} from '../services/stockService';

const FIELD = 'w-full min-w-0 bg-white border border-gray-200 rounded-lg px-3 py-2.5 text-base lg:text-sm outline-none focus:ring-2 focus:ring-red-500';
const LABEL = 'text-[11px] font-bold text-gray-500 uppercase';

/** Linhas de insumos de uma ficha técnica. */
export const RecipeLinesEditor: React.FC<{ lines: RecipeLine[]; items: InventoryItem[]; onChange: (lines: RecipeLine[]) => void }> = ({ lines, items, onChange }) => {
    const patch = (index: number, change: Partial<RecipeLine>) => onChange(lines.map((l, i) => (i === index ? { ...l, ...change } : l)));
    const cost = lines.reduce((sum, l) => {
        const item = items.find(i => i.id === l.itemId);
        return item ? sum + toBaseAmount(parseDecimal(l.amount) || 0, l.unit, item.unit) * item.costPrice : sum;
    }, 0);

    if (items.length === 0) {
        return <p className="text-sm text-gray-500">Você ainda não tem insumos cadastrados. Cadastre em Estoque e volte aqui para montar a ficha.</p>;
    }
    return (
        <div className="space-y-2">
            {lines.map((line, index) => {
                const item = items.find(i => i.id === line.itemId);
                return (
                    <div key={index} className="flex flex-wrap gap-2 items-center bg-white border border-gray-200 rounded-lg p-2">
                        <select
                            aria-label="Insumo"
                            value={line.itemId}
                            onChange={e => patch(index, { itemId: e.target.value, unit: unitsFor(items.find(i => i.id === e.target.value)?.unit || '')[0] })}
                            className={`${FIELD} basis-full`}
                        >
                            <option value="">Selecione o insumo</option>
                            {items.map(i => <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>)}
                        </select>
                        <input aria-label="Quantidade usada" inputMode="decimal" value={line.amount} onChange={e => patch(index, { amount: e.target.value })} placeholder="Qtd. usada" className={`${FIELD} flex-1`} />
                        <select aria-label="Unidade" value={line.unit} disabled={!item} onChange={e => patch(index, { unit: e.target.value })} className={`${FIELD} !w-20`}>
                            {(item ? unitsFor(item.unit) : ['']).map(u => <option key={u} value={u}>{u}</option>)}
                        </select>
                        <button type="button" onClick={() => onChange(lines.filter((_, i) => i !== index))} aria-label="Remover insumo" className="p-2 text-gray-400 hover:text-red-600"><Trash2 className="w-5 h-5" /></button>
                    </div>
                );
            })}
            <div className="flex justify-between items-center gap-3">
                <button type="button" onClick={() => onChange([...lines, emptyLine()])} className="text-sm font-bold text-blue-600 flex items-center gap-1 py-1"><Plus className="w-4 h-4" /> Adicionar insumo</button>
                {cost > 0 && <span className="text-sm text-gray-600">Custo: <strong className="text-gray-900">R$ {cost.toFixed(2)}</strong></span>}
            </div>
        </div>
    );
};

const MODES: { value: StockMode; title: string; hint: string }[] = [
    { value: 'none', title: 'Não controlar', hint: 'A venda não mexe no estoque.' },
    { value: 'unit', title: 'Por quantidade', hint: 'Refrigerante, água, doce pronto.' },
    { value: 'recipe', title: 'Por ficha técnica', hint: 'Hambúrguer, pizza, combo. O sistema busca as fichas do Estoque.' },
];

interface StockProduct { id: string; name: string; groups?: { options?: { name: string }[] }[]; }

/** Mostra o que o sistema encontrou para este produto. Não edita nada. */
const RecipeCheck: React.FC<{ form: ProductStockForm; product: StockProduct; products: StockProduct[] }> = ({ form, product, products }) => {
    const names = optionNames(product);
    const own = ownRecipe(product, form.config.recipes).length > 0;
    const sources = names.map(name => ({ name, kind: optionSource(name, product.id, products, form.config).kind }));
    const units = sources.filter(s => s.kind === 'unit').length;
    const recipes = sources.filter(s => s.kind === 'recipe' || s.kind === 'product').length;
    const missing = sources.filter(s => s.kind === 'none').map(s => s.name);

    const found = [
        own && 'Ficha do produto encontrada',
        recipes > 0 && `${recipes} ${recipes === 1 ? 'opção com ficha' : 'opções com ficha'}`,
        units > 0 && `${units} ${units === 1 ? 'opção por quantidade' : 'opções por quantidade'}`,
    ].filter(Boolean) as string[];
    return (
        <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2 text-sm">
            {found.map(text => <p key={text} className="text-green-700 font-bold flex items-center gap-2"><CheckCircle className="w-4 h-4 shrink-0" /> {text}</p>)}
            {missing.length > 0 && <p className="text-amber-800 flex items-start gap-2"><AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /><span><strong>Sem ficha:</strong> {missing.join(', ')}</span></p>}
            {names.length === 0 && !own && <p className="text-amber-800 flex items-start gap-2"><AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> Nenhuma ficha com o nome deste produto.</p>}
            {(missing.length > 0 || (names.length === 0 && !own)) && <p className="text-xs text-gray-500">Cadastre em Estoque, na aba Fichas técnicas, com o mesmo nome.</p>}
        </div>
    );
};

interface ProductStockSectionProps {
    form: ProductStockForm;
    onChange: (form: ProductStockForm) => void;
    product: StockProduct;
    products: StockProduct[];
    editRecipe?: boolean; // só a tela de Estoque cadastra insumos
}

/** Bloco "Controle de estoque" do produto: diz ao sistema onde olhar na hora da venda. */
const ProductStockSection: React.FC<ProductStockSectionProps> = ({ form, onChange, product, products, editRecipe }) => {
    const hasOptions = optionNames(product).length > 0;
    const set = (change: Partial<ProductStockForm>) => onChange({ ...form, ...change });

    return (
        <div className="bg-gray-50 rounded-xl p-3 border border-gray-200 space-y-3">
            <h4 className="font-bold text-sm text-gray-700">Controle de estoque</h4>

            {form.status === 'loading' && <p className="text-sm text-gray-500 flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Carregando estoque...</p>}
            {form.status === 'error' && <p className="text-sm text-red-700 flex items-start gap-2"><AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> Estoque indisponível: {form.error} O produto pode ser salvo, sem mexer no estoque.</p>}

            {form.status === 'ready' && (
                <>
                    <div className="space-y-2">
                        {MODES.map(m => (
                            <label key={m.value} className={`flex items-center gap-3 cursor-pointer bg-white px-3 py-2.5 rounded-lg border transition-colors ${form.mode === m.value ? 'border-red-500' : 'border-gray-200 hover:border-red-300'}`}>
                                <input type="radio" name="stockMode" checked={form.mode === m.value} onChange={() => set({ mode: m.value, block: m.value === 'unit' })} className="text-red-600 focus:ring-red-500" />
                                <span className="leading-tight"><span className="block text-sm font-bold text-gray-800">{m.title}</span><span className="text-xs text-gray-500">{m.hint}</span></span>
                            </label>
                        ))}
                    </div>

                    {form.mode === 'unit' && (
                        <div className="space-y-3">
                            {form.items.length > 0 && (
                                <div>
                                    <label className={LABEL}>Item do estoque</label>
                                    <select value={form.itemId} onChange={e => onChange(withStockItem(form, e.target.value))} className={`${FIELD} mt-1`}>
                                        <option value="">Criar item novo com o nome do produto</option>
                                        {form.items.map(i => <option key={i.id} value={i.id}>{i.name} ({i.unit})</option>)}
                                    </select>
                                </div>
                            )}
                            <div>
                                <label className={LABEL}>Quantidade em estoque</label>
                                <input inputMode="decimal" value={form.qty} onChange={e => set({ qty: e.target.value, qtyChanged: true })} placeholder="Ex: 48" className={`${FIELD} mt-1 font-bold`} />
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                                <div><label className={LABEL}>Avisar quando chegar em</label><input inputMode="decimal" value={form.min} onChange={e => set({ min: e.target.value })} placeholder="Ex: 12" className={`${FIELD} mt-1`} /></div>
                                <div><label className={LABEL}>Custo por unidade (R$)</label><input inputMode="decimal" value={form.cost} onChange={e => set({ cost: e.target.value })} placeholder="Ex: 3,50" className={`${FIELD} mt-1`} /></div>
                            </div>
                        </div>
                    )}

                    {form.mode === 'recipe' && (
                        <>
                            <RecipeCheck form={form} product={product} products={products} />
                            {hasOptions && (
                                <div>
                                    <label className={LABEL}>Quanto da ficha este produto gasta (%)</label>
                                    <input inputMode="decimal" value={form.percent} onChange={e => set({ percent: e.target.value })} placeholder="100" className={`${FIELD} mt-1`} />
                                    <p className="text-xs text-gray-500 mt-1">100 usa a ficha inteira do sabor. Numa pizza menor, use por exemplo 50.</p>
                                </div>
                            )}
                            {editRecipe && (
                                <div className="space-y-2">
                                    <label className={LABEL}>{hasOptions ? 'Insumos que saem sempre, com qualquer sabor (opcional)' : 'Insumos deste produto'}</label>
                                    <RecipeLinesEditor lines={form.lines} items={form.items} onChange={lines => set({ lines })} />
                                </div>
                            )}
                        </>
                    )}

                    {(form.mode === 'unit' || (form.mode === 'recipe' && !hasOptions)) && (
                        <label className="flex items-start gap-2 text-sm text-gray-700 cursor-pointer">
                            <input type="checkbox" checked={form.block} onChange={e => set({ block: e.target.checked })} className="w-4 h-4 mt-0.5 text-red-600 focus:ring-red-500 rounded" />
                            Mostrar como esgotado para o cliente quando acabar
                        </label>
                    )}
                </>
            )}
        </div>
    );
};

export default ProductStockSection;
