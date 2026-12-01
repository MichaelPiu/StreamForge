import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Link2, OctagonX, Play, Plus, Square, Trash2, Upload, VolumeX } from 'lucide-react';
import type { AuthStatus, SoundboardPlayDto, SoundboardSettings, SoundboardSoundDto, SoundboardTokenDto } from '@streamforge/shared';
import { api, downloadFile, saveBlob, uploadFile } from '../lib/api.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select } from '../components/ui.tsx';
import { Tabs, Toggle, useRun } from '../components/forms.tsx';

type Tab = 'board' | 'library' | 'settings' | 'remote';
interface Overview {
  settings: SoundboardSettings;
  sounds: SoundboardSoundDto[];
  muted: { user: string; actor: string | null; updatedAt: number }[];
  queued: SoundboardPlayDto[];
  playing: SoundboardPlayDto[];
  killed: boolean;
}

function useCan() {
  const qc = useQueryClient();
  const caps = new Set(qc.getQueryData<AuthStatus>(['auth'])?.capabilities ?? []);
  return { control: caps.has('soundboard:control'), write: caps.has('soundboard:write'), remote: caps.has('soundboard:remote') };
}

export function SoundboardPage() {
  const [tab, setTab] = useState<Tab>('board');
  const ov = useQuery({ queryKey: ['soundboard'], queryFn: () => api.get<Overview>('/api/v1/soundboard'), refetchInterval: 4000 });
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const control = (op: 'kill' | 'resume' | 'stop_all', ok: string) => void run(op, async () => { await api.post(`/api/v1/soundboard/control/${op}`); await qc.invalidateQueries({ queryKey: ['soundboard'] }); }, ok);
  return (
    <>
      <PageHeader
        title="Soundboard"
        description="Suoni da chat (!sound), pulsanti, punti canale e soundboard web. Suonano nella Browser Source «Interactive GIF & Sound» degli effetti."
        action={can.control && ov.data && (
          <div className="flex gap-2">
            <Button onClick={() => control('stop_all', 'Fermato')}><Square className="h-4 w-4" /> Ferma tutto</Button>
            {ov.data.killed ? <Button variant="primary" loading={busy === 'resume'} onClick={() => control('resume', 'Soundboard riattivata')}>Riattiva</Button> : <Button variant="danger" loading={busy === 'kill'} onClick={() => control('kill', 'Kill switch attivo')}><OctagonX className="h-4 w-4" /> Kill switch</Button>}
          </div>
        )}
      />
      {ov.data?.killed && <Notice tone="bad" title="Kill switch attivo">Nessun suono viene riprodotto. I suoni in coda sono stati scartati e i loro costi rimborsati.</Notice>}
      <div className="my-4">
        <Tabs<Tab> value={tab} onChange={setTab} tabs={[{ id: 'board', label: 'Pulsanti' }, { id: 'library', label: 'Libreria e regole' }, { id: 'settings', label: 'Coda e limiti' }, { id: 'remote', label: 'Soundboard web' }]} />
      </div>
      {ov.data && tab === 'board' && <Board data={ov.data} />}
      {ov.data && tab === 'library' && <Library data={ov.data} />}
      {ov.data && tab === 'settings' && <Settings data={ov.data} />}
      {ov.data && tab === 'remote' && <Remote data={ov.data} />}
    </>
  );
}

