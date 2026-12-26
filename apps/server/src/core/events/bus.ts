import type { DeliveryStats, EventAmount, EventUser, Platform, StreamEvent } from '@streamforge/shared';
import type { Database } from '../db/database.ts';
import type { Migration } from '../db/migrate.ts';
import type { Logger } from '../logger.ts';
import { ulid } from '../ids.ts';
import { detached } from '../origin.ts';
import { deliveryRef, heldReason, isHeld, RestoreHoldError, tracksHolds } from '../restore-holds.ts';

/**
 * Event Bus persistente (Event Engine).
 *
 * Garanzie:
 * - Ogni evento è salvato nell'event log PRIMA di essere distribuito.
 * - Deduplicazione definitiva su (platform, type, sourceId): lo stesso evento
 *   ricevuto due volte (riconnessioni, retry del provider, doppio clic) produce
 *   un solo evento e una sola consegna.
 * - Sottoscrittori "durevoli": per ognuno viene scritta una riga di consegna nella
 *   stessa transazione dell'evento. Consegna at-least-once con retry e backoff
 *   esponenziale; dopo `maxAttempts` la consegna passa in "dead" (dead letter),
 *   visibile e ritentabile dalla dashboard. I gestori devono essere idempotenti.
 * - Recupero dopo riavvio: le consegne rimaste "processing" (processo terminato a
 *   metà) tornano "pending" all'avvio e vengono rieseguite.
 * - Ascoltatori "effimeri" (es. dashboard live): notificati dopo il commit, senza
 *   garanzie di consegna. Non devono essere usati per lavoro che non può andare perso.
 *
 * Ordine: per ciascun sottoscrittore le consegne sono eseguite una alla volta in
 * ordine di evento; un evento in attesa di retry non blocca i successivi.
 */

export const EVENT_BUS_MIGRATIONS: Migration[] = [
  {
    id: 'core/0001_event_log',
    sql: `
      CREATE TABLE events (
        id                TEXT PRIMARY KEY,
        platform          TEXT NOT NULL,
        type              TEXT NOT NULL,
        source_id         TEXT NOT NULL,
        occurred_at       TEXT NOT NULL,
        received_at       TEXT NOT NULL,
        user_id           TEXT,
        user_login        TEXT,
        user_display_name TEXT,
        amount_value      REAL,
        amount_currency   TEXT,
        message           TEXT,
        data              TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
        is_test           INTEGER NOT NULL DEFAULT 0,
        UNIQUE (platform, type, source_id)
      );
      CREATE INDEX events_received ON events(received_at);

      CREATE TABLE event_deliveries (
        event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        subscriber      TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('pending','processing','done','dead')),
        attempts        INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error      TEXT,
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (event_id, subscriber)
      );
      CREATE INDEX event_deliveries_due ON event_deliveries(subscriber, status, next_attempt_at, event_id);
    `,
  },
];

export interface EventInput {
  platform: Platform;
  type: string;
  /** Id della fonte. Se assente l'evento non è deduplicabile e ne viene generato uno. */
  sourceId?: string;
  occurredAt?: string;
  user?: EventUser | null;
  amount?: EventAmount | null;
  message?: string | null;
  data?: Record<string, unknown>;
  test?: boolean;
}

export interface PublishResult {
  event: StreamEvent;
  duplicate: boolean;
}

export type DurableHandler = (event: StreamEvent, attempt: number) => Promise<void> | void;
export type EphemeralListener = (event: StreamEvent) => void;

export interface SubscribeOptions {
  maxAttempts?: number;
  timeoutMs?: number;
  /** Ritardo prima del tentativo successivo; default esponenziale 1 s → 5 min con jitter. */
  backoff?: (attempt: number) => number;
}

interface Subscriber {
  name: string;
  handler: DurableHandler;
  maxAttempts: number;
  timeoutMs: number;
  backoff: (attempt: number) => number;
  busy: boolean;
}

export class EventValidationError extends Error {}

const NAME_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const MAX_DATA_BYTES = 16 * 1024;
const RETENTION_DONE_MS = 7 * 24 * 3600_000;

interface EventRow {
  id: string;
  platform: string;
  type: string;
  source_id: string;
  occurred_at: string;
  received_at: string;
  user_id: string | null;
  user_login: string | null;
  user_display_name: string | null;
  amount_value: number | null;
  amount_currency: string | null;
  message: string | null;
  data: string;
  is_test: number;
}

interface DeliveryRow {
  event_id: string;
  subscriber: string;
  attempts: number;
}

export interface DeadDelivery {
  eventId: string;
  subscriber: string;
  attempts: number;
  lastError: string | null;
  updatedAt: number;
  eventType: string;
  platform: string;
}

