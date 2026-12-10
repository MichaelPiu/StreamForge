// Moltiplicatori Loyalty (Step 4.3.2): logica pura della sezione «Moltiplicatori» della pagina
// Community, senza React, verificata da test. Il motore vero è sul server (Step 4.3.1); qui si
// preparano le impostazioni da inviare e si calcola un'anteprima con le stesse regole.

import {
  DEFAULT_COMMUNITY_SETTINGS,
  MULTIPLIER_LIMITS,
  MULTIPLIER_ROLES,
  MULTIPLIER_SOURCES,
  type MultiplierRole,
  type MultiplierSettings,
  type MultiplierSource,
  type MultiplierWindow,
} from '@streamforge/shared';

/** Le sole fonti selezionabili: nessun'altra compare mai nell'interfaccia (M-2, D-39). */
export const SOURCE_LABEL: Readonly<Record<MultiplierSource, string>> = Object.freeze({ chat: 'Chat', follow: 'Follow', raid: 'Raid' });
export const ROLE_LABEL: Readonly<Record<MultiplierRole, string>> = Object.freeze({ broadcaster: 'Broadcaster', moderator: 'Moderatore', vip: 'VIP', subscriber: 'Abbonato' });
export const MAX_WINDOWS = MULTIPLIER_LIMITS.maxWindows;

const isSource = (s: unknown): s is MultiplierSource => typeof s === 'string' && (MULTIPLIER_SOURCES as readonly string[]).includes(s);

/** Impostazioni lette dal server; quelle salvate prima della 4.3 non hanno la sezione: default spenti. */
export function readMultipliers(s: { multipliers?: Partial<MultiplierSettings> | null } | null | undefined): MultiplierSettings {
  const d = DEFAULT_COMMUNITY_SETTINGS.multipliers;
  const m = s?.multipliers;
  if (!m || typeof m !== 'object') return structuredClone(d);
  const roles: MultiplierSettings['roles'] = {};
  for (const r of MULTIPLIER_ROLES) {
    const f = m.roles?.[r];
    if (typeof f === 'number' && Number.isFinite(f) && f > 1) roles[r] = f;
  }
  return {
    enabled: m.enabled === true,
    maxMultiplier: typeof m.maxMultiplier === 'number' && Number.isFinite(m.maxMultiplier) ? m.maxMultiplier : d.maxMultiplier,
    roles,
    windows: Array.isArray(m.windows) ? m.windows.map((w) => ({ ...w, sources: (w.sources ?? []).filter(isSource) })) : [],
  };
}

/** Fattore come lo accetta il server (M-7): numero da 1,00 a 10,00, troncato a due decimali; `null` se non valido. */
export function parseFactor(v: string | number): number | null {
  const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
  if (typeof v === 'string' && !v.trim()) return null;
  if (!Number.isFinite(n) || n < MULTIPLIER_LIMITS.minFactor || n > MULTIPLIER_LIMITS.maxFactor) return null;
  return Math.floor(n * 100 + 1e-9) / 100;
}

export const formatFactor = (f: number) => `×${String(Math.floor(f * 100 + 1e-9) / 100).replace('.', ',')}`;

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Data e ora del selettore `datetime-local` (fuso del browser) in ms UTC. `null` se il valore non
 * è valido, se la data non esiste o se l'ora cade nel salto dell'ora legale (es. 02:30 del giorno
 * in cui si passa dalle 02:00 alle 03:00). Nell'ora ripetuta d'autunno vale la prima occorrenza.
 */
export function localDateTimeToMs(v: string): number | null {
  const m = LOCAL.exec(v.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (h > 23 || mi > 59) return null;
  const t = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d || t.getHours() !== h || t.getMinutes() !== mi) return null;
  const ms = t.getTime();
  return ms >= 0 && ms <= MULTIPLIER_LIMITS.maxTimeMs ? ms : null;
}

