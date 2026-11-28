import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Monitor } from 'lucide-react';
import type { AuthStatus } from '@streamforge/shared';
import { api, ApiError } from '../lib/api.ts';
import { clock, timeAgo } from '../lib/format.ts';
import { Badge, Button, Card, Field, Input, PageHeader, useToast } from '../components/ui.tsx';

interface SessionRow {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}
interface AuditRow {
  id: string;
  at: string;
  actorType: string;
  action: string;
  target: string | null;
  ip: string | null;
}

function browserName(ua: string | null) {
  if (!ua) return 'Sconosciuto';
  if (/OBS/i.test(ua)) return 'OBS';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Safari\//.test(ua)) return 'Safari';
  return ua.slice(0, 40);
}

export function SettingsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const status = qc.getQueryData<AuthStatus>(['auth']);
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api.get<SessionRow[]>('/api/v1/auth/sessions') });
  const audit = useQuery({ queryKey: ['audit'], queryFn: () => api.get<AuditRow[]>('/api/v1/system/audit') });
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (next !== confirm) return toast('bad', 'Le due password non coincidono');
    setBusy(true);
    try {
      await api.post('/api/v1/auth/password', { currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setConfirm('');
      toast('ok', 'Password aggiornata: le altre sessioni sono state chiuse');
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      void qc.invalidateQueries({ queryKey: ['auth'] });
    } catch (err) {
      toast('bad', err instanceof ApiError ? err.message : 'Errore');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    try {
      await api.del(`/api/v1/auth/sessions/${id}`);
      toast('ok', 'Sessione chiusa');
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    } catch (err) {
      toast('bad', err instanceof ApiError ? err.message : 'Errore');
    }
  };

  return (
    <>
      <PageHeader title="Impostazioni" description="Account, sessioni attive e registro di sicurezza." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Cambia password" description={status?.passwordFromEnvironment ? 'Stai usando la password iniziale fornita da Umbrel. Dopo il cambio, Umbrel continuerà a mostrare quella vecchia.' : undefined}>
          <form onSubmit={changePassword} className="space-y-4">
            <Field label="Password attuale">
              <Input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
            </Field>
            <Field label="Nuova password" hint="Almeno 10 caratteri.">
              <Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required minLength={10} />
            </Field>
            <Field label="Conferma nuova password">
              <Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
            </Field>
            <Button type="submit" variant="primary" loading={busy}>
              Aggiorna password
            </Button>
          </form>
        </Card>
        <Card title="Sessioni attive">
          <ul className="space-y-2">
            {sessions.data?.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-3 rounded-lg border border-line bg-bg/40 px-3 py-2.5">
                <div className="flex min-w-0 items-center gap-3">
                  <Monitor className="size-4 shrink-0 text-faint" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-medium">
                      {browserName(s.userAgent)} {s.current && <Badge tone="violet">questa</Badge>}
                    </div>
                    <div className="truncate text-xs text-faint">
                      {s.ip ?? 'IP sconosciuto'} · attiva {timeAgo(s.lastSeenAt)}
                    </div>
                  </div>
                </div>
                {!s.current && (
                  <Button variant="ghost" className="h-7 text-xs" onClick={() => revoke(s.id)}>
                    Chiudi
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      </div>
      <Card className="mt-6" title="Registro di sicurezza" description="Accessi, modifiche agli overlay e altre azioni sensibili.">
        <div className="-mx-2 divide-y divide-line/60 text-sm">
          {audit.data?.map((a) => (
            <div key={a.id} className="flex items-center gap-3 px-2 py-2">
              <span className="w-20 shrink-0 text-xs text-faint tabular-nums">{clock(a.at)}</span>
              <span className="font-mono text-[12px] text-violet-soft">{a.action}</span>
              <span className="min-w-0 flex-1 truncate text-muted">{a.target ?? ''}</span>
              <span className="shrink-0 text-xs text-faint">{a.ip ?? a.actorType}</span>
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}
