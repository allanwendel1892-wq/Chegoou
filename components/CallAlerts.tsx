import React, { useEffect } from 'react';
import { BellRing, Receipt } from 'lucide-react';
import { useSalonCalls } from '../services/salonService';
import { chime } from './posUtils';

/** Chamados das mesas. Toca em todos os aparelhos abertos até alguém atender. */
const CallAlerts: React.FC<{ companyId: string }> = ({ companyId }) => {
    const { calls, finish } = useSalonCalls(companyId);
    const ids = calls.map(c => c.id).join();

    useEffect(() => {
        if (!ids) return;
        chime();
        const timer = setInterval(chime, 8000);
        return () => clearInterval(timer);
    }, [ids]);

    if (calls.length === 0) return null;
    return (
        <div role="alert" className="fixed top-3 left-1/2 -translate-x-1/2 z-[110] w-[calc(100%-1.5rem)] max-w-lg max-h-[60vh] overflow-y-auto space-y-2">
            {calls.map(c => (
                <div key={c.id} className="bg-amber-300 text-gray-900 rounded-xl shadow-2xl p-3 flex items-center gap-3">
                    {c.type === 'bill' ? <Receipt className="w-7 h-7 shrink-0" /> : <BellRing className="w-7 h-7 shrink-0" />}
                    <div className="flex-1 min-w-0">
                        <p className="font-black text-lg leading-tight">Mesa {c.tableNumber} {c.type === 'bill' ? 'pediu a conta' : 'chama o garçom'}</p>
                        <p className="text-sm font-medium">às {new Date(c.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</p>
                    </div>
                    <button onClick={() => finish(c.id)} className="shrink-0 px-4 py-3 rounded-lg bg-gray-900 text-white font-bold text-sm hover:bg-black">Atender</button>
                </div>
            ))}
        </div>
    );
};

export default CallAlerts;
