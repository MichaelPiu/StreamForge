import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InventoryItemDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { InventoryStore } from '../src/modules/community/inventory-store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.7b — autenticità del comando di chat e provenienza originale nei replay di `community_item_used`. Server reale, motore Automation, Event Bus e SQLite su file temporanei; nessun account esterno.

let srv: TestServer;
let s: Session;
let dir: string;
const db = () => srv.sf.ctx.db;
const istore = () => new InventoryStore(db());
const idef = (name: string, o: Partial<InventoryItemDef> = {}): InventoryItemDef => ({ name, description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, ...o });
const verified = () => expect(inventoryVerify(db())).toMatchObject({ ok: true, issues: [] });
let seq = 0;
let rid = 0;
const requestId = () => `p457b-req-${String(++rid).padStart(6, '0')}`;

const inject = async <T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const headers: Record<string, string> = { cookie: s.cookie };
  if (method !== 'GET') headers['x-csrf-token'] = s.csrf;
  const r = await srv.sf.app.inject({ method, url, headers, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: r.statusCode, body: (r.body ? JSON.parse(r.body) : null) as T };
};
const adjust = (user: string, body: Record<string, unknown>) => inject<{ ok: boolean; duplicate: boolean; result: { opId: string } }>('POST', `/api/v1/community/profiles/${user}/inventory/adjust`, { requestId: requestId(), reason: 'prova 4.5.7a', ...body });
const grant = async (user: string, item: string, quantity: number, extra: Record<string, unknown> = {}) => expect((await adjust(user, { op: 'grant', item, quantity, ...extra })).status).toBe(200);
const points = (user: string) => db().get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
const give = (user: string, delta: number) => call(srv.base, s, 'POST', '/api/v1/automation/points', { user, delta, reason: 'prova' });
const held = (user: string, itemId: string) => db().get<{ q: number | null }>('SELECT SUM(quantity) AS q FROM community_inventory WHERE user = ? AND item_id = ?', [user, itemId])?.q ?? 0;
const useOps = () => db().all<{ id: string; idem_key: string; actor: string; result: string }>("SELECT id, idem_key, actor, result FROM community_inventory_ops WHERE kind = 'use' ORDER BY rowid");
const usedEvents = () => db().all<{ source_id: string; user_login: string; data: string }>("SELECT source_id, user_login, data FROM events WHERE type = 'community_item_used' ORDER BY rowid");
const eventsOf = (opId: string) => usedEvents().filter((e) => e.source_id === `use:${opId}`);

type Run = { id: string; action_id: string; status: string; args: string };
const allRuns = () => db().all<Run>('SELECT id, action_id, status, args FROM automation_runs ORDER BY rowid');
const argsOf = (r: Run) => JSON.parse(r.args) as Record<string, unknown>;
const commandRuns = (alias: string) => allRuns().filter((r) => argsOf(r).alias === alias);
const runsOf = (a: string) => allRuns().filter((r) => r.action_id === a);
const idle = (r: Run) => r.status !== 'queued' && r.status !== 'running';
const done = (alias: string, n: number) => () => {
  const r = commandRuns(alias);
  return r.length === n && r.every(idle);
};
const lastArgs = (alias: string) => argsOf(commandRuns(alias).at(-1)!);
async function say(loginName: string, text: string, o: { platform?: 'twitch' | 'youtube'; id?: string; wait?: boolean } = {}): Promise<string> {
  const alias = text.split(' ')[0]!;
  const before = commandRuns(alias).length;
  const id = o.id ?? `p457b-m${++seq}`;
  srv.sf.ctx.bus.publish({ platform: o.platform ?? 'twitch', type: 'chat_message', sourceId: id, user: { id: loginName, login: loginName, displayName: loginName }, message: text, data: { roles: ['viewer'], messageId: id } });
  if (o.wait !== false) await waitUntil(done(alias, before + 1), 8000);
  return id;
}
const restart = async () => {
  await srv.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
};

let chiave: string;
const node = (id: string, type: string, params: Record<string, unknown>) => ({ id, type, enabled: true, params });
const mkAction = async (name: string, subActions: unknown[], triggers: unknown[]) => {
  const r = await inject<{ id: string }>('POST', '/api/v1/automation/actions', { name, queueId: 'default', subActions, triggers });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
};
const onUsed = (itemId?: string) => [{ type: 'community_item_used', criteria: itemId ? { itemId } : {} }];
const mkCommand = async (id: string, alias: string, subActions: unknown[]) => {
  expect((await inject('PUT', `/api/v1/automation/commands/${id}`, { name: id, aliases: [alias], mode: 'start', userCooldownSec: 0, roles: [], cost: 0, enabled: true })).status).toBe(200);
  return mkAction(`cmd-${id}`, subActions, [{ type: 'command', criteria: { commandId: id } }]);
};
const settled = (a: string, n: number) => () => runsOf(a).length === n && runsOf(a).every(idle);

