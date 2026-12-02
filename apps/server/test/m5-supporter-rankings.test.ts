import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OVERLAY_PROTOCOL_VERSION, type Layer, type OverlayDoc, type OverlayDto, type OverlayState, type StreamEvent } from '@streamforge/shared';
import { TEMPLATES } from '../../../packages/overlay-runtime/src/templates/index.ts';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { EVENT_BUS_MIGRATIONS } from '../src/core/events/bus.ts';
import { AUTOMATION_MIGRATIONS } from '../src/modules/automation/store.ts';
import { CREATOR_MIGRATIONS, CreatorStore } from '../src/modules/creator/store.ts';
import { CreatorService, RANKING_MIN_GAP_MS, RANKING_SIZE } from '../src/modules/creator/service.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// D-57 — classifiche lunghe dei supporter su richiesta: solo per i periodi mostrati da un overlay connesso
// (o chiesti da dashboard, API e sotto-azione), condivise in una cache, invalidate quando cambiano i dati
// e protette contro query ripetute. Classe di prova: test automatico (servizio con orologio simulato e
// server reale con overlay connessi via WebSocket); nessun servizio esterno.

/** Query della classifica in SQL (aggregazione su creator_supporters) con il loro LIMIT. */
function countRankingQueries(db: Database) {
  const seen = { ranking: 0, streamLoad: 0, direct: 0 };
  const orig = db.all.bind(db);
  (db as unknown as { all: (...a: unknown[]) => unknown }).all = (sql: unknown, params?: unknown) => {
    const q = String(sql);
    if (q.includes('FROM creator_supporters') && q.includes('GROUP BY')) {
      const limit = Array.isArray(params) ? params[params.length - 1] : null;
      if (limit === RANKING_SIZE) seen.ranking++;
      else if (limit === 100_000) seen.streamLoad++;
      else seen.direct++;
    }
    return orig(sql as string, params as Parameters<Database["all"]>[1]);
  };
  return { seen, reset: () => Object.assign(seen, { ranking: 0, streamLoad: 0, direct: 0 }), restore: () => ((db as unknown as { all: unknown }).all = orig) };
}

