import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FlaskConical, Pencil, Plus, RotateCcw, ShieldAlert, Trash2, UserCog } from 'lucide-react';
import {
  MOD_FILTERS,
  MOD_FILTER_INFO,
  MOD_STEP_KINDS,
  TRUST_LEVELS,
  describeStep,
  type AuthStatus,
  type ModFilter,
  type ModLogEntry,
  type ModOverviewDto,
  type ModRule,
  type ModStats,
  type ModStep,
  type ModTestResult,
  type ModUser,
  type TrustLevel,
} from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select, Stat } from '../components/ui.tsx';
import { Tabs, Textarea, Toggle, useRun } from '../components/forms.tsx';

type Tab = 'overview' | 'rules' | 'log' | 'users' | 'test';

const TRUST_LABEL: Record<TrustLevel, string> = { blocked: 'Bloccato (blacklist)', normal: 'Normale', trusted: 'Fidato', exempt: 'Esente (whitelist)' };
const STATUS_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'neutral' | 'cyan'> = { ok: 'ok', error: 'bad', unsupported: 'warn', skipped: 'neutral', pending: 'cyan' };
const STATUS_LABEL: Record<string, string> = { ok: 'eseguita', error: 'errore', unsupported: 'non supportata', skipped: 'non applicata', pending: 'in corso' };
const MODE_LABEL: Record<string, string> = { observe: 'osservazione', enforce: 'applicata', manual: 'manuale' };

function useCan() {
  const qc = useQueryClient();
  const caps = new Set(qc.getQueryData<AuthStatus>(['auth'])?.capabilities ?? []);
  return { configure: caps.has('moderation:write'), moderate: caps.has('chat:moderate') };
}

export function ModerationPage() {
  const [tab, setTab] = useState<Tab>('overview');
  const overview = useQuery({ queryKey: ['moderation', 'overview'], queryFn: () => api.get<ModOverviewDto>('/api/v1/moderation') });
  const observe = overview.data?.settings.mode !== 'enforce';
  return (
    <>
      <PageHeader title="Moderazione" description="Filtri della chat, scala delle azioni, livelli di fiducia e registro. Parte in osservazione: nessuna azione reale finché non la attivi." />
      {overview.data?.settings.trippedAt && (
        <Notice tone="bad" title="Interruttore di sicurezza scattato">
          Troppe azioni in un minuto ({new Date(overview.data.settings.trippedAt).toLocaleString()}): la moderazione è tornata in osservazione. Controlla il registro prima di riattivarla.
        </Notice>
      )}
      {overview.data && observe && !overview.data.settings.trippedAt && (
        <Notice tone="info" title="Modalità osservazione">
          Le regole vengono valutate e registrate, ma nessun messaggio viene eliminato e nessun utente viene sanzionato.
        </Notice>
      )}
      <div className="my-4">
        <Tabs<Tab>
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'overview', label: 'Panoramica' },
            { id: 'rules', label: 'Regole', badge: overview.data ? <Badge>{overview.data.rules.length}</Badge> : null },
            { id: 'log', label: 'Registro' },
            { id: 'users', label: 'Utenti' },
            { id: 'test', label: 'Prova' },
          ]}
        />
      </div>
      {tab === 'overview' && overview.data && <Overview data={overview.data} />}
      {tab === 'rules' && overview.data && <Rules rules={overview.data.rules} />}
      {tab === 'log' && <Log />}
      {tab === 'users' && <Users />}
      {tab === 'test' && <TestBox />}
    </>
  );
}

