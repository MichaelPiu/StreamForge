import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUEUE_ID, type ActionDef, type StreamEvent, type SubActionNode, type TriggerDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore, MAX_CHANGED_ACTIONS, MAX_RUN_MARKS } from '../src/modules/automation/store.ts';
import { automationSnapshot, scanConflicts } from '../src/modules/community/channel-rewards-conflicts.ts';
import { ChannelRewardExclusivity, EXCLUSIVITY_LIMITS, MAX_REASONS } from '../src/modules/community/channel-rewards-exclusivity.ts';
import { buildWrapper } from '../src/modules/community/channel-rewards.ts';
import type { ChannelRewardDelivery } from '../src/modules/community/channel-rewards-delivery.ts';
import { ChannelRewardRemote } from '../src/modules/community/channel-rewards-remote.ts';
import type { ChannelRewardsStore, RewardRedemptionRow } from '../src/modules/community/channel-rewards-store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.6.2c.2d.2 — controllo D-86 prima di un aggiornamento su Twitch. Tre livelli distinti:
//  1. MOTORE REALE: server, Event Bus, motore, code e debugger veri; solo le sotto-azioni esterne sono spie, nessuna rete.
//  2. RIGHE DI PROVA: SQLite reale su file temporaneo, esecuzioni scritte a mano (stati che il motore attraversa in un istante).
//  3. PROVE SINTETICHE: guasti e limiti provocati, date falsificate.

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, o: Partial<SubActionNode> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params, ...o });
const manage = () => node('twitch.redemption_status', { status: 'FULFILLED' });
const run = (actionId: string, wait?: boolean) => node('core.run_action', { actionId, ...(wait === undefined ? {} : { wait }) });
const macro = (macroId: string) => node('core.call_macro', { macroId });
const say = () => node('chat.send', { message: 'ciao' });
const onReward = (criteria: TriggerDef['criteria'] = { rewardId: 'rw-1' }, o: Partial<TriggerDef> = {}): Partial<TriggerDef> => ({ type: 'event.channel_points', criteria, ...o });

const redemption = (id = 'red-1', o: { title?: string; reward?: string; channel?: string; msg?: string } = {}) =>
  ({ ...mapNotification('channel.channel_points_custom_reward_redemption.add', { id, user_id: '7', user_login: 'anna', user_name: 'Anna', user_input: '', status: 'unfulfilled', broadcaster_user_id: o.channel ?? '1001', redeemed_at: '2026-12-20T10:00:00.123Z', reward: { id: o.reward ?? 'rw-1', title: o.title ?? 'Pozione', cost: 100 } }, o.msg ?? `msg-${id}-${++seq}`, o.channel ?? '1001')!, platform: 'twitch' as const });
const rowOf = (id = 'red-1', o: Partial<RewardRedemptionRow> = {}, targetActionId: string | null = null) =>
  ({ platform: 'twitch', broadcasterId: '1001', redemptionId: id, rewardId: 'rw-1', applied: { targetActionId }, ...o }) as RewardRedemptionRow;

const codes = (r: ReturnType<ChannelRewardExclusivity['inspect']>) => `${r.status}: ${[...new Set(r.reasons.map((x) => x.code))].sort().join(',')}`;
const CLEAR = 'clear: ';

// --- Righe di prova ---------------------------------------------------------

const NOW = Date.UTC(2026, 11, 24, 12);
const STARTED = NOW - 60_000;
const open: { db: Database; dir: string }[] = [];
afterEach(() => {
  for (const o of open.splice(0)) {
    o.db.close();
    cleanup(o.dir);
  }
});

