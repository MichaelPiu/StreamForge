import { useMemo, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Dices, Gift, Pencil, Plus, RotateCcw, Trash2, Trophy, Undo2 } from 'lucide-react';
import {
  BADGE_METRICS,
  MULTIPLIER_LIMITS,
  MULTIPLIER_ROLES,
  MULTIPLIER_SOURCES,
  QUEST_METRICS,
  type AuthStatus,
  type BadgeDef,
  type CommunityProfileDto,
  type CommunitySettings,
  type GiveawayDto,
  type MultiplierRole,
  type MultiplierSettings,
  type MultiplierSource,
  type PollDto,
  type PresenceSettings,
  type QuestDef,
  type RedemptionDto,
  type ShopItem,
} from '@streamforge/shared';
import { api } from '../lib/api.ts';
import {
  EMPTY_WINDOW,
  MAX_WINDOWS,
  ROLE_LABEL,
  SOURCE_LABEL,
  draftFromWindow,
  formatFactor,
  localDateTimeToMs,
  msToLocalDateTime,
  multipliersPayload,
  parseFactor,
  previewFactor,
  previewPoints,
  readMultipliers,
  removeWindow,
  upsertWindow,
  windowFromDraft,
  type WindowDraft,
} from '../lib/multipliers.ts';
import {
  PRESENCE_FIELDS,
  fieldError,
  pointsPerHour,
  presenceDirty,
  presenceErrors,
  presenceFromDraft,
  presencePayload,
  readPresence,
  textFromPresence,
  type PresenceText,
} from '../lib/presence.ts';
import { EMPTY_LEDGER_FILTERS, LEDGER_PAGE, ledgerRange, ledgerUrl, type LedgerFilters } from '../lib/ledger-filters.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select, Stat } from '../components/ui.tsx';
import { Tabs, Textarea, Toggle, useRun } from '../components/forms.tsx';
import { grantsFromDraft, isDeliveredInventory, type GrantDraft } from '../lib/inventory.ts';
import { LoadError, useCatalog } from './community/common.tsx';
import { ChannelRewardsTab } from './community/ChannelRewardsTab.tsx';
import { InventoryTab } from './community/InventoryTab.tsx';
import { PendingAdjusts, ProfileInventory, type AdjustActivity } from './community/ProfileInventory.tsx';
import { GrantList, GrantsEditor } from './community/ShopGrants.tsx';

type Tab = 'overview' | 'users' | 'shop' | 'inventory' | 'rewards' | 'progress' | 'giveaways' | 'polls' | 'ledger';
interface Overview {
  settings: CommunitySettings;
  badges: BadgeDef[];
  quests: QuestDef[];
  items: ShopItem[];
  profiles: number;
}
interface LedgerEntry {
  id: string;
  user: string;
  currency: string;
  delta: number;
  balanceAfter: number;
  kind: string;
  reason: string;
  actor: string | null;
  reverses: string | null;
  reversedBy: string | null;
  createdAt: number;
}

const METRIC_LABEL: Record<string, string> = { messages: 'Messaggi', xp: 'XP', level: 'Livello', earned: 'Punti guadagnati', streak: 'Giorni consecutivi', quests: 'Quest completate', giveaways_won: 'Giveaway vinti', purchases: 'Riscatti', sounds: 'Suoni riprodotti', votes: 'Voti', commands: 'Comandi usati', giveaways: 'Giveaway' };
const KIND_LABEL: Record<string, string> = { opening: 'apertura', earn: 'chat', reward: 'premio', spend: 'spesa', command: 'comando', admin: 'manuale', refund: 'rimborso', reversal: 'storno', game: 'gioco', transfer: 'trasferimento', reset: 'azzeramento', automation: 'automazione', watch: 'permanenza' };
const when = (t: number) => new Date(t).toLocaleString();

function useCan() {
  const qc = useQueryClient();
  const caps = new Set(qc.getQueryData<AuthStatus>(['auth'])?.capabilities ?? []);
  return { write: caps.has('community:write'), operate: caps.has('community:operate'), adjust: caps.has('community:adjust') };
}

export function CommunityPage() {
  const [tab, setTab] = useState<Tab>('overview');
  const can = useCan();
  const [profile, setProfile] = useState<string | null>(null);
  const ov = useQuery({ queryKey: ['community', 'overview'], queryFn: () => api.get<Overview>('/api/v1/community') });
  return (
    <>
      <PageHeader title="Community" description="Punti virtuali, XP, livelli, badge, quest, shop, giveaway, sondaggi e giochi. I punti non hanno alcun valore in denaro e non si possono comprare né convertire." />
      {can.adjust && <PendingAdjusts onOpen={setProfile} />}
      {profile && <ProfileModal key={profile} user={profile} onClose={() => setProfile(null)} />}
      <div className="my-4">
        <Tabs<Tab>
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'overview', label: 'Panoramica' },
            { id: 'users', label: 'Spettatori', badge: ov.data ? <Badge>{ov.data.profiles}</Badge> : null },
            { id: 'shop', label: 'Shop' },
            { id: 'inventory', label: 'Inventario' },
            { id: 'rewards', label: 'Channel Points' },
            { id: 'progress', label: 'Badge e quest' },
            { id: 'giveaways', label: 'Giveaway' },
            { id: 'polls', label: 'Sondaggi' },
            { id: 'ledger', label: 'Registro' },
          ]}
        />
      </div>
      {tab === 'overview' && ov.data && <OverviewTab data={ov.data} />}
      {tab === 'users' && <UsersTab />}
      {tab === 'shop' && ov.data && <ShopTab items={ov.data.items} />}
      {tab === 'inventory' && <InventoryTab can={can} />}
      {tab === 'rewards' && <ChannelRewardsTab can={can} />}
      {tab === 'progress' && ov.data && <ProgressTab badges={ov.data.badges} quests={ov.data.quests} />}
      {tab === 'giveaways' && <GiveawaysTab />}
      {tab === 'polls' && <PollsTab />}
      {tab === 'ledger' && <LedgerTab />}
    </>
  );
}

function NumField({ label, hint, value, onSave, disabled, min = 0, max = 1_000_000 }: { label: string; hint?: string; value: number; onSave: (v: number) => void; disabled?: boolean; min?: number; max?: number }) {
  return (
    <Field label={label} hint={hint}>
      <Input type="number" min={min} max={max} defaultValue={value} disabled={disabled} onBlur={(e) => Number(e.target.value) !== value && onSave(Number(e.target.value))} />
    </Field>
  );
}

