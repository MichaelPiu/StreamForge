import { useState, type FormEvent } from 'react';
import { Send } from 'lucide-react';
import { KNOWN_EVENT_TYPES } from '@streamforge/shared';
import { api, ApiError, idempotencyKey } from '../lib/api.ts';
import { eventLabel } from '../lib/format.ts';
import { Button, Field, Input, Select, useToast } from './ui.tsx';

const WITH_AMOUNT = new Set(['donation', 'bits', 'superchat', 'supersticker']);

/**
 * Invia un evento di prova all'Event Bus. È sempre marcato come test
 * (piattaforma "system"): serve a verificare overlay e code, non simula integrazioni.
 */
export function TestEventForm({ compact }: { compact?: boolean }) {
  const toast = useToast();
  const [type, setType] = useState<string>('follow');
  const [displayName, setDisplayName] = useState('ViewerDiProva');
  const [amount, setAmount] = useState('10');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const withAmount = WITH_AMOUNT.has(type) && amount !== '';
      await api.post('/api/v1/events/test', {
        type,
        displayName,
        ...(withAmount ? { amount: Number(amount), currency: type === 'bits' ? 'BIT' : 'EUR' } : {}),
        ...(message ? { message } : {}),
        idempotencyKey: idempotencyKey(),
      });
      toast('ok', `Evento di test "${eventLabel(type)}" inviato`);
    } catch (err) {
      toast('bad', err instanceof ApiError ? err.message : 'Invio non riuscito');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className={compact ? 'space-y-3' : 'grid gap-4 sm:grid-cols-2'}>
      <Field label="Tipo di evento">
        <Select value={type} onChange={(e) => setType(e.target.value)}>
          {KNOWN_EVENT_TYPES.map((t) => (
            <option key={t} value={t}>
              {eventLabel(t)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Nome visualizzato">
        <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} required maxLength={64} />
      </Field>
      {WITH_AMOUNT.has(type) && (
        <Field label={type === 'bits' ? 'Bits' : 'Importo (EUR)'}>
          <Input type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
      )}
      <Field label="Messaggio (opzionale)">
        <Input value={message} onChange={(e) => setMessage(e.target.value)} maxLength={500} placeholder="Grazie per la live!" />
      </Field>
      <div className={compact ? '' : 'sm:col-span-2'}>
        <Button type="submit" variant="primary" loading={busy} className={compact ? 'w-full' : ''}>
          <Send className="size-4" /> Invia evento di test
        </Button>
      </div>
    </form>
  );
}
