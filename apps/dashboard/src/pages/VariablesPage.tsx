import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import type { GlobalVarDto } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Empty, Field, Input, PageHeader } from '../components/ui.tsx';
import { Tabs, Textarea, Toggle, useRun } from '../components/forms.tsx';

const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function Globals() {
  const qc = useQueryClient();
  const g = useQuery({ queryKey: ['automation', 'globals'], queryFn: () => api.get<{ persisted: GlobalVarDto[]; temporary: { name: string; value: unknown }[]; userVars: { user: string; name: string; value: unknown }[] }>('/api/v1/automation/globals'), refetchInterval: 5000 });
  const settings = useQuery({ queryKey: ['automation', 'settings'], queryFn: () => api.get<{ allowPrivateNetwork: boolean }>('/api/v1/automation/settings') });
  const { run } = useRun();
  const [n, setN] = useState('');
  const [v, setV] = useState('');
  const [p, setP] = useState(true);
  const refresh = () => qc.invalidateQueries({ queryKey: ['automation', 'globals'] });
  return (
    <div className="space-y-6">
      <Card title="Variabili globali" description="Persistenti: sopravvivono ai riavvii e sono leggibili ovunque con ~nome~. Temporanee: solo fino al riavvio.">
        <div className="divide-y divide-line/60 text-sm">
          {[...(g.data?.persisted ?? []).map((x) => ({ ...x, persisted: true })), ...(g.data?.temporary ?? []).map((x) => ({ ...x, persisted: false, updatedAt: 0 }))].map((x) => (
            <div key={`${x.persisted}-${x.name}`} className="flex items-center gap-3 py-2">
              <code className="min-w-40 font-mono text-[13px]">{x.name}</code>
              <span className="min-w-0 flex-1 truncate text-muted">{show(x.value)}</span>
              <Badge tone={x.persisted ? 'violet' : 'neutral'}>{x.persisted ? 'persistente' : 'temporanea'}</Badge>
              <button className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/automation/globals/${encodeURIComponent(x.name)}`); await refresh(); })} aria-label="Elimina">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
          {!g.data?.persisted.length && !g.data?.temporary.length && <p className="py-2 text-muted">Nessuna variabile.</p>}
        </div>
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <Field label="Nome">
            <Input value={n} onChange={(e) => setN(e.target.value)} placeholder="nowPlaying" />
          </Field>
          <Field label="Valore">
            <Input value={v} onChange={(e) => setV(e.target.value)} />
          </Field>
          <Toggle checked={p} onChange={setP} label="Persistente" />
          <Button disabled={!n.trim()} onClick={() => void run('s', async () => { await api.put(`/api/v1/automation/globals/${encodeURIComponent(n.trim())}`, { value: v, persisted: p }); await refresh(); setN(''); setV(''); }, 'Variabile salvata')}>
            <Plus className="size-4" /> Imposta
          </Button>
        </div>
      </Card>
      <Card title="Variabili per utente" description="Valori per spettatore (es. contatori personali), impostati dalle sub-action “variabile utente”.">
        {g.data?.userVars.length ? (
          <div className="max-h-72 divide-y divide-line/60 overflow-y-auto text-sm">
            {g.data.userVars.map((u) => (
              <div key={`${u.user}-${u.name}`} className="flex gap-3 py-1.5">
                <span className="w-40 truncate">{u.user}</span>
                <code className="w-40 truncate text-[13px]">{u.name}</code>
                <span className="text-muted">{show(u.value)}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted">Nessuna.</p>
        )}
      </Card>
      <Card title="Rete delle automazioni" description="Le richieste HTTP delle automazioni non possono raggiungere indirizzi della rete locale (protezione SSRF), salvo questa autorizzazione.">
        <Toggle checked={settings.data?.allowPrivateNetwork ?? false} onChange={(x) => void run('n', async () => { await api.put('/api/v1/automation/settings', { allowPrivateNetwork: x }); await qc.invalidateQueries({ queryKey: ['automation', 'settings'] }); }, 'Impostazione salvata')} label="Consenti richieste verso la rete locale" hint="Attivala solo se un’automazione deve chiamare un dispositivo di casa tua. Il computer stesso (localhost, 127.0.0.1) resta sempre escluso." />
      </Card>
    </div>
  );
}

function Counters() {
  const qc = useQueryClient();
  const c = useQuery({ queryKey: ['automation', 'counters'], queryFn: () => api.get<{ name: string; value: number }[]>('/api/v1/automation/counters') });
  const { run } = useRun();
  const [n, setN] = useState('');
  const save = (name: string, value: number) => run('c', async () => {
    await api.put(`/api/v1/automation/counters/${encodeURIComponent(name)}`, { value });
    await qc.invalidateQueries({ queryKey: ['automation', 'counters'] });
  });
  return (
    <Card title="Contatori" description="Es. morti, vittorie, “!idrata”. Visibili negli overlay come {{var.counter.nome}}.">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {c.data?.map((x) => (
          <div key={x.name} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2">
            <span className="flex-1 text-sm font-medium">{x.name}</span>
            <Button variant="ghost" onClick={() => void save(x.name, x.value - 1)}>−</Button>
            <span className="w-12 text-center font-semibold tabular-nums">{x.value}</span>
            <Button variant="ghost" onClick={() => void save(x.name, x.value + 1)}>+</Button>
            <button className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/automation/counters/${encodeURIComponent(x.name)}`); await qc.invalidateQueries({ queryKey: ['automation', 'counters'] }); })} aria-label="Elimina">
              <Trash2 className="size-4" />
            </button>
          </div>
        ))}
      </div>
      <div className="mt-3 flex gap-2">
        <Input placeholder="Nome contatore" value={n} onChange={(e) => setN(e.target.value)} className="max-w-xs" />
        <Button disabled={!n.trim()} onClick={() => void save(n.trim(), 0).then(() => setN(''))}>
          <Plus className="size-4" /> Crea
        </Button>
      </div>
    </Card>
  );
}

