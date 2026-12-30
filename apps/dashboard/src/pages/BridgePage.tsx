import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Gamepad2, Keyboard, Laptop, Link2, Mic, Music2, Plus, RefreshCw, ShieldAlert, ShieldCheck, Trash2, Volume2, AppWindow, Play } from 'lucide-react';
import {
  BRIDGE_DEFAULT_PERMISSIONS,
  BRIDGE_PERMISSION_META,
  type BridgeAppEntry,
  type BridgeAuditEntryDto,
  type BridgeDeviceDto,
  type BridgePairingDto,
  type BridgePermission,
} from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Dot, Empty, Field, Input, Notice, PageHeader, useToast } from '../components/ui.tsx';
import { Tabs, Toggle, useRun } from '../components/forms.tsx';
import { VoiceConsent } from './VoiceConsent.tsx';

/**
 * Desktop Bridge:
 * 1. Servizio locale separato (`streamforge-bridge`, Node SEA): si collega in uscita dal PC
 *    dello streamer verso StreamForge (nessuna porta aperta sul PC), con abbinamento monouso,
 *    permessi granulari, allowlist applicazioni, revoca immediata e audit.
 * 2. Bridge nel browser (retrocompatibilità 0.3.0): Web MIDI, Web Speech, tasti in primo piano
 *    e Gamepad API direttamente dalla pagina.
 */

type Log = { at: number; text: string };
type TabId = 'devices' | 'pairing' | 'audit' | 'browser';

const SpeechRec = (window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike }).webkitSpeechRecognition;
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string; confidence: number }> & { isFinal: boolean }>; resultIndex: number }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

const PLATFORM_LABEL: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export function BridgePage() {
  const [tab, setTab] = useState<TabId>('devices');
  const qc = useQueryClient();
  const toast = useToast();
  const { run } = useRun();

  const devicesQ = useQuery({ queryKey: ['bridge', 'devices'], queryFn: () => api.get<BridgeDeviceDto[]>('/api/v1/bridge/devices') });
  const pairingsQ = useQuery({ queryKey: ['bridge', 'pairings'], queryFn: () => api.get<BridgePairingDto[]>('/api/v1/bridge/pairings') });
  const auditQ = useQuery({ queryKey: ['bridge', 'audit'], queryFn: () => api.get<BridgeAuditEntryDto[]>('/api/v1/bridge/audit'), enabled: tab === 'audit' });

  const devices = devicesQ.data ?? [];
  const pairings = pairingsQ.data ?? [];
  const connectedCount = devices.filter((d) => d.connected && !d.revokedAt).length;

  const refreshAll = () => void qc.invalidateQueries({ queryKey: ['bridge'] });

  return (
    <>
      <PageHeader
        title="Desktop Bridge"
        description="Collega in modo autenticato il PC di streaming (app da allowlist, audio, finestre, media, eventi OS) oppure usa il Bridge nel browser."
        action={
          <Button variant="ghost" onClick={refreshAll}>
            <RefreshCw className="size-4" /> Aggiorna
          </Button>
        }
      />

      <Tabs<TabId>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'devices', label: 'Dispositivi', badge: <Badge tone={connectedCount > 0 ? 'ok' : 'neutral'}>{connectedCount}/{devices.filter((d) => !d.revokedAt).length}</Badge> },
          { id: 'pairing', label: 'Abbinamento', badge: pairings.filter((p) => !p.usedAt && new Date(p.expiresAt).getTime() > Date.now()).length ? <Badge tone="violet">{pairings.filter((p) => !p.usedAt && new Date(p.expiresAt).getTime() > Date.now()).length}</Badge> : undefined },
          { id: 'audit', label: 'Audit' },
          { id: 'browser', label: 'Bridge nel browser' },
        ]}
      />

      {tab === 'devices' && <DevicesTab devices={devices} onChanged={refreshAll} toast={toast} run={run} />}
      {tab === 'pairing' && <PairingTab pairings={pairings} onChanged={refreshAll} toast={toast} run={run} />}
      {tab === 'audit' && <AuditTab entries={auditQ.data ?? []} loading={auditQ.isLoading} />}
      {tab === 'browser' && <BrowserBridgeTab />}
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab 1: Dispositivi abbinati, permessi granulari, allowlist e revoca
// ---------------------------------------------------------------------------

