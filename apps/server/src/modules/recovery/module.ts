/**
 * Recupero amministrativo dopo un ripristino (Step 4.6.3, D-88, D-93): consultare le sospensioni e rilasciarle una alla volta.
 *
 * Rilasciare non è autorizzare a eseguire di nuovo. Il rilascio non avvia, non ripete e non invia nulla: un collegamento resta spento,
 * un'esecuzione interrotta, una consegna in errore, un riscatto com'era. Per il resto servono altre richieste esplicite, e gli effetti su
 * un riscatto passano solo dal suo recupero (`/api/v1/recovery/redemptions/recover`, registrato da Community): ciò che un'esecuzione o una consegna rilasciata
 * avvia porta il contrassegno di ripristino, e il motore ferma i nodi vietati (F4).
 *
 * Sempre caricato: funziona anche con Community o Twitch spenti. Nessuna rotta rilascia più elementi insieme.
 */
import { Type } from 'typebox';
import { RECOVERY_LIMITS, type RestoreHold, type RestoreHoldDetail, type RestoreHoldKind, type RestoreHoldsPage, type RestoreReleaseResult, type RestoreSummary, type RestrictedRun, type RestrictedRunsPage, type RunRestriction } from '@streamforge/shared';
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import type { AppModule } from '../../core/modules.ts';
import { finalization, finalizations, hold, holdsOf, listHolds, recordReleased, releaseHold, type HoldRow } from '../../core/restore-recovery.ts';
import type { AutomationModule } from '../automation/module.ts';
import { readRestoreMark, type RestoreMark } from '../automation/store.ts';

export interface RecoveryPorts {
  automation: Pick<AutomationModule, 'store' | 'engine'>;
  /** Stato attuale degli elementi di Community, dal solo database locale. */
  link(id: string): object | null;
  redemption(ref: string): object | null;
}

const EXPLAIN: Record<string, string> = {
  link_active: 'Il collegamento era attivo nel backup: è stato spento, perché lo stato su Twitch e i riscatti successivi al backup non sono noti.',
  received: 'Riscatto registrato ma non concluso nel backup: può essere stato consegnato dopo.',
  started: 'Riscatto di un collegamento a un’azione, avviata ma non conclusa nel backup.',
  remote_pending: 'Un aggiornamento su Twitch era in attesa di conferma: può essere già stato applicato.',
  incoherent: 'Lo stato locale e quello voluto su Twitch non sono coerenti tra loro.',
  run_redemption: 'Esecuzione nata da un riscatto e non conclusa nel backup: può aver già prodotto i suoi effetti.',
  run_redemption_unknown: 'Esecuzione nata da un riscatto; non si può stabilire che cosa raggiunga la sua azione.',
  run_direct: 'Avvio amministrativo non concluso nel backup, con possibili effetti su un riscatto.',
  run_direct_unknown: 'Avvio amministrativo non concluso nel backup; non si può stabilire che cosa raggiunga la sua azione.',
  run_derived: 'Ripete un’esecuzione sospesa: è lo stesso lavoro.',
  run_attempt: 'Altro tentativo dello stesso lavoro di un’esecuzione sospesa.',
  run_derived_unknown: 'Potrebbe ripetere un’esecuzione sospesa: il legame non si può né provare né escludere.',
  run_blocked: 'Ripresa da un backup, si è fermata prima di un effetto vietato su un riscatto.',
  run_interrupted: 'Ripresa da un backup e interrotta: non si sa che cosa avesse già fatto.',
  run_restriction: 'Restrizione del solo contrassegno di ripristino, registrata al momento del rilascio.',
  delivery_redemption: 'Consegna di un riscatto ad Automation non conclusa nel backup: può essere già stata elaborata.',
};
const dto = (h: HoldRow): RestoreHold => ({ ...h, explanation: EXPLAIN[h.reason] ?? 'Motivo non riconosciuto da questa versione.' });

