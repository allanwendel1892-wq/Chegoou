import React from 'react';
import { Company } from '../types';

export interface DeliveryForm { street: string; number: string; neighborhood: string; complement: string; }
export const emptyDelivery: DeliveryForm = { street: '', number: '', neighborhood: '', complement: '' };

/** Bairros ativos com taxa, em ordem alfabética (Configurações > Taxas por bairro). */
export const activeNeighborhoods = (company: Company): { neighborhood: string; fee: number }[] =>
    ((company as any).neighborhood_fees || (company as any).neighborhoodFees || [])
        .filter((n: any) => n && n.neighborhood && n.active !== false)
        .sort((a: any, b: any) => String(a.neighborhood).localeCompare(String(b.neighborhood), 'pt-BR', { sensitivity: 'base' }));

const field = 'w-full mt-1 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-sm font-normal outline-none focus:border-red-500';
const label = 'block text-xs font-bold text-gray-700';

/** Endereço de entrega no PDV. Escolher um bairro cadastrado preenche a taxa. */
const DeliveryAddressFields: React.FC<{ company: Company; value: DeliveryForm; onChange: (v: DeliveryForm) => void; onFee: (fee: number) => void }> = ({ company, value, onChange, onFee }) => {
    const list = activeNeighborhoods(company);
    const listId = React.useId();
    const set = (patch: Partial<DeliveryForm>) => onChange({ ...value, ...patch });
    const setNeighborhood = (neighborhood: string) => {
        set({ neighborhood });
        const known = list.find(n => n.neighborhood.trim().toLowerCase() === neighborhood.trim().toLowerCase());
        if (known) onFee(Number(known.fee) || 0);
    };
    return (
        <div className="mb-4 space-y-3">
            <label className={label}>Bairro
                <input list={listId} value={value.neighborhood} onChange={e => setNeighborhood(e.target.value)} className={field} autoComplete="off" />
                <datalist id={listId}>{list.map(n => <option key={n.neighborhood} value={n.neighborhood}>{`Taxa R$ ${Number(n.fee || 0).toFixed(2)}`}</option>)}</datalist>
            </label>
            <div className="flex gap-2">
                <label className={`${label} flex-1 min-w-0`}>Rua<input value={value.street} onChange={e => set({ street: e.target.value })} className={field} autoComplete="off" /></label>
                <label className={`${label} w-20 shrink-0`}>Número<input value={value.number} onChange={e => set({ number: e.target.value })} className={field} autoComplete="off" /></label>
            </div>
            <label className={label}>Complemento ou referência<input value={value.complement} onChange={e => set({ complement: e.target.value })} className={field} autoComplete="off" /></label>
        </div>
    );
};
export default DeliveryAddressFields;
