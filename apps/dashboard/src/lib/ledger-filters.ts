// Filtri dello storico Loyalty (scheda Registro): costruzione della richiesta a
// GET /api/v1/community/ledger. Logica pura, senza React, verificata da test.

export interface LedgerFilters {
  /** Login (piattaforma Twitch sottintesa) oppure «piattaforma:login». */
  user: string;
  currency: '' | 'points' | 'xp';
  kind: string;
  /** Date del selettore del browser, «AAAA-MM-GG», nel fuso orario locale. */
  from: string;
  to: string;
}

export const EMPTY_LEDGER_FILTERS: LedgerFilters = { user: '', currency: '', kind: '', from: '', to: '' };
export const LEDGER_PAGE = 100;

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Mezzanotte locale del giorno indicato, in ms UTC; `null` se la data non è valida. */
export function localDayStart(day: string, addDays = 0): number | null {
  const m = DAY.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(y, mo - 1, d + addDays);
  // Rifiuta date inesistenti (es. 2026-02-30, che Date sposterebbe a marzo).
  const check = new Date(y, mo - 1, d);
  if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) return null;
  return t.getTime();
}

/**
 * Intervallo in ms UTC: dall'inizio del giorno «da» (incluso) all'inizio del giorno dopo «a»
 * (escluso), quindi «a» comprende tutto il giorno. `error` se le date sono invertite o non valide.
 */
export function ledgerRange(f: Pick<LedgerFilters, 'from' | 'to'>): { from?: number; to?: number; error?: string } {
  const from = f.from ? localDayStart(f.from) : undefined;
  const to = f.to ? localDayStart(f.to, 1) : undefined;
  if (from === null || to === null) return { error: 'Data non valida' };
  if (from !== undefined && to !== undefined && from >= to) return { error: 'La data iniziale è successiva a quella finale' };
  return { from, to };
}

export function ledgerUserKey(user: string): string {
  const u = user.trim().toLowerCase();
  return !u ? '' : u.includes(':') ? u : `twitch:${u}`;
}

/** URL di una pagina; `before` è l'id dell'ultima riga della pagina precedente. */
export function ledgerUrl(f: LedgerFilters, before?: string, limit = LEDGER_PAGE): string {
  const range = ledgerRange(f);
  const p = new URLSearchParams({ limit: String(limit) });
  const user = ledgerUserKey(f.user);
  if (user) p.set('user', user);
  if (f.currency) p.set('currency', f.currency);
  if (f.kind) p.set('kind', f.kind);
  if (range.from !== undefined) p.set('from', String(range.from));
  if (range.to !== undefined) p.set('to', String(range.to));
  if (before) p.set('before', before);
  return `/api/v1/community/ledger?${p.toString()}`;
}