beforeAll(async () => {
  dir = tempDir('sf-p457b-');
  const first = await startServer({ dataDir: dir });
  await first.close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
  srv = await startServer({ dataDir: dir });
  s = await login(srv.base);
  chiave = istore().createItem(idef('Chiave')).id;
  expect((await call(srv.base, s, 'POST', '/api/v1/community/commands/install')).status).toBe(200);
  const cmds = (await call<{ id: string; aliases: string[] }[]>(srv.base, s, 'GET', '/api/v1/automation/commands')).body;
  for (const alias of ['!inv', '!use', '!buy']) {
    const c = cmds.find((x) => x.aliases.includes(alias))!;
    expect((await call(srv.base, s, 'PUT', `/api/v1/automation/commands/${c.id}`, { ...c, enabled: true, userCooldownSec: 0 })).status).toBe(200);
  }
}, 30_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
});


// ------------------------------------------------------------------------------------------
describe('P — contesto autentico del comando: argomenti riscrivibili da un\'automazione non contano', () => {
  const useKey = (eventId: string, actionId: string, nodeId: string, n = 1) => `invchat:${createHash('sha256').update(JSON.stringify(['twitch', eventId, actionId, nodeId, n])).digest('hex')}`;

  it('chat_use: rawInput, sourceEventId ed eventId riscritti non cambiano oggetto, quantità né chiave idempotente', async () => {
    const reale = istore().createItem(idef('Reale')).id;
    const falso = istore().createItem(idef('Falso')).id;
    await grant('twitch:aut', reale, 5);
    await grant('twitch:aut', falso, 5);
    const a = await mkCommand('autuse', '!autuse', [
      node('r', 'core.set_argument', { name: 'rawInput', value: 'falso 4' }),
      node('e', 'core.set_argument', { name: 'sourceEventId', value: 'id-finto' }),
      node('i', 'core.set_argument', { name: 'eventId', value: 'id-finto' }),
      node('c', 'community.chat_use', {}),
    ]);
    const msg = await say('aut', '!autuse reale 2');
    expect(held('twitch:aut', reale)).toBe(3);
    expect(held('twitch:aut', falso)).toBe(5);
    const op = useOps().at(-1)!;
    const chatEventId = db().get<{ id: string }>("SELECT id FROM events WHERE platform = 'twitch' AND type = 'chat_message' AND source_id = ?", [msg])!.id;
    expect(op.idem_key).toBe(useKey(chatEventId, a, 'c'));
    // l'id dell'evento di avvio resta quello reale nella riga persistita (un requeue non eredita il valore riscritto)
    const run = commandRuns('!autuse').at(-1)!;
    const startId = db().get<{ id: string }>("SELECT id FROM events WHERE type = 'command' AND source_id LIKE ?", [`cmd:${chatEventId}:%`])!.id;
    expect(argsOf(run).eventId).toBe(startId);
    // replay dalla riga persistita: stessa chiave, nessun secondo consumo
    srv.sf.modules.automation.engine.requeue(run.id);
    await waitUntil(() => commandRuns('!autuse').length === 2 && commandRuns('!autuse').every(idle), 8000);
    expect(held('twitch:aut', reale)).toBe(3);
    expect(useOps().filter((o) => o.idem_key === op.idem_key)).toHaveLength(1);
    verified();
  });

  it('chat_use / chat_inv: eventType riscritto o testo di un altro comando non rendono autentico un comando che non lo è', async () => {
    const x = istore().createItem(idef('Autx')).id;
    await grant('twitch:aut2', x, 3);
    const a = await mkAction('manuale-use', [node('c', 'community.chat_use', {})], []);
    const before = held('twitch:aut2', x);
    // esecuzione manuale con argomenti che imitano un comando di chat: l'identità autentica manca (amministrativa) e l'evento non è un comando
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${a}/run`, { args: { userLogin: 'aut2', platform: 'twitch', eventType: 'command', sourceEventId: 'finto', rawInput: 'autx 1', eventId: 'finto' } });
    await waitUntil(settled(a, 1), 8000);
    expect(argsOf(runsOf(a)[0]!).chatUseOk).toBe(false);
    expect(held('twitch:aut2', x)).toBe(before);
    // una run avviata da un evento che non è un comando (identità spettatore ma evento di chat): nessun consumo
    const b = await mkAction('su-chat', [node('c', 'community.chat_use', {})], [{ type: 'event.chat_message', criteria: {} }]);
    await say('aut2', 'ciao a tutti', { wait: false });
    await waitUntil(() => runsOf(b).length >= 1 && runsOf(b).every(idle), 8000);
    expect(argsOf(runsOf(b)[0]!).chatUseOk).toBe(false);
    expect(held('twitch:aut2', x)).toBe(before);
  });

  it('acquisto: rawInput riscritto da un\'azione non simula né annulla la conferma del testo autentico', async () => {
    const r = await call<{ id: string }>(srv.base, s, 'PUT', '/api/v1/community/items/new', { name: 'Autcofano', cost: 10, fulfil: { kind: 'items', grants: [{ itemId: chiave, quantity: 1 }] } });
    expect(r.status).toBeLessThan(300);
    await give('twitch:aut3', 100);
    // L'automazione imposta un testo con un codice qualunque: il testo autentico non lo ha → solo offerta, nessun addebito
    await mkCommand('autbuy', '!autbuy', [node('r', 'core.set_argument', { name: 'rawInput', value: 'Autcofano conferma AAAAAAAAAAAAAAAA' }), node('b', 'community.buy', { user: '%userLogin%', item: 'Autcofano' })]);
    await say('aut3', '!autbuy');
    expect(points('twitch:aut3')).toBe(100);
    const code = /conferma ([A-Za-z0-9_-]{16})/.exec(String(lastArgs('!autbuy').buyError))![1]!;
    expect(code).not.toBe('AAAAAAAAAAAAAAAA');
    // L'automazione toglie il codice dagli argomenti: il testo autentico lo contiene → il comando del visore vale come conferma
    await mkCommand('autbuy2', '!autbuy2', [node('r', 'core.set_argument', { name: 'rawInput', value: 'Autcofano' }), node('b', 'community.buy', { user: '%userLogin%', item: 'Autcofano' })]);
    await say('aut3', '!autbuy2');
    const code2 = /conferma ([A-Za-z0-9_-]{16})/.exec(String(lastArgs('!autbuy2').buyError))![1]!;
    await say('aut3', `!autbuy2 conferma ${code2}`);
    expect(lastArgs('!autbuy2').buyOk).toBe(true);
    expect(points('twitch:aut3')).toBe(90);
    // alias reale nel suggerimento di conferma
    expect(String(lastArgs('!autbuy').buyError)).toContain('!autbuy Autcofano conferma');
    verified();
  });
});

// ------------------------------------------------------------------------------------------
describe('Q — provenienza originale nei replay di community_item_used', () => {
  const failPublish = <T>(fn: () => Promise<T>) => async () => {
    const engine = srv.sf.modules.automation.engine;
    const original = engine.publish.bind(engine);
    engine.publish = ((e: { type: string }, o?: unknown) => {
      if (e.type === 'community_item_used') throw new Error('bus non disponibile');
      return (original as (a: unknown, b?: unknown) => void)(e, o);
    }) as typeof engine.publish;
    try {
      return await fn();
    } finally {
      engine.publish = original;
    }
  };
  type Used = { origin: { chain: number; root: string; runId?: string }; actor?: string };
  const usedOf = (opId: string): Used[] => eventsOf(opId).map((e) => ({ origin: (JSON.parse(e.data) as { __origin: Used['origin'] }).__origin, actor: (JSON.parse(e.data) as { __actor?: string }).__actor }));

  it('requeue amministrativo dopo un errore di pubblicazione: stessa radice, stessa catena, stessa autorità dello spettatore', async () => {
    const it = istore().createItem(idef('Prov1')).id;
    const react = await mkAction('reagisci-prov1', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:pv1', it, 5);
    const msg = `p457b-pv-${++seq}`;
    await failPublish(async () => {
      await say('pv1', '!use prov1', { id: msg });
    })();
    const op = useOps().at(-1)!;
    expect(eventsOf(op.id)).toHaveLength(0);
    const saved = (JSON.parse(op.result) as { prov?: { chain: number; root: string; actor: string } }).prov;
    expect(saved).toEqual({ chain: 0, root: expect.stringMatching(/^event:/), actor: 'twitch:pv1' });
    const first = commandRuns('!use').at(-1)!;
    // requeue: il motore azzera catena e radice (per progetto); l'evento deve portare comunque quelle originali
    srv.sf.modules.automation.engine.requeue(first.id);
    await waitUntil(settled(react, 1), 8000);
    const [ev] = usedOf(op.id);
    expect(ev!.origin.root).toBe(saved!.root);
    expect(ev!.origin.chain).toBe(0);
    expect(ev!.actor).toBe('twitch:pv1');
    expect(ev!.origin.runId).not.toBe(first.id);
    expect(argsOf(runsOf(react)[0]!)).toMatchObject({ __actor: 'twitch:pv1', __root: saved!.root, __chain: 1 });
    expect(held('twitch:pv1', it)).toBe(4);
    verified();
  });

  it('replay dopo un riavvio: la provenienza è persistita nel risultato, non in memoria', async () => {
    const it = istore().createItem(idef('Prov2')).id;
    const react = await mkAction('reagisci-prov2', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:pv2', it, 5);
    await failPublish(async () => {
      await say('pv2', '!use prov2');
    })();
    const op = useOps().at(-1)!;
    const first = commandRuns('!use').at(-1)!;
    const root = (JSON.parse(op.result) as { prov: { root: string } }).prov.root;
    await restart();
    srv.sf.modules.automation.engine.requeue(first.id);
    await waitUntil(settled(react, 1), 8000);
    expect(usedOf(op.id)[0]!.origin.root).toBe(root);
    expect(usedOf(op.id)[0]!.actor).toBe('twitch:pv2');
    verified();
  });

  it('la provenienza non compare nelle API, nel payload dell\'evento né negli argomenti Automation', async () => {
    const it = istore().createItem(idef('Prov3')).id;
    const react = await mkAction('reagisci-prov3', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:pv3', it, 2);
    await say('pv3', '!use prov3');
    await waitUntil(settled(react, 1), 8000);
    const op = useOps().at(-1)!;
    const ev = JSON.parse(eventsOf(op.id)[0]!.data) as Record<string, unknown>;
    expect(JSON.stringify(ev)).not.toMatch(/"prov"/);
    expect(Object.keys(argsOf(runsOf(react)[0]!))).not.toContain('prov');
    const ops = await inject<{ items?: unknown[] } | unknown[]>('GET', '/api/v1/community/profiles/twitch:pv3/inventory/ops');
    expect(JSON.stringify(ops.body)).not.toMatch(/"prov"/);
  });

  it('risultato storico senza provenienza: il replay non acquisisce autorità («non verificata»), nessun consumo nuovo', async () => {
    const it = istore().createItem(idef('Prov4')).id;
    const react = await mkAction('reagisci-prov4', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    await grant('twitch:pv4', it, 5);
    await failPublish(async () => {
      await say('pv4', '!use prov4');
    })();
    const op = useOps().at(-1)!;
    const first = commandRuns('!use').at(-1)!;
    // simula un'operazione storica: nessuna provenienza nel risultato
    const res = JSON.parse(op.result) as Record<string, unknown>;
    delete res.prov;
    db().run('UPDATE community_inventory_ops SET result = ? WHERE id = ?', [JSON.stringify(res), op.id]);
    srv.sf.modules.automation.engine.requeue(first.id);
    await waitUntil(settled(react, 1), 8000);
    expect(usedOf(op.id)[0]!.actor).toBe('system:unverified');
    expect(argsOf(runsOf(react)[0]!).__actor).toBe('system:unverified');
    expect(held('twitch:pv4', it)).toBe(4);
  });

  it('use_item in una run amministrativa: la provenienza salvata è quella amministrativa, non quella del proprietario', async () => {
    const it = istore().createItem(idef('Prov5')).id;
    const react = await mkAction('reagisci-prov5', [node('n', 'core.set_argument', { name: 'v', value: '1' })], onUsed(it));
    const use = await mkAction('use-prov5', [node('u', 'community.use_item', { user: '%userLogin%', item: 'Prov5', quantity: '1' })], []);
    await grant('twitch:pv5', it, 3);
    await call(srv.base, s, 'POST', `/api/v1/automation/actions/${use}/run`, { args: { userLogin: 'pv5', platform: 'twitch' } });
    await waitUntil(settled(react, 1), 8000);
    const op = useOps().at(-1)!;
    expect((JSON.parse(op.result) as { prov: { actor: string } }).prov.actor).toBe('@admin');
    expect(argsOf(runsOf(react)[0]!).__actor).toBe('@admin');
  });
});