describe('D-57: classifiche dei supporter su richiesta (servizio, orologio simulato)', () => {
  let dir: string;
  let db: Database;
  let svc: CreatorService;
  let q: ReturnType<typeof countRankingQueries>;
  const clock = { t: Date.UTC(2026, 11, 1, 10, 30) };
  let deferred: { delayMs: number; fn: () => void }[] = [];
  let refreshes = 0;
  let n = 0;
  const support = (login: string, bits: number) => {
    const at = new Date(clock.t).toISOString();
    svc.onEvent({ id: `E${String(++n).padStart(10, '0')}`, platform: 'twitch', type: 'bits', sourceId: `s${n}`, occurredAt: at, receivedAt: at, user: { id: login, login, displayName: login.toUpperCase() }, amount: { value: bits, currency: 'BIT' }, message: null, data: {}, test: false } as unknown as StreamEvent);
  };
  const periods = (st: { supporters: { period: string }[] }) => st.supporters.map((x) => x.period);
  const listOf = (st: { supporters: { period: string; list: { displayName: string; score: number }[] }[] }, p: string) => st.supporters.find((x) => x.period === p)?.list ?? null;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sf-d57-'));
    db = new Database(join(dir, 'db.sqlite'));
    await migrate(db, [...EVENT_BUS_MIGRATIONS, ...AUTOMATION_MIGRATIONS, ...CREATOR_MIGRATIONS], join(dir, 'bk'));
    clock.t = Date.UTC(2026, 11, 1, 10, 30);
    deferred = [];
    refreshes = 0;
    svc = new CreatorService(new CreatorStore(db), {
      db,
      publish: () => {},
      hasTrigger: () => false,
      notify: () => {},
      refreshOverlays: () => refreshes++,
      later: (delayMs, fn) => deferred.push({ delayMs, fn }),
      now: () => clock.t,
    });
    support('anna', 500);
    support('bruno', 300);
    q = countRankingQueries(db);
  });
  afterEach(() => {
    q.restore();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('nessun overlay le mostra: solo la classifica della live (in memoria), nessuna query delle classifiche lunghe', () => {
    for (let i = 0; i < 5; i++) {
      expect(periods(svc.overlayState())).toEqual(['stream']);
      expect(periods(svc.overlayState(['stream']))).toEqual(['stream']);
      clock.t += 60_000;
      support('carla', 100);
    }
    expect(q.seen.ranking).toBe(0);
    expect(q.seen.direct).toBe(0);
    expect(deferred).toHaveLength(0);
  });

  it('cache condivisa: overlay, dashboard e sotto-azione leggono la stessa voce; una query per periodo', () => {
    const a = svc.overlayState(['week']);
    expect(periods(a)).toEqual(['stream', 'week']);
    expect(listOf(a, 'week')!.map((x) => x.displayName)).toEqual(['ANNA', 'BRUNO']);
    expect(q.seen.ranking).toBe(1);
    svc.overlayState(['week']);
    svc.overlayState(['stream', 'week']);
    expect(svc.topSupporters('week', 3).map((x) => x.user)).toEqual(['twitch:anna', 'twitch:bruno']); // API e sotto-azione
    expect(svc.topSupporters('week', 1)).toHaveLength(1);
    expect(q.seen.ranking).toBe(1);
    // Un periodo in più: solo quello si calcola.
    expect(periods(svc.overlayState(['week', 'month', 'all']))).toEqual(['stream', 'week', 'month', 'all']);
    expect(q.seen.ranking).toBe(3);
    // Oltre le righe in cache (dashboard con limit alto): query diretta, la cache non cambia.
    expect(svc.topSupporters('week', 50)).toHaveLength(2);
    expect(q.seen.direct).toBe(1);
    expect(q.seen.ranking).toBe(3);
  });

  it('dati cambiati: dashboard e sotto-azione vedono subito il nuovo valore; gli overlay al massimo ogni 10 s, con un solo aggiornamento rinviato', () => {
    svc.overlayState(['week']);
    q.reset();
    clock.t += 1000;
    support('zoe', 2000);
    expect(svc.topSupporters('week', 3)[0]!.user).toBe('twitch:zoe'); // lettura aggiornata: una query
    expect(q.seen.ranking).toBe(1);
    // Raffica: gli overlay leggono dopo ogni evento, entro l'intervallo nessuna nuova query.
    q.reset();
    for (let i = 0; i < 200; i++) {
      clock.t += 20;
      support('zoe', 100);
      const st = svc.overlayState(['week']);
      expect(listOf(st, 'week')![0]!.score).toBe(20); // valore dell'ultima lettura (2000 bits), non ancora aggiornato
    }
    expect(q.seen.ranking).toBe(0);
    expect(deferred).toHaveLength(1); // un solo compito rinviato, non uno per evento
    expect(deferred[0]!.delayMs).toBeGreaterThan(0);
    expect(deferred[0]!.delayMs).toBeLessThanOrEqual(RANKING_MIN_GAP_MS);
    // Al termine dell'intervallo il compito rinviato chiede un nuovo stato: il valore finale arriva.
    clock.t += deferred[0]!.delayMs;
    deferred[0]!.fn();
    expect(refreshes).toBeGreaterThan(0);
    const after = svc.overlayState(['week']);
    expect(listOf(after, 'week')![0]).toEqual({ displayName: 'ZOE', score: 220 }); // 2000 + 200 × 100 bits = 22000 bits
    expect(q.seen.ranking).toBe(1);
    // Nessun altro cambiamento: nessuna query e nessun compito.
    svc.overlayState(['week']);
    expect(q.seen.ranking).toBe(1);
    expect(deferred).toHaveLength(1);
  });

  it('cancellazione e cambio d’impostazioni valgono subito, anche entro l’intervallo', () => {
    svc.overlayState(['week', 'all']);
    clock.t += 500;
    svc.deleteSupporter('twitch:anna');
    const st = svc.overlayState(['week', 'all']);
    expect(JSON.stringify(st.supporters)).not.toContain('ANNA');
    expect(svc.topSupporters('all', 10).some((x) => x.user === 'twitch:anna')).toBe(false);
    clock.t += 500;
    const cur = svc.settings();
    svc.store.saveSettings({ ...cur, supporters: { ...cur.supporters, weights: { ...cur.supporters.weights, bitsPer100: 10 } } }); // come PUT /api/v1/creator/settings
    svc.invalidateSupporters();
    expect(listOf(svc.overlayState(['week']), 'week')![0]).toEqual({ displayName: 'BRUNO', score: 30 });
    expect(deferred).toHaveLength(0);
  });

  it('il periodo scorre (nuova ora): la voce si ricalcola senza bisogno di nuovi eventi', () => {
    svc.overlayState(['week']);
    q.reset();
    clock.t += 3600_000;
    svc.markSupportersDirty();
    svc.overlayState(['week']);
    expect(q.seen.ranking).toBe(1);
  });
});

// --- Server reale: lo Studio passa i periodi dei widget degli overlay connessi --------------------------

async function serverWithCreator(): Promise<{ srv: TestServer; dir: string }> {
  const dir = tempDir();
  const first = await startServer({ dataDir: dir });
  await first.close();
  const db = new Database(join(dir, 'streamforge.db'));
  db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('creator', 1, '') ON CONFLICT(id) DO UPDATE SET enabled = 1");
  db.close();
  return { srv: await startServer({ dataDir: dir }), dir };
}