function Board({ data }: { data: Overview }) {
  const can = useCan();
  const { run } = useRun();
  const qc = useQueryClient();
  const history = useQuery({ queryKey: ['soundboard', 'plays'], queryFn: () => api.get<SoundboardPlayDto[]>('/api/v1/soundboard/plays?limit=30'), refetchInterval: 4000 });
  const packs = [...new Set(data.sounds.map((s) => s.pack))];
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
      <div className="space-y-4">
        {packs.map((p) => (
          <Card key={p} title={p}>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-6">
              {data.sounds.filter((s) => s.pack === p).map((s) => (
                <Button key={s.soundId} disabled={!can.control || !s.enabled || data.killed} title={`!sound ${s.command}`} onClick={() => void run('play', async () => { await api.post(`/api/v1/soundboard/sounds/${s.soundId}/play`); await qc.invalidateQueries({ queryKey: ['soundboard'] }); })}>
                  <Play className="h-3.5 w-3.5" /> {s.name}
                </Button>
              ))}
            </div>
          </Card>
        ))}
      </div>
      <div className="space-y-4">
        <Card title="Coda">
          {!data.playing.length && !data.queued.length ? <div className="text-sm text-faint">Nessun suono in coda.</div> : (
            <div className="space-y-1 text-sm">
              {data.playing.map((p) => <div key={p.id}>▶ {p.soundName} <span className="text-faint">{p.user?.split(':').pop() ?? 'dashboard'}</span></div>)}
              {data.queued.map((p) => <div key={p.id} className="text-muted">⏳ {p.soundName} <span className="text-faint">{p.user?.split(':').pop() ?? 'dashboard'}</span></div>)}
            </div>
          )}
        </Card>
        <Card title="Ultimi suoni">
          <div className="space-y-1 text-xs">
            {history.data?.map((p) => (
              <div key={p.id} className="flex justify-between">
                <span>{p.soundName} · {p.user?.split(':').pop() ?? 'dashboard'}</span>
                <Badge tone={p.status === 'done' ? 'ok' : p.status === 'playing' || p.status === 'queued' ? 'cyan' : 'warn'}>{p.reason ?? p.status}</Badge>
              </div>
            ))}
          </div>
        </Card>
        <Card title="Utenti silenziati">
          {!data.muted.length ? <div className="text-sm text-faint">Nessuno.</div> : data.muted.map((m) => (
            <div key={m.user} className="flex items-center justify-between text-sm">
              <span><VolumeX className="mr-1 inline h-3.5 w-3.5" />{m.user}</span>
              {can.control && <Button className="!px-2" onClick={() => void run('unmute', async () => { await api.put(`/api/v1/soundboard/users/${encodeURIComponent(m.user)}`, { muted: false }); await qc.invalidateQueries({ queryKey: ['soundboard'] }); })}>Riattiva</Button>}
            </div>
          ))}
          {can.control && <MuteBox />}
        </Card>
      </div>
    </div>
  );
}

function MuteBox() {
  const [user, setUser] = useState('');
  const { run } = useRun();
  const qc = useQueryClient();
  return (
    <div className="mt-2 flex gap-2">
      <Input placeholder="login (twitch)" value={user} onChange={(e) => setUser(e.target.value.trim().toLowerCase())} />
      <Button disabled={!user} onClick={() => void run('mute', async () => { await api.put(`/api/v1/soundboard/users/${encodeURIComponent(user.includes(':') ? user : `twitch:${user.replace(/^@/, '')}`)}`, { muted: true }); setUser(''); await qc.invalidateQueries({ queryKey: ['soundboard'] }); }, 'Utente silenziato')}>Silenzia</Button>
    </div>
  );
}