/** ms UTC → valore per `datetime-local` nel fuso del browser. */
export function msToLocalDateTime(ms: number): string {
  const t = new Date(ms);
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

/** Finestra in modifica: date come testo del selettore, fattore come testo del campo. */
export interface WindowDraft {
  id?: string;
  name: string;
  start: string;
  end: string;
  factor: string;
  sources: MultiplierSource[];
}

export const EMPTY_WINDOW: WindowDraft = { name: '', start: '', end: '', factor: '2', sources: [] };

export function draftFromWindow(w: MultiplierWindow): WindowDraft {
  return { id: w.id, name: w.name, start: msToLocalDateTime(w.start), end: msToLocalDateTime(w.end), factor: String(w.factor), sources: w.sources.filter(isSource) };
}

/** Controlli della finestra prima di aggiungerla all'elenco (gli stessi del server, con messaggi in italiano). */
export function windowFromDraft(d: WindowDraft): { window: MultiplierWindow } | { error: string } {
  const name = d.name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').replace(/\s+/g, ' ').trim().slice(0, MULTIPLIER_LIMITS.maxWindowName);
  if (!name) return { error: 'Dai un nome alla finestra' };
  const start = localDateTimeToMs(d.start);
  const end = localDateTimeToMs(d.end);
  if (start === null) return { error: 'Inizio non valido (data inesistente o ora saltata dal cambio dell’ora legale)' };
  if (end === null) return { error: 'Fine non valida (data inesistente o ora saltata dal cambio dell’ora legale)' };
  if (start >= end) return { error: 'La fine deve essere successiva all’inizio' };
  const factor = parseFactor(d.factor);
  if (factor === null) return { error: 'Il fattore va da 1 a 10' };
  const sources = MULTIPLIER_SOURCES.filter((s) => d.sources.includes(s));
  return { window: { id: d.id ?? '', name, start, end, factor, sources } };
}

/**
 * Inserisce o sostituisce una finestra. Le nuove ricevono un id provvisorio unico (il server
 * conserva gli id validi e rigenera i duplicati). Oltre `MAX_WINDOWS` restituisce un errore.
 */
export function upsertWindow(list: MultiplierWindow[], w: MultiplierWindow): { windows: MultiplierWindow[] } | { error: string } {
  const i = w.id ? list.findIndex((x) => x.id === w.id) : -1;
  if (i >= 0) return { windows: list.map((x, j) => (j === i ? w : x)) };
  if (list.length >= MAX_WINDOWS) return { error: `Al massimo ${MAX_WINDOWS} finestre` };
  const used = new Set(list.map((x) => x.id));
  let n = list.length + 1;
  while (used.has(`w${n}`)) n++;
  return { windows: [...list, { ...w, id: `w${n}` }] };
}

export function removeWindow(list: MultiplierWindow[], id: string): MultiplierWindow[] {
  return list.filter((w) => w.id !== id);
}

/** Corpo per PUT /api/v1/community/settings: solo la sezione moltiplicatori, le altre impostazioni restano. */
export function multipliersPayload(m: MultiplierSettings): { multipliers: MultiplierSettings } {
  const roles: MultiplierSettings['roles'] = {};
  for (const r of MULTIPLIER_ROLES) {
    const f = m.roles[r];
    if (typeof f === 'number' && f > 1) roles[r] = f;
  }
  return {
    multipliers: {
      enabled: m.enabled,
      maxMultiplier: m.maxMultiplier,
      roles,
      windows: m.windows.slice(0, MAX_WINDOWS).map((w) => ({ id: w.id, name: w.name, start: w.start, end: w.end, factor: w.factor, sources: MULTIPLIER_SOURCES.filter((s) => w.sources.includes(s)) })),
    },
  };
}

export interface Preview {
  /** Fattore finale in centesimi (100 = ×1). */
  hundredths: number;
  role: MultiplierRole | null;
  window: string | null;
  /** Il prodotto ruolo × finestra supera il tetto globale. */
  capped: boolean;
}

const hundredths = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.floor(v * 100 + 1e-9), MULTIPLIER_LIMITS.minFactor * 100), MULTIPLIER_LIMITS.maxFactor * 100) : 100;

/**
 * Anteprima con le regole del motore (M-1): massimo tra i ruoli × massimo tra le finestre attive
 * all'istante `at` per la fonte scelta, limitato da `maxMultiplier`. Con i moltiplicatori spenti: ×1.
 * Follow e raid non portano ruoli, quindi per loro il ruolo non conta (M-4).
 */
export function previewFactor(m: MultiplierSettings, o: { roles: MultiplierRole[]; source: MultiplierSource; at: number }): Preview {
  const none: Preview = { hundredths: 100, role: null, window: null, capped: false };
  if (!m.enabled || !isSource(o.source)) return none;
  let role = 100;
  let roleName: MultiplierRole | null = null;
  if (o.source === 'chat') {
    for (const r of MULTIPLIER_ROLES) {
      if (!o.roles.includes(r)) continue;
      const f = hundredths(m.roles[r]);
      if (f > role) [role, roleName] = [f, r];
    }
  }
  let win = 100;
  let winName: string | null = null;
  for (const w of m.windows) {
    if (!(o.at >= w.start && o.at < w.end)) continue;
    if (w.sources.length && !w.sources.includes(o.source)) continue;
    const f = hundredths(w.factor);
    if (f > win) [win, winName] = [f, w.name];
  }
  const product = Math.floor((role * win) / 100);
  const cap = hundredths(m.maxMultiplier);
  const total = Math.min(product, cap);
  return total > 100 ? { hundredths: total, role: roleName, window: winName, capped: product > cap } : none;
}

/** Importo dopo il moltiplicatore, arrotondato per difetto, prima del tetto giornaliero (M-6, M-7). */
export const previewPoints = (base: number, p: Preview) => Math.floor((base * p.hundredths) / 100);