async function world(limits: ConstructorParameters<typeof ChannelRewardExclusivity>[2] = {}) {
  const dir = tempDir('sf-d86-');
  const db = new Database(join(dir, 'db.sqlite'));
  open.push({ db, dir });
  await migrate(db, AUTOMATION_MIGRATIONS, join(dir, 'bk'));
  const store = new AutomationStore(db);
  const events = new Map<string, StreamEvent>();
  const publish = (id: string, e: object) => void events.set(id, { ...e, id } as StreamEvent);
  publish('ev-1', redemption());
  const x = new ChannelRewardExclusivity(store, { event: (id) => events.get(id) ?? null }, limits);
  const action = (id: string, subActions: SubActionNode[], o: Partial<ActionDef> = {}, ...triggers: Partial<TriggerDef>[]) => {
    store.saveAction({ id, name: `nome ${id}`, group: '', queueId: DEFAULT_QUEUE_ID, enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 100, onError: 'stop', timeoutMs: 1000, subActions, ...o });
    for (const t of triggers) store.saveTrigger({ id: `t${++seq}`, actionId: id, type: 'event.follow', enabled: true, criteria: {}, ...t });
    return id;
  };
  /** Riga scritta a mano con le chiavi che scrive il motore; se è in corso la avvia l'archivio, salvo `proof: false`. `event`: evento di avvio; senza, avvio diretto. */
  const live = (actionId: string, o: { status?: string; source?: string; event?: string; actor?: string | null; args?: Record<string, unknown>; proof?: boolean; queue?: string; notBefore?: number; attempt?: number } = {}) => {
    const id = `r${String(++seq).padStart(6, '0')}`;
    const source = o.source ?? (o.event ? `queue:${id}` : 'manual:admin');
    const status = o.status ?? 'queued';
    const args = { ...(o.actor === null ? {} : { __actor: o.actor ?? (o.event ? 'twitch:anna' : '@admin') }), ...(o.event ? { __eventRef: { eventId: o.event, runId: id } } : {}), ...o.args };
    db.run('INSERT INTO automation_runs (id, action_id, action_name, queue_id, status, attempt, source, args, queued_at, not_before, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, actionId, 'x', o.queue ?? DEFAULT_QUEUE_ID, status, o.attempt ?? 1, source, JSON.stringify(args), STARTED, o.notBefore ?? 0, status === 'running' ? STARTED : null]);
    if (status === 'running' && o.proof !== false) store.markRunning(id);
    return id;
  };
  const check = (row = rowOf(), eventId = 'ev-1') => x.inspect(row, eventId);
  const dump = () => JSON.stringify(db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((t) => [t.name, db.all(`SELECT * FROM "${t.name}" ORDER BY rowid`)]));
  const clearRuns = () => {
    for (const r of db.all<{ id: string }>('SELECT id FROM automation_runs')) store.finishRun(r.id, 'done', { steps: 0, log: [] });
  };
  return { db, store, events, publish, x, action, live, check, clearRuns, dump };
}

describe('Definizioni (SQLite reale, azioni di prova)', () => {
  it('nessun conflitto: nessuna azione, oppure azioni che non toccano i riscatti', async () => {
    const w = await world();
    expect(w.check()).toEqual({ status: 'clear', reasons: [], omitted: 0 });
    w.action('suono', [node('soundboard.play'), say()], {}, onReward());
    expect(codes(w.check())).toBe(CLEAR);
  });

  it.each<[string, TriggerDef['criteria'], boolean]>([
    ['per id', { rewardId: 'rw-1' }, true],
    ['per id di un’altra ricompensa', { rewardId: 'rw-2' }, false],
    ['per titolo autentico', { rewardTitle: ' pozione ' }, true],
    ['per titolo diverso', { rewardTitle: 'Altro' }, false],
    ['senza filtro', {}, true],
    ['di un’altra piattaforma', { platform: 'kick' }, false],
  ])('trigger %s', async (_n, criteria, hit) => {
    const w = await world();
    w.action('m', [manage()], {}, onReward(criteria));
    expect(codes(w.check())).toBe(hit ? 'conflict: manages_redemption' : CLEAR);
  });

  it('il titolo è quello dell’evento salvato: rinomina e argomenti modificati non contano', async () => {
    const w = await world();
    w.action('vecchio', [manage()], {}, onReward({ rewardTitle: 'Pozione' }));
    // La ricompensa si chiama ora «Elisir»: questo riscatto è avvenuto con il titolo di prima.
    w.publish('ev-2', redemption('red-2', { title: 'Elisir' }));
    expect(codes(w.check())).toBe('conflict: manages_redemption');
    expect(codes(w.check(rowOf('red-2'), 'ev-2'))).toBe(CLEAR);
    w.live('vecchio', { event: 'ev-1', args: { rewardTitle: 'Altro' } });
    expect(w.check().reasons.map((r) => r.code)).toContain('manages_redemption');
  });

  it('titolo assente o evento non verificabile: mai `clear`', async () => {
    const w = await world();
    for (const [id, rewardTitle] of [['a', undefined], ['b', '  '], ['c', 7]] as const) {
      const e = redemption();
      w.publish(id, { ...e, data: { ...e.data, rewardTitle } });
      expect(codes(w.check(rowOf(), id))).toBe('unknown: title_missing');
    }
    w.publish('prova', { ...redemption(), test: true });
    w.publish('altro', redemption('red-9'));
    w.publish('canale', redemption('red-1', { channel: '2002' }));
    w.publish('ricompensa', redemption('red-1', { reward: 'rw-2' }));
    w.publish('follow', { ...redemption(), type: 'follow' });
    for (const id of ['inesistente', 'prova', 'altro', 'canale', 'ricompensa', 'follow']) expect(codes(w.check(rowOf(), id)), id).toBe('unknown: event_unverifiable');
  });

  it('rami, macro, azioni figlie e cicli', async () => {
    const w = await world();
    w.action('a', [node('logic.if', {}, { children: [say()], elseChildren: [macro('nome M1')] })], {}, onReward());
    w.action('m1', [run('b')], { kind: 'macro' });
    w.action('b', [run('a'), run('c', false)]);
    w.action('c', [run('b')]);
    expect(codes(w.check())).toBe(CLEAR);
    w.action('c', [run('b'), manage()]);
    expect(w.check()).toMatchObject({ status: 'conflict', reasons: [{ code: 'manages_redemption', actionId: 'c', runId: null }] });
  });

  it('riferimento dinamico, script ed effetti sconosciuti: `unknown`', async () => {
    for (const [n, code] of [[run('%azione%'), 'dynamic_reference'], [macro('~scelta~'), 'dynamic_reference'], [node('core.script'), 'indirect_effect'], [node('net.fetch'), 'indirect_effect'], [node('plugin.ignoto'), 'indirect_effect']] as const) {
      const w = await world();
      w.action('a', [n], {}, onReward());
      expect(codes(w.check()), n.type).toBe(`unknown: ${code}`);
    }
  });

  it('azione senza trigger: inattiva non è un conflitto, raggiunta sì (E1)', async () => {
    const w = await world();
    w.action('m', [manage()]);
    expect(codes(w.check())).toBe(CLEAR);
    w.action('a', [run('m')], {}, onReward());
    expect(codes(w.check())).toBe('conflict: manages_redemption');
  });

  it('altri tipi di evento: prudenti in configurazione, esclusi all’invio solo se CP9 li rifiuta (E2)', async () => {
    const w = await world();
    w.action('m', [manage()], {}, { type: 'event.follow' });
    const target = { rewardId: 'rw-1', rewardTitle: 'Pozione', titleVerified: true, targetActionId: null };
    expect(scanConflicts(automationSnapshot(w.store), target)).toMatchObject({ status: 'uncertain', findings: [{ code: 'manager_other_trigger' }] });
    expect(codes(w.check())).toBe(CLEAR);
    // Un tipo fuori dal catalogo: non si sa da quale evento parta.
    w.action('m2', [manage()], {}, { type: 'plugin.ignoto' });
    expect(codes(w.check())).toBe('unknown: manager_other_trigger');
  });

  it('azione scelta dal collegamento che aggiorna il riscatto', async () => {
    const w = await world();
    w.action('scelta', [manage()]);
    expect(codes(w.check(rowOf('red-1', {}, 'scelta')))).toBe('conflict: manages_redemption');
  });

  it('wrapper legittimo compatibile, wrapper modificato no: nessuna eccezione per id, nome o gruppo', async () => {
    const w = await world();
    const { action, trigger } = buildWrapper({ actionId: 'wr', rewardId: 'rw-1', rewardTitle: 'Pozione' });
    const { id, subActions, ...rest } = action;
    w.action(id, subActions, { ...rest, enabled: true }, { ...trigger, enabled: true });
    expect(codes(w.check())).toBe(CLEAR);
    w.action(id, [node('community.channel_reward')], { ...rest, enabled: true });
    w.live(id, { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe(CLEAR);
    w.clearRuns();
    w.action(id, [node('community.channel_reward'), manage()], { ...rest, enabled: true });
    w.live(id, { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe('conflict: live_same_redemption,manages_redemption');
    w.clearRuns();
    w.action(id, [node('community.channel_reward'), node('core.script')], { ...rest, enabled: true });
    w.live(id, { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe('unknown: indirect_effect,live_indirect');
  });
});

describe('Azioni disattivate (E6)', () => {
  it('chiamata senza attesa: il motore la esegue comunque', async () => {
    const w = await world();
    w.action('a', [run('m', false)], {}, onReward());
    w.action('m', [manage()], { enabled: false });
    expect(codes(w.check())).toBe('conflict: manages_redemption');
  });

  it('chiamata con attesa: conta solo se qualcosa può riattivarla', async () => {
    const w = await world();
    const on = (actionId: string, enabled?: boolean) => node('core.set_action_state', { actionId, ...(enabled === undefined ? {} : { enabled }) });
    w.action('a', [run('m')], {}, onReward());
    w.action('m', [manage()], { enabled: false });
    expect(codes(w.check())).toBe(CLEAR);
    w.action('altra', [on('m', false), on('suono')]);
    expect(codes(w.check())).toBe(CLEAR);
    // Riattivata da un'altra automazione, anche con un riferimento dinamico: quando, non si sa.
    w.action('altra', [on('m')]);
    expect(codes(w.check())).toBe('unknown: indirect_effect');
    w.action('altra', [on('%quale%')]);
    expect(codes(w.check())).toBe('unknown: indirect_effect');
    // Riattivata dalla stessa catena, prima o dopo la chiamata.
    w.action('altra', []);
    w.action('a', [run('m'), on('m')]);
    expect(codes(w.check())).toBe('conflict: manages_redemption');
    w.action('a', [on('m'), run('m')]);
    expect(codes(w.check())).toBe('conflict: manages_redemption');
  });

  it('macro disattivata: come un’azione chiamata con attesa', async () => {
    const w = await world();
    w.action('a', [macro('m')], {}, onReward());
    w.action('m', [manage()], { enabled: false, kind: 'macro' });
    expect(codes(w.check())).toBe(CLEAR);
    w.action('altra', [node('core.set_action_state', { actionId: 'm', enabled: true })]);
    expect(codes(w.check())).toBe('unknown: indirect_effect');
  });

  it('nodo o trigger disattivato: non esegue', async () => {
    const w = await world();
    w.action('a', [{ ...manage(), enabled: false }], {}, onReward());
    w.action('b', [manage()], {}, onReward({}, { enabled: false }));
    w.action('c', [manage()], { enabled: false }, onReward());
    expect(codes(w.check())).toBe(CLEAR);
  });
});

describe('Esecuzioni vive (righe di prova)', () => {
  it.each([
    ['in coda', { status: 'queued' }],
    ['nuovo tentativo in attesa', { status: 'queued', attempt: 2, notBefore: NOW + 60_000 }],
    ['in una coda in pausa', { status: 'queued', queue: 'ferma' }],
    ['in corso', { status: 'running' }],
    ['in corso, coda eliminata', { status: 'running', queue: 'sparita' }],
  ])('stesso riscatto, %s: conflitto', async (_n, o) => {
    const w = await world();
    w.store.saveQueue({ id: 'ferma', name: 'Ferma', blocking: true, paused: true });
    w.action('m', [manage()]);
    const id = w.live('m', { event: 'ev-1', ...o });
    expect(w.check()).toEqual({ status: 'conflict', reasons: [{ code: 'live_same_redemption', status: 'conflict', actionId: 'm', runId: id }], omitted: 0 });
  });

  it('esecuzioni concluse o interrotte: ignorate', async () => {
    const w = await world();
    w.action('m', [manage()]);
    for (const status of ['done', 'failed', 'cancelled', 'interrupted']) w.live('m', { event: 'ev-1', status });
    expect(codes(w.check())).toBe(CLEAR);
  });

  it('in coda vale la definizione che il motore userà: spenta sì, eliminata no', async () => {
    const w = await world();
    w.action('m', [manage()], { enabled: false });
    w.live('m', { event: 'ev-1' });
    w.live('eliminata', { event: 'ev-1' });
    expect(codes(w.check())).toBe('conflict: live_same_redemption');
    w.action('m', [say()], { enabled: false });
    expect(codes(w.check())).toBe(CLEAR);
  });

  it('figlia spenta chiamata con attesa: il motore la salta anche in un’esecuzione viva, salvo che qualcosa la riattivi', async () => {
    const w = await world();
    w.action('a', [run('m')], { enabled: false }, onReward());
    w.action('m', [manage()], { enabled: false });
    w.live('a', { event: 'ev-1' });
    expect(codes(w.check())).toBe(CLEAR);
    w.action('altra', [node('core.set_action_state', { actionId: 'm' })]);
    expect(codes(w.check())).toBe('unknown: live_indirect');
    w.action('altra', []);
    w.action('a', [run('m', false)], { enabled: false });
    expect(codes(w.check())).toBe('conflict: live_same_redemption');
  });

  it('altro riscatto o altro evento autentico: CP9 li esclude, qualunque argomento abbiano', async () => {
    const w = await world();
    w.publish('ev-2', redemption('red-2'));
    w.publish('ev-3', redemption('red-1', { channel: '2002' }));
    w.publish('cmd', { type: 'command', platform: 'twitch', data: {}, user: null });
    w.action('m', [manage()]);
    const args = { rewardId: 'rw-1', redemptionId: 'red-1' };
    for (const event of ['ev-2', 'ev-3', 'cmd']) for (const status of ['queued', 'running']) w.live('m', { event, status, args });
    expect(codes(w.check())).toBe(CLEAR);
  });

  it('altro riscatto con uno script o una richiesta di rete: CP9 non li ferma', async () => {
    const w = await world();
    w.publish('ev-2', redemption('red-2'));
    w.action('s', [node('net.fetch')]);
    w.live('s', { event: 'ev-2' });
    expect(codes(w.check())).toBe('unknown: live_indirect');
  });

  it('provenienza non verificabile: `unknown`, anche se gli argomenti indicano un altro riscatto', async () => {
    const w = await world();
    w.action('m', [manage()]);
    const args = { rewardId: 'rw-1', redemptionId: 'red-2' };
    w.live('m', { source: 'event:ev-1:m', actor: 'twitch:anna', args });
    expect(codes(w.check())).toBe('unknown: live_unverified');
    w.db.run('DELETE FROM automation_runs');
    w.live('m', { event: 'eliminato', args });
    expect(codes(w.check())).toBe('unknown: live_unverified');
  });

  it('avvio diretto: stesso riscatto conflitto, ogni altro caso `unknown` perché gli argomenti possono cambiare (E4)', async () => {
    const w = await world();
    w.action('m', [manage()]);
    for (const source of ['manual:admin', 'api:token']) {
      w.live('m', { source, args: { redemptionId: 'red-1' } });
      expect(codes(w.check()), source).toBe('conflict: live_direct_same');
      w.db.run('DELETE FROM automation_runs');
      for (const args of [{ redemptionId: 'red-2' }, {}]) {
        w.live('m', { source, args });
        expect(codes(w.check()), source).toBe('unknown: live_direct_any');
        w.db.run('DELETE FROM automation_runs');
      }
      w.live('m', { source, actor: null });
      expect(codes(w.check()), source).toBe('unknown: live_direct_any');
      w.db.run('DELETE FROM automation_runs');
    }
    // Avvio diretto di uno spettatore (premio dello Shop): CP9 lo rifiuta sempre.
    w.live('m', { source: 'api:shop', actor: 'twitch:anna', args: { redemptionId: 'red-1' } });
    expect(codes(w.check())).toBe(CLEAR);
  });

  it('macro e figlie di un’esecuzione viva', async () => {
    const w = await world();
    w.action('a', [macro('x')]);
    w.action('x', [run('m')], { kind: 'macro' });
    w.action('m', [manage()]);
    w.live('a', { event: 'ev-1' });
    expect(codes(w.check())).toBe('conflict: live_same_redemption');
  });

  it('debugger: la modalità scritta negli argomenti di un’altra esecuzione non conta; senza prove è sconosciuta', async () => {
    const w = await world();
    w.action('m', [manage()]);
    w.live('m', { source: 'manual:admin', args: { __executionMode: 'simulated', redemptionId: 'red-1' } });
    expect(codes(w.check())).toBe('conflict: live_direct_same');
    w.db.run('DELETE FROM automation_runs');
    w.live('m', { source: 'debug:admin', queue: '__debug', status: 'running', args: { redemptionId: 'red-2' } });
    expect(codes(w.check())).toBe('unknown: live_direct_any');
  });
});

describe('Definizione in uso di un’esecuzione in corso (E5, E10)', () => {
  const DOUBT = 'unknown: live_definition';
  type World = Awaited<ReturnType<typeof world>>;
  const setup = async (limits?: Parameters<typeof world>[0]) => {
    const w = await world(limits);
    w.action('a', [run('f'), macro('x')]);
    w.action('f', [run('g')]);
    w.action('g', [say()]);
    w.action('x', [say()], { kind: 'macro' });
    w.action('estranea', [say()]);
    const id = w.live('a', { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe(CLEAR);
    return { ...w, id };
  };
  const order = (w: Pick<World, 'store'>) => (w.store as unknown as { order: { started: Map<string, bigint>; changed: Map<string, bigint>; revision: bigint } }).order;
  /** Date che da sole direbbero «mai modificata»: non devono contare. */
  const forge = (w: Pick<World, 'db'>) => {
    w.db.run("UPDATE automation_actions SET updated_at = '2000-01-01T00:00:00.000Z'");
    w.db.run('UPDATE automation_runs SET started_at = ?', [NOW]);
  };

  const CHANGES: [string, (w: World, id: string) => void][] = [
    ['salvata senza differenze', (w, id) => w.store.saveAction(w.store.action(id)!)],
    ['modificata e ripristinata', (w, id) => {
      const before = w.store.action(id)!;
      w.store.saveAction({ ...before, subActions: [manage()] });
      w.store.saveAction(before);
    }],
    ['disattivata e riattivata', (w, id) => {
      w.store.setActionEnabled(id, false);
      w.store.setActionEnabled(id, true);
    }],
    ['eliminata', (w, id) => void w.store.deleteAction(id)],
    ['eliminata e ricreata uguale', (w, id) => {
      const before = w.store.action(id)!;
      w.store.deleteAction(id);
      w.store.saveAction(before);
    }],
  ];
  it.each(['a', 'f', 'g', 'x'].flatMap((id) => CHANGES.map(([name, change]) => [id, name, change] as const)))('azione, figlia, figlia di figlia, macro — %s %s', async (id, _n, change) => {
    const w = await setup();
    change(w, id);
    forge(w);
    expect(codes(w.check())).toBe(DOUBT);
    // Chi parte dopo la modifica ha una prova nuova; la prima esecuzione resta senza.
    if (!w.store.action(id)) return;
    w.live('a', { event: 'ev-1', status: 'running' });
    expect(w.check().reasons.map((r) => r.runId)).toEqual([w.id]);
  });

  it('modifiche ad azioni estranee, o precedenti all’avvio: nessun dubbio, qualunque data abbiano', async () => {
    const w = await setup();
    w.store.saveAction({ ...w.store.action('estranea')!, subActions: [node('soundboard.play')] });
    w.store.deleteAction('estranea');
    w.action('nuova', [say()]);
    w.db.run("UPDATE automation_actions SET updated_at = '2099-01-01T00:00:00.000Z'");
    w.db.run('UPDATE automation_runs SET started_at = NULL');
    expect(codes(w.check())).toBe(CLEAR);
  });

  it('una figlia disattivata conta: all’avvio poteva essere attiva', async () => {
    const w = await world();
    w.action('a', [run('f')]);
    w.action('f', [manage()]);
    w.live('a', { event: 'ev-1', status: 'running' });
    w.store.setActionEnabled('f', false);
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('riferimento per nome: il bersaglio di allora può essere stato un altro', async () => {
    const w = await world();
    w.action('f', [say()]);
    w.action('a', [run('nome f')]);
    w.live('a', { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('un’azione creata con l’id che prima era solo un nome', async () => {
    const w = await world();
    w.action('f', [manage()], { name: 'bersaglio' });
    w.action('a', [run('bersaglio')]);
    w.live('a', { event: 'ev-1', status: 'running' });
    w.action('bersaglio', [say()]);
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('una modifica che toglie l’aggiornamento non cancella il dubbio; in coda invece vale la definizione nuova', async () => {
    const w = await world();
    w.action('m', [manage()]);
    w.live('m', { event: 'ev-1', status: 'running' });
    w.action('m', [say()]);
    forge(w);
    expect(codes(w.check())).toBe(DOUBT);
    w.db.run("UPDATE automation_runs SET status = 'queued'");
    expect(codes(w.check())).toBe(CLEAR);
  });

  describe('orologio falsificato', () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: NOW }));
    afterEach(() => void vi.useRealTimers());
    const running = async () => {
      const w = await world();
      w.action('m', [manage()]);
      vi.setSystemTime(NOW + 10_000);
      w.live('m', { event: 'ev-1', status: 'running' });
      expect(codes(w.check())).toBe('conflict: live_same_redemption');
      vi.setSystemTime(NOW - 600_000);
      return w;
    };
    // I due falsi `clear` dello Step 4.6.2c.2d.2a: la definizione in memoria aggiorna proprio questo riscatto.
    it.each<[string, (w: World) => void]>([
      ['modificata', (w) => void w.action('m', [say()])],
      ['eliminata e ricreata', (w) => {
        w.store.deleteAction('m');
        w.action('m', [say()]);
      }],
    ])('arretramento, %s, recupero senza controlli intermedi', async (_n, change) => {
      const w = await running();
      change(w);
      vi.setSystemTime(NOW + 60_000);
      expect(codes(w.check())).toBe(DOUBT);
    });
    it('arretramento in corso, senza modifiche: la prova resta', async () => {
      const w = await running();
      expect(codes(w.check())).toBe('conflict: live_same_redemption');
      const calm = await setup();
      vi.setSystemTime(NOW - 7_200_000);
      expect(codes(calm.check())).toBe(CLEAR);
    });
  });

  it('esecuzione in corso senza annotazione: mai verificata', async () => {
    const w = await setup();
    w.clearRuns();
    const id = w.live('a', { event: 'ev-1', status: 'running', proof: false });
    forge(w);
    expect(w.check()).toEqual({ status: 'unknown', reasons: [{ code: 'live_definition', status: 'unknown', actionId: 'a', runId: id }], omitted: 0 });
  });

  it('azione sparita dal database senza passare dall’archivio: mai verificata', async () => {
    const w = await setup();
    w.db.run("DELETE FROM automation_actions WHERE id = 'a'");
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('scritture fallite: si perde la prova, non se ne crea una', async () => {
    const w = await setup();
    expect(() => w.store.saveAction({ ...w.store.action('f')!, name: null as unknown as string })).toThrow();
    expect(codes(w.check())).toBe(DOUBT);

    w.clearRuns();
    w.live('a', { event: 'ev-1', status: 'running' });
    w.db.exec("CREATE TRIGGER no_del BEFORE DELETE ON automation_actions BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect(() => w.store.deleteAction('x')).toThrow('no');
    expect(codes(w.check())).toBe(DOUBT);

    w.clearRuns();
    const id = w.live('a', { event: 'ev-1' });
    w.db.exec("CREATE TRIGGER no_run BEFORE UPDATE OF started_at ON automation_runs BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect(() => w.store.markRunning(id)).toThrow('no');
    w.db.run("UPDATE automation_runs SET status = 'running' WHERE id = ?", [id]);
    expect(codes(w.check())).toBe(DOUBT);

    w.db.exec("DROP TRIGGER no_run; CREATE TRIGGER no_end BEFORE UPDATE OF finished_at ON automation_runs BEGIN SELECT RAISE(ABORT, 'no'); END");
    w.store.markRunning(id);
    expect(codes(w.check())).toBe(CLEAR);
    expect(() => w.store.finishRun(id, 'done', { steps: 0, log: [] })).toThrow('no');
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('modifica annullata da un rollback: la definizione è quella di prima, la prova no', async () => {
    const w = await setup();
    expect(() => w.db.transaction(() => {
      w.action('f', [manage()]);
      throw new Error('annulla');
    })).toThrow('annulla');
    expect(w.store.action('f')!.subActions.map((n) => n.type)).toEqual(['core.run_action']);
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('avvio dentro una transazione: la definizione letta può essere annullata dopo, nessuna prova', async () => {
    const w = await setup();
    w.clearRuns();
    const id = w.live('a', { event: 'ev-1' });
    w.db.transaction(() => w.store.markRunning(id));
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('riga inesistente: nessuna annotazione; un secondo avvio della stessa riga non rinnova la prova', async () => {
    const w = await setup();
    w.store.markRunning('inesistente');
    expect([...order(w).started.keys()]).toEqual([w.id]);
    w.action('f', [say()]);
    w.store.markRunning(w.id);
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('le annotazioni finiscono con le esecuzioni, anche annullate; le azioni eliminate non lasciano traccia', async () => {
    const w = await setup();
    const second = w.live('estranea', { event: 'ev-1', status: 'running' });
    for (let i = 0; i < 50; i++) {
      w.action('effimera', [say()]);
      w.store.deleteAction('effimera');
    }
    expect([order(w).started.size, order(w).changed.size]).toEqual([2, 1]);
    w.store.finishRun(w.id, 'failed', { steps: 0, log: [] });
    expect([order(w).started.size, order(w).changed.size]).toEqual([1, 1]);
    w.store.finishRun(second, 'cancelled', { steps: 0, log: [] });
    expect([order(w).started.size, order(w).changed.size]).toEqual([0, 0]);
    // Senza esecuzioni in corso non si ricorda nulla, ma i valori non tornano indietro.
    const before = order(w).revision;
    w.action('effimera', [say()]);
    expect([order(w).changed.size, order(w).revision > before]).toEqual([0, true]);
  });

  it('i valori restano distinti oltre il massimo intero esatto di `number`', async () => {
    const w = await setup();
    w.clearRuns();
    order(w).revision = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    w.live('a', { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe(CLEAR);
    w.action('f', [say()]);
    expect(codes(w.check())).toBe(DOUBT);
  });

  it('troppe azioni diverse modificate: le prove in corso si perdono, quelle nuove valgono', async () => {
    const w = await setup();
    w.db.transaction(() => {
      for (let i = 0; i < MAX_CHANGED_ACTIONS; i++) w.store.deleteAction(`mai-esistita-${i}`);
    });
    expect([order(w).changed.size, codes(w.check())]).toEqual([MAX_CHANGED_ACTIONS, CLEAR]);
    w.store.deleteAction('una-in-più');
    expect([order(w).changed.size, codes(w.check())]).toEqual([0, DOUBT]);
    w.clearRuns();
    w.live('a', { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe(CLEAR);
  });

  it('troppe esecuzioni annotate: quella in più non è verificabile', async () => {
    const w = await setup({ runs: MAX_RUN_MARKS + 1 });
    for (let i = 1; i < MAX_RUN_MARKS; i++) w.live('estranea', { event: 'ev-1', status: 'running' });
    expect(codes(w.check())).toBe(CLEAR);
    const last = w.live('estranea', { event: 'ev-1', status: 'running' });
    expect(w.check()).toMatchObject({ status: 'unknown', reasons: [{ code: 'live_definition', runId: last }], omitted: 0 });
  });

  it('archivio riaperto o ripresa dopo un riavvio: nulla si ricostruisce, le esecuzioni nuove hanno prove nuove', async () => {
    const w = await setup();
    forge(w);
    const reopened = new AutomationStore(w.db);
    const y = new ChannelRewardExclusivity(reopened, { event: (id) => w.events.get(id) ?? null });
    expect(codes(y.inspect(rowOf(), 'ev-1'))).toBe(DOUBT);
    expect(reopened.recoverInterrupted().map((r) => r.id)).toEqual([w.id]);
    expect(codes(y.inspect(rowOf(), 'ev-1'))).toBe(CLEAR);
    const id = w.live('a', { event: 'ev-1', proof: false });
    reopened.markRunning(id);
    expect(codes(y.inspect(rowOf(), 'ev-1'))).toBe(CLEAR);
    // La ripresa toglie le prove anche nello stesso archivio.
    reopened.recoverInterrupted();
    w.db.run("UPDATE automation_runs SET status = 'running' WHERE id = ?", [id]);
    expect(codes(y.inspect(rowOf(), 'ev-1'))).toBe(DOUBT);
  });
});

describe('Limiti ed errori (prove sintetiche): mai `clear`', () => {
  const fill = async (limits: Parameters<typeof world>[0], build: (w: Awaited<ReturnType<typeof world>>) => void) => {
    const w = await world(limits);
    build(w);
    return codes(w.check());
  };
  it('esattamente al limite è ammesso, uno in più no', async () => {
    const actions = (n: number) => (w: Awaited<ReturnType<typeof world>>) => void Array.from({ length: n }, (_, i) => w.action(`a${i}`, [say()], {}, onReward()));
    expect(await fill({ actions: 3 }, actions(3))).toBe(CLEAR);
    expect(await fill({ actions: 3 }, actions(4))).toBe('unknown: definition_limit');
    expect(await fill({ triggers: 3 }, actions(3))).toBe(CLEAR);
    expect(await fill({ triggers: 3 }, actions(4))).toBe('unknown: definition_limit');
    expect(await fill({ nodes: 3 }, actions(3))).toBe(CLEAR);
    expect(await fill({ nodes: 3 }, actions(4))).toBe('unknown: scan_limit');
    expect(await fill({ definitionBytes: 500 }, actions(4))).toBe('unknown: definition_limit');

    const queues = (n: number) => (w: Awaited<ReturnType<typeof world>>) => void Array.from({ length: n }, (_, i) => w.live('x', { queue: `q${i}`, status: 'done' }));
    expect(await fill({ queues: 3 }, queues(3))).toBe(CLEAR);
    expect(await fill({ queues: 3 }, queues(4))).toBe('unknown: live_limit');
    const waiting = (n: number) => (w: Awaited<ReturnType<typeof world>>) => void Array.from({ length: n }, () => w.live('x'));
    expect(await fill({ scannedRuns: 3 }, waiting(3))).toBe(CLEAR);
    expect(await fill({ scannedRuns: 3 }, waiting(4))).toBe('unknown: live_limit');
  });

  it('500 esecuzioni pertinenti sì, 501 no; quelle innocue non si contano', async () => {
    const w = await world();
    w.publish('ev-2', redemption('red-2'));
    w.action('m', [manage()]);
    w.action('innocua', [say()]);
    w.db.transaction(() => {
      for (let i = 0; i < 600; i++) w.live('innocua');
      for (let i = 0; i < EXCLUSIVITY_LIMITS.runs; i++) w.live('m', { event: 'ev-2' });
    });
    expect(codes(w.check())).toBe(CLEAR);
    w.live('m', { event: 'ev-2' });
    expect(codes(w.check())).toBe('unknown: live_limit');
  });

  it('i motivi sono limitati e i conflitti vengono prima', async () => {
    const w = await world();
    w.action('m', [manage()]);
    for (let i = 0; i < 30; i++) w.live('m');
    w.live('m', { event: 'ev-1' });
    const r = w.check();
    expect([r.status, r.reasons.length, r.omitted, r.reasons[0]!.code]).toEqual(['conflict', MAX_REASONS, 31 - MAX_REASONS, 'live_same_redemption']);
  });

  it('definizione illeggibile, evento o database che fallisce', async () => {
    const w = await world();
    w.action('a', [say()]);
    w.db.exec("PRAGMA ignore_check_constraints = ON; UPDATE automation_actions SET def = '{'");
    expect(codes(w.check())).toBe('unknown: read_failed');
    const fail = () => {
      throw new Error('dettaglio interno');
    };
    expect(new ChannelRewardExclusivity(w.store, { event: fail }).inspect(rowOf(), 'ev-1')).toEqual({ status: 'unknown', reasons: [{ code: 'read_failed', status: 'unknown', actionId: null, runId: null }], omitted: 0 });
    expect(new ChannelRewardExclusivity({ conflictView: fail }, { event: () => w.events.get('ev-1')! }).inspect(rowOf(), 'ev-1').status).toBe('unknown');
  });
});

describe('Uso', () => {
  it('sola lettura: due controlli non cambiano nulla, e una modifica tra i due si vede', async () => {
    const w = await world();
    w.action('a', [run('m')], {}, onReward());
    w.action('m', [say()], { enabled: false });
    w.live('a', { event: 'ev-1' });
    const before = w.dump();
    const changes = w.db.get<{ n: number }>('SELECT total_changes() AS n')!.n;
    expect([codes(w.check()), codes(w.check())]).toEqual([CLEAR, CLEAR]);
    expect(w.dump()).toBe(before);
    expect(w.db.get<{ n: number }>('SELECT total_changes() AS n')!.n).toBe(changes);
    w.action('m', [manage()]);
    expect(codes(w.check())).toBe('conflict: live_same_redemption,manages_redemption');
  });

  it('passa dalla porta `exclusivity` di ChannelRewardRemote senza adattarla', async () => {
    const w = await world();
    const remote = new ChannelRewardRemote({} as ChannelRewardsStore, {} as ChannelRewardDelivery, { now: () => NOW, redemptions: () => { throw new Error('nessuna rete'); }, exclusivity: w.x.check('ev-1'), warn: () => undefined });
    const port = (remote as unknown as { p: { exclusivity: (r: RewardRedemptionRow) => string } }).p.exclusivity;
    expect(port(rowOf())).toBe('clear');
    w.action('m', [manage()], {}, onReward());
    expect(port(rowOf())).toBe('conflict');
    expect(port(rowOf('red-7'))).toBe('unknown');
  });
});

// --- Motore reale -----------------------------------------------------------

describe('Motore reale', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  let x: ChannelRewardExclusivity;
  let release: () => void;
  let renew: () => void;
  let held: string[] = [];
  let managed: string[] = [];
  const engine = () => srv.sf.modules.automation.engine;
  const db = () => srv.sf.ctx.db;
  const api = <T = { id: string }>(method: string, path: string, body?: unknown) => call<T>(srv.base, s, method, `/api/v1${path}`, body);
  const action = async (subActions: SubActionNode[], o: Record<string, unknown> = {}, triggers: Partial<TriggerDef>[] = []) => {
    const r = await api('POST', '/automation/actions', { name: `d86 ${++seq}`, queueId: 'default', subActions, ...o });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    for (const t of triggers) engine().store.saveTrigger({ id: `t${++seq}`, actionId: r.body.id, type: 'event.channel_points', enabled: true, criteria: {}, ...t });
    engine().pump();
    return r.body.id;
  };
  const redeem = (id = `real-${++seq}`, o: Parameters<typeof redemption>[1] = {}) => srv.sf.ctx.bus.publish(redemption(id, o)).event;
  const check = (e: StreamEvent) => x.inspect(rowOf(String(e.data.redemptionId)), e.id);
  const live = () => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE status IN ('queued', 'running')")!.n;
  const hold = () => node('core.delay');
  /** Nodo che il motore esegue davvero e che non può fallire. */
  const quiet = () => node('core.log', { message: 'x' });
  const running = () => db().all<{ id: string }>("SELECT id FROM automation_runs WHERE status = 'running' ORDER BY id").map((r) => r.id);

  beforeAll(async () => {
    dir = tempDir('sf-d86-real-');
    await (await startServer({ dataDir: dir })).close();
    const d = new Database(join(dir, 'streamforge.db'));
    for (const m of ['soundboard', 'effects']) d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT(id) DO UPDATE SET enabled = 1', [m, '']);
    d.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
    let gate = new Promise<void>((r) => (release = r));
    const handlers = (engine() as unknown as { handlers: Map<string, unknown> }).handlers;
    // «Attendi» si ferma finché il test non la libera: un tipo noto e senza effetti, eseguito anche nelle simulazioni.
    handlers.set('core.delay', async (c: { runId: string }) => {
      held.push(c.runId);
      await gate;
    });
    // La spia sostituisce la richiesta a Twitch: registra soltanto quale esecuzione ci è arrivata.
    handlers.set('twitch.redemption_status', (c: { runId: string }) => void managed.push(c.runId));
    renew = () => {
      gate = new Promise<void>((r) => (release = r));
    };
    x = new ChannelRewardExclusivity(engine().store, { event: (id) => srv.sf.ctx.bus.getEvent(id) });
  }, 30_000);
  beforeEach(() => {
    held = [];
    managed = [];
    renew();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    release();
    db().run('UPDATE automation_queues SET paused = 0');
    engine().pump();
    await waitUntil(() => live() === 0, 5000);
    db().run('DELETE FROM automation_triggers');
    db().run('DELETE FROM automation_actions');
    engine().pump();
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });

  it('esecuzione in corso dello stesso riscatto e di un altro, con argomenti riscritti', async () => {
    await action([node('core.set_argument', { name: 'redemptionId', value: 'altro' }), hold(), manage()], {}, [{ criteria: { rewardId: 'rw-9' } }]);
    const other = redeem('real-altro', { reward: 'rw-9' });
    await waitUntil(() => held.length === 1);
    // Il trigger riguarda un'altra ricompensa e l'esecuzione un altro riscatto.
    expect(codes(check(redeem()))).toBe(CLEAR);
    expect(codes(x.inspect(rowOf('real-altro', { rewardId: 'rw-9' }), other.id))).toBe('conflict: live_same_redemption,manages_redemption');
  });

  it('coda in pausa, azione spenta dopo l’accodamento: il motore la esegue davvero', async () => {
    const id = await action([manage()], { concurrent: false }, [{ criteria: { rewardId: 'rw-1' } }]);
    db().run('UPDATE automation_queues SET paused = 1');
    engine().pump();
    const e = redeem();
    await waitUntil(() => live() === 1);
    engine().store.setActionEnabled(id, false);
    engine().pump();
    expect(codes(check(e))).toBe('conflict: live_same_redemption');
    db().run('UPDATE automation_queues SET paused = 0');
    engine().pump();
    await waitUntil(() => managed.length === 1, 5000);
  });

  it('azione spenta chiamata senza attesa: segnalata, e il motore la esegue davvero', async () => {
    const child = await action([manage()], { enabled: false });
    await action([run(child, false)], {}, [{ criteria: { rewardId: 'rw-1' } }]);
    expect(codes(check(redeem()))).toMatch(/^conflict: /);
    await waitUntil(() => managed.length === 1, 5000);
  });

  it('riattivazione dalla stessa catena: segnalata, e il motore la esegue davvero', async () => {
    const child = await action([manage()], { enabled: false });
    await action([node('core.set_action_state', { actionId: child, enabled: true }), run(child)], {}, [{ criteria: { rewardId: 'rw-1' } }]);
    expect(codes(check(redeem()))).toMatch(/^conflict: /);
    await waitUntil(() => managed.length === 1, 5000);
  });

  it('azione spenta chiamata con attesa: non segnalata, e il motore la salta davvero', async () => {
    const child = await action([manage()], { enabled: false });
    await action([hold(), run(child)], {}, [{ criteria: { rewardId: 'rw-1' } }]);
    const e = redeem();
    await waitUntil(() => held.length === 1);
    expect(codes(check(e))).toBe(CLEAR);
    release();
    await waitUntil(() => live() === 0, 5000);
    expect(managed).toEqual([]);
  });

  it('nuovo tentativo in attesa dopo un errore', async () => {
    const id = await action([node('core.fail', { message: 'x' }), manage()], { maxAttempts: 2, retryDelayMs: 1500 }, [{ criteria: { rewardId: 'rw-1' } }]);
    const e = redeem();
    await waitUntil(() => db().get<{ n: number }>("SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ? AND status = 'queued' AND attempt = 2", [id])!.n === 1, 5000);
    db().run('DELETE FROM automation_triggers');
    expect(codes(check(e))).toBe('conflict: live_same_redemption');
  });

  it('avvio manuale: gli argomenti iniziali non bastano a escluderlo', async () => {
    const id = await action([hold(), manage()]);
    expect((await api('POST', `/automation/actions/${id}/run`, { args: { redemptionId: 'un-altro' } })).status).toBeLessThan(300);
    await waitUntil(() => held.length === 1);
    expect(codes(check(redeem()))).toBe('unknown: live_direct_any');
  });

  it('definizione modificata mentre è in corso', async () => {
    const id = await action([hold(), manage()], {}, [{ criteria: { rewardId: 'rw-9' } }]);
    redeem('real-m', { reward: 'rw-9' });
    await waitUntil(() => held.length === 1);
    const e = redeem();
    expect(codes(check(e))).toBe(CLEAR);
    engine().store.saveAction({ ...engine().store.action(id)!, subActions: [say()] });
    expect(codes(check(e))).toBe('unknown: live_definition');
  });

  it.each(['modificata', 'eliminata e ricreata'])('falso `clear` dello Step 4.6.2c.2d.2a: %s con l’orologio arretrato, poi recuperato', async (how) => {
    const id = await action([hold(), manage()], {}, [{ criteria: { rewardId: 'rw-9' } }]);
    const e = redeem('real-orologio', { reward: 'rw-9' });
    await waitUntil(() => held.length === 1);
    const store = engine().store;
    const def = { ...store.action(id)!, subActions: [say()] };
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: now - 600_000 });
    if (how !== 'modificata') store.deleteAction(id);
    store.saveAction(def);
    vi.setSystemTime(now + 60_000);
    expect(codes(x.inspect(rowOf('real-orologio', { rewardId: 'rw-9' }), e.id))).toBe('unknown: live_definition');
    vi.useRealTimers();
    // Il motore usa davvero la definizione di prima, quella che aggiorna il riscatto.
    release();
    await waitUntil(() => managed.length === 1, 5000);
  });

  describe('ordine delle operazioni', () => {
    /** Avvii e letture delle definizioni nell'ordine in cui il motore li fa. */
    const trace = () => {
      const store = engine().store;
      const log: string[] = [];
      const mark = store.markRunning.bind(store);
      const load = store.action.bind(store);
      vi.spyOn(store, 'markRunning').mockImplementation((id) => {
        log.push(`avvio ${store.run(id, false)!.actionId}`);
        mark(id);
      });
      vi.spyOn(store, 'action').mockImplementation((id) => {
        log.push(`lettura ${id}`);
        return load(id);
      });
      return log;
    };

    it('coda, macro, figlia, rami paralleli: ogni definizione usata si legge dopo l’avvio', async () => {
      const leaf = await action([quiet()]);
      const m = await action([run(leaf)], { kind: 'macro' });
      const id = await action([macro(m), run(leaf), hold()], { concurrent: true });
      await waitUntil(() => live() === 0);
      const log = trace();
      engine().enqueue(id, {}, 'manual:admin');
      await waitUntil(() => held.length === 1);
      const at = log.indexOf(`avvio ${id}`);
      expect(log.slice(at, at + 2)).toEqual([`avvio ${id}`, `lettura ${id}`]);
      for (const ref of [m, leaf]) {
        expect(log.indexOf(`lettura ${ref}`), ref).toBeGreaterThan(at);
      }
    });

    it('debugger reale: la definizione usata si rilegge dopo l’avvio', async () => {
      const id = await action([hold()]);
      const log = trace();
      srv.sf.modules.automation.debug.start(id, {}, { breakpoints: [], step: false, user: 'admin', simulate: false });
      await waitUntil(() => held.length === 1);
      const at = log.indexOf(`avvio ${id}`);
      expect(log[at + 1]).toBe(`lettura ${id}`);
    });

    it.each(['prima', 'dopo'])('modifica subito %s l’annotazione, prima che il motore legga la definizione', async (when) => {
      const id = await action([hold(), manage()]);
      const store = engine().store;
      const mark = store.markRunning.bind(store);
      const change = () => store.saveAction({ ...store.action(id)!, subActions: [hold(), quiet()] });
      vi.spyOn(store, 'markRunning').mockImplementationOnce((r) => {
        if (when === 'prima') change();
        mark(r);
        if (when === 'dopo') change();
      });
      engine().enqueue(id, {}, 'manual:admin');
      await waitUntil(() => held.length === 1);
      expect(running()).toEqual(held);
      // Nei due casi il motore usa la definizione nuova: con la modifica dopo l'annotazione il dubbio è solo prudente.
      expect(codes(check(redeem()))).toBe(when === 'prima' ? CLEAR : 'unknown: live_definition');
      release();
      await waitUntil(() => live() === 0, 5000);
      expect(managed).toEqual([]);
    });

    it('nuovo tentativo: riga nuova, prova nuova, definizione nuova', async () => {
      const id = await action([hold(), node('core.fail', { message: 'x' })], { maxAttempts: 2, retryDelayMs: 100 });
      const store = engine().store;
      engine().enqueue(id, {}, 'manual:admin');
      await waitUntil(() => held.length === 1);
      store.saveAction({ ...store.action(id)!, subActions: [hold(), quiet()] });
      const e = redeem();
      expect(check(e)).toMatchObject({ status: 'unknown', reasons: [{ code: 'live_definition', runId: held[0] }] });
      const open = release;
      renew();
      open();
      await waitUntil(() => held.length === 2, 5000);
      expect(held[1]).not.toBe(held[0]);
      expect(running()).toEqual([held[1]]);
      expect(codes(check(e))).toBe(CLEAR);
      store.saveAction(store.action(id)!);
      expect(check(e)).toMatchObject({ status: 'unknown', reasons: [{ code: 'live_definition', runId: held[1] }], omitted: 0 });
    });
  });

  it('wrapper legittimo e automazione innocua in corso insieme: `clear`; con chi aggiorna lo stesso riscatto no', async () => {
    const store = engine().store;
    const handlers = (engine() as unknown as { handlers: Map<string, unknown> }).handlers;
    // Il wrapper è quello vero, che oggi fallisce sempre: qui il suo unico nodo resta fermo, così l'esecuzione è in corso.
    const original = handlers.get('core.fail');
    handlers.set('core.fail', handlers.get('core.delay'));
    try {
      const { action: a, trigger } = buildWrapper({ actionId: 'wr-reale', rewardId: 'rw-1', rewardTitle: 'Pozione' });
      store.saveAction({ ...a, enabled: true });
      store.saveTrigger({ ...trigger, id: 't-wr', enabled: true });
      const innocua = await action([quiet(), hold()]);
      engine().enqueue(innocua, {}, 'manual:admin');
      const e = redeem();
      await waitUntil(() => held.length === 2);
      expect(running()).toHaveLength(2);
      expect(codes(check(e))).toBe(CLEAR);
      // Il wrapper non ha eccezioni: se la sua definizione cambia mentre è in corso, non è più verificabile.
      store.saveAction(store.action('wr-reale')!);
      expect(check(e)).toMatchObject({ status: 'unknown', reasons: [{ code: 'live_definition', actionId: 'wr-reale' }], omitted: 0 });
      const altra = await action([hold(), manage()]);
      engine().enqueue(altra, { redemptionId: String(e.data.redemptionId) }, 'manual:admin');
      await waitUntil(() => held.length === 3);
      expect(check(e)).toMatchObject({ status: 'conflict', reasons: [{ code: 'live_direct_same', actionId: altra }, { code: 'live_definition' }] });
      release();
      await waitUntil(() => live() === 0, 5000);
      const order = (store as unknown as { order: { started: Map<string, bigint>; changed: Map<string, bigint> } }).order;
      expect([order.started.size, order.changed.size]).toEqual([0, 0]);
    } finally {
      handlers.set('core.fail', original);
    }
  });

  it('debugger reale e simulato', async () => {
    const id = await action([hold(), manage()]);
    const e = redeem();
    const args = { redemptionId: String(e.data.redemptionId) };
    const debug = srv.sf.modules.automation.debug;
    debug.start(id, args, { breakpoints: [], step: false, user: 'admin', simulate: true });
    await waitUntil(() => held.length === 1);
    // Senza audit restano la modalità scritta dal motore: la simulazione non ha effetti.
    expect(codes(check(e))).toBe(CLEAR);
    debug.start(id, args, { breakpoints: [], step: false, user: 'admin', simulate: false });
    await waitUntil(() => held.length === 2);
    expect(codes(check(e))).toBe('conflict: live_direct_same');
    release();
    await waitUntil(() => live() === 0, 5000);
    expect(managed).toEqual([held[1]]);
  });

  it('collegamenti generati da Effects e Soundboard con gestione del riscatto', async () => {
    const sound = (await api<{ sounds: { soundId: string }[] }>('GET', '/soundboard')).body.sounds[0]!.soundId;
    const bind = async (path: string, body: Record<string, unknown>) => {
      const r = await api<{ actionId: string }>('POST', path, { rewardTitle: 'Pozione', manageRedemption: true, ...body });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.actionId;
    };
    const e = srv.sf.ctx.bus.publish(redemption(`real-${++seq}`, { reward: 'rw-1' })).event;
    await waitUntil(() => live() === 0, 5000);
    for (const make of [() => bind('/soundboard/rewards', { soundId: sound }), () => bind('/effects/bindings', { kind: 'reward', name: 'Boom', collection: 'x' })]) {
      const id = await make();
      expect(check(e)).toMatchObject({ status: 'conflict', reasons: [{ code: 'manages_redemption', actionId: id }] });
      engine().store.deleteAction(id);
      expect(codes(check(e))).toBe(CLEAR);
    }
  });
});