function rowToEvent(r: EventRow): StreamEvent {
  return {
    id: r.id,
    platform: r.platform as Platform,
    type: r.type,
    sourceId: r.source_id,
    occurredAt: r.occurred_at,
    receivedAt: r.received_at,
    user: r.user_id ? { id: r.user_id, login: r.user_login ?? '', displayName: r.user_display_name ?? r.user_login ?? '' } : null,
    amount: r.amount_value !== null && r.amount_currency ? { value: r.amount_value, currency: r.amount_currency } : null,
    message: r.message,
    data: JSON.parse(r.data) as Record<string, unknown>,
    test: r.is_test === 1,
  };
}

export function backoffMs(attempt: number, random = Math.random()): number {
  const base = Math.min(1000 * 2 ** Math.max(0, attempt - 1), 300_000);
  return Math.round(base * (0.8 + 0.4 * random));
}

export class EventBus {
  private readonly db: Database;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly subscribers = new Map<string, Subscriber>();
  private readonly listeners = new Set<EphemeralListener>();
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private scheduled = false;
  private inflight = new Set<Promise<void>>();
  private lastCleanup = 0;
  /** Il database può contenere sospensioni: si stabilisce una volta, le sospensioni si leggono sempre. */
  private holds: boolean | null = null;

  constructor(opts: { db: Database; log: Logger; now?: () => number }) {
    this.db = opts.db;
    this.log = opts.log.child({ module: 'events' });
    this.now = opts.now ?? Date.now;
  }

  /** Registra un sottoscrittore durevole. Va chiamato prima di start(). */
  subscribe(name: string, handler: DurableHandler, opts: SubscribeOptions = {}): void {
    if (!NAME_RE.test(name)) throw new Error(`Nome sottoscrittore non valido: ${name}`);
    if (this.subscribers.has(name)) throw new Error(`Sottoscrittore già registrato: ${name}`);
    this.subscribers.set(name, { name, handler, maxAttempts: opts.maxAttempts ?? 8, timeoutMs: opts.timeoutMs ?? 15_000, backoff: opts.backoff ?? backoffMs, busy: false });
  }

