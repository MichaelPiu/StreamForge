import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { OVERLAY_PROTOCOL_VERSION, type ActionRunDto, type ModuleStateDto, type OverlayDto } from '@streamforge/shared';
import { Scheduler } from '../src/core/scheduler.ts';
import { PriorityBacklog, QueueManager, type Lane } from '../src/core/queue.ts';
import { ModuleRegistry, ModuleError } from '../src/core/module-registry.ts';
import { OutboundHttp, OutboundError, isLoopbackAddress, isNonPublicAddress } from '../src/core/net/outbound.ts';
import { capabilityFor } from '../src/core/permissions.ts';
import { registeredRoutes } from '../src/api/http.ts';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { MODULE_REGISTRY_MIGRATIONS } from '../src/core/module-registry.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';
import { join } from 'node:path';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ALL_OPTIONAL_OFF = { STREAMFORGE_DISABLED_MODULES: 'effects,extapi,moderation,twitch,youtube,obs,bridge' };

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function adminSocket(s: TestServer, sess: Session): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${s.wsBase}/ws/admin`, { headers: { cookie: sess.cookie, origin: s.base } });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

// --------------------------------------------------------------------------------------
describe('Scheduler unico', () => {
  it('un solo timer, nessun timer senza compiti, cancelOwner', async () => {
    const sch = new Scheduler();
    expect(sch.armed).toBe(false);
    let a = 0;
    let b = 0;
    sch.every('m1', 'a', 20, () => void a++);
    sch.every('m2', 'b', 30, () => void b++);
    expect(sch.armed).toBe(true);
    expect(sch.list().map((t) => `${t.owner}/${t.name}`)).toEqual(['m1/a', 'm2/b']);
    await sleep(130);
    expect(a).toBeGreaterThanOrEqual(4);
    expect(b).toBeGreaterThanOrEqual(3);
    expect(sch.cancelOwner('m1')).toBe(1);
    const a0 = a;
    await sleep(60);
    expect(a).toBe(a0);
    sch.cancelOwner('m2');
    expect(sch.armed).toBe(false);
    expect(sch.list()).toEqual([]);
    sch.stop();
  });

  it('compito singolo, errore non blocca gli altri, compito asincrono non si sovrappone', async () => {
    const sch = new Scheduler();
    let once = 0;
    sch.after('x', 'once', 10, () => void once++);
    sch.every('x', 'boom', 10, () => {
      throw new Error('boom');
    });
    let running = 0;
    let maxRunning = 0;
    sch.every('x', 'slow', 10, async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await sleep(50);
      running--;
    });
    await sleep(120);
    expect(once).toBe(1);
    expect(maxRunning).toBe(1);
    expect(sch.list().find((t) => t.name === 'once')).toBeUndefined();
    sch.stop();
    expect(sch.armed).toBe(false);
  });
});

// --------------------------------------------------------------------------------------
describe('Queue Manager comune', () => {
  type Job = { id: number; priority: number; queuedAt: number };
  it('priorità, FIFO a parità, concorrenza, overflow reject e replace-lowest, pausa', () => {
    const started: number[] = [];
    const done: (() => void)[] = [];
    let max = 2;
    let overflow: 'reject' | 'replace-lowest' = 'reject';
    let paused = false;
    let lane: Lane<Job> | null = null;
    const backlog = new PriorityBacklog<Job>({ maxSize: () => max, overflow: () => overflow, lane: () => lane });
    const qm = new QueueManager();
    lane = qm.lane<Job>('test', { backlog, capacity: () => 1, paused: () => paused, start: (j, d) => { started.push(j.id); done.push(d); } });
    paused = true;
    expect(backlog.admit({ id: 1, priority: 10, queuedAt: 1 }).ok).toBe(true);
    expect(backlog.admit({ id: 2, priority: 50, queuedAt: 2 }).ok).toBe(true);
    expect(backlog.admit({ id: 3, priority: 90, queuedAt: 3 })).toEqual({ ok: false, reason: 'full' });
    overflow = 'replace-lowest';
    const r = backlog.admit({ id: 4, priority: 90, queuedAt: 4 });
    expect(r.ok && r.displaced?.id).toBe(1);
    lane.pump();
    expect(started).toEqual([]); // in pausa
    paused = false;
    lane.pump();
    expect(started).toEqual([4]); // capacità 1
    done.shift()!();
    lane.pump();
    expect(started).toEqual([4, 2]);
    const st = qm.stats()[0]!;
    expect(st).toMatchObject({ name: 'test', started: 2, completed: 1, rejected: 1, displaced: 1, running: 1, queued: 0 });
    max = 10;
    for (let i = 0; i < 3; i++) backlog.admit({ id: 10 + i, priority: 5, queuedAt: 10 + i });
    done.shift()!();
    lane.pump();
    expect(started.slice(2)).toEqual([10]); // FIFO a parità di priorità
  });
});

// --------------------------------------------------------------------------------------
describe('Registro dei moduli', () => {
  const defs = [
    { id: 'core1', title: 'Core', description: '', kind: 'core' as const, defaultEnabled: true, dependsOn: [] },
    { id: 'a', title: 'A', description: '', kind: 'optional' as const, defaultEnabled: true, dependsOn: [] },
    { id: 'b', title: 'B', description: '', kind: 'optional' as const, defaultEnabled: false, dependsOn: ['a'] },
  ];
  const freshDb = async () => {
    const dir = tempDir();
    const db = new Database(join(dir, 'x.db'));
    await migrate(db, MODULE_REGISTRY_MIGRATIONS, join(dir, 'backups'));
    return { db, dir };
  };

  it('predefiniti, dipendenze, core non disattivabile, persistenza', async () => {
    const { db, dir } = await freshDb();
    const r = new ModuleRegistry({ db, defs });
    r.load();
    expect(r.enabledIds()).toEqual(['core1', 'a']);
    expect(() => r.set('core1', false)).toThrow(ModuleError);
    expect(r.set('b', true)).toBe(true);
    expect(() => r.set('a', false)).toThrow(/Disattiva prima: B/);
    expect(r.set('b', false)).toBe(true);
    expect(r.set('a', false)).toBe(true);
    expect(() => r.set('b', true)).toThrow(/Attiva prima: A/);
    const again = new ModuleRegistry({ db, defs });
    again.load();
    expect(again.enabledIds()).toEqual(['core1']);
    db.close();
    cleanup(dir);
  });

  it('STREAMFORGE_DISABLED_MODULES: forza la disattivazione, rifiuta core e moduli sconosciuti', async () => {
    const { db, dir } = await freshDb();
    const r = new ModuleRegistry({ db, defs, forcedOff: new Set(['a']) });
    r.load();
    expect(r.isEnabled('a')).toBe(false);
    expect(r.isEnabled('b')).toBe(false);
    expect(() => r.set('a', true)).toThrow(/STREAMFORGE_DISABLED_MODULES/);
    expect(() => new ModuleRegistry({ db, defs, forcedOff: new Set(['core1']) })).toThrow(/core/);
    expect(() => new ModuleRegistry({ db, defs, forcedOff: new Set(['nope']) })).toThrow(/sconosciuto/);
    db.close();
    cleanup(dir);
  });
});

// --------------------------------------------------------------------------------------
describe('Server con tutti i moduli opzionali disattivati', () => {
  let s: TestServer;
  let sess: Session;
  beforeAll(async () => {
    s = await withEnv(ALL_OPTIONAL_OFF, () => startServer());
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });

  it('rotte dei moduli spenti assenti (404), integrazioni non registrate, sub-action con messaggio chiaro', async () => {
    expect((await call(s.base, sess, 'GET', '/api/v1/effects')).status).toBe(404);
    expect((await call(s.base, sess, 'GET', '/api/v1/extapi/keys')).status).toBe(404);
    expect((await call(s.base, null, 'GET', '/api/ext/v1/actions')).status).toBe(404);
    expect((await call(s.base, sess, 'GET', '/api/v1/integrations/twitch')).status).toBe(404);
    expect((await call(s.base, sess, 'POST', '/api/v1/bridge/heartbeat', { features: [] })).status).toBe(404);
    expect((await call<unknown[]>(s.base, sess, 'GET', '/api/v1/integrations')).body).toEqual([]);
    expect(s.sf.modules.effects).toBeNull();
    const st = await call<{ enabledModules: string[] }>(s.base, sess, 'GET', '/api/v1/auth/status');
    expect(st.body.enabledModules).toEqual(['automation', 'studio', 'chat']);

    const node = { id: 'n1', type: 'effects.stop_all', enabled: true, params: {} };
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', name: 'fx', subActions: [node] });
    expect(a.status).toBe(201);
    await call(s.base, sess, 'POST', `/api/v1/automation/actions/${a.body.id}/run`, {});
    let run: ActionRunDto | undefined;
    await waitUntil(async () => {
      run = (await call<ActionRunDto[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}`)).body.find((r) => r.status === 'failed');
      return !!run;
    });
    expect(run!.error).toMatch(/«Effetti interattivi» è disattivato/);
  });

  it('a riposo: nessun compito periodico tranne la pulizia oraria; nessun timer di moduli spenti', async () => {
    await sleep(150);
    expect(s.sf.ctx.scheduler.list().map((t) => `${t.owner}/${t.name}`)).toEqual(['overlays/prune']);
    // Nessuna lane di effetti: il modulo non è caricato.
    expect(s.sf.ctx.queues.stats().some((q) => q.name === 'effects')).toBe(false);
  });

  it('dashboard collegata → compiti live; scollegata → spenti', async () => {
    const ws = await adminSocket(s, sess);
    await waitUntil(() => s.sf.ctx.scheduler.list().some((t) => t.owner === 'admin-hub'));
    const names = s.sf.ctx.scheduler.list().map((t) => `${t.owner}/${t.name}`);
    expect(names).toEqual(expect.arrayContaining(['admin-hub/sweep', 'system/cpu-sample', 'system/delivery-stats']));
    ws.close();
    await waitUntil(() => !s.sf.ctx.scheduler.list().some((t) => t.owner === 'admin-hub' || t.owner === 'system'));
  });

  it('overlay collegato → ping attivo; nessun overlay → nessun ping', async () => {
    const o = await call<OverlayDto>(s.base, sess, 'POST', '/api/v1/overlays', { name: 'ping' });
    const token = new URL(o.body.url!).pathname.split('/').pop()!;
    const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
    await c.opened();
    c.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token, lastSeq: null });
    await c.waitFor((x) => x.messages.some((m) => m.type === 'welcome'));
    expect(s.sf.ctx.scheduler.list().some((t) => t.owner === 'overlay-gateway')).toBe(true);
    c.close();
    await waitUntil(() => !s.sf.ctx.scheduler.list().some((t) => t.owner === 'overlay-gateway'));
  });

  it('il cron gira solo se esiste una pianificazione attiva', async () => {
    const sched = s.sf.modules.automation.scheduler;
    expect(sched.cronArmed).toBe(false);
    const act = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', name: 'cron', subActions: [] });
    const sc = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/schedules/new', { name: 'ogni minuto', cron: '* * * * *', actionId: act.body.id, enabled: true });
    expect(sc.status, JSON.stringify(sc.body)).toBeLessThan(300);
    expect(sched.cronArmed).toBe(true);
    await call(s.base, sess, 'DELETE', `/api/v1/automation/schedules/${sc.body.id}`);
    expect(sched.cronArmed).toBe(false);
  });
});