function Quotes() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['automation', 'quotes'], queryFn: () => api.get<{ number: number; text: string; author: string; createdAt: string }[]>('/api/v1/automation/quotes') });
  const { run } = useRun();
  const [t, setT] = useState('');
  const [a, setA] = useState('');
  return (
    <Card title="Citazioni" description="Aggiunte dalla chat con le sub-action “Citazioni” o da qui.">
      <div className="max-h-80 divide-y divide-line/60 overflow-y-auto text-sm">
        {q.data?.map((x) => (
          <div key={x.number} className="flex items-start gap-3 py-2">
            <Badge>#{x.number}</Badge>
            <div className="flex-1">
              “{x.text}” <span className="text-muted">— {x.author}</span>
            </div>
            <button className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/automation/quotes/${x.number}`); await qc.invalidateQueries({ queryKey: ['automation', 'quotes'] }); })} aria-label="Elimina">
              <Trash2 className="size-4" />
            </button>
          </div>
        ))}
        {!q.data?.length && <p className="py-2 text-muted">Nessuna citazione.</p>}
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_200px_auto]">
        <Input placeholder="Testo" value={t} onChange={(e) => setT(e.target.value)} />
        <Input placeholder="Autore" value={a} onChange={(e) => setA(e.target.value)} />
        <Button disabled={!t.trim() || !a.trim()} onClick={() => void run('a', async () => { await api.post('/api/v1/automation/quotes', { text: t, author: a }); await qc.invalidateQueries({ queryKey: ['automation', 'quotes'] }); setT(''); }, 'Citazione aggiunta')}>
          <Plus className="size-4" />
        </Button>
      </div>
    </Card>
  );
}

function Groups() {
  const qc = useQueryClient();
  const g = useQuery({ queryKey: ['automation', 'groups'], queryFn: () => api.get<{ name: string; members: string[] }[]>('/api/v1/automation/groups') });
  const { run } = useRun();
  const [name, setName] = useState('');
  const [members, setMembers] = useState('');
  return (
    <Card title="Gruppi di utenti" description="Per permessi dei comandi e condizioni (“utente nel gruppo”). Un login per riga.">
      <div className="grid gap-3 sm:grid-cols-2">
        {g.data?.map((x) => (
          <div key={x.name} className="rounded-lg border border-line p-3">
            <div className="mb-1 flex items-center justify-between text-sm font-medium">
              {x.name} <Badge>{x.members.length}</Badge>
            </div>
            <p className="line-clamp-3 text-xs text-muted">{x.members.join(', ') || 'vuoto'}</p>
            <div className="mt-2 flex gap-2">
              <Button variant="ghost" onClick={() => { setName(x.name); setMembers(x.members.join('\n')); }}>Modifica</Button>
              <Button variant="ghost" className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/automation/groups/${encodeURIComponent(x.name)}`); await qc.invalidateQueries({ queryKey: ['automation', 'groups'] }); })}>
                <Trash2 className="size-4" />
              </Button>
            </div>
          </div>
        ))}
      </div>
      <div className="mt-4 grid gap-2 sm:grid-cols-[220px_1fr]">
        <Input placeholder="Nome gruppo" value={name} onChange={(e) => setName(e.target.value)} />
        <Textarea placeholder="utente1&#10;utente2" value={members} onChange={(e) => setMembers(e.target.value)} />
      </div>
      <Button className="mt-2" disabled={!name.trim()} onClick={() => void run('s', async () => { await api.put(`/api/v1/automation/groups/${encodeURIComponent(name.trim())}`, { members: members.split(/\s+/).filter(Boolean) }); await qc.invalidateQueries({ queryKey: ['automation', 'groups'] }); }, 'Gruppo salvato')}>
        Salva gruppo
      </Button>
    </Card>
  );
}

