import { Product, ProductGroup, ProductOption } from '../types';
import { normalizeName } from './stockService';

/**
 * Itens de grupo em falta (sabor, adicional, bebida do combo).
 * A trava é o isAvailable da opção, dentro de products.groups. Só `false` conta: opções antigas podem não ter o campo.
 * Cardápio digital: aparece bloqueado, com "Esgotado". App do cliente e tablet da mesa: não aparece. PDV e mesas: "Em falta".
 */
export const isMissing = (o?: Pick<ProductOption, 'isAvailable'> | null) => o?.isAvailable === false;

const groupsOf = (p: Pick<Product, 'groups'>): ProductGroup[] => Array.isArray(p.groups) ? p.groups : [];
const optionsOf = (g: ProductGroup): ProductOption[] => Array.isArray(g.options) ? g.options : [];

/** Grupo obrigatório que ficou sem opções suficientes: o produto não tem como ser pedido. */
export const shortGroup = (p: Pick<Product, 'groups'>) =>
    groupsOf(p).find(g => optionsOf(g).some(isMissing) && optionsOf(g).filter(o => !isMissing(o)).length < (Number(g.min) || 0));

/** Cardápio como o cliente vê: sem os itens em falta. O produto continua na lista porque o estoque dos combos depende dele. */
export const customerMenu = (products: Product[]): Product[] => products.map(p => !groupsOf(p).some(g => optionsOf(g).some(isMissing)) ? p : {
    ...p,
    isAvailable: p.isAvailable && !shortGroup(p),
    groups: groupsOf(p).map(g => ({ ...g, options: optionsOf(g).filter(o => !isMissing(o)) })).filter(g => g.options.length > 0),
});

export const hasOption = (p: Pick<Product, 'groups'>, name: string) =>
    groupsOf(p).some(g => optionsOf(g).some(o => normalizeName(o.name) === normalizeName(name)));

/** Liga ou desliga uma opção pelo nome, em todos os grupos do produto. */
export const withOption = (groups: ProductGroup[] | undefined, name: string, available: boolean): ProductGroup[] =>
    groupsOf({ groups: groups as ProductGroup[] }).map(g => ({ ...g, options: optionsOf(g).map(o => normalizeName(o.name) === normalizeName(name) ? { ...o, isAvailable: available } : o) }));

/** Tudo que está em falta na loja, para lembrar de voltar a vender. */
export const missingItems = (products: Product[]) => {
    const found = new Map<string, { name: string; ids: string[] }>();
    products.forEach(p => groupsOf(p).forEach(g => optionsOf(g).filter(isMissing).forEach(o => {
        const key = normalizeName(o.name), item = found.get(key) || { name: o.name, ids: [] };
        if (!item.ids.includes(p.id)) item.ids.push(p.id);
        found.set(key, item);
    })));
    return Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
};

interface Line { productId: string; productName: string; options: { groupName?: string; optionName?: string; name?: string }[]; }

/** O que acabou depois que o cliente pôs na sacola. Aceita a fração da pizza ("1/2 Calabresa"). */
export const goneFromMenu = (fresh: Product[], lines: Line[]): string[] => Array.from(new Set(lines.flatMap(line => {
    const product = fresh.find(p => String(p.id) === String(line.productId));
    if (!product) return [];
    if (product.isAvailable === false) return [line.productName];
    return (line.options || []).filter(chosen => {
        const raw = String(chosen.optionName || chosen.name || '');
        const names = [normalizeName(raw), normalizeName(raw.replace(/^\s*\d{1,2}\s*\/\s*\d{1,2}\s+/, ''))];
        const same = groupsOf(product).filter(g => !chosen.groupName || g.name === chosen.groupName).flatMap(optionsOf).filter(o => names.includes(normalizeName(o.name)));
        return same.length > 0 && same.every(isMissing);
    }).map(chosen => `${String(chosen.optionName || chosen.name).replace(/^\s*\d{1,2}\s*\/\s*\d{1,2}\s+/, '')} (${line.productName})`);
})));

export const goneMessage = (gone: string[]) => `Acabou agora: ${gone.join(', ')}. Remova da sacola e escolha outra opção.`;
