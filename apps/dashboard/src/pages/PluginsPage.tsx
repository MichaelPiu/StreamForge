import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, Trash2, Webhook } from 'lucide-react';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Field, Input, Modal, Notice, PageHeader } from '../components/ui.tsx';
import { Toggle, useRun } from '../components/forms.tsx';

const SCOPES: [string, string][] = [
  ['actions:read', 'Elencare le azioni'],
  ['actions:run', 'Eseguire azioni (Do Action)'],
  ['events:read', 'Ricevere gli eventi (WebSocket)'],
  ['events:write', 'Generare eventi personalizzati'],
  ['globals:read', 'Leggere variabili globali'],
  ['globals:write', 'Scrivere variabili globali'],
  ['creator:now_playing', 'Impostare Now Playing (modulo Creator)'],
  ['creator:goal_adjust', 'Correggere gli obiettivi (modulo Creator)'],
];

export function PluginsPage() {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ['extapi', 'keys'], queryFn: () => api.get<{ id: string; name: string; scopes: string[]; createdAt: string; lastUsed: string | null; revokedAt: string | null }[]>('/api/v1/extapi/keys') });
  const hooks = useQuery({ queryKey: ['extapi', 'hooks'], queryFn: () => api.get<{ id: string; name: string; hint: string; enabled: boolean; lastUsed: string | null }[]>('/api/v1/extapi/webhooks') });
  const { run } = useRun();
  const [name, setName] = useState('Stream Deck');
  const [scopes, setScopes] = useState<string[]>(['actions:read', 'actions:run']);
  const [secret, setSecret] = useState<{ title: string; value: string } | null>(null);
  const [hookName, setHookName] = useState('ko-fi');
  const base = `${location.protocol}//${location.host}`;
  return (
    <>
      <PageHeader title="Plugin e API" description="Programmi esterni (Stream Deck, Touch Portal, bot, script) si collegano con una chiave che ha solo i permessi concessi: nessun codice di terzi gira dentro StreamForge." />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title={<span className="flex items-center gap-2"><KeyRound className="size-4" /> Chiavi API</span>}>
          <div className="space-y-1.5">
            {keys.data?.map((k) => (
              <div key={k.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                <span className="flex-1">{k.name}</span>
                <span className="text-xs text-faint">{k.lastUsed ? `usata ${new Date(k.lastUsed).toLocaleString()}` : 'mai usata'}</span>
                {k.revokedAt ? <Badge tone="bad">revocata</Badge> : <Badge>{k.scopes.length} permessi</Badge>}
                {!k.revokedAt && <button className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/extapi/keys/${k.id}`); await qc.invalidateQueries({ queryKey: ['extapi'] }); }, 'Chiave revocata')} aria-label="Revoca">
                  <Trash2 className="size-4" />
                </button>}
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted">Dopo il ripristino di un backup tutte le chiavi risultano revocate: creane di nuove e aggiornale nei programmi esterni.</p>
          <div className="mt-4 space-y-2">
            <Field label="Nome">
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            {SCOPES.map(([s, l]) => (
              <Toggle key={s} checked={scopes.includes(s)} onChange={(v) => setScopes(v ? [...scopes, s] : scopes.filter((x) => x !== s))} label={l} hint={s} />
            ))}
            <Button variant="primary" disabled={!scopes.length || !name.trim()} onClick={() => void run('c', async () => { const r = await api.post<{ key: string }>('/api/v1/extapi/keys', { name, scopes }); setSecret({ title: 'Chiave API creata', value: r.key }); await qc.invalidateQueries({ queryKey: ['extapi'] }); })}>
              <Plus className="size-4" /> Crea chiave
            </Button>
          </div>
        </Card>
        <Card title={<span className="flex items-center gap-2"><Webhook className="size-4" /> Webhook in entrata</span>} description="Un URL segreto che altri servizi chiamano (POST JSON) per generare un evento: usalo con il trigger “Webhook in entrata”.">
          <div className="space-y-1.5">
            {hooks.data?.map((h) => (
              <div key={h.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                <span className="flex-1">{h.name}</span>
                {!h.enabled && <Badge tone="bad">revocato</Badge>}
                <code className="text-xs text-faint">…{h.hint}</code>
                <code className="text-[11px] text-faint">{h.id}</code>
                <button className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/extapi/webhooks/${h.id}`); await qc.invalidateQueries({ queryKey: ['extapi'] }); })} aria-label="Elimina">
                  <Trash2 className="size-4" />
                </button>
              </div>
            ))}
          </div>
          {hooks.data?.some((h) => !h.enabled) && (
            <div className="mt-3">
              <Notice tone="warn" title="Webhook revocati dopo un ripristino">
                Non accettano più richieste e non si possono riattivare. Per ognuno: crea un webhook nuovo, sostituisci l’URL nel servizio esterno, scegli il nuovo id nei trigger «Webhook in entrata» che lo usavano, poi elimina quello revocato.
              </Notice>
            </div>
          )}
          <div className="mt-3 flex gap-2">
            <Input value={hookName} onChange={(e) => setHookName(e.target.value)} />
            <Button onClick={() => void run('h', async () => { const r = await api.post<{ path: string }>('/api/v1/extapi/webhooks', { name: hookName }); setSecret({ title: 'URL del webhook', value: `${base}${r.path}` }); await qc.invalidateQueries({ queryKey: ['extapi'] }); })}>
              <Plus className="size-4" /> Crea
            </Button>
          </div>
        </Card>
      </div>
      <Card className="mt-6" title="Riferimento rapido">
        <pre className="overflow-x-auto rounded-lg border border-line bg-bg p-3 font-mono text-[12px] text-muted">{`# HTTP
curl -H "Authorization: Bearer sfk_…" ${base}/api/ext/v1/actions
curl -X POST -H "Authorization: Bearer sfk_…" -H "content-type: application/json" \\
     -d '{"args":{"user":"tester"}}' ${base}/api/ext/v1/actions/<id-o-nome>/run
curl -X POST -H "Authorization: Bearer sfk_…" -H "content-type: application/json" \\
     -d '{"name":"scena-pronta","data":{"x":1}}' ${base}/api/ext/v1/events

# WebSocket  ${base.replace('http', 'ws')}/ws/ext
→ {"type":"auth","key":"sfk_…"}
→ {"type":"subscribe","events":["*"]}            ← {"type":"event","event":{…}}
→ {"type":"request","id":"1","method":"doAction","params":{"action":"Saluto","args":{}}}`}</pre>
        <p className="mt-2 text-xs text-faint">Su Umbrel questi percorsi (/api/ext, /ws/ext, /hooks) sono raggiungibili senza il login di Umbrel e protetti dalle chiavi; documentazione completa in docs/STREAMERBOT_FEATURE_PARITY.md.</p>
      </Card>
      {secret && (
        <Modal title={secret.title} onClose={() => setSecret(null)}>
          <p className="text-sm text-muted">Copiala ora: non verrà più mostrata per intero.</p>
          <code className="block rounded-lg border border-line bg-bg p-3 font-mono text-[12px] break-all select-all">{secret.value}</code>
          <Button onClick={() => void navigator.clipboard.writeText(secret.value)}>Copia</Button>
        </Modal>
      )}
    </>
  );
}