function OverviewTab({ data }: { data: Overview }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run, busy } = useRun();
  const stats = useQuery({ queryKey: ['community', 'stats'], queryFn: () => api.get<{ byKind: { kind: string; currency: string; count: number; total: number }[]; profiles: number; pending: number; verify: { ok: boolean; users: number } }>('/api/v1/community/stats?hours=24'), refetchInterval: 20_000 });
  const s = data.settings;
  const save = (patch: Record<string, unknown>) =>
    run('s', async () => {
      await api.put('/api/v1/community/settings', patch);
      await qc.invalidateQueries({ queryKey: ['community'] });
    }, 'Salvato');
  const e = s.earning;
  const d = !can.write;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Ultime 24 ore">
        {stats.data && (
          <>
            <div className="mb-3 grid grid-cols-3 gap-3">
              <Stat label="Spettatori" value={stats.data.profiles} />
              <Stat label="Riscatti in attesa" value={stats.data.pending} />
              <Stat label="Registro" value={stats.data.verify.ok ? 'coerente' : 'DA VERIFICARE'} sub={`${stats.data.verify.users} saldi`} />
            </div>
            <div className="space-y-1 text-sm">
              {stats.data.byKind.map((k) => (
                <div key={k.kind + k.currency} className="flex justify-between"><span>{KIND_LABEL[k.kind] ?? k.kind} {k.currency === 'xp' ? '(XP)' : ''}</span><span className="tabular-nums text-muted">{k.count} mov. · {k.total > 0 ? '+' : ''}{k.total}</span></div>
              ))}
              {!stats.data.byKind.length && <div className="text-faint">Nessun movimento nel periodo.</div>}
            </div>
          </>
        )}
        {can.write && (
          <div className="mt-4 border-t border-line pt-3 text-sm">
            <div className="mb-2 text-muted">Comandi di chat pronti (!points, !level, !top, !buy, !inv, !use, !join, !vote, !dice, !roulette), creati disattivati in «Comandi e timer».</div>
            <Button loading={busy === 'cmd'} onClick={() => void run('cmd', async () => { const r = await api.post<{ installed: string[] }>('/api/v1/community/commands/install'); return r; }, 'Comandi installati (disattivati)')}>Installa i comandi</Button>
          </div>
        )}
      </Card>
      <Card title="Punti dalla chat" description="Anti-farming: intervallo minimo, lunghezza minima, messaggi ripetuti e comandi esclusi, tetto giornaliero. Gli utenti bloccati dalla moderazione non guadagnano.">
        <div className="mb-3"><Toggle checked={e.enabled} onChange={(v) => !d && void save({ earning: { enabled: v } })} label="Assegna punti e XP dalla chat e dagli eventi" /></div>
        <div className="grid grid-cols-3 gap-3">
          <NumField label="Punti per messaggio" value={e.chatPoints} disabled={d} max={10000} onSave={(v) => void save({ earning: { chatPoints: v } })} />
          <NumField label="XP per messaggio" value={e.chatXp} disabled={d} max={10000} onSave={(v) => void save({ earning: { chatXp: v } })} />
          <NumField label="Intervallo minimo (s)" value={e.minIntervalSec} disabled={d} max={86400} onSave={(v) => void save({ earning: { minIntervalSec: v } })} />
          <NumField label="Lunghezza minima" value={e.minLength} disabled={d} max={500} onSave={(v) => void save({ earning: { minLength: v } })} />
          <NumField label="Tetto giornaliero" hint="0 = senza limite" value={e.dailyCap} disabled={d} onSave={(v) => void save({ earning: { dailyCap: v } })} />
          <Field label="Nome dei punti"><Input defaultValue={s.currencyName} disabled={d} maxLength={30} onBlur={(ev) => ev.target.value !== s.currencyName && void save({ currencyName: ev.target.value })} /></Field>
        </div>
        <div className="mt-3 text-[13px] font-semibold text-muted">Bonus fissi per evento (mai proporzionali a importi in denaro)</div>
        <div className="mt-1 grid grid-cols-4 gap-3">
          {(['follow', 'sub', 'resub', 'giftSub', 'raid', 'channelPoints'] as const).map((k) => (
            <NumField key={k} label={k} value={e.bonuses[k]} disabled={d} max={100000} onSave={(v) => void save({ earning: { bonuses: { [k]: v } } })} />
          ))}
        </div>
      </Card>
      <MultipliersCard settings={s} disabled={d} />
      <PresenceCard settings={s} disabled={d} />
      <Card title="Livelli" description="XP per salire dal livello n: base × n^esponente.">
        <div className="grid grid-cols-3 gap-3">
          <NumField label="Base" value={s.levels.base} disabled={d} min={1} onSave={(v) => void save({ levels: { base: v } })} />
          <Field label="Esponente"><Input type="number" step="0.1" min={1} max={4} defaultValue={s.levels.exponent} disabled={d} onBlur={(ev) => Number(ev.target.value) !== s.levels.exponent && void save({ levels: { exponent: Number(ev.target.value) } })} /></Field>
          <NumField label="Livello massimo" value={s.levels.max} disabled={d} min={2} max={1000} onSave={(v) => void save({ levels: { max: v } })} />
        </div>
      </Card>
      <Card title="Giochi" description="Dadi e roulette solo con punti virtuali, come intrattenimento: nessun denaro, deposito o prelievo.">
        <Notice tone="info" title="Spenti per impostazione predefinita">Accendili solo se vuoi offrirli. Il limite di perdita giornaliero protegge gli spettatori dal perdere tutto in una sera.</Notice>
        <div className="my-3 flex flex-wrap gap-4">
          <Toggle checked={s.games.enabled} onChange={(v) => !d && void save({ games: { enabled: v } })} label="Giochi attivi" />
          <Toggle checked={s.games.dice} onChange={(v) => !d && void save({ games: { dice: v } })} label="Dadi" />
          <Toggle checked={s.games.roulette} onChange={(v) => !d && void save({ games: { roulette: v } })} label="Roulette" />
        </div>
        <div className="grid grid-cols-4 gap-3">
          <NumField label="Puntata minima" value={s.games.minBet} disabled={d} min={1} onSave={(v) => void save({ games: { minBet: v } })} />
          <NumField label="Puntata massima" value={s.games.maxBet} disabled={d} min={1} onSave={(v) => void save({ games: { maxBet: v } })} />
          <NumField label="Cooldown (s)" value={s.games.cooldownSec} disabled={d} max={86400} onSave={(v) => void save({ games: { cooldownSec: v } })} />
          <NumField label="Perdita max al giorno" value={s.games.dailyLossCap} disabled={d} onSave={(v) => void save({ games: { dailyLossCap: v } })} />
        </div>
      </Card>
    </div>
  );
}

const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'locale';
const sameMultipliers = (a: MultiplierSettings, b: MultiplierSettings) => JSON.stringify(multipliersPayload(a)) === JSON.stringify(multipliersPayload(b));

/**
 * Moltiplicatori Loyalty (Step 4.3.2). Le modifiche restano in bozza finché non si preme «Salva»:
 * il salvataggio invia solo la sezione `multipliers`, le altre impostazioni Community non cambiano.
 * Le sole fonti selezionabili sono chat, follow e raid; l'XP non è mai moltiplicato (D-39, M-2, M-3).
 */
