import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Minus, Plus, RotateCcw, Trash2 } from 'lucide-react';
import type { AuthStatus, CreatorProfile, CreatorSettings, GoalDef, GoalDto, GoalLogEntry, NowPlaying, SupporterDto, SupporterPeriod } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select } from '../components/ui.tsx';
import { Tabs, Textarea, Toggle, useRun } from '../components/forms.tsx';

// Creator Tools (M5): Goal Studio, top supporter, Now Playing, profilo. Nessun pagamento, nessuna pagina pubblica.

type Tab = 'goals' | 'supporters' | 'now' | 'profile' | 'settings';
interface Overview {
  goals: GoalDto[];
  nowPlaying: NowPlaying | null;
  profile: CreatorProfile;
  settings: CreatorSettings;
  supporterRows: number;
  streamStart: string | null;
}

const METRICS: [GoalDef['metric'], string][] = [
  ['follows', 'Follower'],
  ['subs', 'Abbonati (anche regalati e membership)'],
  ['donations', 'Donazioni e Super Chat (una valuta)'],
  ['bits', 'Bits'],
  ['points', 'Punti virtuali guadagnati (Community)'],
  ['custom', 'Personalizzato (solo correzioni e azioni)'],
];
const PERIODS: [GoalDef['period'], string][] = [
  ['stream', 'Live corrente (si azzera a ogni nuova live)'],
  ['since', 'Da una data'],
  ['range', 'Tra due date'],
  ['all', 'Sempre'],
];

function useCan() {
  const qc = useQueryClient();
  const caps = new Set(qc.getQueryData<AuthStatus>(['auth'])?.capabilities ?? []);
  return { operate: caps.has('creator:operate'), write: caps.has('creator:write') };
}

export function CreatorPage() {
  const [tab, setTab] = useState<Tab>('goals');
  const ov = useQuery({ queryKey: ['creator'], queryFn: () => api.get<Overview>('/api/v1/creator') });
  return (
    <>
      <PageHeader title="Creator Tools" description="Obiettivi con traguardi e ricompense (azioni M2), classifica dei supporter, Now Playing e profilo per gli overlay. I dati restano su questa installazione." />
      <div className="my-4">
        <Tabs<Tab> value={tab} onChange={setTab} tabs={[{ id: 'goals', label: 'Goal Studio' }, { id: 'supporters', label: 'Top supporter' }, { id: 'now', label: 'Now Playing' }, { id: 'profile', label: 'Profilo' }, { id: 'settings', label: 'Impostazioni' }]} />
      </div>
      {ov.data && tab === 'goals' && <Goals data={ov.data} />}
      {ov.data && tab === 'supporters' && <Supporters data={ov.data} />}
      {ov.data && tab === 'now' && <Now data={ov.data} />}
      {ov.data && tab === 'profile' && <Profile data={ov.data} />}
      {ov.data && tab === 'settings' && <Settings data={ov.data} />}
    </>
  );
}

const blankGoal = (currency: string): GoalDef => ({ id: 'new', name: '', metric: 'follows', currency, target: 100, period: 'stream', startsAt: null, endsAt: null, milestones: [], showInOverlay: true, enabled: true });
const toLocal = (iso: string | null) => (iso ? new Date(Date.parse(iso) - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '');
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : null);