// --------------------------------------------------------------------------------------
describe('Attivazione a caldo, persistenza dei dati del modulo, permessi', () => {
  let s: TestServer;
  let sess: Session;
  let dir: string;
  beforeAll(async () => {
    dir = tempDir();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(dir);
  });

  it('disattiva effetti → riavvio, dati intatti; riattiva → dati di nuovo disponibili', async () => {
    const before = await call<{ effects: unknown[] }>(s.base, sess, 'GET', '/api/v1/effects');
    expect(before.status).toBe(200);
    const nItems = before.body.effects.length;
    expect(nItems).toBeGreaterThan(0);
    const restarting = s.sf.restartRequested;
    const r = await call<{ restarting: boolean; modules: ModuleStateDto[] }>(s.base, sess, 'PUT', '/api/v1/system/modules/effects', { enabled: false });
    expect(r.status).toBe(200);
    expect(r.body.restarting).toBe(true);
    expect(await restarting).toMatch(/effects disattivato/);
    // Come main.ts: chiusura e ricostruzione nello stesso processo con la stessa cartella dati.
    await s.close();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
    expect((await call(s.base, sess, 'GET', '/api/v1/effects')).status).toBe(404);
    // Le tabelle del modulo spento restano con i loro dati.
    const tables = s.sf.ctx.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'effect%'").map((r) => r.name);
    expect(tables.length).toBeGreaterThan(0);
    await call(s.base, sess, 'PUT', '/api/v1/system/modules/effects', { enabled: true });
    await s.close();
    s = await startServer({ dataDir: dir });
    sess = await login(s.base);
    const after = await call<{ effects: unknown[] }>(s.base, sess, 'GET', '/api/v1/effects');
    expect(after.status).toBe(200);
    expect(after.body.effects.length).toBe(nItems);
  });

  it('OBS configurato e poi disattivato: nessuna connessione, configurazione e segreto conservati', async () => {
    // Finto server OBS WebSocket: conta solo i tentativi di connessione.
    const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    let connections = 0;
    fake.on('connection', (c) => {
      connections++;
      c.close();
    });
    await new Promise((r) => fake.once('listening', r));
    const port = (fake.address() as { port: number }).port;
    try {
      const put = await call(s.base, sess, 'PUT', '/api/v1/integrations/obs', { host: '127.0.0.1', port, enabled: true, password: 'segreto-obs-123' });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      await waitUntil(() => connections > 0);
      await call(s.base, sess, 'PUT', '/api/v1/system/modules/obs', { enabled: false });
      await s.close();
      const before = connections;
      s = await startServer({ dataDir: dir });
      sess = await login(s.base);
      await sleep(1500);
      expect(connections).toBe(before);
      expect((await call(s.base, sess, 'GET', '/api/v1/integrations/obs')).status).toBe(404);
      expect(s.sf.ctx.scheduler.list().some((t) => t.owner.includes('obs'))).toBe(false);
      const cfg = s.sf.ctx.db.get<{ config: string }>("SELECT config FROM integration_config WHERE id = 'obs'");
      expect(JSON.parse(cfg!.config)).toMatchObject({ host: '127.0.0.1', port, enabled: true });
      expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM integration_secrets WHERE id = 'obs:password'")!.n).toBe(1);
      // Riattivato: la stessa configurazione torna a collegarsi (la prova sopra non è vuota).
      await call(s.base, sess, 'PUT', '/api/v1/system/modules/obs', { enabled: true });
      await s.close();
      s = await startServer({ dataDir: dir });
      sess = await login(s.base);
      await waitUntil(() => connections > before);
      const got = await call<{ hasPassword: boolean; host: string }>(s.base, sess, 'GET', '/api/v1/integrations/obs');
      expect(got.body).toMatchObject({ host: '127.0.0.1', hasPassword: true });
    } finally {
      fake.close();
    }
  });

  it('modulo core non disattivabile; modulo sconosciuto 404', async () => {
    expect((await call(s.base, sess, 'PUT', '/api/v1/system/modules/automation', { enabled: false })).status).toBe(409);
    expect((await call(s.base, sess, 'PUT', '/api/v1/system/modules/nope', { enabled: false })).status).toBe(404);
  });

  it('ruoli: moderatore e amministratore con permessi limitati', async () => {
    const mk = await call(s.base, sess, 'POST', '/api/v1/auth/users', { username: 'mod1', password: 'password-moderatore-1', role: 'moderator' });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);
    await call(s.base, sess, 'POST', '/api/v1/auth/users', { username: 'adm1', password: 'password-amministr-1', role: 'admin' });
    const mod = await login(s.base, 'mod1', 'password-moderatore-1');
    const adm = await login(s.base, 'adm1', 'password-amministr-1');

    const st = await call<{ capabilities: string[] }>(s.base, mod, 'GET', '/api/v1/auth/status');
    expect(st.body.capabilities).toContain('effects:control');
    expect(st.body.capabilities).not.toContain('automation:write');

    // Moderatore: legge e controlla la live, non configura.
    expect((await call(s.base, mod, 'GET', '/api/v1/events')).status).toBe(200);
    expect((await call(s.base, mod, 'POST', '/api/v1/effects/queue/pause', {})).status).not.toBe(403);
    expect((await call(s.base, mod, 'PUT', '/api/v1/effects/settings', {})).status).toBe(403);
    expect((await call(s.base, mod, 'POST', '/api/v1/automation/actions', { name: 'x', queueId: 'default', subActions: [] })).status).toBe(403);
    expect((await call(s.base, mod, 'POST', '/api/v1/backup', { password: 'x' })).status).toBe(403);
    expect((await call(s.base, mod, 'GET', '/api/v1/auth/users')).status).toBe(403);
    expect((await call(s.base, mod, 'PUT', '/api/v1/system/modules/effects', { enabled: false })).status).toBe(403);
    expect((await call(s.base, mod, 'GET', '/api/v1/extapi/keys')).status).toBe(403);

    // Amministratore: configura, ma non gestisce utenti, moduli o sicurezza.
    expect((await call(s.base, adm, 'POST', '/api/v1/automation/actions', { name: 'adm', queueId: 'default', subActions: [] })).status).toBe(201);
    expect((await call(s.base, adm, 'GET', '/api/v1/auth/users')).status).toBe(403);
    expect((await call(s.base, adm, 'PUT', '/api/v1/system/modules/effects', { enabled: false })).status).toBe(403);
    expect((await call(s.base, adm, 'GET', '/api/v1/security/status')).status).toBe(403);

    // Il proprietario non si elimina; eliminare un utente chiude le sue sessioni.
    const users = (await call<{ id: string; username: string; role: string }[]>(s.base, sess, 'GET', '/api/v1/auth/users')).body;
    const owner = users.find((u) => u.role === 'owner')!;
    expect((await call(s.base, sess, 'DELETE', `/api/v1/auth/users/${owner.id}`)).status).toBe(400);
    const m = users.find((u) => u.username === 'mod1')!;
    expect((await call(s.base, sess, 'DELETE', `/api/v1/auth/users/${m.id}`)).status).toBe(200);
    expect((await call(s.base, mod, 'GET', '/api/v1/events')).status).toBe(401);
  });

  it('ogni rotta /api/v1 registrata ha una capability esplicita (nessuna ricade nella regola di sicurezza)', () => {
    const routes = registeredRoutes(s.sf.app).filter((r) => r.url.startsWith('/api/v1/') && r.method !== 'HEAD');
    expect(routes.length).toBeGreaterThan(100);
    const missing = routes.filter((r) => !capabilityFor(r.method, r.url));
    expect(missing).toEqual([]);
  });
});