function Points() {
  const qc = useQueryClient();
  const p = useQuery({ queryKey: ['automation', 'points'], queryFn: () => api.get<{ user: string; displayName: string; points: number }[]>('/api/v1/automation/points?limit=50') });
  const { run } = useRun();
  const [u, setU] = useState('');
  const [d, setD] = useState(100);
  return (
    <Card title="Punti interni e classifica" description="Punti di StreamForge (diversi dai punti canale di Twitch): costi dei comandi, premi, classifiche negli overlay.">
      {p.data?.length ? (
        <ol className="divide-y divide-line/60 text-sm">
          {p.data.map((x, i) => (
            <li key={x.user} className="flex gap-3 py-1.5">
              <span className="w-8 text-faint">{i + 1}.</span>
              <span className="flex-1">{x.displayName}</span>
              <span className="text-xs text-faint">{x.user}</span>
              <span className="w-20 text-right font-semibold tabular-nums">{x.points}</span>
            </li>
          ))}
        </ol>
      ) : (
        <Empty title="Nessun punto assegnato" />
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <Input placeholder="login (es. twitch:nome)" value={u} onChange={(e) => setU(e.target.value)} className="max-w-xs" />
        <Input type="number" value={d} onChange={(e) => setD(Number(e.target.value))} className="w-28" />
        <Button disabled={!u.trim()} onClick={() => void run('p', async () => { await api.post('/api/v1/automation/points', { user: u.trim(), delta: d }); await qc.invalidateQueries({ queryKey: ['automation', 'points'] }); }, 'Punti aggiornati')}>
          Assegna
        </Button>
        <Button variant="danger" onClick={() => void run('r', async () => { if (!window.confirm('Azzerare i punti di tutti?')) return; await api.post('/api/v1/automation/points/reset'); await qc.invalidateQueries({ queryKey: ['automation', 'points'] }); }, 'Punti azzerati')}>
          Azzera tutti
        </Button>
      </div>
    </Card>
  );
}

export function VariablesPage() {
  const [tab, setTab] = useState<'globals' | 'counters' | 'quotes' | 'groups' | 'points'>('globals');
  return (
    <>
      <PageHeader title="Variabili e dati" description="Variabili globali e per utente, contatori, citazioni, gruppi e punti usati dalle automazioni e dagli overlay." />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'globals', label: 'Variabili' }, { id: 'counters', label: 'Contatori' }, { id: 'quotes', label: 'Citazioni' }, { id: 'groups', label: 'Gruppi' }, { id: 'points', label: 'Punti e classifica' }]} />
      {tab === 'globals' && <Globals />}
      {tab === 'counters' && <Counters />}
      {tab === 'quotes' && <Quotes />}
      {tab === 'groups' && <Groups />}
      {tab === 'points' && <Points />}
    </>
  );
}