/** Percorso, permesso in più per rilasciare e tipo. */
const KINDS: readonly { path: string; kind: RestoreHoldKind; also: 'automation:run' | 'events:write' | null }[] = [
  { path: 'links', kind: 'link', also: null },
  { path: 'redemptions', kind: 'redemption', also: null },
  { path: 'runs', kind: 'run', also: 'automation:run' },
  { path: 'deliveries', kind: 'delivery', also: 'events:write' },
];
const HOLD_ID = '^[0-9A-Za-z-]{1,64}$';
const RESTORE_ID = '^[0-9A-Za-z-]{1,64}$';
const RUN_ID = '^[0-9A-Za-z_-]{1,64}$';

/** Motivazione obbligatoria di ogni atto di recupero, conservata nell'audit. */
export function motivation(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < RECOVERY_LIMITS.minReason || s.length > RECOVERY_LIMITS.maxReason || /[\p{Cc}]/u.test(s) || !s.isWellFormed()) throw new HttpError(400, 'invalid_input', `reason: motivazione da ${RECOVERY_LIMITS.minReason} a ${RECOVERY_LIMITS.maxReason} caratteri, su una riga`);
  return s;
}
/** Corpo letto a mano, come nelle altre rotte Channel Points: nessuna conversione di tipo, nessuna proprietà ignorata. */
export function strict(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_input', 'Corpo della richiesta non valido');
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw new HttpError(400, 'invalid_input', `Proprietà non ammessa: ${k.slice(0, 40)}`);
  return body as Record<string, unknown>;
}

