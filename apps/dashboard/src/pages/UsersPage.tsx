import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { ROLES, roleCapabilities } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Field, Input, PageHeader, Select } from '../components/ui.tsx';
import { useRun } from '../components/forms.tsx';

type UserRow = { id: string; username: string; role: string; createdAt: string; sessions: number };

export function UsersPage() {
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<UserRow[]>('/api/v1/auth/users') });
  const { run, busy } = useRun();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'admin' | 'moderator'>('moderator');
  const refresh = () => qc.invalidateQueries({ queryKey: ['users'] });

  return (
    <>
      <PageHeader title="Utenti e ruoli" description="Accessi aggiuntivi alla dashboard con permessi limitati, per esempio un moderatore che segue la live senza poter cambiare la configurazione." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Utenti">
          <div className="space-y-1.5">
            {users.data?.map((u) => (
              <div key={u.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                <span className="flex-1 font-medium">{u.username}</span>
                <span className="text-xs text-faint">{u.sessions} sessioni</span>
                {u.role === 'owner' ? (
                  <Badge tone="violet">Proprietario</Badge>
                ) : (
                  <>
                    <Select className="h-8 w-40 text-xs" value={u.role} onChange={(e) => void run(`r${u.id}`, async () => { await api.patch(`/api/v1/auth/users/${u.id}`, { role: e.target.value }); await refresh(); }, 'Ruolo aggiornato')}>
                      <option value="admin">Amministratore</option>
                      <option value="moderator">Moderatore</option>
                    </Select>
                    <button className="text-faint hover:text-bad" aria-label={`Elimina ${u.username}`} onClick={() => confirm(`Eliminare l'utente ${u.username}? Le sue sessioni vengono chiuse subito.`) && void run(`d${u.id}`, async () => { await api.del(`/api/v1/auth/users/${u.id}`); await refresh(); }, 'Utente eliminato')}>
                      <Trash2 className="size-4" />
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
          <div className="mt-5 space-y-3 border-t border-line pt-4">
            <Field label="Nome utente">
              <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Password" hint="Almeno 12 caratteri. Comunicala alla persona di persona, non in chat.">
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
            </Field>
            <Field label="Ruolo">
              <Select value={role} onChange={(e) => setRole(e.target.value as 'admin' | 'moderator')}>
                <option value="moderator">Moderatore</option>
                <option value="admin">Amministratore</option>
              </Select>
            </Field>
            <Button variant="primary" loading={busy === 'add'} disabled={username.trim().length < 3 || !password} onClick={() => void run('add', async () => { await api.post('/api/v1/auth/users', { username: username.trim(), password, role }); setUsername(''); setPassword(''); await refresh(); }, 'Utente creato')}>
              <Plus className="size-4" /> Crea utente
            </Button>
          </div>
        </Card>
        <Card title="Cosa può fare ogni ruolo">
          <div className="space-y-4">
            {ROLES.map((r) => (
              <div key={r.id}>
                <div className="text-sm font-medium">{r.title}</div>
                <div className="mb-1.5 text-xs text-muted">{r.description}</div>
                <div className="flex flex-wrap gap-1">
                  {[...roleCapabilities(r.id)].map((c) => (
                    <code key={c} className="rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-faint">
                      {c}
                    </code>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Card>
      </div>
    </>
  );
}
