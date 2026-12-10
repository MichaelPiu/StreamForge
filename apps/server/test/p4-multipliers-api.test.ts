import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, type CommunitySettings } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// Fase 4 — Step 4.3.2: contratto usato dalla sezione «Moltiplicatori» della dashboard.
// Server vero con il modulo Community acceso e impostazioni salvate prima della 4.3 (senza la
// sezione `multipliers`). Nessun servizio esterno.

let srv: TestServer;
let s: Session;
let dir: string;

const T0 = Date.UTC(2026, 11, 5, 18);
const HOUR = 3_600_000;
const OLD = (() => {
  const o = structuredClone(DEFAULT_COMMUNITY_SETTINGS) as Partial<CommunitySettings>;
  delete o.multipliers;
  o.currencyName = 'gemme';
  o.earning = { ...DEFAULT_COMMUNITY_SETTINGS.earning, chatPoints: 7, dailyCap: 300 };
  return o;
})();

const settings = async () => (await call<{ settings: CommunitySettings }>(srv.base, s, 'GET', '/api/v1/community')).body.settings;
const put = (body: unknown, sess: Session | null = s, headers: Record<string, string> = {}) => call<CommunitySettings & { error?: string; message?: string }>(srv.base, sess, 'PUT', '/api/v1/community/settings', body, headers);
/** Tutto tranne i moltiplicatori: deve restare identico a ogni salvataggio della sezione. */
const rest = (x: CommunitySettings) => {
  const { multipliers: _m, ...o } = x;
  return o;
};

beforeAll(async () => {
  dir = tempDir('sf-p432-');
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

describe('impostazioni dei moltiplicatori via API', () => {
  it('impostazioni vecchie: sezione assente → default spenti, il resto intatto', async () => {
    const cur = await settings();
    expect(cur.multipliers).toEqual({ enabled: false, maxMultiplier: 3, roles: {}, windows: [] });
    expect(cur.currencyName).toBe('gemme');
    expect(cur.earning).toMatchObject({ chatPoints: 7, dailyCap: 300 });
  });

  it('salvataggio, riapertura e modifica senza perdere le altre impostazioni Community', async () => {
    const before = rest(await settings());
    const body = {
      multipliers: {
        enabled: true,
        maxMultiplier: 4,
        roles: { vip: 1.5, subscriber: 2 },
        windows: [
          { id: 'w1', name: 'Maratona', start: T0, end: T0 + 2 * HOUR, factor: 1.5, sources: ['raid', 'chat'] },
          { id: 'w2', name: 'Follow night', start: T0 + HOUR, end: T0 + 3 * HOUR, factor: 2, sources: [] },
        ],
      },
    };
    const r = await put(body);
    expect(r.status).toBe(200);
    expect(r.body.multipliers).toEqual(body.multipliers);
    // Riapertura: GET restituisce quanto salvato.
    expect((await settings()).multipliers).toEqual(body.multipliers);
    expect(rest(await settings())).toEqual(before);

    // Modifica di una finestra, eliminazione dell'altra, ruolo tolto.
    const edit = { multipliers: { ...body.multipliers, roles: { subscriber: 2 }, windows: [{ ...body.multipliers.windows[0]!, factor: 3, sources: ['raid'] }] } };
    expect((await put(edit)).status).toBe(200);
    const after = await settings();
    expect(after.multipliers.roles).toEqual({ subscriber: 2 });
    expect(after.multipliers.windows).toEqual([{ id: 'w1', name: 'Maratona', start: T0, end: T0 + 2 * HOUR, factor: 3, sources: ['raid'] }]);
    expect(rest(after)).toEqual(before);

    // Spegnimento: le regole restano salvate, nessun effetto.
    expect((await put({ multipliers: { ...edit.multipliers, enabled: false } })).status).toBe(200);
    expect((await settings()).multipliers).toMatchObject({ enabled: false, roles: { subscriber: 2 } });
    expect(rest(await settings())).toEqual(before);
  });

  it('fonti non consentite scartate dal server anche se inviate', async () => {
    const r = await put({ multipliers: { enabled: true, windows: [{ id: 'x', name: 'Tentativo', start: T0, end: T0 + HOUR, factor: 2, sources: ['bits', 'donation', 'superchat', 'sub', 'resub', 'gift_sub', 'membership', 'channel_points'] }] } });
    expect(r.status).toBe(200);
    expect(r.body.multipliers.windows[0]!.sources).toEqual([]);
  });

  it('errori: 400 con messaggio, impostazioni invariate', async () => {
    const saved = await settings();
    const w = { name: 'W', start: T0, end: T0 + HOUR, factor: 2 };
    for (const bad of [
      { windows: Array.from({ length: 21 }, (_, i) => ({ ...w, id: `w${i}` })) },
      { windows: [{ ...w, end: T0 }] },
      { windows: [{ ...w, name: '' }] },
      { windows: [{ ...w, start: 'ieri' }] },
    ]) {
      const r = await put({ multipliers: { enabled: true, ...bad } });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_input');
      expect(typeof r.body.message).toBe('string');
    }
    expect(await settings()).toEqual(saved);
  });

  it('venti finestre accettate', async () => {
    const windows = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, name: `F${i}`, start: T0 + i * HOUR, end: T0 + (i + 1) * HOUR, factor: 1.1, sources: [] }));
    const r = await put({ multipliers: { windows } });
    expect(r.status).toBe(200);
    expect(r.body.multipliers.windows).toHaveLength(20);
  });

  it('autenticazione, CSRF e permessi', async () => {
    const saved = await settings();
    expect((await put({ multipliers: { enabled: true } }, null)).status).toBe(401);
    const noCsrf = await call(srv.base, null, 'PUT', '/api/v1/community/settings', { multipliers: { enabled: true } }, { cookie: s.cookie });
    expect(noCsrf.status).toBe(403);
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'mod-molt', password: 'password-moderatore-m', role: 'moderator' });
    const mod = await login(srv.base, 'mod-molt', 'password-moderatore-m');
    const r = await put({ multipliers: { enabled: true, maxMultiplier: 10, roles: { vip: 10 } } }, mod);
    expect(r.status).toBe(403);
    expect(await settings()).toEqual(saved);
  });
});
