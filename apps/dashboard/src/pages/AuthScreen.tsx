import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, Zap } from 'lucide-react';
import { api, ApiError, setCsrf } from '../lib/api.ts';
import { Button, Field, Input } from '../components/ui.tsx';

/** Primo avvio (creazione account owner) oppure accesso. */
export function AuthScreen({ setupRequired }: { setupRequired: boolean }) {
  const qc = useQueryClient();
  const [username, setUsername] = useState(setupRequired ? '' : 'admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (setupRequired && password !== confirm) return setError('Le due password non coincidono');
    setBusy(true);
    try {
      const res = setupRequired
        ? await api.post<{ csrfToken: string }>('/api/v1/auth/setup', { username, password, ...(setupToken ? { setupToken } : {}) })
        : await api.post<{ csrfToken: string }>('/api/v1/auth/login', { username, password });
      setCsrf(res.csrfToken);
      await qc.invalidateQueries({ queryKey: ['auth'] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Errore di rete');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-aurora flex min-h-full items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm animate-rise">
        <div className="mb-8 flex flex-col items-center text-center">
          <div className="mb-4 grid size-12 place-items-center rounded-2xl bg-gradient-to-br from-violet via-blue to-cyan shadow-[0_12px_40px_-12px] shadow-violet">
            <Zap className="size-6 text-white" strokeWidth={2.5} />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {setupRequired ? (
              <>
                Benvenuto in <span className="text-gradient">StreamForge</span>
              </>
            ) : (
              'Accedi a StreamForge'
            )}
          </h1>
          <p className="mt-2 text-sm text-muted">{setupRequired ? 'Crea l’account amministratore di questa installazione.' : 'Automazioni, alert e overlay per le tue live.'}</p>
        </div>

        <form onSubmit={submit} className="space-y-4 rounded-2xl border border-line bg-surface/80 p-6 shadow-2xl backdrop-blur">
          <Field label="Nome utente">
            <Input autoFocus={setupRequired} autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required minLength={3} maxLength={32} />
          </Field>
          <Field label="Password" hint={setupRequired ? 'Almeno 10 caratteri.' : !setupRequired ? 'Su Umbrel: la password mostrata da Umbrel per questa app, se non l’hai cambiata.' : undefined}>
            <Input
              autoFocus={!setupRequired}
              type="password"
              autoComplete={setupRequired ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </Field>
          {setupRequired && (
            <>
              <Field label="Conferma password">
                <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
              </Field>
              <Field label="Codice di configurazione (opzionale)" hint="Necessario solo se l’installazione è stata avviata con SETUP_TOKEN.">
                <Input value={setupToken} onChange={(e) => setSetupToken(e.target.value)} autoComplete="off" />
              </Field>
            </>
          )}
          {error && (
            <div role="alert" className="rounded-lg border border-bad/30 bg-bad/10 px-3 py-2 text-sm text-bad">
              {error}
            </div>
          )}
          <Button type="submit" variant="primary" className="w-full" loading={busy}>
            {setupRequired ? 'Crea account' : 'Accedi'}
          </Button>
        </form>
        <p className="mt-6 flex items-center justify-center gap-1.5 text-xs text-faint">
          <ShieldCheck className="size-3.5" /> Password protette con argon2id · sessione HttpOnly
        </p>
      </div>
    </div>
  );
}
