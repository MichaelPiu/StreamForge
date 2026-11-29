import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Plug } from 'lucide-react';
import type { IntegrationDto } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Field, Input, Notice, PageHeader } from '../components/ui.tsx';
import { Toggle, useRun } from '../components/forms.tsx';

const tone = (s: string | null | undefined) => (s === 'connected' ? 'ok' : s === 'error' || s === 'needs_auth' ? 'bad' : s === 'degraded' || s === 'connecting' ? 'warn' : 'neutral');

function Twitch() {
  const qc = useQueryClient();
  const t = useQuery({ queryKey: ['integrations', 'twitch'], queryFn: () => api.get<{ clientId: string; account: string | null; scopes: string[]; requiredScopes: string[]; status: string | null }>('/api/v1/integrations/twitch'), refetchInterval: 5000 });
  const { run } = useRun();
  const [clientId, setClientId] = useState('');
  const [device, setDevice] = useState<{ userCode: string; verificationUri: string } | null>(null);
  useEffect(() => {
    if (!device) return;
    const timer = setInterval(() => {
      void api.post<{ status: string; account?: string }>('/api/v1/integrations/twitch/device/poll').then((r) => {
        if (r.status !== 'pending') {
          setDevice(null);
          void qc.invalidateQueries({ queryKey: ['integrations'] });
        }
      }, () => setDevice(null));
    }, 5000);
    return () => clearInterval(timer);
  }, [device, qc]);
  const d = t.data;
  return (
    <Card title="Twitch" description="EventSub via WebSocket (follow, sub, regali, bits, raid, punti canale, chat, live, ban, hype train…) e azioni Helix (chat, annunci, shoutout, moderazione, titolo, marker, clip, ricompense)." action={<Badge tone={tone(d?.status)}>{d?.status ?? '—'}</Badge>}>
      <div className="space-y-3 text-sm">
        {d?.account ? (
          <Notice tone="ok" title={`Collegato come ${d.account}`} action={<Button variant="danger" onClick={() => void run('x', async () => { await api.post('/api/v1/integrations/twitch/disconnect'); await qc.invalidateQueries({ queryKey: ['integrations'] }); }, 'Twitch scollegato')}>Scollega</Button>}>
            {d.scopes.length} permessi concessi.
          </Notice>
        ) : (
          <>
            <ol className="list-decimal space-y-1 pl-5 text-[13px] text-muted">
              <li>
                Su <a className="text-violet-soft underline" href="https://dev.twitch.tv/console/apps" target="_blank" rel="noreferrer">dev.twitch.tv/console/apps</a> registra un’applicazione, <b>tipo client “Public”</b>, OAuth Redirect URL <code>http://localhost</code> (non viene usato).
              </li>
              <li>Copia il Client ID qui sotto e salva.</li>
              <li>Premi “Collega” e inserisci il codice su twitch.tv/activate (da qualsiasi dispositivo).</li>
            </ol>
            <Field label="Client ID">
              <div className="flex gap-2">
                <Input value={clientId || d?.clientId || ''} onChange={(e) => setClientId(e.target.value.trim())} placeholder="es. abcd1234…" className="font-mono" />
                <Button disabled={!clientId} onClick={() => void run('c', async () => { await api.put('/api/v1/integrations/twitch', { clientId }); await qc.invalidateQueries({ queryKey: ['integrations'] }); }, 'Client ID salvato')}>Salva</Button>
              </div>
            </Field>
            {d?.clientId && !device && (
              <Button variant="primary" onClick={() => void run('d', async () => setDevice(await api.post('/api/v1/integrations/twitch/device')))}>
                Collega Twitch
              </Button>
            )}
            {device && (
              <Notice tone="info" title={<span>Codice: <code className="text-lg font-bold tracking-widest">{device.userCode}</code></span>} action={<a href={device.verificationUri} target="_blank" rel="noreferrer"><Button>Apri twitch.tv/activate <ExternalLink className="size-3.5" /></Button></a>}>
                Inseriscilo su Twitch e approva i permessi. Questa pagina si aggiorna da sola.
              </Notice>
            )}
          </>
        )}
        <details className="text-xs text-faint">
          <summary className="cursor-pointer">Permessi richiesti ({d?.requiredScopes.length ?? 0})</summary>
          <p className="mt-1 font-mono">{d?.requiredScopes.join(' ')}</p>
        </details>
      </div>
    </Card>
  );
}