export function recoveryModule(ctx: AppContext, p: RecoveryPorts): AppModule {
  const { db } = ctx;
  const { store, engine } = p.automation;

  const restriction = (runId: string, mark: RestoreMark | null = readRestoreMark(store.runRaw(runId)?.args ?? {})): RunRestriction => {
    const released = new Set(holdsOf(db, 'run', runId).filter((h) => h.releasedAt !== null).map((h) => h.restoreId));
    return { mark: mark?.state ?? 'none', pendingRestoreIds: (mark?.ids ?? []).filter((id) => !released.has(id)), blockedBy: engine.restoreBlockOf(runId) };
  };
  /** Mai argomenti, traccia o log: possono contenere dati di altri. */
  const run = (id: string) => {
    const r = store.run(id, false);
    return r && { status: r.status, actionId: r.actionId, actionName: r.actionName, mode: r.mode, attempt: r.attempt, queuedAt: r.queuedAt, startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error };
  };
  const delivery = (ref: string) => {
    const i = ref.indexOf(':');
    return (
      db.get<Record<string, unknown>>(
        `SELECT d.status, d.attempts, d.last_error AS lastError, d.updated_at AS updatedAt, e.platform, e.type, e.occurred_at AS occurredAt
         FROM event_deliveries d JOIN events e ON e.id = d.event_id WHERE d.event_id = ? AND d.subscriber = ?`,
        [ref.slice(0, i), ref.slice(i + 1)],
      ) ?? null
    );
  };
  const current = (h: HoldRow): Record<string, unknown> | null => {
    const now = h.kind === 'link' ? p.link(h.ref) : h.kind === 'redemption' ? p.redemption(h.ref) : h.kind === 'run' ? run(h.ref) : delivery(h.ref);
    return now && { ...now };
  };
  const others = (h: HoldRow) => holdsOf(db, h.kind, h.ref).filter((x) => x.releasedAt === null && x.id !== h.id).map(dto);
  const find = (id: string, kind: RestoreHoldKind): HoldRow => {
    const h = hold(db, id);
    if (h?.kind !== kind) throw new HttpError(404, 'not_found', 'Sospensione non trovata');
    return h;
  };

  /** Tutto o niente: rilascio, contrassegno e audit con la motivazione. */
  const release = (req: FastifyRequest, id: string, kind: RestoreHoldKind, reason: string): RestoreReleaseResult =>
    db.transaction(() => {
      const h = find(id, kind);
      if (h.releasedAt !== null) throw new HttpError(409, 'already_released', 'Sospensione già rilasciata');
      if (kind === 'run') markRun(h.ref, h.restoreId);
      if (!releaseHold(db, id, req.session!.user.username, new Date().toISOString())) throw new HttpError(409, 'already_released', 'Sospensione già rilasciata');
      return done(req, id, reason, 'restore.hold_released');
    });
  const markRun = (runId: string, restoreId: string) => {
    const how = store.markReleased(runId, restoreId);
    if (how === 'live') throw new HttpError(409, 'run_not_finished', 'L’esecuzione risulta in coda o in corso: riavvia StreamForge, che la ferma, poi riprova');
    if (how === 'unwritable') throw new HttpError(409, 'run_unreadable', 'Dati dell’esecuzione non leggibili: la sospensione resta attiva');
  };
  const done = (req: FastifyRequest, id: string, reason: string, action: string): RestoreReleaseResult => {
    const h = hold(db, id)!;
    const otherActive = others(h);
    ctx.audit.record({ actorType: 'user', actorId: req.session!.user.id, action, target: h.ref, details: { holdId: h.id, restoreId: h.restoreId, kind: h.kind, heldFor: h.reason, reason, stillActive: otherActive.length }, ip: req.ip });
    return { hold: dto(h), otherActive, restriction: h.kind === 'run' ? restriction(h.ref) : null, started: false };
  };

  const restricted = (id: string, mark: RestoreMark): RestrictedRun => {
    const r = store.run(id, false)!;
    return { runId: id, actionId: r.actionId, actionName: r.actionName, finishedAt: r.finishedAt, error: r.error, restriction: restriction(id, mark) };
  };

  return {
    name: 'recovery',
    dependsOn: ['auth', 'automation'],
    init() {
      const { app, guards } = ctx;
      const base = '/api/v1/recovery';
      const Page = {
        before: Type.Optional(Type.String({ pattern: HOLD_ID })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: RECOVERY_LIMITS.maxPage })),
      };
      const Query = Type.Object(
        { ...Page, state: Type.Optional(Type.Union([Type.Literal('active'), Type.Literal('released'), Type.Literal('all')])), restoreId: Type.Optional(Type.String({ pattern: RESTORE_ID })) },
        { additionalProperties: false },
      );
      const Params = Type.Object({ id: Type.String({ pattern: HOLD_ID }) });

      app.get(`${base}/restores`, { preHandler: guards.auth }, async (): Promise<{ restores: RestoreSummary[] }> => ({ restores: finalizations(db) }));

      // Restrizioni senza una sospensione attiva: il solo contrassegno (blocco non attribuibile o non registrato, o altri ripristini da rilasciare).
      app.get(`${base}/runs/restricted`, { preHandler: guards.auth, schema: { querystring: Type.Object({ before: Type.Optional(Type.String({ pattern: RUN_ID })), limit: Page.limit }, { additionalProperties: false }) } }, async (req): Promise<RestrictedRunsPage> => {
        const q = req.query as { before?: string; limit?: number };
        const limit = q.limit ?? RECOVERY_LIMITS.page;
        const runs: RestrictedRun[] = [];
        let before = q.before ?? null;
        // Quelle già rilasciate per intero conservano il contrassegno ma non sono più bloccate: si saltano senza accorciare la pagina.
        for (;;) {
          const rows = store.markedWithoutHold(before, RECOVERY_LIMITS.maxPage);
          for (const r of rows) {
            const x = restricted(r.id, readRestoreMark(r.args)!);
            if (x.restriction.blockedBy === null) continue;
            if (runs.length === limit) return { runs, nextBefore: runs[limit - 1]!.runId };
            runs.push(x);
          }
          if (rows.length < RECOVERY_LIMITS.maxPage) return { runs, nextBefore: null };
          before = rows[rows.length - 1]!.id;
        }
      });
      app.post(
        `${base}/runs/restricted/:id/release`,
        { preHandler: [guards.mutate, guards.can('automation:run')], schema: { params: Type.Object({ id: Type.String({ pattern: RUN_ID }) }), body: Type.Unknown() } },
        async (req): Promise<RestoreReleaseResult> => {
          const { id } = req.params as { id: string };
          const b = strict(req.body, ['restoreId', 'reason']);
          const reason = motivation(b.reason);
          const { restoreId } = b;
          if (typeof restoreId !== 'string' || !new RegExp(RESTORE_ID).test(restoreId)) throw new HttpError(400, 'invalid_input', 'restoreId: id non valido');
          return db.transaction(() => {
            const r = store.run(id, false);
            const mark = readRestoreMark(store.runRaw(id)?.args ?? {});
            if (!r || !mark) throw new HttpError(404, 'not_found', 'Nessuna restrizione di ripristino su questa esecuzione');
            // Incompleto, malformato o di una versione sconosciuta: non si sa che cosa si starebbe rilasciando.
            if (mark.state !== 'valid') throw new HttpError(409, 'restriction_unreadable', 'Il contrassegno di ripristino non è leggibile per intero: la restrizione resta. Avvia l’azione da capo, se serve');
            if (!mark.ids.includes(restoreId)) throw new HttpError(404, 'not_found', 'L’esecuzione non ha una restrizione di questo ripristino');
            const own = holdsOf(db, 'run', id).find((h) => h.restoreId === restoreId);
            if (own) throw own.releasedAt === null ? new HttpError(409, 'hold_active', 'C’è una sospensione registrata: rilascia quella') : new HttpError(409, 'already_released', 'Restrizione già rilasciata');
            if (!finalization(db, restoreId)) throw new HttpError(409, 'restore_unknown', 'Il ripristino non risulta in questo database: la restrizione resta');
            markRun(id, restoreId);
            const holdId = recordReleased(db, { restoreId, runId: id, previous: { status: r.status, startedAt: r.startedAt } }, req.session!.user.username, new Date().toISOString());
            return done(req, holdId, reason, 'restore.restriction_released');
          });
        },
      );

      for (const { path, kind, also } of KINDS) {
        app.get(`${base}/${path}`, { preHandler: guards.auth, schema: { querystring: Query } }, async (req): Promise<RestoreHoldsPage> => {
          const q = req.query as { before?: string; limit?: number; state?: 'active' | 'released' | 'all'; restoreId?: string };
          const limit = q.limit ?? RECOVERY_LIMITS.page;
          const rows = listHolds(db, { kind, state: q.state ?? 'active', limit: limit + 1, ...(q.restoreId !== undefined ? { restoreId: q.restoreId } : {}), ...(q.before !== undefined ? { before: q.before } : {}) });
          if (!rows) throw new HttpError(400, 'invalid_input', 'before: sospensione non trovata');
          return { holds: rows.slice(0, limit).map(dto), nextBefore: rows.length > limit ? rows[limit - 1]!.id : null };
        });
        app.get(`${base}/${path}/:id`, { preHandler: guards.auth, schema: { params: Params } }, async (req): Promise<RestoreHoldDetail> => {
          const h = find((req.params as { id: string }).id, kind);
          return { hold: dto(h), restore: finalization(db, h.restoreId), current: current(h), otherActive: others(h), restriction: kind === 'run' ? restriction(h.ref) : null };
        });
        app.post(`${base}/${path}/:id/release`, { preHandler: also ? [guards.mutate, guards.can(also)] : guards.mutate, schema: { params: Params, body: Type.Unknown() } }, async (req): Promise<RestoreReleaseResult> =>
          release(req, (req.params as { id: string }).id, kind, motivation(strict(req.body, ['reason']).reason)),
        );
      }
    },
  };
}