function Library({ data }: { data: Overview }) {
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const [edit, setEdit] = useState<SoundboardSoundDto | null>(null);
  const [pack, setPack] = useState('Personali');
  const refresh = () => qc.invalidateQueries({ queryKey: ['soundboard'] });
  const packs = [...new Set(data.sounds.map((s) => s.pack))];
  return (
    <div className="space-y-4">
      {can.write && (
        <Card title="Aggiungi suoni" description={`WAV, MP3, OGG o M4A; massimo ${data.settings.maxFileKb} KB e ${data.settings.maxDurationSec} s. Il tipo e la durata si verificano sul contenuto, non sull’estensione.`}>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Pacchetto"><Input value={pack} onChange={(e) => setPack(e.target.value)} className="w-40" /></Field>
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2 text-sm text-muted hover:text-ink">
              <Upload className="h-4 w-4" /> Carica un file
              <input type="file" hidden accept="audio/mpeg,audio/ogg,audio/wav,audio/mp4,.m4a,.opus" onChange={(x) => { const f = x.target.files?.[0]; x.target.value = ''; if (f) void run('up', async () => { await uploadFile(`/api/v1/soundboard/upload?name=${encodeURIComponent(f.name.replace(/\.[^.]+$/, '').slice(0, 60))}&pack=${encodeURIComponent(pack)}`, f); await refresh(); }, 'Suono aggiunto'); }} />
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2 text-sm text-muted hover:text-ink">
              <Plus className="h-4 w-4" /> Importa un pacchetto (.zip)
              <input type="file" hidden accept=".zip,application/zip" onChange={(x) => { const f = x.target.files?.[0]; x.target.value = ''; if (f) void run('imp', async () => { const r = await uploadFile<{ pack: string; sounds: unknown[] }>('/api/v1/soundboard/import', f); await refresh(); return r; }, 'Pacchetto importato'); }} />
            </label>
            <Button loading={busy === 'cmd'} onClick={() => void run('cmd', () => api.post('/api/v1/soundboard/commands/install'), 'Comandi !sound e !soundpack installati (disattivati)')}>Installa !sound e !soundpack</Button>
          </div>
        </Card>
      )}
      {packs.map((p) => (
        <Card key={p} title={p} action={<Button onClick={() => void run('exp', async () => { const r = await downloadFile(`/api/v1/soundboard/packs/${encodeURIComponent(p)}/export`); saveBlob(r.blob, r.fileName || `${p}.soundpack.zip`); })}><Download className="h-4 w-4" /> Esporta</Button>}>
          <table className="w-full text-sm [&_td]:px-1.5 [&_th]:px-1.5 [&_th]:font-medium">
            <thead className="text-left text-muted"><tr><th>Suono</th><th>!sound</th><th className="text-right">Costo</th><th className="text-right">Cooldown</th><th>Ruoli</th><th>Web</th><th /></tr></thead>
            <tbody>
              {data.sounds.filter((s) => s.pack === p).map((s) => (
                <tr key={s.soundId} className="border-t border-line">
                  <td className="py-1">{s.enabled ? '' : '⏸ '}{s.name} <span className="text-xs text-faint">{(s.durationMs / 1000).toFixed(1)} s</span></td>
                  <td className="font-mono text-xs">{s.command}</td>
                  <td className="text-right tabular-nums">{s.cost || '—'}</td>
                  <td className="text-right tabular-nums">{s.cooldownSec ? `${s.cooldownSec} s` : '—'}</td>
                  <td className="text-xs">{s.roles.join(', ') || 'tutti'}</td>
                  <td>{s.remote ? <Badge tone="cyan">sì</Badge> : ''}</td>
                  <td className="text-right">
                    {can.write && <Button className="!px-2" onClick={() => setEdit(s)}>Regole</Button>}
                    {can.write && !s.src.startsWith('synth:') && <Button className="!px-2" onClick={() => void run('del', async () => { await api.del(`/api/v1/soundboard/sounds/${s.soundId}`); await refresh(); })}><Trash2 className="h-3.5 w-3.5" /></Button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ))}
      {edit && <RuleModal sound={edit} onClose={() => setEdit(null)} />}
    </div>
  );
}

function RuleModal({ sound, onClose }: { sound: SoundboardSoundDto; onClose: () => void }) {
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const [v, setV] = useState(sound);
  const [reward, setReward] = useState('');
  const set = (p: Partial<SoundboardSoundDto>) => setV((x) => ({ ...x, ...p }));
  return (
    <Modal title={`Regole: ${sound.name}`} onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Nome per !sound"><Input value={v.command} maxLength={30} onChange={(e) => set({ command: e.target.value.toLowerCase().replace(/[^a-z0-9]/g, '') })} /></Field>
        <Field label="Volume"><Input type="number" min={0} max={100} value={v.volume} onChange={(e) => set({ volume: Number(e.target.value) })} /></Field>
        <Field label="Costo in punti virtuali"><Input type="number" min={0} value={v.cost} onChange={(e) => set({ cost: Number(e.target.value) })} /></Field>
        <Field label="Priorità (0–100)"><Input type="number" min={0} max={100} value={v.priority} onChange={(e) => set({ priority: Number(e.target.value) })} /></Field>
        <Field label="Cooldown del suono (s)"><Input type="number" min={0} value={v.cooldownSec} onChange={(e) => set({ cooldownSec: Number(e.target.value) })} /></Field>
        <Field label="Cooldown per utente (s)"><Input type="number" min={0} value={v.userCooldownSec} onChange={(e) => set({ userCooldownSec: Number(e.target.value) })} /></Field>
        <Field label="Riservato a"><Select value={v.roles[0] ?? ''} onChange={(e) => set({ roles: e.target.value ? [e.target.value] : [] })}><option value="">tutti</option><option value="subscriber">abbonati</option><option value="vip">VIP</option><option value="moderator">moderatori</option></Select></Field>
        <div className="space-y-2 pt-5">
          <Toggle checked={v.enabled} onChange={(x) => set({ enabled: x })} label="Attivo" />
          <Toggle checked={v.remote} onChange={(x) => set({ remote: x })} label="Nella soundboard web" />
        </div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>Annulla</Button>
        <Button variant="primary" loading={busy === 'save'} onClick={() => void run('save', async () => { await api.put(`/api/v1/soundboard/sounds/${sound.soundId}`, { command: v.command, volume: v.volume, cost: v.cost, priority: v.priority, cooldownSec: v.cooldownSec, userCooldownSec: v.userCooldownSec, roles: v.roles, enabled: v.enabled, remote: v.remote }); await qc.invalidateQueries({ queryKey: ['soundboard'] }); onClose(); }, 'Regole salvate')}>Salva</Button>
      </div>
      <div className="mt-4 border-t border-line pt-3">
        <Field label="Collega a una ricompensa dei punti canale Twitch (titolo esatto)" hint="Il costo lo paga la ricompensa: nessun addebito di punti virtuali. Non verificato con Twitch reale.">
          <div className="flex gap-2"><Input value={reward} onChange={(e) => setReward(e.target.value)} /><Button disabled={!reward.trim()} onClick={() => void run('rw', async () => { await api.post('/api/v1/soundboard/rewards', { soundId: sound.soundId, rewardTitle: reward.trim() }); setReward(''); }, 'Azione creata in Automazioni')}><Link2 className="h-4 w-4" /> Collega</Button></div>
        </Field>
      </div>
    </Modal>
  );
}

function Settings({ data }: { data: Overview }) {
  const can = useCan();
  const { run } = useRun();
  const qc = useQueryClient();
  const s = data.settings;
  const save = (patch: Partial<SoundboardSettings>) => void run('s', async () => { await api.put('/api/v1/soundboard/settings', patch); await qc.invalidateQueries({ queryKey: ['soundboard'] }); }, 'Salvato');
  const num = (label: string, key: keyof SoundboardSettings, max: number, hint?: string) => (
    <Field label={label} hint={hint}><Input type="number" min={0} max={max} defaultValue={s[key] as number} disabled={!can.write} onBlur={(e) => Number(e.target.value) !== s[key] && save({ [key]: Number(e.target.value) } as Partial<SoundboardSettings>)} /></Field>
  );
  return (
    <Card title="Coda, sovrapposizioni e limiti" description="La soundboard è una coda del Queue Manager comune (Diagnostica → code).">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Field label="Sovrapposizione">
          <Select value={s.overlap} disabled={!can.write} onChange={(e) => save({ overlap: e.target.value as SoundboardSettings['overlap'] })}>
            <option value="queue">In coda (uno alla volta)</option>
            <option value="overlap">Sovrapposti (fino a N)</option>
            <option value="interrupt">Il nuovo interrompe</option>
          </Select>
        </Field>
        {num('Suoni contemporanei (N)', 'maxConcurrent', 8)}
        {num('Coda massima', 'maxQueue', 100)}
        {num('Volume soundboard', 'volume', 100)}
        {num('Cooldown globale (s)', 'globalCooldownSec', 3600)}
        {num('Cooldown per utente (s)', 'userCooldownSec', 86400)}
        {num('Suoni al minuto', 'maxPerMinute', 600, '0 = senza limite')}
        {num('Durata massima (s)', 'maxDurationSec', 60)}
        {num('File massimo (KB)', 'maxFileKb', 10240)}
      </div>
    </Card>
  );
}

function Remote({ data }: { data: Overview }) {
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const r = data.settings.remote;
  const tokens = useQuery({ queryKey: ['soundboard', 'tokens'], queryFn: () => api.get<SoundboardTokenDto[]>('/api/v1/soundboard/remote/tokens'), enabled: can.remote });
  const [url, setUrl] = useState(r.publicUrl);
  const [t, setT] = useState({ label: '', days: 1, user: '', maxPlays: 0 });
  const [created, setCreated] = useState<string | null>(null);
  if (!can.remote) return <Empty title="Riservato a proprietario e amministratori" />;
  const save = (patch: Partial<SoundboardSettings['remote']>) => void run('r', async () => { await api.put('/api/v1/soundboard/settings', { remote: patch }); await qc.invalidateQueries({ queryKey: ['soundboard'] }); }, 'Salvato');
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Soundboard web per gli spettatori" description="Spenta per impostazione predefinita. Serve un indirizzo pubblico che TU configuri (tunnel o proxy HTTPS): StreamForge non apre nulla verso Internet da solo.">
        <Notice tone="info" title="Cosa è esposto">Solo una pagina con i suoni abilitati «web» e due endpoint protetti da token (/api/sb/v1/). Niente dashboard, API amministrative, cookie o credenziali.</Notice>
        <div className="mt-3 space-y-3">
          <Field label="URL pubblico (https)"><div className="flex gap-2"><Input value={url} placeholder="https://sb.esempio.it" onChange={(e) => setUrl(e.target.value)} /><Button onClick={() => save({ publicUrl: url })}>Salva</Button></div></Field>
          <Toggle checked={r.enabled} onChange={(v) => save({ enabled: v })} label="Soundboard web attiva" hint={r.publicUrl ? undefined : 'Prima configura l’URL pubblico'} />
          <Field label="Suoni al minuto per link"><Input type="number" min={1} max={60} defaultValue={r.perTokenPerMinute} onBlur={(e) => Number(e.target.value) !== r.perTokenPerMinute && save({ perTokenPerMinute: Number(e.target.value) })} /></Field>
        </div>
      </Card>
      <Card title="Link personali (token)" description="Ogni link ha una scadenza (massimo 30 giorni), si può revocare e, se legato a un utente, usa i suoi punti virtuali per i suoni a pagamento.">
        {r.enabled && (
          <div className="mb-3 flex flex-wrap items-end gap-2">
            <Field label="Etichetta"><Input value={t.label} onChange={(e) => setT({ ...t, label: e.target.value })} className="w-36" /></Field>
            <Field label="Giorni"><Input type="number" min={1} max={30} value={t.days} onChange={(e) => setT({ ...t, days: Number(e.target.value) })} className="w-20" /></Field>
            <Field label="Utente (facoltativo)"><Input value={t.user} onChange={(e) => setT({ ...t, user: e.target.value })} className="w-32" /></Field>
            <Field label="Max suoni" hint="0 = senza"><Input type="number" min={0} value={t.maxPlays} onChange={(e) => setT({ ...t, maxPlays: Number(e.target.value) })} className="w-20" /></Field>
            <Button variant="primary" disabled={!t.label.trim()} loading={busy === 'tk'} onClick={() => void run('tk', async () => { const x = await api.post<{ url: string }>('/api/v1/soundboard/remote/tokens', { label: t.label.trim(), days: t.days, maxPlays: t.maxPlays, ...(t.user.trim() ? { user: t.user.trim() } : {}) }); setCreated(x.url); setT({ ...t, label: '' }); await tokens.refetch(); })}>Crea link</Button>
          </div>
        )}
        {created && <Notice tone="warn" title="Copia ora il link: non verrà più mostrato">
          <code className="break-all text-xs">{created}</code>
        </Notice>}
        <div className="space-y-1 text-sm">
          {tokens.data?.map((k) => (
            <div key={k.id} className="flex items-center justify-between border-t border-line py-1">
              <span>{k.label} <span className="text-xs text-faint">{k.userKey ?? 'anonimo'} · {k.plays}{k.maxPlays ? `/${k.maxPlays}` : ''} suoni · scade {new Date(k.expiresAt).toLocaleDateString()}</span></span>
              {k.revokedAt ? <Badge tone="neutral">revocato</Badge> : k.expiresAt < Date.now() ? <Badge tone="neutral">scaduto</Badge> : <Button className="!px-2" onClick={() => void run('rv', async () => { await api.del(`/api/v1/soundboard/remote/tokens/${k.id}`); await tokens.refetch(); }, 'Link revocato')}>Revoca</Button>}
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