function Obs() {
  const qc = useQueryClient();
  const o = useQuery({ queryKey: ['integrations', 'obs'], queryFn: () => api.get<{ host: string; port: number; enabled: boolean; hasPassword: boolean; status: string | null; version: string | null }>('/api/v1/integrations/obs'), refetchInterval: 5000 });
  const { run } = useRun();
  const [f, setF] = useState<{ host: string; port: number; enabled: boolean; password: string } | null>(null);
  const v = f ?? (o.data ? { host: o.data.host, port: o.data.port, enabled: o.data.enabled, password: '' } : null);
  if (!v) return null;
  return (
    <Card title="OBS Studio" description="obs-websocket 5 (incluso in OBS 28+). In OBS: Strumenti → Impostazioni server WebSocket → abilita, porta 4455, password. Il server Umbrel si collega al PC con OBS nella stessa rete." action={<Badge tone={tone(o.data?.status)}>{o.data?.status ?? '—'}</Badge>}>
      <div className="grid gap-3 sm:grid-cols-[1fr_110px]">
        <Field label="Indirizzo del PC con OBS (IP o nome)">
          <Input value={v.host} onChange={(e) => setF({ ...v, host: e.target.value.trim() })} placeholder="192.168.1.20" />
        </Field>
        <Field label="Porta">
          <Input type="number" value={v.port} onChange={(e) => setF({ ...v, port: Number(e.target.value) })} />
        </Field>
        <Field label={`Password${o.data?.hasPassword ? ' (salvata, cifrata)' : ''}`} hint="Lascia vuoto per mantenere quella salvata">
          <Input type="password" autoComplete="off" value={v.password} onChange={(e) => setF({ ...v, password: e.target.value })} />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Toggle checked={v.enabled} onChange={(x) => setF({ ...v, enabled: x })} label="Attiva" />
        <Button variant="primary" onClick={() => void run('s', async () => { await api.put('/api/v1/integrations/obs', { host: v.host, port: v.port, enabled: v.enabled, ...(v.password ? { password: v.password } : {}) }); setF(null); await qc.invalidateQueries({ queryKey: ['integrations'] }); }, 'Salvato')}>Salva e collega</Button>
        <Button onClick={() => void run('t', async () => { const r = await api.post<{ ok: boolean; detail: string }>('/api/v1/integrations/obs/test'); if (!r.ok) throw new Error(r.detail); return r; }, 'OBS risponde')}>Prova</Button>
      </div>
    </Card>
  );
}

const NOT_YET: [string, string][] = [
  ['YouTube', 'Live chat, Super Chat, membership: richiede un progetto Google Cloud e quota API; non inclusa in questa versione (vedi matrice di parità).'],
  ['Kick', 'L’API ufficiale consegna gli eventi solo tramite webhook verso un URL pubblico HTTPS: non raggiungibile da Umbrel in LAN senza tunnel. Non inclusa.'],
  ['Streamlabs / StreamElements (donazioni)', 'Socket API con token personale: in programma.'],
  ['Streamlabs Desktop, Meld Studio', 'Applicazioni desktop: richiedono un connettore sul PC. Non incluse.'],
];

export function IntegrationsPage() {
  const q = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<IntegrationDto[]>('/api/v1/integrations'), refetchInterval: 5000 });
  return (
    <>
      <PageHeader title="Integrazioni" description="Collegamenti reali alle piattaforme, gestiti dal registro delle integrazioni. Le credenziali sono cifrate con la master key." />
      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        {q.data?.map((i) => (
          <Card key={i.id} title={<span className="flex items-center gap-2"><Plug className="size-4" />{i.name}</span>} description={i.statusDetail ?? i.account ?? undefined} action={<Badge tone={tone(i.status)}>{i.status}</Badge>} />
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Twitch />
        <Obs />
      </div>
      <Card className="mt-6" title="Non ancora disponibili" description="Dichiarate disponibili solo dopo un’implementazione e un test reali.">
        <ul className="divide-y divide-line/60 text-sm">
          {NOT_YET.map(([n, d]) => (
            <li key={n} className="py-2.5">
              <div className="font-medium">{n}</div>
              <div className="text-[13px] text-muted">{d}</div>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