function Goals({ data }: { data: Overview }) {
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const [edit, setEdit] = useState<GoalDef | null>(null);
  const [hist, setHist] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['creator'] });
  const adjust = (g: GoalDto, delta: number) => void run(`a${g.id}`, async () => { await api.post(`/api/v1/creator/goals/${g.id}/adjust`, { delta }); await refresh(); });
  return (
    <Card title="Obiettivi" description="Contati evento per evento (un evento conta una volta sola, anche dopo un riavvio). Gli eventi di prova non muovono gli obiettivi. Nei widget «Goal» scegli l’obiettivo nelle proprietà del livello." action={can.write && <Button variant="primary" onClick={() => setEdit(blankGoal(data.settings.supporters.currency))}><Plus className="size-4" /> Nuovo obiettivo</Button>}>
      {!data.goals.length && <Empty title="Nessun obiettivo">Crea un obiettivo e collegalo a un widget Goal dell’Overlay Studio. Per una ricompensa al traguardo, crea un’azione con il trigger «Obiettivo: traguardo superato».</Empty>}
      <div className="space-y-3">
        {data.goals.map((g) => {
          const pct = Math.min(100, (g.value / g.target) * 100);
          return (
            <div key={g.id} className="rounded-lg border border-line p-3">
              <div className="flex flex-wrap items-center gap-2">
                <strong>{g.name}</strong>
                <Badge>{METRICS.find((m) => m[0] === g.metric)?.[1].split(' (')[0]}{g.currency ? ` · ${g.currency}` : ''}</Badge>
                {!g.enabled && <Badge tone="warn">disattivato</Badge>}
                {g.reachedAt && <Badge tone="ok">raggiunto</Badge>}
                {!g.active && g.enabled && <Badge tone="neutral">fuori periodo</Badge>}
                <span className="ml-auto font-mono text-sm">
                  {g.value} / {g.target}
                </span>
              </div>
              <div className="relative mt-2 h-2.5 overflow-hidden rounded bg-white/10">
                <div className="h-full bg-violet" style={{ width: `${pct}%` }} />
                {g.milestones.map((m) => (
                  <span key={m} className={g.milestonesHit.includes(m) ? 'absolute inset-y-0 w-0.5 bg-white' : 'absolute inset-y-0 w-0.5 bg-white/40'} style={{ left: `${(m / g.target) * 100}%` }} title={`Traguardo ${m}`} />
                ))}
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                <span className="text-faint">Id per i trigger: <code>{g.id}</code></span>
                <span className="flex-1" />
                {can.operate && (
                  <>
                    <Button variant="ghost" onClick={() => adjust(g, -1)} aria-label="Togli 1"><Minus className="size-3.5" /></Button>
                    <Button variant="ghost" onClick={() => adjust(g, 1)} aria-label="Aggiungi 1"><Plus className="size-3.5" /></Button>
                    <Button variant="ghost" loading={busy === `r${g.id}`} onClick={() => window.confirm(`Azzerare «${g.name}»? I traguardi potranno scattare di nuovo.`) && void run(`r${g.id}`, async () => { await api.post(`/api/v1/creator/goals/${g.id}/reset`); await refresh(); }, 'Azzerato')}><RotateCcw className="size-3.5" /> Azzera</Button>
                  </>
                )}
                {can.write && g.metric !== 'custom' && <Button variant="ghost" loading={busy === `c${g.id}`} onClick={() => void run(`c${g.id}`, async () => { await api.post(`/api/v1/creator/goals/${g.id}/recount`); await refresh(); }, 'Ricalcolato dalla cronologia')}>Ricalcola</Button>}
                <Button variant="ghost" onClick={() => setHist(g.id)}>Cronologia</Button>
                {can.write && <Button variant="ghost" onClick={() => setEdit(g)}>Modifica</Button>}
                {can.write && <Button variant="ghost" className="hover:text-bad" onClick={() => window.confirm(`Eliminare «${g.name}»?`) && void run(`d${g.id}`, async () => { await api.del(`/api/v1/creator/goals/${g.id}`); await refresh(); }, 'Eliminato')} aria-label="Elimina"><Trash2 className="size-3.5" /></Button>}
              </div>
            </div>
          );
        })}
      </div>
      {edit && <GoalForm goal={edit} onClose={() => setEdit(null)} />}
      {hist && <History id={hist} onClose={() => setHist(null)} />}
    </Card>
  );
}

