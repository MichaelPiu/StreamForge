// Rettifiche inviate e non ancora chiarite, conservate in `sessionStorage` (Step 4.5.8a, proposta D-76).
//
// Perché sessionStorage: vale per una sola scheda e finisce con essa; mai localStorage. Si conserva solo ciò che
// serve a ripresentare la STESSA richiesta: operatore, utente, parametri e requestId. Nessun token, cookie o
// segreto. Il motivo è testo libero amministrativo, in chiaro: serve perché fa parte dell'impronta della
// richiesta sul server (D-73), e per questo la voce si elimina appena l'esito è definitivo.
//
// Isolamento: account dell'operatore (id casuale generato dall'istanza) e origine della pagina. La dashboard
// non conosce un identificativo di sessione: alla fine della sessione si elimina tutto (`forgetPending(null)`).

import { INVENTORY_LIMITS, type InventoryAdjustRequest } from '@streamforge/shared';

interface KV {
  readonly length: number;
  key(n: number): string | null;
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface PendingAdjust {
  operator: string;
  user: string;
  /** `uncertain`: potrebbe essere stata eseguita; `retry`: il server ha risposto che non ha avuto effetto. */
  state: 'uncertain' | 'retry';
  request: InventoryAdjustRequest;
  savedAt: number;
}

const PREFIX = 'sf:inventory-adjust:';
const keyOf = (operator: string, user: string) => PREFIX + JSON.stringify([operator, user]);
const origin = () => (globalThis as { location?: { origin?: string } }).location?.origin ?? '';

/** Esegue con lo storage; `fallback` se non è disponibile, è pieno o è vietato dal browser. */
function withStorage<T>(fn: (s: KV) => T, fallback: T): T {
  try {
    const s = (globalThis as { sessionStorage?: KV }).sessionStorage;
    return s ? fn(s) : fallback;
  } catch {
    return fallback;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, min: number, max: number) => typeof v === 'string' && v.trim().length >= min && v.length <= max;

/** Solo richieste che la dashboard può aver prodotto: stessi campi e limiti del contratto, nient'altro. */
export function validRequest(r: unknown): r is InventoryAdjustRequest {
  if (!isObj(r)) return false;
  const op = r.op;
  if (op !== 'grant' && op !== 'consume' && op !== 'revoke') return false;
  const allowed = ['op', 'item', 'quantity', 'reason', 'requestId', ...(op === 'grant' ? ['expiresAt'] : []), ...(op === 'consume' ? [] : ['ref'])];
  if (Object.keys(r).some((k) => !allowed.includes(k))) return false;
  const int = (v: unknown, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max;
  return (
    text(r.item, 1, 200) &&
    int(r.quantity, op === 'grant' ? INVENTORY_LIMITS.maxGrant : INVENTORY_LIMITS.maxBalance) &&
    text(r.reason, 3, 300) &&
    typeof r.requestId === 'string' &&
    /^[A-Za-z0-9._:-]{8,128}$/.test(r.requestId) &&
    (r.expiresAt === undefined || int(r.expiresAt, 8_640_000_000_000_000)) &&
    (r.ref === undefined || text(r.ref, 1, 200))
  );
}

/** Voce valida e coerente con la propria chiave e con questa origine; altrimenti `null`. */
function parse(key: string, raw: string | null): PendingAdjust | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(v) || v.v !== 1 || v.origin !== origin()) return null;
  const { operator, user, state, savedAt, request } = v;
  if (typeof operator !== 'string' || !operator || typeof user !== 'string' || !/^[a-z0-9_-]+:[^\s:]+$/i.test(user) || key !== keyOf(operator, user)) return null;
  if ((state !== 'uncertain' && state !== 'retry') || typeof savedAt !== 'number' || !Number.isSafeInteger(savedAt) || savedAt < 0 || savedAt > 8_640_000_000_000_000 || !validRequest(request)) return null;
  return { operator, user, state, request, savedAt };
}

const keys = (s: KV): string[] => Array.from({ length: s.length }, (_, n) => s.key(n)).filter((k): k is string => !!k?.startsWith(PREFIX));

const listeners = new Set<() => void>();
export const pendingChanged = (): void => listeners.forEach((l) => l());
export function onPendingChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** `false` se la richiesta non è stata conservata (verificato rileggendola). */
export function savePending(p: Omit<PendingAdjust, 'savedAt'>): boolean {
  if (!p.operator) return false;
  const key = keyOf(p.operator, p.user);
  const raw = JSON.stringify({ v: 1, origin: origin(), operator: p.operator, user: p.user, state: p.state, savedAt: Date.now(), request: p.request });
  return withStorage((s) => {
    s.setItem(key, raw);
    return s.getItem(key) === raw;
  }, false);
}

export function clearPending(operator: string, user: string): void {
  withStorage((s) => s.removeItem(keyOf(operator, user)), undefined);
}

/** Richiesta dell'operatore per l'utente. Una voce non valida si elimina: non si recupera nulla di dubbio. */
export function loadPending(operator: string, user: string): PendingAdjust | null {
  const key = keyOf(operator, user);
  return withStorage((s) => {
    const raw = s.getItem(key);
    const p = parse(key, raw);
    if (!p && raw !== null) s.removeItem(key);
    return p;
  }, null);
}

export const pendingUsers = (operator: string): string[] => withStorage((s) => keys(s).map((k) => parse(k, s.getItem(k))).filter((p) => p?.operator === operator).map((p) => p!.user), []);

/** Elimina le voci di chi non è `operator` (tutte con `null`) e quelle non valide. Restituisce quelle che erano da chiarire. */
export function forgetPending(operator: string | null): string[] {
  return withStorage((s) => {
    const lost: string[] = [];
    for (const k of keys(s)) {
      const p = parse(k, s.getItem(k));
      if (p && p.operator === operator) continue;
      if (p?.state === 'uncertain') lost.push(JSON.stringify([p.operator, p.user]));
      s.removeItem(k);
    }
    return lost;
  }, []);
}
