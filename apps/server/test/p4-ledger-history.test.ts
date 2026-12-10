import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/core/db/database.ts';
import { PointsLedger, type LedgerEntry } from '../src/modules/automation/ledger.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// Fase 4 — Step 4.2: storico delle transazioni con filtri (utente, valuta, tipo, intervallo di date)
// e paginazione a cursore stabile. Le righe di prova sono scritte con il registro vero
// (PointsLedger.post) e un orologio controllato, sullo stesso database del server.

let srv: TestServer;
let s: Session;
let dir: string;
const db = () => srv.sf.ctx.db;

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0); // 10 gennaio 2026, 12:00 UTC
let clock = T0;
let fake: PointsLedger;

type Q = { user?: string; currency?: 'points' | 'xp'; kind?: string; from?: number; to?: number };
const qs = (o: Record<string, string | number | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
const get = (path: string, o: Record<string, string | number | undefined> = {}) => call<LedgerEntry[]>(srv.base, s, 'GET', `${path}?${qs(o)}`);
const ledger = (o: Record<string, string | number | undefined> = {}) => get('/api/v1/community/ledger', o);

/** Tutte le righe nell'ordine atteso dello storico, filtrate in JavaScript (oracolo indipendente dall'SQL). */
function oracle(q: Q = {}): string[] {
  return db()
    .all<{ id: string; user: string; currency: string; kind: string; created_at: number }>('SELECT id, user, currency, kind, created_at FROM points_ledger')
    .filter((r) => (!q.user || r.user.toLowerCase() === q.user.toLowerCase()) && (!q.currency || r.currency === q.currency) && (!q.kind || r.kind === q.kind) && (q.from === undefined || r.created_at >= q.from) && (q.to === undefined || r.created_at < q.to))
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((r) => r.id);
}

/** Scorre tutte le pagine seguendo il cursore `before`. */
async function walk(q: Q, limit: number, path = '/api/v1/community/ledger'): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let before: string | undefined;
  let pages = 0;
  for (;;) {
    const r = await get(path, { ...q, limit, before });
    expect(r.status).toBe(200);
    pages++;
    ids.push(...r.body.map((e) => e.id));
    if (r.body.length < limit) return { ids, pages };
    before = r.body[r.body.length - 1]!.id;
    expect(pages).toBeLessThan(500);
  }
}

/** Impronta del registro e dei saldi: la consultazione non deve cambiarla. */
function fingerprint(): string {
  const h = createHash('sha256');
  h.update(JSON.stringify(db().all('SELECT * FROM points_ledger ORDER BY id')));
  h.update(JSON.stringify(db().all('SELECT * FROM automation_points ORDER BY user')));
  return h.digest('hex');
}

