import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, type CommunitySettings } from '@streamforge/shared';
import { presenceFromDraft, presencePayload, readPresence, textFromPresence } from '../../dashboard/src/lib/presence.ts';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// Fase 4 — Step 4.4.4: contratto usato dalla sezione «Permanenza in chat» della dashboard, con il
// corpo esatto che la pagina invia. Server vero con il modulo Community acceso e impostazioni
// salvate prima della 4.4 (senza `presence`) ma con moltiplicatori, livelli e giochi propri.

let srv: TestServer;
let s: Session;
let dir: string;

const OLD = (() => {
  const o = structuredClone(DEFAULT_COMMUNITY_SETTINGS) as Partial<CommunitySettings>;
  delete o.presence;
  o.currencyName = 'gemme';
  o.earning = { ...DEFAULT_COMMUNITY_SETTINGS.earning, chatPoints: 7, dailyCap: 300 };
  o.multipliers = { enabled: true, maxMultiplier: 4, roles: { vip: 2 }, windows: [{ id: 'w1', name: 'Maratona', start: 0, end: 86_400_000, factor: 3, sources: ['chat'] }] };
  o.levels = { base: 50, exponent: 2, max: 40 };
  o.games = { ...DEFAULT_COMMUNITY_SETTINGS.games, enabled: true, maxBet: 900 };
  return o;
})();

const settings = async () => (await call<{ settings: CommunitySettings }>(srv.base, s, 'GET', '/api/v1/community')).body.settings;
const put = (body: unknown, sess: Session | null = s, headers: Record<string, string> = {}) => call<CommunitySettings>(srv.base, sess, 'PUT', '/api/v1/community/settings', body, headers);
const rest = (x: CommunitySettings) => {
  const { presence: _p, ...o } = x;
  return o;
};

beforeAll(async () => {
  dir = tempDir('sf-p444-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.run('INSERT INTO community_settings (id, def) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [JSON.stringify(OLD)]);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
});

afterAll(async () => {
  await srv.close();
  cleanup(dir);
});

describe('impostazioni della permanenza dalla dashboard', () => {
  it('impostazioni vecchie: permanenza spenta con i default, il resto intatto', async () => {
    const cur = await settings();
    expect(readPresence(cur)).toEqual({ enabled: false, idleMin: 10, blockMin: 5, pointsPerBlock: 1, liveCap: 60, dailyCap: 120 });
    expect(cur.presence).toEqual(DEFAULT_COMMUNITY_SETTINGS.presence);
    expect(cur.multipliers).toEqual(OLD.multipliers);
    expect(cur.levels).toEqual(OLD.levels);
  });

  it('salvataggio di tutti i campi, riapertura e seconda modifica senza toccare le altre sezioni', async () => {
    const before = rest(await settings());
    const draft = presenceFromDraft(true, { idleMin: '15', pointsPerBlock: '3', liveCap: '100.000', dailyCap: '1' })!;
    const r = await put(presencePayload(draft));
    expect(r.status).toBe(200);
    expect(r.body.presence).toEqual(draft);
    // Riapertura della pagina: stessi valori, bozza pulita.
    const reopened = await settings();
    expect(readPresence(reopened)).toEqual(draft);
    expect(textFromPresence(readPresence(reopened))).toEqual({ idleMin: '15', pointsPerBlock: '3', liveCap: '100000', dailyCap: '1' });
    expect(rest(reopened)).toEqual(before);
    // Spegnimento: gli altri valori della permanenza restano.
    const off = presenceFromDraft(false, textFromPresence(readPresence(reopened)))!;
    expect((await put(presencePayload(off))).body.presence).toEqual({ ...draft, enabled: false });
    expect(rest(await settings())).toEqual(before);
  });

  it('salvataggi delle altre sezioni non toccano la permanenza', async () => {
    const p = readPresence(await settings());
    expect((await put({ currencyName: 'stelle', multipliers: { ...OLD.multipliers, enabled: false } })).status).toBe(200);
    const after = await settings();
    expect(after.presence).toEqual(p);
    expect(after.currencyName).toBe('stelle');
  });

  it('errori: senza sessione 401, senza CSRF 403, moderatore 403; nulla cambia', async () => {
    const saved = await settings();
    const body = presencePayload({ ...readPresence(saved), enabled: true, idleMin: 2 });
    expect((await put(body, null)).status).toBe(401);
    expect((await call(srv.base, null, 'PUT', '/api/v1/community/settings', body, { cookie: s.cookie })).status).toBe(403);
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'mod-perm', password: 'password-moderatore-p', role: 'moderator' });
    const mod = await login(srv.base, 'mod-perm', 'password-moderatore-p');
    expect((await put(body, mod)).status).toBe(403);
    expect(await settings()).toEqual(saved);
  });
});