function Overview({ data }: { data: ModOverviewDto }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run, busy } = useRun();
  const [hours, setHours] = useState(24);
  const stats = useQuery({ queryKey: ['moderation', 'stats', hours], queryFn: () => api.get<ModStats & { state: { users: number; queued: number } }>(`/api/v1/moderation/stats?hours=${hours}`), refetchInterval: 15_000 });
  const s = data.settings;
  const save = (patch: Record<string, unknown>, ok: string) =>
    run('s', async () => {
      await api.put('/api/v1/moderation/settings', patch);
      await qc.invalidateQueries({ queryKey: ['moderation'] });
    }, ok);
  const [confirmEnforce, setConfirmEnforce] = useState(false);
  const applied = (stats.data?.byAction ?? []).filter((a) => a.mode !== 'observe' && a.status === 'ok').reduce((n, a) => n + a.count, 0);
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Modalità" description="In osservazione le regole non agiscono sulla piattaforma. Una regola nuova parte sempre in osservazione.">
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <Badge tone={s.mode === 'enforce' ? 'ok' : 'cyan'}>{s.mode === 'enforce' ? 'Applicata' : 'Osservazione'}</Badge>
            {can.configure && (s.mode === 'enforce' ? <Button loading={busy === 's'} onClick={() => void save({ mode: 'observe' }, 'Moderazione in osservazione')}>Torna in osservazione</Button> : <Button variant="primary" onClick={() => setConfirmEnforce(true)}>Attiva le azioni reali</Button>)}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Interruttore: azioni al minuto" hint="Oltre questo numero torna in osservazione">
              <Input type="number" min={1} max={120} defaultValue={s.breakerPerMinute} disabled={!can.configure} onBlur={(e) => Number(e.target.value) !== s.breakerPerMinute && void save({ breakerPerMinute: Number(e.target.value) }, 'Salvato')} />
            </Field>
            <Field label="Timeout automatico massimo (s)" hint="I passi più lunghi vengono ridotti">
              <Input type="number" min={1} max={1209600} defaultValue={s.maxAutoTimeoutSec} disabled={!can.configure} onBlur={(e) => Number(e.target.value) !== s.maxAutoTimeoutSec && void save({ maxAutoTimeoutSec: Number(e.target.value) }, 'Salvato')} />
            </Field>
            <Field label="Utenti bloccati: azione" hint="Il ban automatico non è ammesso">
              <Select value={s.blockedAction.kind === 'timeout' ? `timeout:${s.blockedAction.seconds}` : s.blockedAction.kind} disabled={!can.configure} onChange={(e) => { const v = e.target.value; void save({ blockedAction: v.startsWith('timeout') ? { kind: 'timeout', seconds: Number(v.split(':')[1]) } : { kind: v } }, 'Salvato'); }}>
                <option value="log">Solo registro</option>
                <option value="delete">Elimina messaggio</option>
                <option value="timeout:60">Timeout 60 s</option>
                <option value="timeout:600">Timeout 10 min</option>
              </Select>
            </Field>
            <div className="pt-6">
              <Toggle checked={s.exemptVip} onChange={(v) => can.configure && void save({ exemptVip: v }, 'Salvato')} label="VIP esenti" hint="Broadcaster e moderatori lo sono sempre" />
            </div>
          </div>
          <div className="text-xs text-faint">
            Azioni disponibili per piattaforma:{' '}
            {Object.entries(data.capabilities).map(([p, c]) => (
              <span key={p} className="mr-2">
                <b>{p}</b> {c.length ? c.map((a) => a.replace('chat.', '')).join(', ') : 'non collegato'}
              </span>
            ))}
          </div>
        </div>
      </Card>
      <Card title="Statistiche" action={<Select value={hours} onChange={(e) => setHours(Number(e.target.value))} className="w-32"><option value={1}>1 ora</option><option value={24}>24 ore</option><option value={168}>7 giorni</option><option value={720}>30 giorni</option></Select>}>
        {stats.data && (
          <>
            <div className="mb-3 grid grid-cols-3 gap-3">
              <Stat label="Messaggi letti" value={stats.data.messagesSeen} sub="dall’avvio" />
              <Stat label="Corrispondenze" value={stats.data.matched} />
              <Stat label="Azioni eseguite" value={applied} sub={stats.data.breakerTrips ? `interruttore: ${stats.data.breakerTrips}` : undefined} />
            </div>
            <div className="space-y-1 text-sm">
              {stats.data.byRule.slice(0, 8).map((r) => (
                <div key={r.ruleId ?? r.ruleName} className="flex justify-between"><span>{r.ruleName}</span><span className="tabular-nums text-muted">{r.count}</span></div>
              ))}
              {!stats.data.byRule.length && <div className="text-faint">Nessuna corrispondenza nel periodo.</div>}
            </div>
          </>
        )}
      </Card>
      {confirmEnforce && (
        <Modal title="Attivare le azioni reali?" onClose={() => setConfirmEnforce(false)}>
          <p className="mb-3 text-sm">Da ora le regole in modalità «applicata» elimineranno messaggi e daranno avvisi o timeout sulla piattaforma. Le regole in osservazione continueranno solo a registrare.</p>
          <p className="mb-4 text-sm text-muted">Prima controlla nel registro che le corrispondenze in osservazione siano corrette.</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmEnforce(false)}>Annulla</Button>
            <Button variant="primary" loading={busy === 's'} onClick={() => void save({ mode: 'enforce' }, 'Azioni reali attive').then(() => setConfirmEnforce(false))}>Attiva</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

const newRule = (filter: ModFilter): Partial<ModRule> => ({
  name: MOD_FILTER_INFO[filter].label,
  enabled: true,
  filter,
  params: Object.fromEntries(MOD_FILTER_INFO[filter].params.map((p) => [p.key, p.default])),
  mode: 'observe',
  steps: [{ kind: 'delete' }, { kind: 'timeout', seconds: 60 }, { kind: 'timeout', seconds: 600 }],
  windowSec: 600,
  exemptRoles: [],
  platforms: [],
  priority: 0,
  reason: '',
});

function Rules({ rules }: { rules: ModRule[] }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run } = useRun();
  const [edit, setEdit] = useState<Partial<ModRule> | null>(null);
  const [add, setAdd] = useState<ModFilter>('words');
  const toggle = (r: ModRule, patch: Partial<ModRule>) => run(r.id, async () => {
    await api.put(`/api/v1/moderation/rules/${r.id}`, { ...r, ...patch });
    await qc.invalidateQueries({ queryKey: ['moderation'] });
  });
  return (
    <Card
      title="Regole"
      description="La scala sceglie il passo in base alle infrazioni dello stesso utente nella finestra. Se più regole scattano, vince il passo più severo."
      action={can.configure && (
        <div className="flex gap-2">
          <Select value={add} onChange={(e) => setAdd(e.target.value as ModFilter)} className="w-44">
            {MOD_FILTERS.map((f) => <option key={f} value={f}>{MOD_FILTER_INFO[f].label}</option>)}
          </Select>
          <Button variant="primary" onClick={() => setEdit(newRule(add))}><Plus className="size-4" /> Nuova</Button>
        </div>
      )}
    >
      {rules.length ? (
        <div className="divide-y divide-line">
          {rules.map((r) => (
            <div key={r.id} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">
                  {r.name}
                  <Badge>{MOD_FILTER_INFO[r.filter].label}</Badge>
                  <Badge tone={r.mode === 'enforce' ? 'ok' : 'cyan'}>{r.mode === 'enforce' ? 'applicata' : 'osservazione'}</Badge>
                  {!r.enabled && <Badge tone="warn">spenta</Badge>}
                </div>
                <div className="text-xs text-faint">{r.steps.map(describeStep).join(' → ')} · finestra {Math.round(r.windowSec / 60)} min{r.platforms.length ? ` · ${r.platforms.join(', ')}` : ''}</div>
              </div>
              {can.configure && (
                <>
                  <Toggle checked={r.enabled} onChange={(v) => void toggle(r, { enabled: v })} label="" />
                  <Button onClick={() => void toggle(r, { mode: r.mode === 'enforce' ? 'observe' : 'enforce' })}>{r.mode === 'enforce' ? 'Osserva' : 'Applica'}</Button>
                  <Button onClick={() => setEdit(r)} aria-label="Modifica"><Pencil className="size-4" /></Button>
                  <Button aria-label="Elimina" onClick={() => confirm(`Eliminare la regola «${r.name}»?`) && void run('d', async () => { await api.del(`/api/v1/moderation/rules/${r.id}`); await qc.invalidateQueries({ queryKey: ['moderation'] }); })}><Trash2 className="size-4" /></Button>
                </>
              )}
            </div>
          ))}
        </div>
      ) : (
        <Empty icon={<ShieldAlert className="size-6" />} title="Nessuna regola">Aggiungi una regola: partirà in osservazione, così vedi nel registro cosa farebbe prima di attivarla.</Empty>
      )}
      {edit && <RuleEditor rule={edit} onClose={() => setEdit(null)} />}
    </Card>
  );
}