  /** Ascoltatore effimero, notificato dopo il commit. Ritorna la funzione per rimuoverlo. */
  onEvent(listener: EphemeralListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(input: EventInput): PublishResult {
    const v = this.validate(input);
    const nowMs = this.now();
    const receivedAt = new Date(nowMs).toISOString();
    const id = ulid(nowMs);

    const result = this.db.transaction((): PublishResult => {
      const ins = this.db.run(
        `INSERT INTO events (id, platform, type, source_id, occurred_at, received_at, user_id, user_login, user_display_name,
                             amount_value, amount_currency, message, data, is_test)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (platform, type, source_id) DO NOTHING`,
        [
          id,
          v.platform,
          v.type,
          v.sourceId,
          v.occurredAt ?? receivedAt,
          receivedAt,
          v.user?.id ?? null,
          v.user?.login ?? null,
          v.user?.displayName ?? null,
          v.amount?.value ?? null,
          v.amount?.currency ?? null,
          v.message ?? null,
          JSON.stringify(v.data ?? {}),
          v.test ? 1 : 0,
        ],
      );
      if (ins.changes === 0) {
        const existing = this.db.get<EventRow>('SELECT * FROM events WHERE platform = ? AND type = ? AND source_id = ?', [v.platform, v.type, v.sourceId]);
        return { event: rowToEvent(existing!), duplicate: true };
      }
      for (const sub of this.subscribers.values()) {
        this.db.run('INSERT INTO event_deliveries (event_id, subscriber, status, attempts, next_attempt_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)', [
          id,
          sub.name,
          'pending',
          nowMs,
          nowMs,
        ]);
      }
      return { event: rowToEvent(this.db.get<EventRow>('SELECT * FROM events WHERE id = ?', [id])!), duplicate: false };
    });

    if (result.duplicate) {
      this.log.debug({ platform: v.platform, type: v.type }, 'Evento duplicato ignorato');
      return result;
    }
    for (const l of this.listeners) {
      queueMicrotask(() => {
        try {
          l(result.event);
        } catch (e) {
          this.log.warn({ err: e }, 'Errore in un ascoltatore effimero');
        }
      });
    }
    this.wake();
    return result;
  }

  private validate(input: EventInput): EventInput & { sourceId: string } {
    if (!NAME_RE.test(input.platform)) throw new EventValidationError('platform non valida');
    if (!NAME_RE.test(input.type)) throw new EventValidationError('type non valido');
    const sourceId = input.sourceId ?? ulid();
    if (sourceId.length === 0 || sourceId.length > 200) throw new EventValidationError('sourceId non valido');
    if (input.occurredAt && Number.isNaN(Date.parse(input.occurredAt))) throw new EventValidationError('occurredAt non valido');
    if (input.message && input.message.length > 2000) throw new EventValidationError('message troppo lungo');
    if (input.amount && (!Number.isFinite(input.amount.value) || !/^[A-Z]{3}$/.test(input.amount.currency))) throw new EventValidationError('amount non valido');
    if (input.data && Buffer.byteLength(JSON.stringify(input.data)) > MAX_DATA_BYTES) throw new EventValidationError('data troppo grande');
    return { ...input, sourceId };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.holds = tracksHolds(this.db);
    const names = [...this.subscribers.keys()];
    if (names.length) {
      const r = this.db.run(
        `UPDATE event_deliveries SET status = 'pending', updated_at = ? WHERE status = 'processing' AND subscriber IN (${names.map(() => '?').join(',')})`,
        [this.now(), ...names],
      );
      if (r.changes) this.log.warn({ recovered: r.changes }, 'Consegne interrotte dal riavvio rimesse in coda');
    }
    const pending = this.stats().pending;
    if (pending) this.log.info({ pending }, 'Consegne in sospeso da riprendere');
    this.wake();
  }

  /** Ferma il dispatcher e attende le consegne in corso (fino a `graceMs`). */
  async stop(graceMs = 5000): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.inflight.size) {
      await Promise.race([Promise.allSettled([...this.inflight]), new Promise((r) => setTimeout(r, graceMs).unref())]);
    }
  }

  private wake(): void {
    if (!this.running || this.scheduled) return;
    this.scheduled = true;
    setImmediate(() =>
      detached(() => {
        this.scheduled = false;
        this.tick();
      }),
    );
  }

  private tick(): void {
    if (!this.running) return;
    try {
      this.dispatch();
    } catch (e) {
      // Un errore del database (disco pieno, file bloccato) non deve far cadere il processo:
      // si riprova più tardi. Le consegne restano salvate e verranno eseguite.
      this.log.error({ err: e }, 'Dispatcher eventi: errore, nuovo tentativo tra 5 s');
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => detached(() => this.tick()), 5000);
      this.timer.unref();
    }
  }

  private dispatch(): void {
    const nowMs = this.now();
    for (const sub of this.subscribers.values()) {
      if (sub.busy) continue;
      const next = () =>
        this.db.get<DeliveryRow>(
          `SELECT event_id, subscriber, attempts FROM event_deliveries
           WHERE subscriber = ? AND status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at, event_id LIMIT 1`,
          [sub.name, nowMs],
        );
      let row = next();
      while (row && this.isHeld(row.event_id, row.subscriber)) {
        this.stopHeld(row, nowMs);
        row = next();
      }
      if (!row) continue;
      this.db.run(`UPDATE event_deliveries SET status = 'processing', updated_at = ? WHERE event_id = ? AND subscriber = ?`, [nowMs, row.event_id, row.subscriber]);
      sub.busy = true;
      const p = this.deliver(sub, row).finally(() => {
        sub.busy = false;
        this.inflight.delete(p);
        this.wake();
      });
      this.inflight.add(p);
    }
    this.scheduleNext();
    if (nowMs - this.lastCleanup > 3600_000) this.cleanup(nowMs);
  }

  /** Sospesa dopo un ripristino? Un errore di lettura si propaga: la consegna non parte. */
  private isHeld(eventId: string, subscriber: string): boolean {
    this.holds ??= tracksHolds(this.db);
    return this.holds && isHeld(this.db, 'delivery', deliveryRef(eventId, subscriber));
  }

  /** Consegna sospesa ma di nuovo in attesa: torna ferma, con gli stessi tentativi. Non è un tentativo e nulla la riprende da sola. */
  private stopHeld(row: DeliveryRow, nowMs: number): void {
    const key = [row.event_id, row.subscriber];
    const before = this.db.get<{ last_error: string | null }>('SELECT last_error FROM event_deliveries WHERE event_id = ? AND subscriber = ?', key);
    this.db.run(`UPDATE event_deliveries SET status = 'dead', last_error = ?, updated_at = ? WHERE event_id = ? AND subscriber = ?`, [heldReason(before?.last_error ?? null), nowMs, ...key]);
    this.log.warn({ subscriber: row.subscriber, eventId: row.event_id }, 'Consegna sospesa dopo un ripristino: non eseguita');
  }

  private scheduleNext(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const names = [...this.subscribers.keys()];
    if (!names.length) return;
    const next = this.db.get<{ t: number | null }>(
      `SELECT MIN(next_attempt_at) AS t FROM event_deliveries WHERE status = 'pending' AND subscriber IN (${names.map(() => '?').join(',')})`,
      names,
    )?.t;
    if (next === null || next === undefined) return;
    const delay = Math.max(0, Math.min(next - this.now(), 60_000));
    this.timer = setTimeout(() => detached(() => this.tick()), delay);
    this.timer.unref();
  }

  private async deliver(sub: Subscriber, row: DeliveryRow): Promise<void> {
    const attempt = row.attempts + 1;
    const evRow = this.db.get<EventRow>('SELECT * FROM events WHERE id = ?', [row.event_id]);
    if (!evRow) {
      this.db.run('DELETE FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [row.event_id, sub.name]);
      return;
    }
    const event = rowToEvent(evRow);
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => sub.handler(event, attempt)),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Timeout dopo ${sub.timeoutMs} ms`)), sub.timeoutMs);
        }),
      ]);
      this.db.run(`UPDATE event_deliveries SET status = 'done', attempts = ?, last_error = NULL, updated_at = ? WHERE event_id = ? AND subscriber = ?`, [
        attempt,
        this.now(),
        row.event_id,
        sub.name,
      ]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const dead = attempt >= sub.maxAttempts;
      const nowMs = this.now();
      this.db.run(
        `UPDATE event_deliveries SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ? WHERE event_id = ? AND subscriber = ?`,
        [dead ? 'dead' : 'pending', attempt, msg.slice(0, 1000), dead ? nowMs : nowMs + sub.backoff(attempt), nowMs, row.event_id, sub.name],
      );
      if (dead) this.log.error({ subscriber: sub.name, eventId: row.event_id, attempts: attempt, error: msg }, 'Consegna fallita definitivamente (dead letter)');
      else this.log.warn({ subscriber: sub.name, eventId: row.event_id, attempt, error: msg }, 'Consegna fallita, nuovo tentativo programmato');
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private cleanup(nowMs: number): void {
    this.lastCleanup = nowMs;
    this.db.run(`DELETE FROM event_deliveries WHERE status = 'done' AND updated_at < ?`, [nowMs - RETENTION_DONE_MS]);
  }

  stats(): DeliveryStats {
    const rows = this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM event_deliveries GROUP BY status');
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    const done24h = this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM event_deliveries WHERE status = 'done' AND updated_at >= ?`, [this.now() - 86_400_000])?.n ?? 0;
    return { pending: by.pending ?? 0, processing: by.processing ?? 0, dead: by.dead ?? 0, done24h };
  }

  listEvents(opts: { limit?: number; before?: string } = {}): StreamEvent[] {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = opts.before
      ? this.db.all<EventRow>('SELECT * FROM events WHERE id < ? ORDER BY id DESC LIMIT ?', [opts.before, limit])
      : this.db.all<EventRow>('SELECT * FROM events ORDER BY id DESC LIMIT ?', [limit]);
    return rows.map(rowToEvent);
  }

  getEvent(id: string): StreamEvent | null {
    const r = this.db.get<EventRow>('SELECT * FROM events WHERE id = ?', [id]);
    return r ? rowToEvent(r) : null;
  }

  listDead(limit = 100): DeadDelivery[] {
    return this.db
      .all<{ event_id: string; subscriber: string; attempts: number; last_error: string | null; updated_at: number; type: string; platform: string }>(
        `SELECT d.event_id, d.subscriber, d.attempts, d.last_error, d.updated_at, e.type, e.platform
         FROM event_deliveries d JOIN events e ON e.id = d.event_id
         WHERE d.status = 'dead' ORDER BY d.updated_at DESC LIMIT ?`,
        [limit],
      )
      .map((r) => ({ eventId: r.event_id, subscriber: r.subscriber, attempts: r.attempts, lastError: r.last_error, updatedAt: r.updated_at, eventType: r.type, platform: r.platform }));
  }

  /**
   * Rimette in coda una consegna "dead" (azzerando i tentativi). Se esiste ed è sospesa dopo un ripristino lancia `RestoreHoldError`,
   * senza modificarla.
   */
  retryDead(eventId: string, subscriber: string): boolean {
    if (this.isHeld(eventId, subscriber) && this.db.get('SELECT 1 AS x FROM event_deliveries WHERE event_id = ? AND subscriber = ?', [eventId, subscriber])) {
      throw new RestoreHoldError('Consegna sospesa dopo il ripristino di un backup: non può essere ripetuta');
    }
    const nowMs = this.now();
    const r = this.db.run(
      `UPDATE event_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ? WHERE event_id = ? AND subscriber = ? AND status = 'dead'`,
      [nowMs, nowMs, eventId, subscriber],
    );
    if (r.changes) this.wake();
    return r.changes > 0;
  }

  subscriberNames(): string[] {
    return [...this.subscribers.keys()];
  }
}