beforeAll(async () => {
  dir = tempDir('sf-p42-');
  // Modulo Community acceso (spento di default): la rotta /api/v1/community/ledger esiste solo così.
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  fake = new PointsLedger(db(), () => clock);
  // Saldo XP in memoria per le righe di prova in XP (quello vero è del modulo Community).
  const xp = new Map<string, number>();
  fake.xp = { get: (u) => xp.get(u.toLowerCase()) ?? 0, set: (u, _n, v) => void xp.set(u.toLowerCase(), v) };
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('registro vuoto', () => {
  it('nessuna riga: lista vuota, anche con filtri', async () => {
    expect(oracle()).toEqual([]);
    for (const o of [{}, { user: 'twitch:nessuno' }, { currency: 'xp' }, { kind: 'earn' }, { from: 0, to: T0 }]) {
      const r = await ledger(o);
      expect(r.status).toBe(200);
      expect(r.body).toEqual([]);
    }
  });
});

describe('storico con dati', () => {
  beforeAll(() => {
    // 60 movimenti su 6 giorni: due utenti, punti e XP, tre tipi.
    const users = ['twitch:alfa', 'twitch:beta'];
    for (let i = 0; i < 60; i++) {
      clock = T0 + Math.floor(i / 10) * DAY + (i % 10) * 60_000;
      const user = users[i % 2]!;
      const currency = i % 3 === 0 ? 'xp' : 'points';
      const kind = i % 5 === 0 ? 'admin' : 'earn';
      expect(fake.post({ user, delta: 5, kind, currency, idemKey: `p42:${i}`, reason: 'prova' }).ok).toBe(true);
    }
    // Spese, così il tipo «spend» esiste solo per alfa.
    for (let i = 0; i < 4; i++) {
      clock = T0 + 2 * DAY + 30 * 60_000 + i;
      expect(fake.post({ user: 'twitch:alfa', delta: -1, kind: 'spend', idemKey: `p42:spend:${i}`, requireBalance: true }).ok).toBe(true);
    }
    // 9 movimenti nello stesso millisecondo (pareggio di created_at), su due utenti.
    clock = T0 + 3 * DAY + 45 * 60_000;
    for (let i = 0; i < 9; i++) expect(fake.post({ user: i % 2 ? 'twitch:alfa' : 'twitch:gamma', delta: 1, kind: 'earn', idemKey: `p42:tie:${i}` }).ok).toBe(true);
    clock = T0;
  });

  it('senza filtri: dal più recente, ordine (created_at, id) decrescente', async () => {
    const r = await ledger({ limit: 500 });
    expect(r.status).toBe(200);
    expect(r.body.map((e) => e.id)).toEqual(oracle());
    expect(r.body).toHaveLength(73);
  });

  it('filtri singoli: utente, valuta, tipo, da, a', async () => {
    const cases: Q[] = [
      { user: 'twitch:alfa' },
      { user: 'TWITCH:Beta' }, // come prima: confronto senza distinzione di maiuscole
      { currency: 'xp' },
      { currency: 'points' },
      { kind: 'admin' },
      { kind: 'spend' },
      { from: T0 + 2 * DAY },
      { to: T0 + 2 * DAY },
    ];
    for (const q of cases) {
      const r = await ledger({ ...q, limit: 500 });
      expect(r.status, JSON.stringify(q)).toBe(200);
      const want = oracle(q);
      expect(want.length, JSON.stringify(q)).toBeGreaterThan(0);
      expect(r.body.map((e) => e.id), JSON.stringify(q)).toEqual(want);
    }
  });

  it('filtri combinati', async () => {
    const cases: Q[] = [
      { user: 'twitch:alfa', currency: 'points' },
      { user: 'twitch:alfa', kind: 'spend' },
      { user: 'twitch:beta', currency: 'xp', kind: 'earn' },
      { currency: 'points', kind: 'earn', from: T0 + DAY, to: T0 + 4 * DAY },
      { user: 'twitch:alfa', currency: 'points', kind: 'earn', from: T0 + 3 * DAY, to: T0 + 3 * DAY + 46 * 60_000 },
      { kind: 'admin', from: T0 + 5 * DAY },
    ];
    for (const q of cases) {
      const r = await ledger({ ...q, limit: 500 });
      expect(r.status, JSON.stringify(q)).toBe(200);
      const want = oracle(q);
      expect(want.length, JSON.stringify(q)).toBeGreaterThan(0);
      expect(r.body.map((e) => e.id), JSON.stringify(q)).toEqual(want);
      for (const e of r.body) {
        if (q.user) expect(e.user.toLowerCase()).toBe(q.user.toLowerCase());
        if (q.currency) expect(e.currency).toBe(q.currency);
        if (q.kind) expect(e.kind).toBe(q.kind);
      }
    }
  });

  it('intervallo: «from» incluso e «to» escluso, al millisecondo', async () => {
    const t = T0 + 3 * DAY + 45 * 60_000; // istante dei 9 movimenti in pareggio
    expect((await ledger({ from: t, to: t + 1, limit: 500 })).body).toHaveLength(9);
    expect((await ledger({ from: t + 1, to: t + 2, limit: 500 })).body).toHaveLength(0);
    expect((await ledger({ from: t - 1, to: t, limit: 500 })).body.map((e) => e.id)).toEqual(oracle({ from: t - 1, to: t }));
    // Un intervallo prima di tutte le righe o dopo: nessun risultato.
    expect((await ledger({ from: 0, to: T0 })).body).toEqual([]);
    expect((await ledger({ from: T0 + 30 * DAY })).body).toEqual([]);
  });

  it('paginazione su più pagine: nessun duplicato, nessuna riga mancante, stesso ordine', async () => {
    const combos: Q[] = [{}, { user: 'twitch:alfa' }, { currency: 'xp' }, { kind: 'earn', from: T0 + DAY }, { user: 'twitch:alfa', currency: 'points', to: T0 + 4 * DAY }];
    for (const q of combos) {
      for (const limit of [1, 4, 7, 10]) {
        const { ids, pages } = await walk(q, limit);
        expect(new Set(ids).size, `${JSON.stringify(q)} limit ${limit}`).toBe(ids.length);
        expect(ids, `${JSON.stringify(q)} limit ${limit}`).toEqual(oracle(q));
        if (ids.length > limit) expect(pages).toBeGreaterThan(1);
      }
    }
  });

  it('pareggio di timestamp: ordine deterministico per id e pagine che spezzano il gruppo', async () => {
    const t = T0 + 3 * DAY + 45 * 60_000;
    const q = { from: t, to: t + 1 };
    const a = (await ledger({ ...q, limit: 500 })).body.map((e) => e.id);
    const b = (await ledger({ ...q, limit: 500 })).body.map((e) => e.id);
    expect(a).toEqual(b);
    expect(a).toEqual([...a].sort().reverse());
    // Il cursore cade dentro il gruppo di righe con lo stesso created_at.
    for (const limit of [2, 4]) expect((await walk(q, limit)).ids).toEqual(a);
    expect((await walk({}, 5)).ids).toEqual(oracle());
  });

  it('pagine stabili mentre arrivano nuovi movimenti', async () => {
    const before = oracle({ user: 'twitch:alfa' });
    const first = await ledger({ user: 'twitch:alfa', limit: 5 });
    // Nuovi movimenti dopo la prima pagina: più recenti, non spostano le pagine successive.
    const last = first.body[first.body.length - 1]!;
    for (let i = 0; i < 3; i++) {
      clock = Date.now() + i;
      expect(fake.post({ user: 'twitch:alfa', delta: 2, kind: 'admin', idemKey: `p42:late:${i}` }).ok).toBe(true);
    }
    const ids = first.body.map((e) => e.id);
    let cursor = last.id;
    for (;;) {
      const r = await ledger({ user: 'twitch:alfa', limit: 5, before: cursor });
      ids.push(...r.body.map((e) => e.id));
      if (r.body.length < 5) break;
      cursor = r.body[r.body.length - 1]!.id;
    }
    expect(ids).toEqual(before);
    clock = T0;
  });

  it('utenti, tipi e valute inesistenti', async () => {
    expect((await ledger({ user: 'twitch:nessuno' })).body).toEqual([]);
    expect((await ledger({ user: 'youtube:alfa' })).body).toEqual([]);
    expect((await ledger({ kind: 'inesistente' })).body).toEqual([]);
    expect((await ledger({ user: 'twitch:alfa', kind: 'game' })).body).toEqual([]);
    const bad = await ledger({ currency: 'eur' });
    expect(bad.status).toBe(400);
  });

  it('validazione: intervallo, limiti numerici, cursore, lunghezze', async () => {
    const some = oracle()[3]!;
    const bad: [Record<string, string | number>, string?][] = [
      [{ from: T0, to: T0 }, 'invalid_range'],
      [{ from: T0 + DAY, to: T0 }, 'invalid_range'],
      [{ from: -1 }],
      [{ to: 8_640_000_000_000_001 }],
      [{ from: 'ieri' }],
      [{ from: '2026-01-10' }],
      [{ to: 1.5 }],
      [{ limit: 0 }],
      [{ limit: 501 }],
      [{ before: 'INESISTENTE' }, 'invalid_cursor'],
      [{ before: 'x'.repeat(41) }],
      [{ kind: 'k'.repeat(21) }],
      [{ user: 'u'.repeat(121) }],
    ];
    for (const [q, code] of bad) {
      for (const path of ['/api/v1/community/ledger', '/api/v1/automation/points/ledger']) {
        const r = await get(path, q);
        expect(r.status, `${path} ${JSON.stringify(q)}`).toBe(400);
        if (code) expect((r.body as unknown as { error: string }).error, JSON.stringify(q)).toBe(code);
      }
    }
    // Limiti validi: estremi accettati.
    expect((await ledger({ from: 0, to: 8_640_000_000_000_000, limit: 500 })).body.map((e) => e.id)).toEqual(oracle());
    expect((await ledger({ before: some, limit: 1 })).body.map((e) => e.id)).toEqual([oracle()[4]]);
    // Senza sessione: come prima, nessun accesso.
    expect((await call(srv.base, null, 'GET', '/api/v1/community/ledger')).status).toBe(401);
  });

  it('compatibilità con le richieste dei client esistenti', async () => {
    // Dashboard 0.3.0: ?limit=200 e ?limit=200&user=…; stessa forma (array di movimenti).
    const old = await ledger({ limit: 200 });
    expect(old.status).toBe(200);
    expect(Array.isArray(old.body)).toBe(true);
    expect(Object.keys(old.body[0]!).sort()).toEqual(['actor', 'balanceAfter', 'createdAt', 'currency', 'delta', 'id', 'idemKey', 'kind', 'reason', 'reversedBy', 'reverses', 'ref', 'user'].sort());
    expect((await ledger({ limit: 200, user: 'twitch:beta' })).body.map((e) => e.id)).toEqual(oracle({ user: 'twitch:beta' }));
    // Senza parametri: 100 righe al massimo, come prima.
    expect((await ledger()).body.map((e) => e.id)).toEqual(oracle().slice(0, 100));
    // Cursore «before» con l'id dell'ultima riga, come in 0.3.0.
    expect((await walk({}, 20)).ids).toEqual(oracle());
    // Parametri sconosciuti ignorati.
    expect((await ledger({ limit: 500, pagina: 2 })).body.map((e) => e.id)).toEqual(oracle());
    // Rotta del modulo Automazioni: stesso contratto.
    expect((await walk({ user: 'twitch:alfa', currency: 'points' }, 6, '/api/v1/automation/points/ledger')).ids).toEqual(oracle({ user: 'twitch:alfa', currency: 'points' }));
    // Storno: reversedBy resta valorizzato nello storico filtrato.
    const target = oracle({ user: 'twitch:beta', kind: 'admin' })[0]!;
    const rev = await call(srv.base, s, 'POST', `/api/v1/community/ledger/${target}/reverse`, { reason: 'prova storno' });
    expect(rev.status).toBe(200);
    const row = (await ledger({ user: 'twitch:beta', kind: 'admin', limit: 500 })).body.find((e) => e.id === target)!;
    expect(row.reversedBy).toBeTruthy();
    expect((await ledger({ user: 'twitch:beta', kind: 'reversal' })).body.map((e) => e.reverses)).toEqual([target]);
  });

  it('righe di apertura (migrazione 0005, id «open-…»): ordinate per data, non in cima', async () => {
    // Come le crea la migrazione: id non ULID e data dell'ultimo aggiornamento del saldo.
    const t = T0 - 10 * DAY;
    db().run("INSERT INTO automation_points (user, display_name, points, updated_at) VALUES ('twitch:vecchio', 'vecchio', 40, ?)", [t]);
    db().run("INSERT INTO points_ledger (id, user, currency, delta, balance_after, kind, reason, idem_key, created_at) VALUES ('open-00aa11bb22cc33dd44ee', 'twitch:vecchio', 'points', 40, 40, 'opening', 'Saldo precedente al registro', 'opening:twitch:vecchio', ?)", [t]);
    const all = (await ledger({ limit: 500 })).body;
    expect(all[all.length - 1]!.id).toBe('open-00aa11bb22cc33dd44ee');
    expect(all.map((e) => e.id)).toEqual(oracle());
    expect((await ledger({ kind: 'opening' })).body).toHaveLength(1);
    expect((await walk({}, 9)).ids).toEqual(oracle());
  });

  it('la consultazione non modifica registro né saldi', async () => {
    const fp = fingerprint();
    const n = db().get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n;
    await walk({}, 3);
    await walk({ user: 'twitch:alfa', kind: 'earn' }, 2);
    await ledger({ from: T0, to: T0 + DAY, currency: 'xp' });
    await ledger({ before: 'INESISTENTE' });
    await ledger({ from: 5, to: 1 });
    await get('/api/v1/automation/points/ledger', { limit: 500 });
    expect(fingerprint()).toBe(fp);
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM points_ledger')!.n).toBe(n);
    const v = await call<{ ok: boolean }>(srv.base, s, 'GET', '/api/v1/automation/points/verify');
    expect(v.body.ok).toBe(true);
  });

  it('query indicizzate: nessuna scansione completa né ordinamento completo nei casi principali', () => {
    const plan = (where: string, params: (string | number)[]) =>
      db()
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN SELECT l.*, (SELECT r.id FROM points_ledger r WHERE r.reverses = l.id) AS reversed_by FROM points_ledger l ${where} ORDER BY l.created_at DESC, l.id DESC LIMIT 100`, params)
        .map((r) => r.detail);
    const cases: [string, (string | number)[]][] = [
      ['', []],
      ['WHERE (l.created_at, l.id) < (?, ?)', [T0, 'Z']],
      ['WHERE l.user = ?', ['twitch:alfa']],
      ['WHERE l.user = ? AND (l.created_at, l.id) < (?, ?)', ['twitch:alfa', T0, 'Z']],
      ['WHERE l.user = ? AND l.currency = ?', ['twitch:alfa', 'points']],
      ['WHERE l.created_at >= ? AND l.created_at < ?', [T0, T0 + DAY]],
      ['WHERE l.currency = ?', ['xp']],
    ];
    for (const [w, p] of cases) {
      const d = plan(w, p);
      expect(d.some((x) => /^SCAN l$/.test(x)), `${w}: ${d.join(' | ')}`).toBe(false);
      expect(d.some((x) => x === 'USE TEMP B-TREE FOR ORDER BY'), `${w}: ${d.join(' | ')}`).toBe(false);
    }
    // Filtro per tipo: indice (kind, created_at) con eventuale ordinamento parziale dei soli pareggi.
    const k = plan('WHERE l.kind = ?', ['earn']);
    expect(k.some((x) => x.includes('points_ledger_kind') || x.includes('points_ledger_time')), k.join(' | ')).toBe(true);
    expect(k.some((x) => /^SCAN l$/.test(x)), k.join(' | ')).toBe(false);
  });
});