function RuleEditor({ rule, onClose }: { rule: Partial<ModRule>; onClose: () => void }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const [r, setR] = useState<Partial<ModRule>>(rule);
  const [confirmBan, setConfirmBan] = useState(false);
  const info = MOD_FILTER_INFO[r.filter as ModFilter];
  const steps = r.steps ?? [];
  const hasBan = steps.some((s) => s.kind === 'ban');
  const setStep = (i: number, s: ModStep) => setR({ ...r, steps: steps.map((x, j) => (j === i ? s : x)) });
  const save = () =>
    run('save', async () => {
      const body = { ...r, confirmBan };
      if (r.id) await api.put(`/api/v1/moderation/rules/${r.id}`, body);
      else await api.post('/api/v1/moderation/rules', body);
      await qc.invalidateQueries({ queryKey: ['moderation'] });
      onClose();
    }, 'Regola salvata');
  return (
    <Modal title={r.id ? 'Modifica regola' : `Nuova regola: ${info.label}`} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-xs text-faint">{info.description}</p>
        <Field label="Nome"><Input value={r.name ?? ''} maxLength={80} onChange={(e) => setR({ ...r, name: e.target.value })} /></Field>
        {info.params.map((p) => {
          const v = r.params?.[p.key];
          const set = (x: unknown) => setR({ ...r, params: { ...r.params, [p.key]: x } });
          if (p.kind === 'bool') return <Toggle key={p.key} checked={v !== false} onChange={set} label={p.label} />;
          if (p.kind === 'list') return <Field key={p.key} label={`${p.label} (uno per riga)`} hint={p.hint}><Textarea rows={4} value={Array.isArray(v) ? v.join('\n') : ''} onChange={(e) => set(e.target.value.split('\n'))} /></Field>;
          return <Field key={p.key} label={p.label} hint={p.hint}><Input type={p.kind === 'number' ? 'number' : 'text'} value={String(v ?? '')} onChange={(e) => set(p.kind === 'number' ? Number(e.target.value) : e.target.value)} /></Field>;
        })}
        <Field label="Scala delle azioni" hint="Passo 1 alla prima infrazione, poi il successivo; l’ultimo si ripete">
          <div className="space-y-2">
            {steps.map((s, i) => (
              <div key={i} className="flex gap-2">
                <Select value={s.kind} onChange={(e) => setStep(i, e.target.value === 'timeout' ? { kind: 'timeout', seconds: 60 } : { kind: e.target.value as ModStep['kind'] })}>
                  {MOD_STEP_KINDS.map((k) => <option key={k} value={k}>{k === 'timeout' ? 'timeout (secondi →)' : describeStep({ kind: k })}</option>)}
                </Select>
                {s.kind === 'timeout' && <Input type="number" min={1} value={s.seconds ?? 60} onChange={(e) => setStep(i, { kind: 'timeout', seconds: Number(e.target.value) })} className="w-28" />}
                <Button onClick={() => setR({ ...r, steps: steps.filter((_, j) => j !== i) })} aria-label="Rimuovi passo"><Trash2 className="size-4" /></Button>
              </div>
            ))}
            {steps.length < 5 && <Button onClick={() => setR({ ...r, steps: [...steps, { kind: 'delete' }] })}><Plus className="size-4" /> Passo</Button>}
          </div>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Finestra delle infrazioni (min)"><Input type="number" min={1} value={Math.round((r.windowSec ?? 600) / 60)} onChange={(e) => setR({ ...r, windowSec: Number(e.target.value) * 60 })} /></Field>
          <Field label="Motivo inviato alla piattaforma"><Input value={r.reason ?? ''} maxLength={300} onChange={(e) => setR({ ...r, reason: e.target.value })} /></Field>
        </div>
        <div className="flex flex-wrap gap-4">
          <Toggle checked={(r.exemptRoles ?? []).includes('subscriber')} onChange={(v) => setR({ ...r, exemptRoles: v ? [...(r.exemptRoles ?? []), 'subscriber'] : (r.exemptRoles ?? []).filter((x) => x !== 'subscriber') })} label="Abbonati esenti" />
          <Toggle checked={r.mode === 'enforce'} onChange={(v) => setR({ ...r, mode: v ? 'enforce' : 'observe' })} label="Applica (altrimenti solo osservazione)" />
        </div>
        {hasBan && (
          <Notice tone="warn" title="Questa regola può bannare automaticamente">
            <Toggle checked={confirmBan} onChange={setConfirmBan} label="Confermo: il ban è irreversibile senza un intervento manuale" />
          </Notice>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" loading={busy === 'save'} disabled={!steps.length || (hasBan && !confirmBan && !rule.steps?.some((s) => s.kind === 'ban'))} onClick={() => void save()}>Salva</Button>
        </div>
      </div>
    </Modal>
  );
}

function Log() {
  const qc = useQueryClient();
  const can = useCan();
  const { run, busy } = useRun();
  const [user, setUser] = useState('');
  const q = user.trim() ? `?user=${encodeURIComponent(user.trim())}` : '';
  const log = useQuery({ queryKey: ['moderation', 'log', q], queryFn: () => api.get<ModLogEntry[]>(`/api/v1/moderation/log${q}`), refetchInterval: 5000 });
  return (
    <Card title="Registro" description="Ogni corrispondenza, in osservazione o applicata, e ogni azione manuale. Conservato 90 giorni." action={<Input placeholder="Filtra per utente" value={user} onChange={(e) => setUser(e.target.value)} className="w-48" />}>
      {log.data?.length ? (
        <div className="divide-y divide-line text-sm">
          {log.data.map((l) => (
            <div key={l.id} className="flex items-start gap-2 py-1.5">
              <span className="w-24 shrink-0 text-xs text-faint tabular-nums">{new Date(l.at).toLocaleString().slice(0, 17)}</span>
              <Badge>{l.platform}</Badge>
              <span className="font-semibold">{l.userName || l.userLogin}</span>
              <span className="min-w-0 flex-1">
                <span className="text-muted">{l.action === 'timeout' ? `timeout ${l.seconds} s` : l.action}</span> · <Badge tone={l.mode === 'enforce' ? 'ok' : l.mode === 'manual' ? 'violet' : 'cyan'}>{MODE_LABEL[l.mode]}</Badge> <Badge tone={STATUS_TONE[l.status]}>{STATUS_LABEL[l.status]}</Badge>
                {l.ruleName && <span className="text-faint"> · {l.ruleName}</span>}
                {l.actor && <span className="text-faint"> · da {l.actor}</span>}
                {l.detail && <div className="text-xs text-faint">{l.detail}</div>}
                {l.excerpt && <div className="truncate text-xs text-muted">«{l.excerpt}»</div>}
              </span>
              {l.undoneBy && <Badge tone="neutral">annullato</Badge>}
              {can.moderate && !l.undoneBy && l.status === 'ok' && l.mode !== 'observe' && (l.action === 'timeout' || l.action === 'ban') && (
                <Button loading={busy === l.id} onClick={() => void run(l.id, async () => { await api.post(`/api/v1/moderation/log/${l.id}/undo`); await qc.invalidateQueries({ queryKey: ['moderation'] }); }, 'Annullato')}>
                  <RotateCcw className="size-4" /> Annulla
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <Empty title="Registro vuoto">Le corrispondenze delle regole compaiono qui.</Empty>
      )}
    </Card>
  );
}

function Users() {
  const qc = useQueryClient();
  const can = useCan();
  const { run } = useRun();
  const users = useQuery({ queryKey: ['moderation', 'users'], queryFn: () => api.get<ModUser[]>('/api/v1/moderation/users') });
  const [form, setForm] = useState({ platform: 'twitch', login: '', trust: 'trusted' as TrustLevel, note: '' });
  const save = (u: { platform: string; login: string; trust: TrustLevel; note?: string }) =>
    run('u', async () => {
      await api.put(`/api/v1/moderation/users/${u.platform}/${encodeURIComponent(u.login.replace(/^@/, ''))}`, { trust: u.trust, note: u.note ?? '' });
      await qc.invalidateQueries({ queryKey: ['moderation', 'users'] });
    }, 'Salvato');
  return (
    <Card title="Livelli di fiducia" description="Esente: nessun filtro. Fidato: niente filtri su link, maiuscole, simboli, emote, menzioni e lunghezza. Bloccato: azione per gli utenti bloccati su ogni messaggio e nessun comando.">
      {can.moderate && (
        <form className="mb-4 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (form.login.trim()) void save(form).then(() => setForm({ ...form, login: '', note: '' })); }}>
          <Select value={form.platform} onChange={(e) => setForm({ ...form, platform: e.target.value })} className="w-28"><option value="twitch">Twitch</option><option value="youtube">YouTube</option></Select>
          <Input placeholder="login" value={form.login} onChange={(e) => setForm({ ...form, login: e.target.value })} className="w-40" />
          <Select value={form.trust} onChange={(e) => setForm({ ...form, trust: e.target.value as TrustLevel })} className="w-48">{TRUST_LEVELS.filter((t) => t !== 'normal').map((t) => <option key={t} value={t}>{TRUST_LABEL[t]}</option>)}</Select>
          <Input placeholder="nota" value={form.note} maxLength={300} onChange={(e) => setForm({ ...form, note: e.target.value })} className="flex-1" />
          <Button type="submit" variant="primary"><UserCog className="size-4" /> Imposta</Button>
        </form>
      )}
      <div className="divide-y divide-line text-sm">
        {(users.data ?? []).map((u) => (
          <div key={`${u.platform}:${u.login}`} className="flex items-center gap-2 py-1.5">
            <Badge>{u.platform}</Badge>
            <span className="font-semibold">{u.displayName || u.login}</span>
            <Badge tone={u.trust === 'blocked' ? 'bad' : u.trust === 'exempt' ? 'ok' : 'violet'}>{TRUST_LABEL[u.trust]}</Badge>
            <span className="min-w-0 flex-1 truncate text-faint">{u.note}</span>
            <span className="text-xs text-faint">{u.updatedBy ? `da ${u.updatedBy}` : ''}</span>
            {can.moderate && <Button aria-label="Rimuovi" onClick={() => void run('del', async () => { await api.del(`/api/v1/moderation/users/${u.platform}/${encodeURIComponent(u.login)}`); await qc.invalidateQueries({ queryKey: ['moderation', 'users'] }); })}><Trash2 className="size-4" /></Button>}
          </div>
        ))}
        {!users.data?.length && <div className="text-faint">Nessun utente con un livello diverso da «normale».</div>}
      </div>
    </Card>
  );
}

function TestBox() {
  const { run, busy } = useRun();
  const [msg, setMsg] = useState('');
  const [role, setRole] = useState('viewer');
  const [loginName, setLoginName] = useState('prova');
  const [res, setRes] = useState<ModTestResult | null>(null);
  return (
    <Card title="Prova un messaggio" description="Valuta il testo con le regole attuali. Non registra infrazioni, non scrive nel registro e non contatta nessuna piattaforma.">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void run('t', async () => setRes(await api.post<ModTestResult>('/api/v1/moderation/test', { message: msg, login: loginName || 'prova', roles: [role] }))); }}>
        <Textarea rows={3} value={msg} maxLength={2000} onChange={(e) => setMsg(e.target.value)} placeholder="Scrivi un messaggio di chat…" />
        <div className="flex gap-2">
          <Input value={loginName} onChange={(e) => setLoginName(e.target.value)} className="w-40" placeholder="login" />
          <Select value={role} onChange={(e) => setRole(e.target.value)} className="w-40">{['viewer', 'subscriber', 'vip', 'moderator', 'broadcaster'].map((r) => <option key={r}>{r}</option>)}</Select>
          <Button type="submit" variant="primary" loading={busy === 't'}><FlaskConical className="size-4" /> Prova</Button>
        </div>
      </form>
      {res && (
        <div className="mt-4 space-y-2 text-sm">
          <div className="text-xs text-faint">Testo normalizzato: «{res.normalized}»</div>
          {res.exempt && <Notice tone="ok" title={`Esente: ${res.exempt}`} />}
          {!res.exempt && !res.matches.length && <Notice tone="ok" title="Nessuna regola scatta" />}
          {res.matches.map((m) => (
            <div key={m.ruleId + m.filter} className="flex gap-2"><Badge>{m.ruleName}</Badge><span>{m.detail}</span><span className="text-faint">→ {describeStep(m.step)} ({MODE_LABEL[m.mode]})</span></div>
          ))}
          {res.decision && <Notice tone={res.decision.mode === 'enforce' ? 'warn' : 'info'} title={`Decisione: ${describeStep(res.decision.step)} — ${res.decision.mode === 'enforce' ? 'verrebbe applicata' : 'solo osservazione'}`}>{res.decision.capped ? 'Timeout ridotto al massimo automatico.' : null}</Notice>}
        </div>
      )}
    </Card>
  );
}