describe('D-57: classifiche negli overlay connessi (server reale)', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  let n = 0;
  const base = TEMPLATES[0]!.build();
  const layer = (over: Partial<Layer>): Layer => ({ ...JSON.parse(JSON.stringify(base.layers[0]!)), ...over }) as Layer;
  const pub = (login: string, bits: number) => srv.sf.ctx.bus.publish({ platform: 'twitch', type: 'bits', sourceId: `d57-${++n}`, user: { id: login, login, displayName: login.toUpperCase() }, amount: { value: bits, currency: 'BIT' } });
  const create = async (name: string, layers: Layer[]) => {
    const r = await call<{ id: string }>(srv.base, s, 'POST', '/api/v1/studio/overlays', { name, mode: 'studio', templateId: TEMPLATES[0]!.meta.id });
    expect(r.status).toBe(201);
    const doc: OverlayDoc = { ...JSON.parse(JSON.stringify(base)), layers };
    const put = await call(srv.base, s, 'PUT', `/api/v1/studio/overlays/${r.body.id}/doc`, { doc });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    return r.body.id;
  };
  const connect = async (id: string) => {
    const o = (await call<OverlayDto[]>(srv.base, s, 'GET', '/api/v1/overlays')).body.find((x) => x.id === id)!;
    const c = new RawOverlayClient(`${srv.wsBase}/ws/overlay`);
    await c.opened();
    c.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token: o.url!.split('/').pop()!, lastSeq: null });
    await c.waitFor((x) => x.messages.some((m) => m.type === 'config'));
    return c;
  };
  const lastState = (c: RawOverlayClient): OverlayState => {
    const m = [...c.messages].reverse().find((x) => x.type === 'state' || x.type === 'config') as { state: OverlayState };
    return m.state;
  };
  const periodsOf = (c: RawOverlayClient) => lastState(c).creator!.supporters.map((x) => x.period);

  beforeAll(async () => {
    ({ srv, dir } = await serverWithCreator());
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('solo i periodi mostrati dagli overlay connessi (anche dentro un gruppo); nessuna query senza overlay che li usano', async () => {
    const plain = await create('Senza classifica lunga', [layer({ id: 'w1', name: 'Live', kind: 'widget', widget: { type: 'top-supporters' } })]);
    const weekly = await create('Classifica settimanale', [layer({ id: 'g1', name: 'Gruppo', kind: 'group', children: [layer({ id: 'w2', name: 'Settimana', kind: 'widget', widget: { type: 'top-supporters', period: 'week' } })] })]);
    const q = countRankingQueries(srv.sf.ctx.db);
    try {
      const a = await connect(plain);
      expect(periodsOf(a)).toEqual(['stream']);
      const before = a.messages.length;
      pub('anna', 500);
      await a.waitFor((x) => x.messages.length > before && x.messages.slice(before).some((m) => m.type === 'state'));
      expect(periodsOf(a)).toEqual(['stream']);
      expect(q.seen.ranking).toBe(0);

      // Si collega un overlay che mostra la classifica a 7 giorni: ora si calcola (una volta, condivisa).
      const b = await connect(weekly);
      expect(periodsOf(b)).toEqual(['stream', 'week']);
      expect(lastState(b).creator!.supporters.find((x) => x.period === 'week')!.list[0]).toEqual({ displayName: 'ANNA', score: 5 });
      expect(q.seen.ranking).toBe(1);
      const mark = a.messages.length;
      pub('bruno', 300);
      await waitUntil(() => a.messages.slice(mark).some((m) => m.type === 'state'));
      expect(periodsOf(a)).toEqual(['stream', 'week']); // stesso stato per tutti gli overlay connessi

      // Quando l'overlay settimanale si scollega, la classifica lunga non si chiede più.
      b.close();
      await waitUntil(() => !srv.sf.modules.overlays.gateway.connectedOverlayIds().includes(weekly));
      q.reset();
      const mark2 = a.messages.length;
      pub('carla', 100);
      await waitUntil(() => a.messages.slice(mark2).some((m) => m.type === 'state'));
      expect(periodsOf(a)).toEqual(['stream']);
      expect(q.seen.ranking).toBe(0);
      a.close();
    } finally {
      q.restore();
    }
  });

  it('il compito rinviato è uno solo e vive nello Scheduler del modulo (tolto con cancelOwner allo spegnimento)', async () => {
    const creator = srv.sf.modules.creator!;
    const svc = creator.service;
    svc.overlayState(['month']);
    pub('dario', 100);
    await waitUntil(() => svc.topSupporters('stream', 10).some((x) => x.user === 'twitch:dario'));
    svc.overlayState(['month']); // stessa finestra di 10 s: voce precedente e un compito rinviato
    svc.overlayState(['month']);
    expect(srv.sf.ctx.scheduler.list().filter((t) => t.owner === 'creator' && t.name === 'supporters-refresh')).toHaveLength(1);
    // Al suo turno chiede un nuovo stato agli overlay e non si ripete da solo.
    expect(await srv.sf.ctx.scheduler.runNow('creator', 'supporters-refresh')).toBe(true);
    await waitUntil(() => !srv.sf.ctx.scheduler.list().some((t) => t.name === 'supporters-refresh'), 15_000);
  });
});
