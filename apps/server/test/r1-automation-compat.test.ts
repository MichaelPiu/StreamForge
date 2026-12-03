import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionDef, AutomationBundle, AutomationCompatReport } from '@streamforge/shared';
import { type Session, type TestServer, call, cleanup, login, startServer, waitUntil } from './helpers.ts';
import { V020ImportError, v020Import, v020Nodes } from './fixtures/v020-automation-import.ts';

// R1 (D-59): esportazione e importazione delle automazioni tra 0.3.0 e 0.2.0. Il lato 0.2.0 è la copia
// fedele del suo import (fixture v020-automation-import.ts, dal tag v0.2.0); la prova con la 0.2.0 vera, in
// container su AMD64 e ARM64, è in scripts/upgrade-check.mjs (workflow umbrel-update).

let s: TestServer;
let sess: Session;
let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id: `n${++seq}`, type, enabled: true, params, ...extra });
async function action(body: Record<string, unknown>): Promise<string> {
  const r = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { queueId: 'default', ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id;
}
const get = async (id: string) => (await call<ActionDef>(s.base, sess, 'GET', `/api/v1/automation/actions/${id}`)).body;
const exp = (body: Record<string, unknown>) => call<AutomationBundle & { report?: AutomationCompatReport; error?: string }>(s.base, sess, 'POST', '/api/v1/automation/export', body);
const check = (body: Record<string, unknown>) => call<AutomationCompatReport & { actions: number; fullVersion: number }>(s.base, sess, 'POST', '/api/v1/automation/export/check', body);
const imp = (bundle: unknown, mode: 'merge' | 'copy' = 'copy') => call<Record<string, number>>(s.base, sess, 'POST', '/api/v1/automation/import', { bundle, mode });
const behaviour = (a: ActionDef) => ({ name: a.name, queueId: a.queueId, enabled: a.enabled, random: a.random, concurrent: a.concurrent, alwaysRun: a.alwaysRun, maxAttempts: a.maxAttempts, retryDelayMs: a.retryDelayMs, onError: a.onError, timeoutMs: a.timeoutMs, nodes: v020Nodes(a.subActions).map((n) => ({ type: n.type, enabled: n.enabled, params: n.params })) });

const ids: Record<string, string> = {};

beforeAll(async () => {
  s = await startServer();
  sess = await login(s.base);
  // «Saluto» risponde a «!saluta» con un testo che non contiene «!saluta»: nella 0.2.0 non si riattiva da sola.
  // (Fino alla 0.3.0 pre-SR-02 il caso usava un trigger senza filtro e «Ciao %user%»: nella 0.2.0 quello è un ciclo,
  // ora segnalato: vedi «Saluto a tutti» e il test SR-02 qui sotto.)
  ids.plain = await action({ name: 'Saluto', subActions: [node('chat.send', { platform: 'source', message: 'Ciao a tutti' }), node('logic.if', { left: '%user%', op: 'eq', right: 'x' }, { children: [node('chat.timeout', { platform: 'twitch', user: '%userLogin%', seconds: '30' })], elseChildren: [node('core.delay', { ms: '10' })] })], triggers: [{ type: 'event.chat_message', criteria: { contains: '!saluta' } }] });
  ids.ytBan = await action({ name: 'Ban YouTube', subActions: [node('chat.ban', { platform: 'youtube', user: '%userLogin%' })] });
  ids.srcTimeout = await action({ name: 'Timeout sorgente', subActions: [node('chat.timeout', { platform: 'source', user: '%userLogin%' })] });
  ids.prio = await action({ name: 'Priorità', priority: 90, subActions: [node('core.delay', { ms: '1' })] });
  ids.cool = await action({ name: 'Cooldown', cooldownSec: 30, userCooldownSec: 5, subActions: [node('core.delay', { ms: '1' })] });
  ids.macro = await action({ name: 'Macro', kind: 'macro', inputs: [{ name: 'x' }], outputs: ['y'], subActions: [node('core.delay', { ms: '1' })] });
  ids.callsYt = await action({ name: 'Chiama ban YT', subActions: [node('core.run_action', { actionId: ids.ytBan })] });
  ids.ytSend = await action({ name: 'Messaggio YouTube', subActions: [node('chat.send', { platform: 'youtube', message: 'x' })] });
  ids.chatLoop = await action({ name: 'Saluto a tutti', subActions: [node('chat.send', { platform: 'source', message: 'Ciao %user%' })], triggers: [{ type: 'event.chat_message', criteria: {} }] });
  ids.ytTrig = await action({ name: 'Super Chat', subActions: [node('core.delay', { ms: '1' })], triggers: [{ type: 'event.superchat', criteria: {} }] });
});
afterAll(async () => {
  await s.close();
  cleanup(s.dataDir);
});

describe('R1: la copia della 0.2.0 è fedele', () => {
  it('rifiuta versione 2, tipi sconosciuti e trigger sconosciuti', () => {
    const base = { format: 'streamforge.automation', version: 1, actions: [], triggers: [] };
    expect(() => v020Import({ ...base, version: 2 })).toThrow(V020ImportError);
    expect(() => v020Import({ ...base, actions: [{ id: 'a', name: 'a', subActions: [node('core.call_macro', {})] }] })).toThrow(/sconosciuto: core.call_macro/);
    expect(() => v020Import({ ...base, actions: [{ id: 'a', name: 'a', subActions: [] }], triggers: [{ id: 't', actionId: 'a', type: 'event.poll_vote' }] })).toThrow(V020ImportError);
    expect(v020Import({ ...base, actions: [{ id: 'a', name: 'a', priority: 1, cooldownSec: 9, subActions: [] }] }).actions[0]).not.toHaveProperty('priority');
  });
});

describe('R1: controllo prima dell’esportazione', () => {
  it('elenca ogni azione incompatibile con il motivo', async () => {
    const r = await check({});
    expect(r.status).toBe(200);
    expect(r.body.compatible).toBe(false);
    expect(r.body.fullVersion).toBe(2);
    const by = (id: string) => r.body.entries.find((e) => e.id === id)?.issues.map((i) => i.code);
    expect(by(ids.plain!)).toBeUndefined();
    expect(by(ids.ytBan!)).toEqual(['moderation_platform']);
    expect(by(ids.srcTimeout!)).toEqual(['moderation_platform']);
    expect(by(ids.prio!)).toEqual(['priority']);
    expect(by(ids.cool!)).toEqual(['cooldown']);
    expect(by(ids.macro!)).toEqual(['macro']);
    expect(by(ids.callsYt!)).toEqual(['depends_on']);
    expect(by(ids.ytSend!)).toEqual(['chat_platform']);
    expect(by(ids.ytTrig!)).toEqual(['platform_trigger']);
    expect(by(ids.chatLoop!)).toEqual(['own_message_loop']);
    expect(r.body.includedActions).toEqual([ids.plain]);
  });
});

describe('R1: esportazione completa (solo 0.3.0)', () => {
  it('versione 2, la 0.2.0 la rifiuta per intero; la 0.3.0 la reimporta identica', async () => {
    const full = await exp({});
    expect(full.status).toBe(200);
    expect(full.body.version).toBe(2);
    expect(full.body.requires).toBe('0.3.0');
    expect(() => v020Import(full.body)).toThrow(/versione non riconosciuti/);
    const before = await Promise.all(Object.values(ids).map(get));
    const r = await imp(full.body, 'copy');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.actions).toBe(Object.keys(ids).length);
    expect(r.body).not.toHaveProperty('pinnedToTwitch');
    const all = (await call<ActionDef[]>(s.base, sess, 'GET', '/api/v1/automation/actions')).body;
    for (const a of before) {
      const copy = all.find((x) => x.name === a.name && x.id !== a.id);
      expect(copy, a.name).toBeDefined();
      const c = await get(copy!.id);
      for (const k of ['priority', 'cooldownSec', 'userCooldownSec', 'kind', 'inputs', 'outputs'] as const) expect(c[k], `${a.name}.${k}`).toEqual(a[k]);
      // Piattaforme invariate (YouTube resta YouTube, sorgente resta sorgente); riferimenti rimappati alla copia.
      expect(v020Nodes(c.subActions).map((n) => n.params.platform)).toEqual(v020Nodes(a.subActions).map((n) => n.params.platform));
    }
    for (const x of all.filter((a) => !Object.values(ids).includes(a.id))) await call(s.base, sess, 'DELETE', `/api/v1/automation/actions/${x.id}`);
  });
  it('un file tutto compatibile resta versione 1', async () => {
    const r = await exp({ actionIds: [ids.plain] });
    expect(r.body.version).toBe(1);
    expect(r.body).not.toHaveProperty('requires');
  });
});