function MultipliersCard({ settings, disabled }: { settings: CommunitySettings; disabled: boolean }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const saved = useMemo(() => readMultipliers(settings), [settings]);
  const [draft, setDraft] = useState<MultiplierSettings>(saved);
  const [roleText, setRoleText] = useState<Record<MultiplierRole, string>>(() => Object.fromEntries(MULTIPLIER_ROLES.map((r) => [r, saved.roles[r] ? String(saved.roles[r]) : ''])) as Record<MultiplierRole, string>);
  const [maxText, setMaxText] = useState(String(saved.maxMultiplier));
  const [editing, setEditing] = useState<WindowDraft | null>(null);
  const [winError, setWinError] = useState('');
  const [pv, setPv] = useState<{ roles: MultiplierRole[]; source: MultiplierSource; at: string }>(() => ({ roles: ['subscriber'], source: 'chat', at: msToLocalDateTime(Date.now()) }));

  const roleErrors = MULTIPLIER_ROLES.filter((r) => roleText[r].trim() && parseFactor(roleText[r]) === null);
  const maxValue = parseFactor(maxText);
  const invalid = roleErrors.length > 0 || maxValue === null || editing !== null;
  // Anche un campo con testo non ancora valido conta come modifica: «Annulla modifiche» resta disponibile.
  const textDirty = maxText !== String(saved.maxMultiplier) || MULTIPLIER_ROLES.some((r) => roleText[r] !== (saved.roles[r] ? String(saved.roles[r]) : ''));
  const dirty = !sameMultipliers(draft, saved) || textDirty;
  const reset = (m: MultiplierSettings) => {
    setDraft(m);
    setRoleText(Object.fromEntries(MULTIPLIER_ROLES.map((r) => [r, m.roles[r] ? String(m.roles[r]) : ''])) as Record<MultiplierRole, string>);
    setMaxText(String(m.maxMultiplier));
    setEditing(null);
    setWinError('');
  };
  const setRole = (r: MultiplierRole, text: string) => {
    setRoleText({ ...roleText, [r]: text });
    const f = text.trim() ? parseFactor(text) : 1;
    const roles = { ...draft.roles };
    if (f !== null && f > 1) roles[r] = f;
    else delete roles[r];
    setDraft({ ...draft, roles });
  };
  const setMax = (text: string) => {
    setMaxText(text);
    const f = parseFactor(text);
    if (f !== null) setDraft({ ...draft, maxMultiplier: f });
  };
  const commitWindow = () => {
    if (!editing) return;
    const w = windowFromDraft(editing);
    if ('error' in w) return setWinError(w.error);
    const r = upsertWindow(draft.windows, w.window);
    if ('error' in r) return setWinError(r.error);
    setDraft({ ...draft, windows: r.windows });
    setEditing(null);
    setWinError('');
  };
  const save = () =>
    run('mult', async () => {
      const r = await api.put<CommunitySettings>('/api/v1/community/settings', multipliersPayload(draft));
      reset(readMultipliers(r));
      await qc.invalidateQueries({ queryKey: ['community'] });
    }, 'Moltiplicatori salvati');

  const at = localDateTimeToMs(pv.at);
  const p = at === null ? null : previewFactor(draft, { roles: pv.roles, source: pv.source, at });
  const base = pv.source === 'chat' ? settings.earning.chatPoints : settings.earning.bonuses[pv.source];
  const tz = browserTz();

  return (
    <Card
      className="lg:col-span-2"
      title="Moltiplicatori"
      description="Aumentano i punti di chat, follow e raid per ruolo o durante finestre a tempo. Fattore finale = ruolo più alto × finestra attiva più alta, entro il tetto globale."
      action={dirty ? <Badge tone="warn" className="whitespace-nowrap">Modifiche non salvate</Badge> : draft.enabled ? <Badge tone="ok">attivi</Badge> : <Badge>spenti</Badge>}
    >
      <Notice tone="info" title="Cosa non viene mai moltiplicato">
        Bits, donazioni, superchat, abbonamenti (sub, resub, gift sub, membership) e Channel Points restano sempre all’importo base, e l’XP non è mai moltiplicato. Il tetto giornaliero dei punti di chat ({settings.earning.dailyCap > 0 ? settings.earning.dailyCap : 'nessuno'}) si applica dopo il moltiplicatore e segue il giorno locale del server, che può avere un fuso diverso dal tuo browser.
      </Notice>
      <div className="my-3 flex flex-wrap items-end gap-4">
        <Toggle checked={draft.enabled} onChange={(v) => !disabled && setDraft({ ...draft, enabled: v })} label="Moltiplicatori attivi" hint="Spenti per impostazione predefinita: spenti, i punti restano quelli di base." />
        <div className="w-40">
          <Field label="Tetto globale" hint="da 1 a 10">
            <Input aria-label="Tetto globale" inputMode="decimal" value={maxText} disabled={disabled} onChange={(ev) => setMax(ev.target.value)} aria-invalid={maxValue === null} />
          </Field>
        </div>
      </div>
      {maxValue === null && <div className="mb-2 text-xs text-bad">Il tetto globale va da 1 a 10.</div>}

      <div className="text-[13px] font-semibold text-muted">Fattore per ruolo (solo messaggi in chat: follow e raid non portano ruoli)</div>
      <div className="mt-1 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {MULTIPLIER_ROLES.map((r) => (
          <Field key={r} label={ROLE_LABEL[r]} hint={r === 'subscriber' ? 'qualsiasi tier' : 'vuoto = ×1'}>
            <Input aria-label={`Fattore ${ROLE_LABEL[r]}`} inputMode="decimal" placeholder="1" value={roleText[r]} disabled={disabled} onChange={(ev) => setRole(r, ev.target.value)} aria-invalid={roleErrors.includes(r)} />
          </Field>
        ))}
      </div>
      {roleErrors.length > 0 && <div className="mt-1 text-xs text-bad">I fattori vanno da 1 a 10 (due decimali).</div>}

      <div className="mt-4 flex items-center justify-between">
        <div className="text-[13px] font-semibold text-muted">
          Finestre a tempo ({draft.windows.length}/{MAX_WINDOWS}) · orari nel fuso del browser ({tz})
        </div>
        {!disabled && (
          <Button className="!px-2" disabled={editing !== null || draft.windows.length >= MAX_WINDOWS} title={draft.windows.length >= MAX_WINDOWS ? `Al massimo ${MAX_WINDOWS} finestre` : undefined} onClick={() => (setEditing({ ...EMPTY_WINDOW }), setWinError(''))}>
            <Plus className="h-4 w-4" /> Nuova finestra
          </Button>
        )}
      </div>
      <div className="mt-1 space-y-1 text-sm">
        {draft.windows.map((w) => (
          <div key={w.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-3 py-2">
            <span>
              <b>{w.name}</b> <Badge tone="violet">{formatFactor(w.factor)}</Badge>{' '}
              <span className="text-muted">
                {new Date(w.start).toLocaleString()} → {new Date(w.end).toLocaleString()} · {w.sources.length ? w.sources.map((x) => SOURCE_LABEL[x]).join(', ') : 'chat, follow e raid'}
              </span>
            </span>
            {!disabled && (
              <span className="flex gap-1">
                <Button className="!px-2" aria-label={`Modifica ${w.name}`} disabled={editing !== null} onClick={() => (setEditing(draftFromWindow(w)), setWinError(''))}><Pencil className="h-3.5 w-3.5" /></Button>
                <Button className="!px-2" aria-label={`Elimina ${w.name}`} disabled={editing !== null} onClick={() => setDraft({ ...draft, windows: removeWindow(draft.windows, w.id) })}><Trash2 className="h-3.5 w-3.5" /></Button>
              </span>
            )}
          </div>
        ))}
        {!draft.windows.length && !editing && <div className="text-faint">Nessuna finestra.</div>}
      </div>
      {editing && (
        <div className="mt-2 rounded-lg border border-violet/40 p-3" role="group" aria-label="Finestra in modifica">
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label="Nome"><Input value={editing.name} maxLength={MULTIPLIER_LIMITS.maxWindowName} onChange={(ev) => setEditing({ ...editing, name: ev.target.value })} placeholder="Maratona" /></Field>
            <Field label="Inizio (incluso)"><Input type="datetime-local" value={editing.start} onChange={(ev) => setEditing({ ...editing, start: ev.target.value })} /></Field>
            <Field label="Fine (esclusa)"><Input type="datetime-local" value={editing.end} onChange={(ev) => setEditing({ ...editing, end: ev.target.value })} /></Field>
            <Field label="Fattore" hint="da 1 a 10"><Input inputMode="decimal" value={editing.factor} onChange={(ev) => setEditing({ ...editing, factor: ev.target.value })} /></Field>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-4 text-sm">
            <span className="text-muted">Fonti (nessuna = tutte e tre):</span>
            {MULTIPLIER_SOURCES.map((src) => (
              <label key={src} className="flex items-center gap-1.5">
                <input type="checkbox" className="size-4 accent-violet" checked={editing.sources.includes(src)} onChange={(ev) => setEditing({ ...editing, sources: ev.target.checked ? [...editing.sources, src] : editing.sources.filter((x) => x !== src) })} />
                {SOURCE_LABEL[src]}
              </label>
            ))}
          </div>
          {winError && <div className="mt-2 text-xs text-bad" role="alert">{winError}</div>}
          <div className="mt-2 flex gap-2">
            <Button variant="primary" onClick={commitWindow}>{editing.id ? 'Aggiorna finestra' : 'Aggiungi finestra'}</Button>
            <Button onClick={() => (setEditing(null), setWinError(''))}>Annulla</Button>
          </div>
        </div>
      )}

      <div className="mt-4 rounded-lg border border-line p-3">
        <div className="text-[13px] font-semibold text-muted">Anteprima (con le impostazioni in bozza)</div>
        <div className="mt-2 flex flex-wrap items-end gap-4 text-sm">
          <div className="flex flex-wrap gap-3">
            {MULTIPLIER_ROLES.map((r) => (
              <label key={r} className="flex items-center gap-1.5">
                <input type="checkbox" className="size-4 accent-violet" checked={pv.roles.includes(r)} onChange={(ev) => setPv({ ...pv, roles: ev.target.checked ? [...pv.roles, r] : pv.roles.filter((x) => x !== r) })} />
                {ROLE_LABEL[r]}
              </label>
            ))}
          </div>
          <div className="w-32">
            <Field label="Fonte">
              <Select aria-label="Fonte dell’anteprima" value={pv.source} onChange={(ev) => setPv({ ...pv, source: ev.target.value as MultiplierSource })}>
                {MULTIPLIER_SOURCES.map((src) => <option key={src} value={src}>{SOURCE_LABEL[src]}</option>)}
              </Select>
            </Field>
          </div>
          <div className="w-56">
            <Field label="Istante"><Input type="datetime-local" aria-label="Istante dell’anteprima" value={pv.at} onChange={(ev) => setPv({ ...pv, at: ev.target.value })} /></Field>
          </div>
        </div>
        <div className="mt-2 text-sm" aria-live="polite">
          {p === null ? (
            <span className="text-bad">Istante non valido.</span>
          ) : (
            <>
              Fattore <b>{formatFactor(p.hundredths / 100)}</b>
              {p.role && <> · ruolo {ROLE_LABEL[p.role]}</>}
              {p.window && <> · finestra «{p.window}»</>}
              {p.capped && <> · limitato dal tetto globale</>}
              {!draft.enabled && <> · moltiplicatori spenti</>} — {base} → <b>{previewPoints(base, p)}</b> punti{pv.source === 'chat' && settings.earning.dailyCap > 0 ? ', poi il tetto giornaliero' : ''}; XP invariato.
            </>
          )}
        </div>
      </div>

      {!disabled && (
        <div className="mt-3 flex gap-2">
          <Button variant="primary" disabled={!dirty || invalid} loading={busy === 'mult'} onClick={() => void save()}>Salva moltiplicatori</Button>
          <Button disabled={!dirty} onClick={() => reset(saved)}>Annulla modifiche</Button>
          {editing && <span className="self-center text-xs text-faint">Completa o annulla la finestra in modifica prima di salvare.</span>}
        </div>
      )}
    </Card>
  );
}

