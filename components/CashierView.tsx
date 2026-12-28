import React, { useEffect, useState } from 'react';
import { Loader2, Lock } from 'lucide-react';
import { Company } from '../types';
import { supabase } from '../services/supabaseClient';
import { isMissingSql } from '../services/salonService';
import CashRegisterView from './CashRegisterView';

const IDLE_MS = 5 * 60 * 1000;

/** Tela do caixa: pede a senha do caixa ou a gerencial sempre que é aberta e trava sozinha sem uso. */
const CashierView: React.FC<{ company: Company; onOpenSettings: () => void }> = ({ company, onOpenSettings }) => {
    // 'legacy': o SQL ainda não foi executado, então só existe a senha gerencial
    const [mode, setMode] = useState<'loading' | 'error' | 'setup' | 'pin' | 'legacy'>('loading');
    const [open, setOpen] = useState(false);
    const [pin, setPin] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    const check = async () => {
        setMode('loading');
        const { data, error } = await supabase.rpc('cashier_status', { p_company: company.id });
        if (error && !isMissingSql(error)) { setMode('error'); return; }
        if (error) {
            setMode('legacy');
            if (!company.adminPin) setOpen(true);
            return;
        }
        setMode(data.manager || data.cashier ? 'pin' : 'setup');
    };
    useEffect(() => { check(); }, [company.id]);

    useEffect(() => {
        if (!open) return;
        let timer = window.setTimeout(() => setOpen(false), IDLE_MS);
        const reset = () => { clearTimeout(timer); timer = window.setTimeout(() => setOpen(false), IDLE_MS); };
        window.addEventListener('pointerdown', reset);
        window.addEventListener('keydown', reset);
        return () => { clearTimeout(timer); window.removeEventListener('pointerdown', reset); window.removeEventListener('keydown', reset); };
    }, [open]);

    const unlock = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!pin || busy) return;
        setBusy(true);
        setError('');
        let ok = false;
        if (mode === 'legacy') ok = pin === company.adminPin;
        else {
            const { data, error } = await supabase.rpc('cashier_unlock', { p_company: company.id, p_pin: pin });
            if (error) { setBusy(false); setError('Sem conexão com o servidor. Tente de novo.'); return; }
            ok = data === true;
        }
        setBusy(false);
        setPin('');
        if (ok) setOpen(true); else setError('Senha incorreta.');
    };

    if (open) {
        return (
            <div>
                <div className="flex items-center justify-between mb-4">
                    <h2 className="text-2xl font-bold text-gray-800">Caixa</h2>
                    <button onClick={() => { setOpen(false); check(); }} className="px-4 py-2.5 rounded-xl bg-gray-900 text-white font-bold text-sm flex items-center gap-2 hover:bg-black"><Lock className="w-4 h-4" /> Travar caixa</button>
                </div>
                <CashRegisterView company={company} />
            </div>
        );
    }

    return (
        <div className="max-w-sm mx-auto mt-10 bg-white rounded-2xl border border-gray-200 p-6">
            <div className="w-12 h-12 rounded-full bg-gray-900 text-white flex items-center justify-center mb-4"><Lock className="w-6 h-6" /></div>
            <h2 className="text-xl font-black text-gray-900">Caixa travado</h2>
            {mode === 'loading' && <Loader2 className="w-6 h-6 animate-spin text-red-600 mt-4" />}
            {mode === 'error' && (
                <>
                    <p className="text-sm text-gray-600 mt-2">Não consegui falar com o servidor.</p>
                    <button onClick={check} className="mt-4 w-full py-3 rounded-xl bg-gray-900 text-white font-bold">Tentar de novo</button>
                </>
            )}
            {mode === 'setup' && (
                <>
                    <p className="text-sm text-gray-600 mt-2">Nenhuma senha foi definida. Crie a senha gerencial em Configurações para liberar o caixa. Lá você também define a senha só do caixa.</p>
                    <button onClick={onOpenSettings} className="mt-4 w-full py-3 rounded-xl bg-red-600 text-white font-bold hover:bg-red-700">Abrir Configurações</button>
                </>
            )}
            {(mode === 'pin' || mode === 'legacy') && (
                <form onSubmit={unlock} className="mt-2">
                    <label htmlFor="cashier-pin" className="text-sm text-gray-600">{mode === 'pin' ? 'Digite a senha do caixa ou a senha gerencial.' : 'Digite a senha gerencial.'}</label>
                    <input id="cashier-pin" type="password" inputMode="numeric" autoComplete="off" autoFocus maxLength={6} value={pin} onChange={e => { setPin(e.target.value); setError(''); }}
                        className="mt-3 w-full border border-gray-300 rounded-xl px-4 py-3 text-2xl font-black tracking-[0.4em] text-center outline-none focus:border-red-500" />
                    {error && <p role="alert" className="mt-2 text-sm font-bold text-red-600">{error}</p>}
                    <button disabled={busy || !pin} className="mt-4 w-full py-3.5 rounded-xl bg-red-600 text-white font-black hover:bg-red-700 disabled:opacity-50">{busy ? 'Conferindo...' : 'Abrir caixa'}</button>
                </form>
            )}
        </div>
    );
};

/** Configurações: senha só do caixa. Exige a senha gerencial já salva. */
export const CashierPinSettings: React.FC<{ companyId: string; savedManagerPin: string }> = ({ companyId, savedManagerPin }) => {
    const [hasPin, setHasPin] = useState(false);
    const [pin, setPin] = useState('');
    const [busy, setBusy] = useState(false);

    const refresh = async () => {
        const { data } = await supabase.rpc('cashier_status', { p_company: companyId });
        setHasPin(!!data?.cashier);
    };
    useEffect(() => { refresh(); }, [companyId]);

    const save = async (value: string) => {
        setBusy(true);
        const { error } = await supabase.rpc('cashier_set_pin', { p_company: companyId, p_manager: savedManagerPin, p_pin: value });
        setBusy(false);
        if (error) { alert(isMissingSql(error) ? 'A senha do caixa ainda não foi ativada no banco. Execute o SQL do salão.' : error.message); return; }
        setPin('');
        await refresh();
        alert(value ? 'Senha do caixa salva.' : 'Senha do caixa removida.');
    };

    return (
        <div className="mt-5 pt-5 border-t border-red-200">
            <label htmlFor="cashier-pin-new" className="font-bold text-red-900 block">Senha do caixa</label>
            <p className="text-sm text-red-800 mt-1 mb-3">
                {savedManagerPin ? `Abre somente a tela Caixa. A senha gerencial também abre. ${hasPin ? 'Já existe uma senha definida.' : 'Ainda não definida.'}` : 'Primeiro crie e salve a senha gerencial acima.'}
            </p>
            <div className="flex flex-wrap gap-2">
                <input id="cashier-pin-new" type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={pin} disabled={!savedManagerPin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="4 a 6 números" className="w-44 border border-red-200 rounded-xl px-4 py-2.5 font-bold outline-none focus:ring-2 focus:ring-red-400 disabled:opacity-50" />
                <button type="button" onClick={() => save(pin)} disabled={busy || pin.length < 4 || !savedManagerPin} className="px-4 py-2.5 rounded-xl bg-red-600 text-white font-bold text-sm disabled:opacity-50">Salvar senha do caixa</button>
                {hasPin && savedManagerPin && <button type="button" onClick={() => window.confirm('Remover a senha do caixa?') && save('')} disabled={busy} className="px-4 py-2.5 rounded-xl bg-white border border-red-200 text-red-700 font-bold text-sm">Remover</button>}
            </div>
        </div>
    );
};

export default CashierView;
