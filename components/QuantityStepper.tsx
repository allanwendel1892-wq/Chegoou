import React, { useEffect, useState } from 'react';
import { Minus, Plus } from 'lucide-react';

interface QuantityStepperProps {
    value: number;
    onChange: (value: number) => void;
    min?: number;
    max?: number;          // Infinity = sem limite
    size?: 'sm' | 'md';
}

/** Campo de quantidade com botões - e +, que também aceita digitação. */
const QuantityStepper: React.FC<QuantityStepperProps> = ({ value, onChange, min = 1, max = Infinity, size = 'md' }) => {
    const [text, setText] = useState(String(value));
    useEffect(() => { setText(String(value)); }, [value]);

    const limit = Math.min(max, 999);
    const apply = (n: number) => onChange(Math.max(min, Math.min(limit, n)));
    const commit = () => {
        const n = parseInt(text, 10);
        if (Number.isNaN(n)) setText(String(value));
        else { apply(n); setText(String(Math.max(min, Math.min(limit, n)))); }
    };
    const button = `${size === 'sm' ? 'w-7 h-7' : 'w-10 h-10'} flex items-center justify-center rounded-md text-gray-700 hover:bg-white disabled:opacity-30 disabled:cursor-not-allowed`;
    const icon = size === 'sm' ? 'w-3 h-3' : 'w-4 h-4';

    return (
        <div className="inline-flex items-center bg-gray-50 border border-gray-200 rounded-lg p-0.5 shrink-0" onClick={e => e.stopPropagation()}>
            <button type="button" aria-label="Diminuir quantidade" className={button} disabled={value <= min} onClick={() => apply(value - 1)}><Minus className={icon} /></button>
            <input
                type="text"
                inputMode="numeric"
                aria-label="Quantidade"
                value={text}
                onChange={e => setText(e.target.value.replace(/\D/g, '').slice(0, 3))}
                onFocus={e => e.target.select()}
                onBlur={commit}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }}
                className={`${size === 'sm' ? 'w-8 text-xs' : 'w-11 text-base'} bg-transparent text-center font-bold text-gray-900 outline-none`}
            />
            <button type="button" aria-label="Aumentar quantidade" className={button} disabled={value >= limit} onClick={() => apply(value + 1)}><Plus className={icon} /></button>
        </div>
    );
};

export default QuantityStepper;