function GoalForm({ goal, onClose }: { goal: GoalDef; onClose: () => void }) {
  const [g, setG] = useState<GoalDef>(goal);
  const [ms, setMs] = useState(goal.milestones.join(', '));
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const save = () =>
    void run('save', async () => {
      await api.put(`/api/v1/creator/goals/${g.id}`, { ...g, milestones: ms.split(/[,\s]+/).filter(Boolean).map(Number) });
      await qc.invalidateQueries({ queryKey: ['creator'] });
      onClose();
    }, 'Obiettivo salvato');
  return (
    <Modal title={g.id === 'new' ? 'Nuovo obiettivo' : `Modifica «${goal.name}»`} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Nome">
          <Input value={g.name} onChange={(e) => setG({ ...g, name: e.target.value })} />
        </Field>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="Metrica">
            <Select value={g.metric} onChange={(e) => setG({ ...g, metric: e.target.value as GoalDef['metric'] })}>
              {METRICS.map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </Select>
          </Field>
          <Field label="Target">
            <Input type="number" min={1} value={g.target} onChange={(e) => setG({ ...g, target: Number(e.target.value) })} />
          </Field>
        </div>
        {g.metric === 'donations' && (
          <Field label="Valuta (ISO, es. EUR)" hint="Le donazioni in altre valute non si sommano a questo obiettivo: nessuna conversione.">
            <Input value={g.currency ?? ''} onChange={(e) => setG({ ...g, currency: e.target.value.toUpperCase() })} maxLength={3} />
          </Field>
        )}
        <Field label="Periodo">
          <Select value={g.period} onChange={(e) => setG({ ...g, period: e.target.value as GoalDef['period'] })}>
            {PERIODS.map(([v, l]) => (
              <option key={v} value={v}>{l}</option>
            ))}
          </Select>
        </Field>
        {(g.period === 'since' || g.period === 'range') && (
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Inizio">
              <Input type="datetime-local" value={toLocal(g.startsAt)} onChange={(e) => setG({ ...g, startsAt: fromLocal(e.target.value) })} />
            </Field>
            {g.period === 'range' && (
              <Field label="Fine">
                <Input type="datetime-local" value={toLocal(g.endsAt)} onChange={(e) => setG({ ...g, endsAt: fromLocal(e.target.value) })} />
              </Field>
            )}
          </div>
        )}
        <Field label="Traguardi (valori separati da virgola)" hint="Ogni traguardo scatta una volta per periodo (trigger «Obiettivo: traguardo superato»). Cambiare metrica o periodo ricalcola il valore dalla cronologia, senza ricompense arretrate.">
          <Input value={ms} onChange={(e) => setMs(e.target.value)} placeholder="25, 50, 75" />
        </Field>
        <div className="flex flex-wrap gap-4">
          <Toggle checked={g.showInOverlay} onChange={(showInOverlay) => setG({ ...g, showInOverlay })} label="Disponibile negli overlay" />
          <Toggle checked={g.enabled} onChange={(enabled) => setG({ ...g, enabled })} label="Attivo" />
        </div>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" loading={busy === 'save'} onClick={save}>Salva</Button>
        </div>
      </div>
    </Modal>
  );
}

function History({ id, onClose }: { id: string; onClose: () => void }) {
  const h = useQuery({ queryKey: ['creator', 'history', id], queryFn: () => api.get<GoalLogEntry[]>(`/api/v1/creator/goals/${id}/history`) });
  const label: Record<GoalLogEntry['kind'], string> = { milestone: 'Traguardo', reached: 'Raggiunto', adjust: 'Correzione', reset: 'Azzeramento', recount: 'Ricalcolo' };
  return (
    <Modal title="Cronologia dell’obiettivo" onClose={onClose}>
      <ul className="max-h-[60vh] space-y-1 overflow-y-auto text-sm">
        {(h.data ?? []).map((e) => (
          <li key={e.id} className="flex gap-2">
            <span className="w-36 text-faint">{new Date(e.at).toLocaleString()}</span>
            <span className="w-28">{label[e.kind]}</span>
            <span className="font-mono">{e.kind === 'milestone' ? e.delta : e.kind === 'adjust' ? `${e.delta! > 0 ? '+' : ''}${e.delta}` : ''} → {e.value}</span>
            <span className="ml-auto truncate text-faint">{e.by ?? 'evento'}</span>
          </li>
        ))}
        {!h.data?.length && <li className="text-faint">Nessuna voce.</li>}
      </ul>
    </Modal>
  );
}

function Supporters({ data }: { data: Overview }) {
  const [period, setPeriod] = useState<SupporterPeriod>('stream');
  const can = useCan();
  const { run } = useRun();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['creator', 'supporters', period], queryFn: () => api.get<SupporterDto[]>(`/api/v1/creator/supporters?period=${period}&limit=50`) });
  const del = (user: string, label: string) =>
    window.confirm(label) &&
    void run(`d${user}`, async () => {
      await api.del(`/api/v1/creator/supporters/${encodeURIComponent(user)}`);
      await qc.invalidateQueries({ queryKey: ['creator'] });
    }, 'Dati cancellati');
  const s = data.settings.supporters;
  return (
    <Card title="Top supporter" description={`Punteggio: ${s.weights.donationUnit} per 1 ${s.currency}, ${s.weights.bitsPer100} per 100 bits, ${s.weights.sub} per abbonamento, ${s.weights.gift} per abbonamento regalato. Altre valute: mostrate a parte, mai convertite. Conservazione: ${s.retentionDays} giorni (cancellazione automatica).`} action={can.write && data.supporterRows > 0 && <Button variant="danger" onClick={() => del('*', 'Cancellare tutti i dati dei supporter? Non si può annullare.')}><Trash2 className="size-4" /> Cancella tutto</Button>}>
      <Select value={period} onChange={(e) => setPeriod(e.target.value as SupporterPeriod)} className="mb-3 w-64" aria-label="Periodo">
        <option value="stream">Live corrente</option>
        <option value="week">7 giorni</option>
        <option value="month">30 giorni</option>
        <option value="all">Tutto (entro la conservazione)</option>
      </Select>
      {!list.data?.length && <Empty title="Nessun supporter nel periodo">Donazioni, bits, abbonamenti e regali compaiono qui (gli eventi di prova no, salvo impostazione).</Empty>}
      <table className="w-full text-sm">
        <tbody>
          {(list.data ?? []).map((x, i) => (
            <tr key={x.user} className="border-b border-line/60">
              <td className="w-8 py-1.5 text-faint">{i + 1}</td>
              <td>{x.displayName} <span className="text-xs text-faint">{x.user}</span></td>
              <td className="text-right font-mono">{x.score}</td>
              <td className="text-right text-xs text-faint">{Object.entries(x.donations).map(([c, v]) => `${v} ${c}`).join(' · ')}{x.bits ? ` · ${x.bits} bits` : ''}{x.subs ? ` · ${x.subs} sub` : ''}{x.gifts ? ` · ${x.gifts} regali` : ''}</td>
              <td className="w-10 text-right">{can.write && <button className="text-faint hover:text-bad" aria-label={`Cancella ${x.displayName}`} onClick={() => del(x.user, `Cancellare i dati di ${x.displayName}?`)}><Trash2 className="size-3.5" /></button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

function Now({ data }: { data: Overview }) {
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const [f, setF] = useState({ title: data.nowPlaying?.title ?? '', artist: data.nowPlaying?.artist ?? '', durationSec: data.nowPlaying?.durationSec ?? 0, cover: data.nowPlaying?.cover ?? '' });
  const refresh = () => qc.invalidateQueries({ queryKey: ['creator'] });
  return (
    <Card title="Now Playing" description="Mostrato dal widget «now-playing» (e dalla variabile nowPlaying). Si imposta da qui, da un’azione (sotto-azione «Imposta Now Playing», anche da webhook) o dall’API esterna con una chiave che ha il permesso creator:now_playing. Nessun servizio musicale è collegato.">
      {data.nowPlaying ? (
        <Notice tone="info" title={`${data.nowPlaying.artist ? `${data.nowPlaying.artist} — ` : ''}${data.nowPlaying.title}`}>Da {data.nowPlaying.source}, dalle {new Date(data.nowPlaying.startedAt).toLocaleTimeString()}</Notice>
      ) : (
        <p className="mb-3 text-sm text-faint">Nessun brano impostato.</p>
      )}
      {can.operate && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <Field label="Titolo"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></Field>
          <Field label="Artista"><Input value={f.artist} onChange={(e) => setF({ ...f, artist: e.target.value })} /></Field>
          <Field label="Durata (secondi, 0 = sconosciuta)"><Input type="number" min={0} value={f.durationSec} onChange={(e) => setF({ ...f, durationSec: Number(e.target.value) })} /></Field>
          <Field label="Copertina (asset:<id> dalla libreria dello Studio)" hint="Solo file caricati: nessuna immagine esterna"><Input value={f.cover} onChange={(e) => setF({ ...f, cover: e.target.value.trim() })} placeholder="asset:…" /></Field>
          <div className="flex gap-2 sm:col-span-2">
            <Button variant="primary" loading={busy === 'set'} onClick={() => void run('set', async () => { await api.put('/api/v1/creator/now-playing', f); await refresh(); }, 'Aggiornato')}>Imposta</Button>
            {data.nowPlaying && <Button loading={busy === 'clr'} onClick={() => void run('clr', async () => { await api.del('/api/v1/creator/now-playing'); await refresh(); }, 'Cancellato')}>Cancella</Button>}
          </div>
        </div>
      )}
    </Card>
  );
}

function Profile({ data }: { data: Overview }) {
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const [p, setP] = useState<CreatorProfile>(data.profile);
  const DAYS = ['Domenica', 'Lunedì', 'Martedì', 'Mercoledì', 'Giovedì', 'Venerdì', 'Sabato'];
  return (
    <Card title="Profilo del creator" description="Nome, bio, link e orari per gli overlay ({{var.creator.name}}, {{var.creator.bio}}, {{var.creator.link1}}…, widget «social-links»). Restano su questa installazione: StreamForge non li pubblica.">
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Nome visualizzato"><Input value={p.displayName} disabled={!can.write} onChange={(e) => setP({ ...p, displayName: e.target.value })} /></Field>
        <Field label="Avatar (asset:<id>)"><Input value={p.avatar} disabled={!can.write} onChange={(e) => setP({ ...p, avatar: e.target.value.trim() })} placeholder="asset:…" /></Field>
        <div className="sm:col-span-2"><Field label="Bio"><Textarea value={p.bio} disabled={!can.write} onChange={(e) => setP({ ...p, bio: e.target.value })} rows={2} maxLength={300} /></Field></div>
      </div>
      <h3 className="mt-4 mb-2 text-sm font-semibold">Link (solo https)</h3>
      {p.links.map((l, i) => (
        <div key={i} className="mb-1.5 grid grid-cols-[120px_160px_1fr_32px] gap-1.5">
          <Input value={l.platform} disabled={!can.write} placeholder="twitch" onChange={(e) => setP({ ...p, links: p.links.map((x, j) => (j === i ? { ...x, platform: e.target.value } : x)) })} />
          <Input value={l.label} disabled={!can.write} placeholder="Etichetta" onChange={(e) => setP({ ...p, links: p.links.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
          <Input value={l.url} disabled={!can.write} placeholder="https://…" onChange={(e) => setP({ ...p, links: p.links.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)) })} />
          {can.write && <Button variant="ghost" aria-label="Rimuovi link" onClick={() => setP({ ...p, links: p.links.filter((_, j) => j !== i) })}><Trash2 className="size-3.5" /></Button>}
        </div>
      ))}
      {can.write && <Button variant="ghost" onClick={() => setP({ ...p, links: [...p.links, { platform: '', label: '', url: 'https://' }] })}><Plus className="size-4" /> Link</Button>}
      <h3 className="mt-4 mb-2 text-sm font-semibold">Orari delle live</h3>
      {p.schedule.map((t, i) => (
        <div key={i} className="mb-1.5 grid grid-cols-[140px_100px_100px_1fr_32px] gap-1.5">
          <Select value={t.day} disabled={!can.write} onChange={(e) => setP({ ...p, schedule: p.schedule.map((x, j) => (j === i ? { ...x, day: Number(e.target.value) } : x)) })}>
            {DAYS.map((d, k) => (
              <option key={k} value={k}>{d}</option>
            ))}
          </Select>
          <Input type="time" value={t.start} disabled={!can.write} onChange={(e) => setP({ ...p, schedule: p.schedule.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)) })} />
          <Input type="time" value={t.end} disabled={!can.write} onChange={(e) => setP({ ...p, schedule: p.schedule.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)) })} />
          <Input value={t.title} disabled={!can.write} placeholder="Titolo" onChange={(e) => setP({ ...p, schedule: p.schedule.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
          {can.write && <Button variant="ghost" aria-label="Rimuovi orario" onClick={() => setP({ ...p, schedule: p.schedule.filter((_, j) => j !== i) })}><Trash2 className="size-3.5" /></Button>}
        </div>
      ))}
      {can.write && (
        <div className="mt-2 flex gap-2">
          <Button variant="ghost" onClick={() => setP({ ...p, schedule: [...p.schedule, { day: 5, start: '21:00', end: '23:00', title: '' }] })}><Plus className="size-4" /> Orario</Button>
          <span className="flex-1" />
          <Button variant="primary" loading={busy === 'p'} onClick={() => void run('p', async () => { await api.put('/api/v1/creator/profile', p); await qc.invalidateQueries({ queryKey: ['creator'] }); }, 'Profilo salvato')}>Salva profilo</Button>
        </div>
      )}
    </Card>
  );
}

function Settings({ data }: { data: Overview }) {
  const can = useCan();
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const [s, setS] = useState<CreatorSettings>(data.settings);
  const sp = s.supporters;
  const w = (k: keyof CreatorSettings['supporters']['weights'], v: number) => setS({ ...s, supporters: { ...sp, weights: { ...sp.weights, [k]: v } } });
  return (
    <Card title="Impostazioni">
      <div className="grid gap-2 sm:grid-cols-4">
        <Field label={`Per 1 ${sp.currency}`}><Input type="number" min={0} step={0.1} value={sp.weights.donationUnit} onChange={(e) => w('donationUnit', Number(e.target.value))} /></Field>
        <Field label="Per 100 bits"><Input type="number" min={0} step={0.1} value={sp.weights.bitsPer100} onChange={(e) => w('bitsPer100', Number(e.target.value))} /></Field>
        <Field label="Per abbonamento"><Input type="number" min={0} step={0.1} value={sp.weights.sub} onChange={(e) => w('sub', Number(e.target.value))} /></Field>
        <Field label="Per regalo"><Input type="number" min={0} step={0.1} value={sp.weights.gift} onChange={(e) => w('gift', Number(e.target.value))} /></Field>
        <Field label="Valuta del punteggio"><Input value={sp.currency} maxLength={3} onChange={(e) => setS({ ...s, supporters: { ...sp, currency: e.target.value.toUpperCase() } })} /></Field>
        <Field label="Conservazione (giorni)" hint="I dati più vecchi si cancellano da soli"><Input type="number" min={1} max={3650} value={sp.retentionDays} onChange={(e) => setS({ ...s, supporters: { ...sp, retentionDays: Number(e.target.value) } })} /></Field>
      </div>
      <div className="mt-3 flex flex-wrap gap-4">
        <Toggle checked={sp.countTestEvents} onChange={(countTestEvents) => setS({ ...s, supporters: { ...sp, countTestEvents } })} label="Gli eventi di prova contano per i supporter" />
        <Toggle checked={s.goals.countTestEvents} onChange={(countTestEvents) => setS({ ...s, goals: { countTestEvents } })} label="Gli eventi di prova contano per gli obiettivi" />
      </div>
      {can.write && (
        <div className="mt-4 flex justify-end">
          <Button variant="primary" loading={busy === 's'} onClick={() => void run('s', async () => { await api.put('/api/v1/creator/settings', s); await qc.invalidateQueries({ queryKey: ['creator'] }); }, 'Salvate')}>Salva</Button>
        </div>
      )}
    </Card>
  );
}