/**
 * Punti per permanenza (Step 4.4.4). Bozza locale come per i moltiplicatori: «Salva» invia solo la
 * sezione `presence`, le altre impostazioni Community non cambiano. In caso di errore la bozza resta.
 * Nessun timer: il motore accredita al messaggio successivo dello stesso utente (Step 4.4.2, D-39).
 */
function PresenceCard({ settings, disabled }: { settings: CommunitySettings; disabled: boolean }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const saved = useMemo(() => readPresence(settings), [settings]);
  const [enabled, setEnabled] = useState(saved.enabled);
  const [text, setText] = useState<PresenceText>(() => textFromPresence(saved));
  const errors = presenceErrors(text);
  const draft = presenceFromDraft(enabled, text);
  const dirty = presenceDirty(saved, enabled, text);
  const reset = (p: PresenceSettings) => {
    setEnabled(p.enabled);
    setText(textFromPresence(p));
  };
  const save = () =>
    draft &&
    run('presence', async () => {
      const r = await api.put<CommunitySettings>('/api/v1/community/settings', presencePayload(draft));
      reset(readPresence(r));
      await qc.invalidateQueries({ queryKey: ['community'] });
    }, 'Permanenza salvata');
  const shown = draft ?? saved;
  const chatCap = settings.earning.dailyCap;

  return (
    <Card
      className="lg:col-span-2"
      title="Permanenza in chat"
      description="Punti per il tempo passato in chat dagli spettatori attivi: il tempo tra due messaggi validi dello stesso utente, nella stessa live e sulla stessa piattaforma."
      action={dirty ? <Badge tone="warn" className="whitespace-nowrap">Modifiche non salvate</Badge> : saved.enabled ? <Badge tone="ok">attiva</Badge> : <Badge>spenta</Badge>}
    >
      {!saved.enabled && (
        <Notice tone="info" title="Disattivata">
          Nessun punto per permanenza viene assegnato finché non attivi l’interruttore e salvi. È spenta per impostazione predefinita.
        </Notice>
      )}
      <ul className="my-3 list-disc space-y-1 pl-5 text-sm text-muted">
        <li>
          I punti arrivano al <b>messaggio successivo</b> dello stesso utente, per il tempo trascorso dal precedente, in blocchi da 5 minuti; la frazione avanza al messaggio dopo. Se tra due messaggi passa più della soglia di inattività, quel tempo non conta.
        </li>
        <li>
          <b>Chi guarda senza scrivere non matura punti</b>: non c’è un conteggio degli spettatori né un timer.
        </li>
        <li>Valgono gli stessi filtri dei punti di chat (utenti bloccati ed esclusi, bot, comandi, messaggi ripetuti o troppo corti), ma non l’intervallo minimo tra messaggi.</li>
        <li>
          Su Twitch conta solo la chat durante una live, riconosciuta dagli eventi di inizio e fine diretta (al massimo 12 ore); su YouTube conta la chat della diretta letta dal connettore (al massimo 12 ore per spettatore).
        </li>
        <li>
          La permanenza <b>non assegna XP</b> e <b>non applica moltiplicatori</b>. I suoi tetti sono separati dal tetto giornaliero dei punti di chat ({chatCap > 0 ? chatCap : 'nessuno'}): uno non consuma l’altro. Il giorno è quello locale del server; il tempo oltre un tetto è perso.
        </li>
      </ul>
      <div className="mb-3">
        <Toggle checked={enabled} onChange={(v) => !disabled && setEnabled(v)} label="Permanenza attiva" hint="Spenta per impostazione predefinita." />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {PRESENCE_FIELDS.map((f) => (
          <Field key={f.key} label={f.label} hint={`${f.unit}, da ${f.min.toLocaleString('it-IT')} a ${f.max.toLocaleString('it-IT')}`}>
            <Input aria-label={f.label} inputMode="numeric" value={text[f.key]} disabled={disabled} onChange={(ev) => setText({ ...text, [f.key]: ev.target.value })} aria-invalid={errors.includes(f.key)} />
          </Field>
        ))}
      </div>
      {errors.length > 0 && (
        <div className="mt-1 space-y-0.5 text-xs text-bad" role="alert">
          {errors.map((k) => (
            <div key={k}>{PRESENCE_FIELDS.find((f) => f.key === k)!.label}: {fieldError(k).toLowerCase()}.</div>
          ))}
        </div>
      )}
      <div className="mt-3 text-sm text-muted" aria-live="polite">
        Con questi valori: al massimo <b>{pointsPerHour(shown)}</b> punti per ogni ora di chat continua, fino a <b>{shown.liveCap.toLocaleString('it-IT')}</b> per live e <b>{shown.dailyCap.toLocaleString('it-IT')}</b> al giorno.
        {shown.liveCap > shown.dailyCap && <> Il tetto per live supera quello giornaliero: nello stesso giorno ci si ferma prima al tetto giornaliero.</>}
      </div>
      {!disabled && (
        <div className="mt-3 flex gap-2">
          <Button variant="primary" disabled={!dirty || draft === null} loading={busy === 'presence'} onClick={() => void save()}>Salva permanenza</Button>
          <Button disabled={!dirty} onClick={() => reset(saved)}>Annulla modifiche</Button>
        </div>
      )}
    </Card>
  );
}