describe('R1: esportazione per la 0.2.0', () => {
  it('senza conferma: 409 con l’elenco delle esclusioni, nessun file', async () => {
    const r = await exp({ target: '0.2.0' });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe('compat_losses');
    expect(r.body.report!.excludedActions.length).toBe(Object.keys(ids).length - 1);
  });
  it('nulla di compatibile: 422', async () => {
    const r = await exp({ target: '0.2.0', actionIds: [ids.ytBan], acknowledgeLosses: true });
    expect(r.status).toBe(422);
  });
  it('con conferma: versione 1, la 0.2.0 la importa e si comporta in modo identico', async () => {
    const r = await exp({ target: '0.2.0', acknowledgeLosses: true });
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(1);
    expect(r.body.actions.map((a) => a.id)).toEqual([ids.plain]);
    const saved = v020Import(r.body);
    expect(saved.actions).toHaveLength(1);
    expect(saved.triggers.map((t) => t.type)).toEqual(['event.chat_message']);
    // Semantica: ogni campo che la 0.2.0 usa coincide; ogni moderazione è esplicitamente su Twitch
    // (la 0.2.0 la manderebbe a Twitch comunque); nessun invio su piattaforme che la 0.2.0 non ha.
    expect(behaviour(saved.actions[0]!)).toEqual(behaviour(await get(ids.plain!)));
    for (const n of v020Nodes(saved.actions[0]!.subActions)) {
      if (['chat.timeout', 'chat.ban', 'chat.delete_message'].includes(n.type)) expect(n.params.platform).toBe('twitch');
      if (n.type === 'chat.send') expect(['source', 'twitch']).toContain(n.params.platform);
    }
  });
  it('audit dell’esportazione, senza contenuti', async () => {
    const r = await call<{ action: string; details?: Record<string, unknown> | null }[]>(s.base, sess, 'GET', '/api/v1/system/audit');
    const e = r.body.find((i) => i.action === 'automation.exported' && i.details?.target === '0.2.0');
    expect(e?.details).toEqual({ target: '0.2.0', version: 1, actions: 1, excludedActions: Object.keys(ids).length - 1, excludedCommands: 0 }); // 9: le 8 di prima più «Saluto a tutti» (SR-02)
  });
});