// --------------------------------------------------------------------------------------
describe('Richieste HTTP in uscita (SSRF)', () => {
  let srv: Server;
  let port = 0;
  beforeAll(async () => {
    srv = createServer((req, res) => {
      if (req.url === '/big') {
        res.writeHead(200);
        res.end('x'.repeat(200_000));
      } else if (req.url === '/redirect-meta') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      } else if (req.url === '/redirect-ok') {
        res.writeHead(302, { location: `/ok` });
        res.end();
      } else if (req.url === '/hang') {
        /* nessuna risposta */
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as { port: number }).port;
  });
  afterAll(() => {
    srv.closeAllConnections();
    srv.close();
  });

  it('classifica gli indirizzi non pubblici (IPv4, IPv6, IPv4-mapped)', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '224.0.0.1']) expect(isNonPublicAddress(ip), ip).toBe(true);
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) expect(isNonPublicAddress(ip), ip).toBe(false);
  });

  it('politica public: IP privati e nomi che risolvono in privato bloccati; schemi e credenziali rifiutati', async () => {
    const out = new OutboundHttp({ lookup: async (h) => (h === 'interno.example' ? [{ address: '192.168.1.5', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]) });
    await expect(out.request({ url: `http://127.0.0.1:${port}/` })).rejects.toMatchObject({ code: 'blocked' });
    await expect(out.request({ url: `http://[::1]:${port}/` })).rejects.toMatchObject({ code: 'blocked' });
    await expect(out.request({ url: 'http://interno.example/' })).rejects.toMatchObject({ code: 'blocked' });
    await expect(out.request({ url: 'file:///etc/passwd' })).rejects.toMatchObject({ code: 'invalid_url' });
    await expect(out.request({ url: 'http://user:pw@example.com/' })).rejects.toMatchObject({ code: 'invalid_url' });
    await expect(out.request({ url: 'gopher://example.com/' })).rejects.toMatchObject({ code: 'invalid_url' });
    expect(out.stats.blocked).toBeGreaterThanOrEqual(3);
  });

  it('DNS rebinding: controllo preliminare pubblico, connessione verso IP privato bloccata', async () => {
    let n = 0;
    const out = new OutboundHttp({ lookup: async () => (n++ === 0 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]) });
    await expect(out.checkUrl(`http://rebind.example:${port}/`)).resolves.toBeInstanceOf(URL);
    await expect(out.request({ url: `http://rebind.example:${port}/` })).rejects.toMatchObject({ code: 'blocked' });
  });

  // SR-04 (0.3.0): prima questo test usava 127.0.0.1 come «rete locale», ma il loopback è
  // StreamForge stesso. Ora la rete locale si prova con un indirizzo LAN reale della macchina
  // (stessa copertura: ammessa, metadati bloccati, redirect ricontrollati) e il loopback è rifiutato.
  const lanIp = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal && isNonPublicAddress(a.address))?.address;
  it.skipIf(!lanIp)('politica lan: rete locale ammessa, metadati cloud sempre bloccati anche dopo un redirect', async () => {
    const lan = createServer(srv.listeners('request')[0] as Parameters<typeof createServer>[1]);
    await new Promise<void>((r) => lan.listen(0, lanIp, () => r()));
    const lp = (lan.address() as { port: number }).port;
    try {
      const out = new OutboundHttp({ lookup: async () => [{ address: lanIp!, family: 4 }] });
      const ok = await out.request({ url: `http://${lanIp}:${lp}/`, policy: 'lan' });
      expect(ok.json()).toEqual({ ok: true });
      await expect(out.request({ url: 'http://169.254.169.254/', policy: 'lan' })).rejects.toMatchObject({ code: 'blocked' });
      await expect(out.request({ url: `http://${lanIp}:${lp}/redirect-meta`, policy: 'lan', maxRedirects: 3 })).rejects.toMatchObject({ code: 'blocked' });
      const followed = await out.request({ url: `http://${lanIp}:${lp}/redirect-ok`, policy: 'lan', maxRedirects: 3 });
      expect(followed.status).toBe(200);
      // Senza maxRedirects il redirect non viene seguito.
      expect((await out.request({ url: `http://${lanIp}:${lp}/redirect-ok`, policy: 'lan' })).status).toBe(302);
    } finally {
      lan.closeAllConnections();
      lan.close();
    }
  });

  it('politica lan: loopback rifiutato in ogni forma, anche dopo un redirect o un DNS (SR-04)', async () => {
    for (const ip of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1']) expect(isLoopbackAddress(ip), ip).toBe(true);
    for (const ip of ['10.0.0.1', '192.168.1.10', '::ffff:a00:1', 'fe80::1', '93.184.216.34']) expect(isLoopbackAddress(ip), ip).toBe(false);
    const out = new OutboundHttp({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    await expect(out.request({ url: `http://127.0.0.1:${port}/`, policy: 'lan' })).rejects.toMatchObject({ code: 'blocked' });
    await expect(out.request({ url: `http://[::1]:${port}/`, policy: 'lan' })).rejects.toMatchObject({ code: 'blocked' });
    // Un nome che risolve in loopback (anche «localhost») è bloccato alla connessione.
    await expect(out.request({ url: `http://localhost:${port}/`, policy: 'lan' })).rejects.toMatchObject({ code: 'blocked' });
    // trusted (endpoint fissi del codice, server simulati nei test) resta invariato.
    expect((await out.request({ url: `http://127.0.0.1:${port}/`, policy: 'trusted' })).status).toBe(200);
  });

  it('limite di dimensione, timeout, limite per host', async () => {
    const out = new OutboundHttp({ perHostPerMinute: 3 });
    await expect(out.request({ url: `http://127.0.0.1:${port}/big`, policy: 'trusted', maxResponseBytes: 1000 })).rejects.toMatchObject({ code: 'too_large' });
    await expect(out.request({ url: `http://127.0.0.1:${port}/hang`, policy: 'trusted', timeoutMs: 200 })).rejects.toMatchObject({ code: 'timeout' });
    await out.request({ url: `http://127.0.0.1:${port}/`, policy: 'trusted' });
    await expect(out.request({ url: `http://127.0.0.1:${port}/`, policy: 'trusted' })).rejects.toBeInstanceOf(OutboundError);
  });
});

// --------------------------------------------------------------------------------------
describe('Carico: Event Bus e Queue Manager', () => {
  let s: TestServer;
  let sess: Session;
  beforeAll(async () => {
    s = await startServer();
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });

  it('2000 eventi → 2000 esecuzioni in una coda parallela, nessuna persa né duplicata', async () => {
    const q = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/queues/new', { name: 'carico', blocking: false, paused: false });
    expect(q.status, JSON.stringify(q.body)).toBeLessThan(300);
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: q.body.id, name: 'carico', triggers: [{ type: 'event.follow', criteria: { platform: '*' } }], subActions: [{ id: 'n1', type: 'core.comment', enabled: true, params: {} }] });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const N = 2000;
    const started = Date.now();
    for (let i = 0; i < N; i++) s.sf.ctx.bus.publish({ platform: 'twitch', type: 'follow', sourceId: `load-${i}`, user: { id: `u${i}`, login: `u${i}`, displayName: `U${i}` }, data: {} });
    const db = s.sf.ctx.db;
    await waitUntil(() => (db.get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ? AND status = 'done'", [a.body.id])?.n ?? 0) >= N, 60_000, 100);
    const total = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ?', [a.body.id])!.n;
    expect(total).toBe(N);
    const lane = s.sf.ctx.queues.stats().find((x) => x.name === `automation:${q.body.id}`)!;
    expect(lane.started).toBe(N);
    expect(lane.completed).toBe(N);
    expect(lane.running).toBe(0);
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 90_000);

  it('backpressure: oltre il limite le nuove esecuzioni sono registrate come fallite, mai perse', async () => {
    const engine = s.sf.modules.automation.engine;
    const q = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/queues/new', { name: 'piena', blocking: true, paused: true });
    expect(q.status, JSON.stringify(q.body)).toBeLessThan(300);
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: q.body.id, name: 'piena', subActions: [] });
    engine.maxQueued = 5;
    try {
      for (let i = 0; i < 8; i++) engine.enqueue(a.body.id, {}, `bp:${i}`);
    } finally {
      engine.maxQueued = 10_000;
    }
    const rows = s.sf.ctx.db.all<{ status: string; error: string | null }>('SELECT status, error FROM automation_runs WHERE action_id = ?', [a.body.id]);
    expect(rows.length).toBe(8);
    expect(rows.filter((r) => r.status === 'queued').length).toBe(5);
    expect(rows.filter((r) => r.status === 'failed' && /Coda piena/.test(r.error ?? '')).length).toBe(3);
    // Osservabile: contatore della lane nella diagnostica e cronologia filtrabile con il motivo.
    const diag = await call<{ queues: { name: string; rejected: number; queued: number }[] }>(s.base, sess, 'GET', '/api/v1/system/diagnostics');
    const lane = diag.body.queues.find((x) => x.name === `automation:${q.body.id}`)!;
    expect(lane.rejected).toBe(3);
    expect(lane.queued).toBe(5);
    const failed = await call<{ actionId: string; status: string; error: string | null }[]>(s.base, sess, 'GET', `/api/v1/automation/runs?actionId=${a.body.id}&status=failed`);
    expect(failed.body.length).toBe(3);
    for (const r of failed.body) expect(r.error).toMatch(/Coda piena \(5 esecuzioni in attesa\)/);
  });
});