function DevicesTab({
  devices,
  onChanged,
  toast,
  run,
}: {
  devices: BridgeDeviceDto[];
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
  run: ReturnType<typeof useRun>['run'];
}) {
  if (!devices.length) {
    return (
      <Empty icon={<Laptop className="size-8" />} title="Nessun dispositivo Desktop Bridge abbinato">
        Genera un codice nella scheda <strong>Abbinamento</strong> e avvia l’eseguibile <code>streamforge-bridge</code> sul PC di streaming. Il Bridge si collega in uscita al server senza aprire porte sulla rete.
      </Empty>
    );
  }
  return (
    <div className="space-y-4">
      {devices.map((d) => (
        <DeviceCard key={d.id} device={d} onChanged={onChanged} toast={toast} run={run} />
      ))}
    </div>
  );
}

function DeviceCard({
  device,
  onChanged,
  toast,
  run,
}: {
  device: BridgeDeviceDto;
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
  run: ReturnType<typeof useRun>['run'];
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(device.name);
  const [perms, setPerms] = useState<BridgePermission[]>(device.permissions);
  const [allowlist, setAllowlist] = useState<BridgeAppEntry[]>(device.allowlist);
  const [newApp, setNewApp] = useState({ id: '', name: '', executable: '', args: '', processName: '' });
  const [cmdOutput, setCmdOutput] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) {
      setName(device.name);
      setPerms(device.permissions);
      setAllowlist(device.allowlist);
    }
  }, [device, editing]);

  const togglePerm = (p: BridgePermission) => {
    setPerms((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };

  const addApp = () => {
    const id = newApp.id.trim().toLowerCase();
    const appName = newApp.name.trim();
    const executable = newApp.executable.trim();
    if (!id || !appName || !executable) {
      toast('bad', 'Compila id, nome e percorso eseguibile dell’app.');
      return;
    }
    const args = newApp.args
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const entry: BridgeAppEntry = {
      id,
      name: appName,
      executable,
      ...(args.length ? { args } : {}),
      ...(newApp.processName.trim() ? { processName: newApp.processName.trim() } : {}),
    };
    setAllowlist((prev) => [...prev.filter((x) => x.id !== id), entry]);
    setNewApp({ id: '', name: '', executable: '', args: '', processName: '' });
  };

  const save = () =>
    run(`save:${device.id}`, async () => {
      await api.patch(`/api/v1/bridge/devices/${device.id}`, { name, permissions: perms, allowlist });
      setEditing(false);
      onChanged();
    }, 'Impostazioni dispositivo salvate');

  const revoke = () =>
    run(`revoke:${device.id}`, async () => {
      await api.post(`/api/v1/bridge/devices/${device.id}/revoke`, {});
      onChanged();
    }, `Dispositivo "${device.name}" revocato`);

  const remove = () =>
    run(`del:${device.id}`, async () => {
      await api.del(`/api/v1/bridge/devices/${device.id}`);
      onChanged();
    }, `Dispositivo "${device.name}" eliminato`);

  const testCmd = (op: string, params: Record<string, unknown> = {}) =>
    run(`cmd:${device.id}:${op}`, async () => {
      const r = await api.post<{ ok: boolean; data: unknown }>(`/api/v1/bridge/devices/${device.id}/command`, { op, params });
      setCmdOutput(`${op} → ${JSON.stringify(r.data)}`);
    });

  const isRevoked = !!device.revokedAt;

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          <Dot tone={isRevoked ? 'bad' : device.connected ? 'ok' : 'neutral'} />
          <span>{device.name}</span>
          {isRevoked ? <Badge tone="bad">Revocato</Badge> : device.connected ? <Badge tone="ok">Collegato</Badge> : <Badge tone="neutral">Non collegato</Badge>}
          {device.platform && <Badge tone="cyan">{PLATFORM_LABEL[device.platform] ?? device.platform}</Badge>}
          {device.localAllowlistOnly && <Badge tone="violet">Allowlist solo locale</Badge>}
        </span>
      }
      description={
        <span className="font-mono text-xs">
          id: {device.id} · token …{device.tokenHint}
          {device.hostname ? ` · host: ${device.hostname}` : ''}
          {device.version ? ` · v${device.version}` : ''}
          {device.lastSeenAt ? ` · ultimo contatto: ${new Date(device.lastSeenAt).toLocaleString()}` : ''}
        </span>
      }
      action={
        <div className="flex flex-wrap gap-2">
          {!isRevoked && (
            <>
              <Button variant="secondary" onClick={() => setEditing((v) => !v)}>
                {editing ? 'Annulla' : 'Permessi e allowlist'}
              </Button>
              <Button variant="danger" onClick={() => void revoke()}>
                <ShieldAlert className="size-4" /> Revoca
              </Button>
            </>
          )}
          {isRevoked && (
            <Button variant="ghost" onClick={() => void remove()}>
              <Trash2 className="size-4" /> Elimina
            </Button>
          )}
        </div>
      }
    >
      <div className="flex flex-wrap gap-1.5">
        {device.permissions.length ? (
          device.permissions.map((p) => (
            <Badge key={p} tone={p.startsWith('app:') ? 'warn' : 'neutral'}>
              {p}
            </Badge>
          ))
        ) : (
          <span className="text-xs text-faint">Nessun permesso concesso.</span>
        )}
      </div>

      {device.allowlist.length > 0 && !editing && (
        <div className="mt-3 text-xs text-muted">
          Allowlist ({device.allowlist.length}): {device.allowlist.map((a) => `${a.name} (${a.id})`).join(', ')}
        </div>
      )}

      {device.connected && !isRevoked && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-line pt-3">
          <span className="text-xs text-muted">Prove rapide:</span>
          <Button variant="ghost" onClick={() => void testCmd('audio.get_volume')}>
            <Volume2 className="size-3.5" /> Volume
          </Button>
          <Button variant="ghost" onClick={() => void testCmd('window.active')}>
            <AppWindow className="size-3.5" /> Finestra attiva
          </Button>
          <Button variant="ghost" onClick={() => void testCmd('media.control', { action: 'play_pause' })}>
            <Play className="size-3.5" /> Play/Pausa
          </Button>
          <Button variant="ghost" onClick={() => void testCmd('notify', { title: 'StreamForge', body: 'Test Desktop Bridge' })}>
            Notifica
          </Button>
          {cmdOutput && <code className="ml-auto max-w-full truncate rounded bg-bg/70 px-2 py-1 text-xs text-muted">{cmdOutput}</code>}
        </div>
      )}

      {editing && !isRevoked && (
        <div className="mt-4 space-y-5 border-t border-line pt-4">
          <Field label="Nome dispositivo">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </Field>

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Permessi granulari</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              {BRIDGE_PERMISSION_META.map((m) => (
                <div key={m.id} className="rounded-lg border border-line bg-bg/40 p-2.5">
                  <Toggle
                    checked={perms.includes(m.id)}
                    onChange={() => togglePerm(m.id)}
                    label={
                      <span className="flex items-center gap-1.5">
                        {m.label}
                        {m.risk === 'high' && <Badge tone="warn">elevato</Badge>}
                      </span>
                    }
                    hint={m.description}
                  />
                </div>
              ))}
            </div>
          </div>

          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Allowlist applicazioni</h3>
            <p className="mb-3 text-xs text-muted">Solo i programmi elencati qui possono essere avviati o chiusi tramite id. Shell e interpreti di comandi sono bloccati.</p>
            {allowlist.length > 0 && (
              <div className="mb-3 space-y-1.5">
                {allowlist.map((a) => (
                  <div key={a.id} className="flex items-center justify-between gap-2 rounded-lg border border-line bg-bg/50 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <span className="font-mono font-semibold text-ink">{a.id}</span> · <span>{a.name}</span>
                      <div className="truncate font-mono text-faint">{a.executable}{a.args?.length ? ` [${a.args.join(' ')}]` : ''}</div>
                    </div>
                    <Button variant="ghost" onClick={() => setAllowlist((prev) => prev.filter((x) => x.id !== a.id))}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <div className="grid gap-2 rounded-lg border border-dashed border-line p-3 sm:grid-cols-2">
              <Field label="Id app (es. obs)">
                <Input value={newApp.id} onChange={(e) => setNewApp({ ...newApp, id: e.target.value })} placeholder="obs" />
              </Field>
              <Field label="Nome leggibile">
                <Input value={newApp.name} onChange={(e) => setNewApp({ ...newApp, name: e.target.value })} placeholder="OBS Studio" />
              </Field>
              <Field label="Percorso eseguibile o bundle .app" hint="Percorso assoluto (es. /Applications/OBS.app o C:\Program Files\obs-studio\bin\64bit\obs64.exe)">
                <Input value={newApp.executable} onChange={(e) => setNewApp({ ...newApp, executable: e.target.value })} placeholder="/Applications/OBS.app" />
              </Field>
              <Field label="Nome processo (opzionale, per chiusura)">
                <Input value={newApp.processName} onChange={(e) => setNewApp({ ...newApp, processName: e.target.value })} placeholder="OBS" />
              </Field>
              <div className="sm:col-span-2 flex justify-end">
                <Button variant="secondary" onClick={addApp}>
                  <Plus className="size-4" /> Aggiungi alla allowlist
                </Button>
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setEditing(false)}>
              Annulla
            </Button>
            <Button variant="primary" onClick={() => void save()}>
              <ShieldCheck className="size-4" /> Salva policy
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Tab 2: Abbinamento autenticato (codice monouso a scadenza)
// ---------------------------------------------------------------------------

function PairingTab({
  pairings,
  onChanged,
  toast,
  run,
}: {
  pairings: BridgePairingDto[];
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
  run: ReturnType<typeof useRun>['run'];
}) {
  const [name, setName] = useState('PC Streaming');
  const [ttlSec, setTtlSec] = useState(300);
  const [perms, setPerms] = useState<BridgePermission[]>([...BRIDGE_DEFAULT_PERMISSIONS]);
  const [createdCode, setCreatedCode] = useState<string | null>(null);

  const togglePerm = (p: BridgePermission) => {
    setPerms((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };

  const create = () =>
    run('pairing:create', async () => {
      const res = await api.post<{ pairing: BridgePairingDto; code: string }>('/api/v1/bridge/pairings', { name, permissions: perms, ttlSec });
      setCreatedCode(res.code);
      onChanged();
    }, 'Codice di abbinamento creato');

  const cancel = (id: string) =>
    run(`pairing:del:${id}`, async () => {
      await api.del(`/api/v1/bridge/pairings/${id}`);
      onChanged();
    }, 'Abbinamento eliminato');

  const isHttpRemote = window.location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  const insecureFlag = isHttpRemote ? ' --allow-insecure-lan' : '';
  const pairCmd = createdCode ? `SF_BRIDGE_PAIR_CODE='${createdCode}' streamforge-bridge pair --server ${window.location.origin}${insecureFlag}` : '';

  const copyText = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => toast('ok', 'Copiato negli appunti'));
  };

  return (
    <div className="space-y-6">
      <Card
        title="Crea codice di abbinamento monouso"
        description="Il codice scade automaticamente e viene mostrato una sola volta. Il servizio Desktop Bridge sul PC lo scambia con un token revocabile."
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Nome dispositivo">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="PC Streaming" />
          </Field>
          <Field label="Scadenza (secondi, 30–900)">
            <Input type="number" min={30} max={900} value={ttlSec} onChange={(e) => setTtlSec(Number(e.target.value) || 300)} />
          </Field>
        </div>

        <div className="mt-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Permessi iniziali (modificabili in seguito)</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {BRIDGE_PERMISSION_META.map((m) => (
              <div key={m.id} className="rounded-lg border border-line bg-bg/40 p-2.5">
                <Toggle checked={perms.includes(m.id)} onChange={() => togglePerm(m.id)} label={m.label} hint={m.description} />
              </div>
            ))}
          </div>
        </div>

        <div className="mt-4 flex justify-end">
          <Button variant="primary" onClick={() => void create()}>
            <Link2 className="size-4" /> Genera codice di abbinamento
          </Button>
        </div>

        {createdCode && (
          <div className="mt-4">
            <Notice tone="warn" title="Mostrato una sola volta — copialo ora">
              <p className="mb-2 text-xs">Esegui questo comando sul PC dello streamer, poi avvia <code>streamforge-bridge run</code>:</p>
              <div className="flex items-center gap-2 rounded-lg bg-bg/80 p-2.5 font-mono text-xs text-ink">
                <code className="min-w-0 flex-1 break-all">{pairCmd}</code>
                <Button variant="secondary" onClick={() => copyText(pairCmd)}>
                  <Copy className="size-3.5" /> Copia
                </Button>
              </div>
            </Notice>
          </div>
        )}
      </Card>

      <Card title="Codici recenti">
        {!pairings.length ? (
          <p className="text-sm text-muted">Nessun abbinamento registrato.</p>
        ) : (
          <div className="space-y-2">
            {pairings.map((p) => {
              const expired = !p.usedAt && new Date(p.expiresAt).getTime() <= Date.now();
              return (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-bg/40 px-3 py-2 text-xs">
                  <div>
                    <span className="font-medium text-ink">{p.name}</span>{' '}
                    {p.usedAt ? <Badge tone="ok">Usato</Badge> : expired ? <Badge tone="neutral">Scaduto</Badge> : <Badge tone="violet">In attesa</Badge>}
                    <div className="mt-0.5 text-faint">Scade: {new Date(p.expiresAt).toLocaleString()}</div>
                  </div>
                  <Button variant="ghost" onClick={() => void cancel(p.id)}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 3: Audit del Desktop Bridge
// ---------------------------------------------------------------------------

function AuditTab({ entries, loading }: { entries: BridgeAuditEntryDto[]; loading: boolean }) {
  return (
    <Card title="Registro di audit del Desktop Bridge" description="Abbinamenti, connessioni, revoche, modifiche di policy e ogni comando eseguito o rifiutato.">
      {loading ? (
        <p className="text-sm text-muted">Caricamento…</p>
      ) : !entries.length ? (
        <p className="text-sm text-muted">Nessuna voce di audit registrata per il Desktop Bridge.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-line text-faint">
                <th className="py-2 pr-3">Data</th>
                <th className="py-2 pr-3">Azione</th>
                <th className="py-2 pr-3">Target</th>
                <th className="py-2">Dettagli</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60 font-mono">
              {entries.map((e) => (
                <tr key={e.id}>
                  <td className="whitespace-nowrap py-2 pr-3 text-muted">{new Date(e.at).toLocaleString()}</td>
                  <td className="whitespace-nowrap py-2 pr-3">
                    <Badge tone={e.action.includes('denied') || e.action.includes('failed') || e.action.includes('revoked') ? 'bad' : 'neutral'}>{e.action}</Badge>
                  </td>
                  <td className="py-2 pr-3 text-muted">{e.target ?? '—'}</td>
                  <td className="py-2 text-faint">{e.details ? JSON.stringify(e.details) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Tab 4: Bridge nel browser (dalla 0.3.0; dalla 0.4.0 la voce chiede il consenso a ogni accensione, D-4)
// ---------------------------------------------------------------------------

function BrowserBridgeTab() {
  const [midi, setMidi] = useState(false);
  const [voice, setVoice] = useState(false);
  const [askVoice, setAskVoice] = useState(false);
  const [keys, setKeys] = useState(false);
  const [pad, setPad] = useState(false);
  const [log, setLog] = useState<Log[]>([]);
  const midiOut = useRef<{ send(d: number[]): void }[]>([]);
  const add = (text: string) => setLog((l) => [{ at: Date.now(), text }, ...l].slice(0, 30));
  const send = (type: string, data: Record<string, string | number | boolean>) => void api.post('/api/v1/bridge/event', { type, data }).catch((e: unknown) => add(`Errore: ${e instanceof Error ? e.message : String(e)}`));
  const features = [midi && 'midi', voice && 'voice', keys && 'hotkey', pad && 'gamepad'].filter(Boolean) as string[];

  useEffect(() => {
    const beat = () => void api.post('/api/v1/bridge/heartbeat', { features }).catch(() => undefined);
    beat();
    const t = setInterval(beat, 20_000);
    return () => clearInterval(t);
  }, [features.join()]);

  // Comandi in uscita dal server (notifiche, MIDI out, sintesi vocale).
  useEffect(() => {
    const on = (ev: Event) => {
      const c = (ev as CustomEvent<{ op: string; params: Record<string, string | number> }>).detail;
      if (c.op === 'notify') {
        if ('Notification' in window && Notification.permission === 'granted') new Notification(String(c.params.title ?? 'StreamForge'), { body: String(c.params.body ?? '') });
        add(`Notifica: ${c.params.title}`);
      } else if (c.op === 'speak' && 'speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(String(c.params.text ?? ''));
        u.lang = String(c.params.lang ?? 'it-IT');
        speechSynthesis.speak(u);
        add(`Voce: ${c.params.text}`);
      } else if (c.op === 'midi_out') {
        const d = [Number(c.params.command), Number(c.params.data1 ?? 0), Number(c.params.data2 ?? 0)];
        midiOut.current.forEach((o) => o.send(d));
        add(`MIDI out: ${d.join(' ')}`);
      }
    };
    window.addEventListener('sf:bridge', on);
    return () => window.removeEventListener('sf:bridge', on);
  }, []);

  useEffect(() => {
    if (!midi) return;
    const nav = navigator as Navigator & { requestMIDIAccess?: () => Promise<{ inputs: Map<string, { name: string | null; onmidimessage: ((e: { data: Uint8Array | null }) => void) | null }>; outputs: Map<string, { send(d: number[]): void }> }> };
    if (!nav.requestMIDIAccess) {
      add('Web MIDI non disponibile in questo browser (usa Chrome o Edge)');
      setMidi(false);
      return;
    }
    let inputs: { onmidimessage: unknown }[] = [];
    nav.requestMIDIAccess().then(
      (a) => {
        inputs = [...a.inputs.values()];
        midiOut.current = [...a.outputs.values()];
        for (const i of a.inputs.values()) {
          i.onmidimessage = (e) => {
            const [command = 0, data1 = 0, data2 = 0] = e.data ? [...e.data] : [];
            if ((command & 0xf0) === 0x80 || ((command & 0xf0) === 0x90 && data2 === 0)) return;
            send('midi', { command: command & 0xf0, channel: (command & 0x0f) + 1, data1, data2, device: i.name ?? '' });
            add(`MIDI ${i.name}: ${command} ${data1} ${data2}`);
          };
        }
        add(`MIDI: ${a.inputs.size} ingressi, ${a.outputs.size} uscite`);
      },
      () => {
        add('Accesso MIDI negato');
        setMidi(false);
      },
    );
    return () => inputs.forEach((i) => (i.onmidimessage = null));
  }, [midi]);

  useEffect(() => {
    if (!voice) return;
    if (!SpeechRec) {
      add('Riconoscimento vocale non disponibile in questo browser');
      setVoice(false);
      return;
    }
    const r = new SpeechRec();
    r.lang = 'it-IT';
    r.continuous = true;
    r.interimResults = false;
    let on = true;
    r.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]!;
        if (!res.isFinal) continue;
        const phrase = res[0]!.transcript.trim();
        send('voice', { phrase, confidence: Math.round(res[0]!.confidence * 100) });
        add(`Voce: “${phrase}”`);
      }
    };
    r.onend = () => on && r.start();
    r.start();
    return () => {
      on = false;
      r.stop();
    };
  }, [voice]);

  useEffect(() => {
    if (!keys) return;
    const onKey = (e: KeyboardEvent) => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
      const combo = [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'meta', e.key.length === 1 ? e.key.toLowerCase() : e.key].filter(Boolean).join('+');
      send('hotkey', { key: combo });
      add(`Tasto: ${combo}`);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys]);

  useEffect(() => {
    if (!pad) return;
    let raf = 0;
    const prev = new Map<string, boolean>();
    const loop = () => {
      for (const g of navigator.getGamepads()) {
        if (!g) continue;
        g.buttons.forEach((b, i) => {
          const k = `${g.index}:${i}`;
          if (b.pressed && !prev.get(k)) {
            send('gamepad', { button: i, pad: g.index, id: g.id.slice(0, 60) });
            add(`Controller ${g.index}: pulsante ${i}`);
          }
          prev.set(k, b.pressed);
        });
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [pad]);

  return (
    <>
      <Notice tone="info" title="Funziona solo mentre la pagina resta aperta">
        I tasti vengono letti solo con questa scheda in primo piano (il browser non permette scorciatoie globali). Il riconoscimento vocale invia l’audio ai server del produttore del browser (Google per Chrome, Microsoft per Edge). Per controllare app, volume, finestre e media usa il servizio Desktop Bridge locale.
      </Notice>
      {askVoice && <VoiceConsent onAccept={() => setVoice(true)} onClose={() => setAskVoice(false)} />}
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card title={<span className="flex items-center gap-2"><Music2 className="size-4" /> MIDI</span>} description="Web MIDI (Chrome/Edge)">
          <Toggle checked={midi} onChange={setMidi} label="Attivo" />
        </Card>
        <Card title={<span className="flex items-center gap-2"><Mic className="size-4" /> Voce</span>} description="Web Speech, italiano">
          <Toggle checked={voice} onChange={(on) => (on ? setAskVoice(true) : setVoice(false))} label="Attivo" />
        </Card>
        <Card title={<span className="flex items-center gap-2"><Keyboard className="size-4" /> Tasti</span>} description="Con la pagina in primo piano">
          <Toggle checked={keys} onChange={setKeys} label="Attivo" />
        </Card>
        <Card title={<span className="flex items-center gap-2"><Gamepad2 className="size-4" /> Controller</span>} description="Gamepad API">
          <Toggle checked={pad} onChange={setPad} label="Attivo" />
        </Card>
      </div>
      <Card
        className="mt-6"
        title="Attività"
        action={
          <div className="flex gap-2">
            {features.map((f) => (
              <Badge key={f} tone="ok">
                {f}
              </Badge>
            ))}
            {'Notification' in window && Notification.permission !== 'granted' && (
              <Button variant="ghost" onClick={() => void Notification.requestPermission()}>
                Consenti notifiche
              </Button>
            )}
          </div>
        }
      >
        <div className="max-h-72 space-y-1 overflow-y-auto font-mono text-[12px] text-muted">
          {log.map((l, i) => (
            <div key={i}>
              {new Date(l.at).toLocaleTimeString()} · {l.text}
            </div>
          ))}
          {!log.length && <p>Nessuna attività.</p>}
        </div>
      </Card>
    </>
  );
}