describe('R1: dipendenze nelle esportazioni parziali', () => {
  it('con actionIds entrano le azioni chiamate e i comandi dei trigger', async () => {
    const cmd = await call<{ id: string }>(s.base, sess, 'PUT', '/api/v1/automation/commands/cmdR1', { name: 'r1', aliases: ['!r1'] });
    expect(cmd.status).toBeLessThan(300);
    const callee = await action({ name: 'Chiamata', subActions: [node('core.delay', { ms: '1' })] });
    const caller = await action({ name: 'Chiamante', subActions: [node('core.run_action', { actionId: callee })], triggers: [{ type: 'command', criteria: { commandId: 'cmdR1' } }] });
    const r = await exp({ actionIds: [caller], commandIds: [] });
    expect(r.body.actions.map((a) => a.id).sort()).toEqual([callee, caller].sort());
    expect(r.body.commands.map((c) => c.id)).toEqual(['cmdR1']);
    expect(r.body.version).toBe(1);
    expect(v020Import(r.body).actions).toHaveLength(2);
  });
});

describe('R1: file della 0.2.0 importato nella 0.3.0', () => {
  it('Timeout/Ban/Elimina senza piattaforma restano su Twitch; una piattaforma esplicita resta com’è', async () => {
    const file = {
      format: 'streamforge.automation',
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      name: 'da 0.2.0',
      author: '',
      description: '',
      actions: [
        { id: 'v020mod', name: 'Moderazione 0.2.0', queueId: 'default', subActions: [node('chat.timeout', { user: '%userLogin%', seconds: '10' }), node('logic.if', {}, { children: [node('chat.ban', { user: 'x' })], elseChildren: [node('chat.delete_message', { messageId: '%messageId%' })] })] },
        { id: 'v020yt', name: 'Esplicita YouTube', queueId: 'default', subActions: [node('chat.ban', { platform: 'youtube', user: 'x' })] },
      ],
      triggers: [],
      queues: [],
      commands: [],
      timers: [],
      schedules: [],
    };
    // Prima: la 0.2.0 stessa lo accetta.
    expect(v020Import(file).actions).toHaveLength(2);
    const r = await imp(file, 'merge');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.pinnedToTwitch).toBe(3);
    const mod = await get('v020mod');
    expect(v020Nodes(mod.subActions).filter((n) => n.type !== 'logic.if').map((n) => n.params.platform)).toEqual(['twitch', 'twitch', 'twitch']);
    expect((await get('v020yt')).subActions[0]!.params.platform).toBe('youtube');
  });
  it('eseguita da un evento YouTube, la moderazione importata va a Twitch come nella 0.2.0', async () => {
    const integrations = s.sf.ctx.integrations as unknown as { invoke: (p: string, a: string, x: Record<string, unknown>) => Promise<unknown> };
    const orig = integrations.invoke.bind(integrations);
    const calls: string[] = [];
    integrations.invoke = async (p, a) => {
      calls.push(`${p}:${a}`);
      return {};
    };
    try {
      const r = await call(s.base, sess, 'POST', '/api/v1/automation/actions/v020mod/run', { args: { platform: 'youtube', userLogin: 'spettatore', user: 'x', messageId: 'm1' } });
      expect(r.status).toBeLessThan(300);
      await waitUntil(async () => calls.length >= 2, 4000);
      // Condizione vuota: ramo "allora" (Ban). Tutte su Twitch, nessuna su YouTube.
      expect(calls).toEqual(['twitch:chat.timeout', 'twitch:chat.ban']);
    } finally {
      integrations.invoke = orig;
    }
  });
  it('i template non vengono toccati: platform mancante resta sorgente', async () => {
    const t = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/templates', { name: 'tpl R1', actionIds: [ids.srcTimeout] });
    expect(t.status).toBe(201);
    const applied = await call<{ actionIds: string[] } & Record<string, unknown>>(s.base, sess, 'POST', `/api/v1/automation/templates/${t.body.id}/apply`);
    expect(applied.status).toBe(201);
    expect(applied.body).not.toHaveProperty('pinnedToTwitch');
    expect((await get(applied.body.actionIds[0]!)).subActions[0]!.params.platform).toBe('source');
  });
});