function UsersTab() {
  const [search, setSearch] = useState('');
  const [by, setBy] = useState('points');
  const [open, setOpen] = useState<string | null>(null);
  const list = useQuery({ queryKey: ['community', 'profiles', search], queryFn: () => api.get<CommunityProfileDto[]>(`/api/v1/community/profiles?limit=100${search ? `&search=${encodeURIComponent(search)}` : ''}`) });
  const top = useQuery({ queryKey: ['community', 'top', by], queryFn: () => api.get<{ user: string; displayName: string; value: number }[]>(`/api/v1/community/leaderboard?by=${by}&limit=10${by === 'earned' ? '&period=week' : ''}`) });
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card title="Spettatori" action={<Input placeholder="Cerca…" value={search} onChange={(e) => setSearch(e.target.value)} className="w-48" />}>
        {!list.data?.length ? (
          <Empty title="Nessuno spettatore">I profili nascono con il primo messaggio in chat (con il modulo attivo).</Empty>
        ) : (
          <table className="w-full text-sm [&_td]:px-1.5 [&_th]:px-1.5 [&_th]:font-medium">
            <thead className="text-left text-muted"><tr><th>Utente</th><th className="text-right">Punti</th><th className="text-right">Livello</th><th className="text-right">Messaggi</th><th>Badge</th></tr></thead>
            <tbody>
              {list.data.map((p) => (
                <tr key={p.user} className="cursor-pointer border-t border-line hover:bg-white/5" onClick={() => setOpen(p.user)}>
                  <td className="py-1"><button type="button" className="text-left hover:underline" aria-label={`Apri il profilo ${p.user}`} onClick={(e) => { e.stopPropagation(); setOpen(p.user); }}>{p.displayName}</button> <span className="text-xs text-faint">{p.user.split(':')[0]}</span></td>
                  <td className="text-right tabular-nums">{p.points}</td>
                  <td className="text-right tabular-nums">{p.level}</td>
                  <td className="text-right tabular-nums">{p.messages}</td>
                  <td>{p.badges.map((b) => b.icon).join(' ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Classifica" action={<Select value={by} onChange={(e) => setBy(e.target.value)} className="w-40"><option value="points">Punti</option><option value="xp">XP</option><option value="messages">Messaggi</option><option value="earned">Guadagnati (settimana)</option></Select>}>
        <ol className="space-y-1 text-sm">
          {top.data?.map((r, i) => (
            <li key={r.user} className="flex justify-between"><span><Trophy className="mr-1 inline h-3.5 w-3.5 text-muted" />{i + 1}. {r.displayName}</span><span className="tabular-nums">{r.value}</span></li>
          ))}
        </ol>
      </Card>
      {open && <ProfileModal key={open} user={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function ProfileModal({ user, onClose }: { user: string; onClose: () => void }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run, busy } = useRun();
  const q = useQuery({ queryKey: ['community', 'profile', user], queryFn: () => api.get<{ profile: CommunityProfileDto; ledger: LedgerEntry[]; redemptions: RedemptionDto[] }>(`/api/v1/community/profiles/${encodeURIComponent(user)}`) });
  const [delta, setDelta] = useState(0);
  const [currency, setCurrency] = useState<'points' | 'xp'>('points');
  const [reason, setReason] = useState('');
  const p = q.data?.profile;
  const [adjusting, setAdjusting] = useState<AdjustActivity>('idle');
  const unsaved = adjusting === 'editing' || delta !== 0 || reason !== '';
  return (
    <Modal title={p ? `${p.displayName} · livello ${p.level}` : user} onClose={onClose} managed escape={adjusting === 'sending' || busy ? 'off' : unsaved ? 'confirm' : 'close'}>
      {q.isPending && <p role="status" className="text-sm text-muted">Caricamento del profilo…</p>}
      {q.isError && <LoadError error={q.error} retry={() => void q.refetch()} busy={q.isFetching} />}
      {p && (
        <div className="space-y-3 text-sm">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="Punti" value={p.points} />
            <Stat label="XP" value={p.xp} sub={`${p.xpToNext} al prossimo`} />
            <Stat label="Serie" value={`${p.streakDays} g`} />
            <Stat label="Quest" value={p.quests} />
          </div>
          <div>{p.badges.map((b) => <Badge key={b.id} className="mr-1">{b.icon} {b.name}</Badge>)}</div>
          {can.adjust && (
            <div className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
              <Field label="Correzione"><Input type="number" value={delta} onChange={(e) => setDelta(Number(e.target.value))} className="w-28" /></Field>
              <Select value={currency} onChange={(e) => setCurrency(e.target.value as 'points' | 'xp')} className="w-24"><option value="points">punti</option><option value="xp">XP</option></Select>
              <Field label="Motivo (obbligatorio, va nel registro)"><Input value={reason} onChange={(e) => setReason(e.target.value)} className="w-56" /></Field>
              <Button variant="primary" disabled={!delta || reason.trim().length < 3} loading={busy === 'adj'} onClick={() => void run('adj', async () => { await api.post(`/api/v1/community/profiles/${encodeURIComponent(user)}/adjust`, { currency, delta, reason }); setDelta(0); setReason(''); await qc.invalidateQueries({ queryKey: ['community'] }); }, 'Correzione registrata')}>Applica</Button>
            </div>
          )}
          <ProfileInventory user={user} can={can} onAdjusting={setAdjusting} />
          <div className="overflow-x-auto border-t border-line pt-3"><LedgerTable rows={q.data?.ledger ?? []} /></div>
        </div>
      )}
    </Modal>
  );
}

function LedgerTable({ rows }: { rows: LedgerEntry[] }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run } = useRun();
  const reverse = (id: string) => {
    const reason = window.prompt('Motivo dello storno (va nel registro e nell’audit):');
    if (!reason || reason.trim().length < 3) return;
    void run('rev', async () => {
      await api.post(`/api/v1/community/ledger/${id}/reverse`, { reason: reason.trim() });
      await qc.invalidateQueries({ queryKey: ['community'] });
    }, 'Movimento stornato');
  };
  if (!rows.length) return <Empty title="Nessun movimento" />;
  return (
    <table className="w-full text-sm [&_td]:px-1.5 [&_th]:px-1.5 [&_th]:font-medium">
      <thead className="text-left text-muted"><tr><th>Quando</th><th>Utente</th><th>Tipo</th><th className="text-right">Variazione</th><th className="text-right">Saldo</th><th>Motivo</th><th /></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id} className="border-t border-line">
            <td className="py-1 text-xs text-muted">{when(r.createdAt)}</td>
            <td>{r.user.split(':').pop()}</td>
            <td><Badge tone={r.kind === 'reversal' ? 'warn' : r.delta > 0 ? 'ok' : 'neutral'}>{KIND_LABEL[r.kind] ?? r.kind}{r.currency === 'xp' ? ' XP' : ''}</Badge></td>
            <td className="text-right tabular-nums">{r.delta > 0 ? '+' : ''}{r.delta}</td>
            <td className="text-right tabular-nums">{r.balanceAfter}</td>
            <td className="text-xs">{r.reason}{r.actor ? ` · ${r.actor}` : ''}{r.reversedBy ? ' · stornato' : ''}</td>
            <td>{can.adjust && !r.reversedBy && !['reversal', 'opening', 'reset'].includes(r.kind) && <Button className="!px-2" title="Storna" onClick={() => reverse(r.id)}><Undo2 className="h-3.5 w-3.5" /></Button>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function LedgerTab() {
  const [f, setF] = useState<LedgerFilters>(EMPTY_LEDGER_FILTERS);
  const set = (p: Partial<LedgerFilters>) => setF((x) => ({ ...x, ...p }));
  const range = ledgerRange(f);
  // Paginazione a cursore: ogni pagina parte dall'id dell'ultima riga della precedente.
  const q = useInfiniteQuery({
    queryKey: ['community', 'ledger', f],
    initialPageParam: '',
    enabled: !range.error,
    queryFn: ({ pageParam }) => api.get<LedgerEntry[]>(ledgerUrl(f, pageParam || undefined)),
    getNextPageParam: (last) => (last.length === LEDGER_PAGE ? last[last.length - 1]!.id : undefined),
  });
  const rows = q.data?.pages.flat() ?? [];
  const filtered = Object.values(f).some(Boolean);
  return (
    <Card title="Registro delle transazioni" description="Ogni variazione di punti o XP, dalla più recente. Le righe non si modificano: una correzione è uno storno tracciato.">
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <Input placeholder="Utente (login o piattaforma:login)" aria-label="Utente" value={f.user} onChange={(e) => set({ user: e.target.value.trim().toLowerCase() })} className="w-56" />
        <Select aria-label="Valuta" value={f.currency} onChange={(e) => set({ currency: e.target.value as LedgerFilters['currency'] })} className="w-32">
          <option value="">Punti e XP</option>
          <option value="points">Punti</option>
          <option value="xp">XP</option>
        </Select>
        <Select aria-label="Tipo" value={f.kind} onChange={(e) => set({ kind: e.target.value })} className="w-40">
          <option value="">Tutti i tipi</option>
          {Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
        <label className="flex items-center gap-1 text-xs text-muted">dal <Input type="date" aria-label="Dal giorno" value={f.from} onChange={(e) => set({ from: e.target.value })} className="w-40" /></label>
        <label className="flex items-center gap-1 text-xs text-muted">al <Input type="date" aria-label="Al giorno" value={f.to} onChange={(e) => set({ to: e.target.value })} className="w-40" /></label>
        {filtered && <Button onClick={() => setF(EMPTY_LEDGER_FILTERS)}>Azzera filtri</Button>}
      </div>
      {range.error ? (
        <Notice tone="warn" title={range.error} />
      ) : (
        <>
          <LedgerTable rows={rows} />
          {q.hasNextPage && (
            <div className="mt-3 text-center">
              <Button onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>Carica altri</Button>
            </div>
          )}
          {rows.length > 0 && <p className="mt-2 text-xs text-faint">{rows.length} movimenti caricati · date nel fuso orario del browser</p>}
        </>
      )}
    </Card>
  );
}

function ShopTab({ items }: { items: ShopItem[] }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run } = useRun();
  const [edit, setEdit] = useState<Partial<ShopItem> | null>(null);
  const catalog = useCatalog();
  const pending = useQuery({ queryKey: ['community', 'redemptions'], queryFn: () => api.get<RedemptionDto[]>('/api/v1/community/redemptions?limit=100') });
  const op = (id: string, o: 'fulfil' | 'refund') => void run(o, async () => { await api.post(`/api/v1/community/redemptions/${id}/${o}`, {}); await qc.invalidateQueries({ queryKey: ['community'] }); }, o === 'fulfil' ? 'Segnato come consegnato' : 'Rimborsato');
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Premi" action={can.write && <Button onClick={() => setEdit({ name: '', cost: 100, stock: null, perUserLimit: 0, perUserWindow: 'day', cooldownSec: 0, minLevel: 1, roles: [], fulfil: { kind: 'manual' }, enabled: true })}><Plus className="h-4 w-4" /> Nuovo</Button>}>
        {!items.length ? <Empty icon={<Gift />} title="Nessun premio">Crea un premio: si riscatta con !buy &lt;nome&gt;.</Empty> : (
          <div className="space-y-1 text-sm">
            {items.map((i) => (
              <div key={i.id} className="flex items-center justify-between border-t border-line py-1">
                <span className="min-w-0">{i.enabled ? '' : '⏸ '}{i.name} <span className="text-faint">· {i.fulfil.kind === 'manual' ? 'manuale' : i.fulfil.kind === 'action' ? 'azione' : i.fulfil.kind === 'items' ? 'oggetti' : 'suono'}{i.stock !== null ? ` · scorta ${i.stock}` : ''}</span>{i.fulfil.kind === 'items' && <GrantList grants={i.fulfil.grants} catalog={catalog.data?.items} />}</span>
                <span className="flex items-center gap-2"><Badge>{i.cost}</Badge>{can.write && <><Button className="!px-2" onClick={() => setEdit(i)}>Modifica</Button><Button className="!px-2" onClick={() => void run('del', async () => { await api.del(`/api/v1/community/items/${i.id}`); await qc.invalidateQueries({ queryKey: ['community'] }); })}><Trash2 className="h-3.5 w-3.5" /></Button></>}</span>
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card title="Riscatti" description="I premi «manuali» restano in attesa finché un moderatore li consegna o li rimborsa.">
        {!pending.data?.length ? <Empty title="Nessun riscatto" /> : (
          <div className="space-y-1 text-sm">
            {pending.data.map((r) => (
              <div key={r.id} className="flex items-center justify-between border-t border-line py-1">
                <span>{r.displayName}: {r.itemName} <span className="text-xs text-faint">{when(r.createdAt)}{r.input ? ` · «${r.input}»` : ''}</span></span>
                <span className="flex items-center gap-1">
                  <Badge tone={r.status === 'pending' ? 'cyan' : r.status === 'fulfilled' ? 'ok' : 'warn'}>{r.status === 'pending' ? 'in attesa' : r.status === 'fulfilled' ? 'consegnato' : 'rimborsato'}</Badge>
                  {can.operate && r.status === 'pending' && <Button className="!px-2" onClick={() => op(r.id, 'fulfil')}>Consegnato</Button>}
                  {isDeliveredInventory(r) ? <span className="text-xs text-muted">non rimborsabile</span> : can.operate && r.status !== 'refunded' && <Button className="!px-2" title="Rimborsa" onClick={() => op(r.id, 'refund')}><RotateCcw className="h-3.5 w-3.5" /></Button>}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>
      {edit && <ItemModal item={edit} onClose={() => setEdit(null)} />}
    </div>
  );
}

function ItemModal({ item, onClose }: { item: Partial<ShopItem>; onClose: () => void }) {
  const qc = useQueryClient();
  const { run, busy } = useRun();
  const [v, setV] = useState(item);
  const catalog = useCatalog();
  // Fuori da `v`: cambiare tipo di consegna e tornare indietro non perde gli oggetti scelti.
  const [initialGrants] = useState<GrantDraft[]>(() => (item.fulfil?.grants ?? []).map((g) => ({ itemId: g.itemId, quantity: String(g.quantity) })));
  const [grants, setGrants] = useState(initialGrants);
  const [grantError, setGrantError] = useState<string | null>(null);
  const save = () => {
    let body: Partial<ShopItem> = v;
    if (v.fulfil?.kind === 'items') {
      const g = grantsFromDraft(grants, catalog.data?.items, v.enabled !== false);
      if ('error' in g) return setGrantError(g.error);
      body = { ...v, fulfil: { kind: 'items', grants: g.grants } };
    }
    setGrantError(null);
    void run('save', async () => { await api.put(`/api/v1/community/items/${v.id ?? 'new'}`, body); await qc.invalidateQueries({ queryKey: ['community'] }); onClose(); }, 'Premio salvato');
  };
  const set = (p: Partial<ShopItem>) => setV((x) => ({ ...x, ...p }));
  return (
    <Modal title={item.id ? 'Modifica premio' : 'Nuovo premio'} onClose={onClose} managed escape={busy ? 'off' : v !== item || grants !== initialGrants ? 'confirm' : 'close'}>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Nome"><Input value={v.name ?? ''} maxLength={60} onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field label="Costo"><Input type="number" min={0} value={v.cost ?? 0} onChange={(e) => set({ cost: Number(e.target.value) })} /></Field>
        <Field label="Scorta" hint="vuoto = illimitata"><Input type="number" min={0} value={v.stock ?? ''} onChange={(e) => set({ stock: e.target.value === '' ? null : Number(e.target.value) })} /></Field>
        <Field label="Livello minimo"><Input type="number" min={1} value={v.minLevel ?? 1} onChange={(e) => set({ minLevel: Number(e.target.value) })} /></Field>
        <Field label="Limite per utente" hint="0 = nessuno"><Input type="number" min={0} value={v.perUserLimit ?? 0} onChange={(e) => set({ perUserLimit: Number(e.target.value) })} /></Field>
        <Field label="Finestra del limite"><Select value={v.perUserWindow ?? 'day'} onChange={(e) => set({ perUserWindow: e.target.value as ShopItem['perUserWindow'] })}><option value="day">giorno</option><option value="week">settimana</option><option value="ever">sempre</option></Select></Field>
        <Field label="Cooldown per utente (s)"><Input type="number" min={0} value={v.cooldownSec ?? 0} onChange={(e) => set({ cooldownSec: Number(e.target.value) })} /></Field>
        <Field label="Consegna"><Select value={v.fulfil?.kind ?? 'manual'} onChange={(e) => set({ fulfil: { kind: e.target.value as 'manual' } })}><option value="manual">manuale (coda dei moderatori)</option><option value="action">esegue un’azione</option><option value="sound">riproduce un suono</option><option value="items">consegna oggetti dell’inventario</option></Select></Field>
        {v.fulfil?.kind === 'action' && <Field label="Id dell’azione"><Input value={v.fulfil.actionId ?? ''} onChange={(e) => set({ fulfil: { kind: 'action', actionId: e.target.value } })} /></Field>}
        {v.fulfil?.kind === 'sound' && <Field label="Id del suono"><Input value={v.fulfil.soundId ?? ''} onChange={(e) => set({ fulfil: { kind: 'sound', soundId: e.target.value } })} /></Field>}
        {v.fulfil?.kind === 'items' && <div className="col-span-2"><GrantsEditor rows={grants} onChange={(x) => { setGrants(x); setGrantError(null); }} catalog={catalog.data?.items} loading={catalog.isPending} error={grantError} /></div>}
        <div className="col-span-2"><Toggle checked={v.enabled !== false} onChange={(x) => set({ enabled: x })} label="Attivo" /></div>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={onClose}>Annulla</Button>
        <Button variant="primary" loading={busy === 'save'} onClick={save}>Salva</Button>
      </div>
    </Modal>
  );
}

function ProgressTab({ badges, quests }: { badges: BadgeDef[]; quests: QuestDef[] }) {
  const qc = useQueryClient();
  const can = useCan();
  const { run } = useRun();
  const [b, setB] = useState({ name: '', icon: '🏅', metric: 'messages', threshold: 100 });
  const [q, setQ] = useState({ name: '', period: 'daily', metric: 'messages', goal: 10, rewardPoints: 50, rewardXp: 0 });
  const refresh = () => qc.invalidateQueries({ queryKey: ['community'] });
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Badge e achievement" description="Assegnati una sola volta quando un contatore raggiunge la soglia.">
        {badges.map((x) => (
          <div key={x.id} className="flex items-center justify-between border-t border-line py-1 text-sm">
            <span>{x.icon} {x.name} <span className="text-faint">· {METRIC_LABEL[x.metric]} ≥ {x.threshold}</span></span>
            {can.write && <Button className="!px-2" onClick={() => void run('d', async () => { await api.del(`/api/v1/community/badges/${x.id}`); await refresh(); })}><Trash2 className="h-3.5 w-3.5" /></Button>}
          </div>
        ))}
        {can.write && (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <Field label="Icona"><Input value={b.icon} maxLength={4} onChange={(e) => setB({ ...b, icon: e.target.value })} className="w-14" /></Field>
            <Field label="Nome"><Input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} className="w-40" /></Field>
            <Field label="Metrica"><Select value={b.metric} onChange={(e) => setB({ ...b, metric: e.target.value })}>{BADGE_METRICS.map((m) => <option key={m} value={m}>{METRIC_LABEL[m]}</option>)}</Select></Field>
            <Field label="Soglia"><Input type="number" min={1} value={b.threshold} onChange={(e) => setB({ ...b, threshold: Number(e.target.value) })} className="w-24" /></Field>
            <Button disabled={!b.name.trim()} onClick={() => void run('b', async () => { await api.put('/api/v1/community/badges/new', b); setB({ ...b, name: '' }); await refresh(); }, 'Badge creato')}><Plus className="h-4 w-4" /></Button>
          </div>
        )}
      </Card>
      <Card title="Quest" description="Giornaliere e settimanali ripartono a ogni periodo; il premio si paga una sola volta per periodo.">
        {quests.map((x) => (
          <div key={x.id} className="flex items-center justify-between border-t border-line py-1 text-sm">
            <span>{x.name} <span className="text-faint">· {x.period === 'daily' ? 'giornaliera' : x.period === 'weekly' ? 'settimanale' : 'personalizzata'} · {METRIC_LABEL[x.metric]} {x.goal} → {x.rewardPoints} punti{x.rewardXp ? ` + ${x.rewardXp} XP` : ''}</span></span>
            {can.write && <Button className="!px-2" onClick={() => void run('d', async () => { await api.del(`/api/v1/community/quests/${x.id}`); await refresh(); })}><Trash2 className="h-3.5 w-3.5" /></Button>}
          </div>
        ))}
        {can.write && (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <Field label="Nome"><Input value={q.name} onChange={(e) => setQ({ ...q, name: e.target.value })} className="w-40" /></Field>
            <Field label="Periodo"><Select value={q.period} onChange={(e) => setQ({ ...q, period: e.target.value })}><option value="daily">giornaliera</option><option value="weekly">settimanale</option></Select></Field>
            <Field label="Obiettivo"><Select value={q.metric} onChange={(e) => setQ({ ...q, metric: e.target.value })}>{QUEST_METRICS.map((m) => <option key={m} value={m}>{METRIC_LABEL[m]}</option>)}</Select></Field>
            <Field label="Quanti"><Input type="number" min={1} value={q.goal} onChange={(e) => setQ({ ...q, goal: Number(e.target.value) })} className="w-20" /></Field>
            <Field label="Punti"><Input type="number" min={0} value={q.rewardPoints} onChange={(e) => setQ({ ...q, rewardPoints: Number(e.target.value) })} className="w-20" /></Field>
            <Field label="XP"><Input type="number" min={0} value={q.rewardXp} onChange={(e) => setQ({ ...q, rewardXp: Number(e.target.value) })} className="w-20" /></Field>
            <Button disabled={!q.name.trim()} onClick={() => void run('q', async () => { await api.put('/api/v1/community/quests/new', q); setQ({ ...q, name: '' }); await refresh(); }, 'Quest creata')}><Plus className="h-4 w-4" /></Button>
          </div>
        )}
      </Card>
    </div>
  );
}

function GiveawaysTab() {
  const qc = useQueryClient();
  const can = useCan();
  const { run, busy } = useRun();
  const list = useQuery({ queryKey: ['community', 'giveaways'], queryFn: () => api.get<GiveawayDto[]>('/api/v1/community/giveaways'), refetchInterval: 5000 });
  const [g, setG] = useState({ title: '', cost: 0, winners: 1, subscriberTickets: 1, minutes: 0 });
  const op = (id: string, o: string, body: Record<string, unknown> = {}) => void run(o, async () => { await api.post(`/api/v1/community/giveaways/${id}/${o}`, body); await qc.invalidateQueries({ queryKey: ['community', 'giveaways'] }); });
  return (
    <div className="grid gap-4 lg:grid-cols-[360px_1fr]">
      {can.operate && (
        <Card title="Nuovo giveaway" description="Si partecipa con !join (comando da attivare). Estrazione casuale crittografica, pesata per biglietti.">
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2"><Field label="Titolo"><Input value={g.title} onChange={(e) => setG({ ...g, title: e.target.value })} /></Field></div>
            <Field label="Costo in punti"><Input type="number" min={0} value={g.cost} onChange={(e) => setG({ ...g, cost: Number(e.target.value) })} /></Field>
            <Field label="Vincitori"><Input type="number" min={1} max={50} value={g.winners} onChange={(e) => setG({ ...g, winners: Number(e.target.value) })} /></Field>
            <Field label="Biglietti abbonati"><Input type="number" min={1} max={10} value={g.subscriberTickets} onChange={(e) => setG({ ...g, subscriberTickets: Number(e.target.value) })} /></Field>
            <Field label="Chiusura (min)" hint="0 = manuale"><Input type="number" min={0} value={g.minutes} onChange={(e) => setG({ ...g, minutes: Number(e.target.value) })} /></Field>
          </div>
          <Button className="mt-3" variant="primary" disabled={!g.title.trim()} loading={busy === 'new'} onClick={() => void run('new', async () => { await api.post('/api/v1/community/giveaways', { title: g.title, cost: g.cost, winners: g.winners, subscriberTickets: g.subscriberTickets, ...(g.minutes ? { durationSec: g.minutes * 60 } : {}) }); setG({ ...g, title: '' }); await qc.invalidateQueries({ queryKey: ['community', 'giveaways'] }); }, 'Giveaway aperto')}>Apri</Button>
        </Card>
      )}
      <Card title="Giveaway">
        {!list.data?.length ? <Empty title="Nessun giveaway" /> : list.data.map((x) => (
          <div key={x.id} className="border-t border-line py-2 text-sm">
            <div className="flex items-center justify-between">
              <span><b>{x.title}</b> <Badge tone={x.status === 'open' ? 'ok' : 'neutral'}>{x.status}</Badge> <span className="text-faint">{x.entries} iscritti · {x.tickets} biglietti{x.cost ? ` · ${x.cost} punti` : ''}</span></span>
              {can.operate && (
                <span className="flex gap-1">
                  {x.status === 'open' && <Button className="!px-2" onClick={() => op(x.id, 'close')}>Chiudi</Button>}
                  {x.status !== 'cancelled' && <Button className="!px-2" variant="primary" onClick={() => op(x.id, 'draw')}><Dices className="h-3.5 w-3.5" /> Estrai</Button>}
                  {x.status !== 'cancelled' && !x.drawn.length && <Button className="!px-2" onClick={() => op(x.id, 'cancel')}>Annulla e rimborsa</Button>}
                </span>
              )}
            </div>
            {x.drawn.length > 0 && <div className="mt-1">{x.drawn.map((w) => <Badge key={w.user} tone={w.rerolled ? 'neutral' : 'violet'} className="mr-1">{w.rerolled ? <s>{w.displayName}</s> : w.displayName}{can.operate && !w.rerolled && <button type="button" className="ml-1 underline" onClick={() => op(x.id, 'reroll', { user: w.user })}>riestrai</button>}</Badge>)}</div>}
          </div>
        ))}
      </Card>
    </div>
  );
}

function PollsTab() {
  const qc = useQueryClient();
  const can = useCan();
  const { run, busy } = useRun();
  const list = useQuery({ queryKey: ['community', 'polls'], queryFn: () => api.get<PollDto[]>('/api/v1/community/polls'), refetchInterval: 3000 });
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState('');
  const [minutes, setMinutes] = useState(0);
  return (
    <div className="grid gap-4 lg:grid-cols-[360px_1fr]">
      {can.operate && (
        <Card title="Nuovo sondaggio" description="Un voto per spettatore con !vote <numero>.">
          <Field label="Domanda"><Input value={question} onChange={(e) => setQuestion(e.target.value)} /></Field>
          <Field label="Opzioni (una per riga, 2–10)"><Textarea rows={5} value={options} onChange={(e) => setOptions(e.target.value)} /></Field>
          <Field label="Durata (min)" hint="0 = chiusura manuale"><Input type="number" min={0} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} /></Field>
          <Button className="mt-2" variant="primary" loading={busy === 'p'} disabled={!question.trim()} onClick={() => void run('p', async () => { await api.post('/api/v1/community/polls', { question, options: options.split('\n').map((o) => o.trim()).filter(Boolean), ...(minutes ? { durationSec: minutes * 60 } : {}) }); setQuestion(''); setOptions(''); await qc.invalidateQueries({ queryKey: ['community', 'polls'] }); }, 'Sondaggio aperto')}>Apri</Button>
        </Card>
      )}
      <Card title="Sondaggi">
        {!list.data?.length ? <Empty title="Nessun sondaggio" /> : list.data.map((p) => (
          <div key={p.id} className="border-t border-line py-2 text-sm">
            <div className="flex items-center justify-between"><b>{p.question}</b><span className="flex items-center gap-2"><Badge tone={p.status === 'open' ? 'ok' : 'neutral'}>{p.status === 'open' ? 'aperto' : 'chiuso'}</Badge>{can.operate && p.status === 'open' && <Button className="!px-2" onClick={() => void run('c', async () => { await api.post(`/api/v1/community/polls/${p.id}/close`, {}); await qc.invalidateQueries({ queryKey: ['community', 'polls'] }); })}>Chiudi</Button>}</span></div>
            {p.options.map((o, i) => {
              const pct = p.total ? Math.round(((p.votes[i] ?? 0) * 100) / p.total) : 0;
              return (
                <div key={o} className="mt-1">
                  <div className="flex justify-between text-xs"><span>{i + 1}. {o}</span><span className="tabular-nums">{p.votes[i]} · {pct}%</span></div>
                  <div className="h-1.5 rounded bg-white/10"><div className="h-1.5 rounded bg-violet-400" style={{ width: `${pct}%` }} /></div>
                </div>
              );
            })}
          </div>
        ))}
      </Card>
    </div>
  );
}
