import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SUBACTION_CATALOG,
  TRIGGER_CATALOG,
  TWITCH_ONLY_IN_V020,
  V020_SUBACTIONS,
  V020_TRIGGERS,
  V020_TRIGGER_PARAM_ADDITIONS,
  automationV020Report,
  toV020Bundle,
  type ActionDef,
  type AutomationBundle,
  type CommandDef,
  type SubActionNode,
  type TriggerDef,
} from '../src/index.ts';

// Catalogo e instradamento della 0.2.0 pubblicata, generati dal tag (scripts/v020-automation-fixture.mjs).
const V020 = JSON.parse(readFileSync(new URL('../../../apps/server/test/fixtures/v020-automation-catalog.json', import.meta.url), 'utf8')) as {
  subactions: { type: string; params: string[] }[];
  triggers: { type: string; source: string; params: string[] }[];
  routing: { twitchOnly: string[]; followsPlatform: string[] };
};

let seq = 0;
const node = (type: string, params: Record<string, unknown> = {}, extra: Partial<SubActionNode> = {}): SubActionNode => ({ id: `n${++seq}`, type, enabled: true, params, ...extra });
const action = (id: string, subActions: SubActionNode[], extra: Partial<ActionDef> = {}): ActionDef => ({ id, name: `Azione ${id}`, group: '', queueId: 'default', enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 2000, onError: 'stop', timeoutMs: 60_000, subActions, ...extra });
const trigger = (actionId: string, type: string, criteria: Record<string, unknown> = {}): TriggerDef => ({ id: `t${++seq}`, actionId, type, enabled: true, criteria });
const command = (id: string, platforms: CommandDef['platforms']): CommandDef => ({ id, name: `cmd ${id}`, enabled: true, group: '', aliases: [`!${id}`], mode: 'start', caseSensitive: false, platforms, roles: [], allowUsers: [], denyUsers: [], allowGroups: [], globalCooldownSec: 0, userCooldownSec: 0, cost: 0, maxPerUser: 0, maxTotal: 0, ignoreBot: true, reply: '', cooldownReply: '' }) as CommandDef;
const bundle = (actions: ActionDef[], triggers: TriggerDef[] = [], commands: CommandDef[] = []): AutomationBundle => ({ format: 'streamforge.automation', version: 1, exportedAt: 'x', name: 'test', author: '', description: '', actions, triggers, queues: [], commands, timers: [], schedules: [] });
const codes = (b: AutomationBundle, id: string) => automationV020Report(b).entries.find((e) => e.id === id)?.issues.map((i) => i.code) ?? [];

describe('R1: catalogo della 0.2.0', () => {
  it('gli elenchi fissi coincidono con il tag v0.2.0', () => {
    expect([...V020_SUBACTIONS]).toEqual(V020.subactions.map((s) => s.type));
    expect([...V020_TRIGGERS]).toEqual(V020.triggers.map((t) => t.type));
  });
  it('la 0.3.0 non ha tolto tipi: ogni tipo 0.2.0 esiste ancora', () => {
    const sub = new Set(SUBACTION_CATALOG.map((s) => s.type));
    const trg = new Set(TRIGGER_CATALOG.map((t) => t.type));
    expect(V020_SUBACTIONS.filter((t) => !sub.has(t))).toEqual([]);
    expect(V020_TRIGGERS.filter((t) => !trg.has(t))).toEqual([]);
  });
  it('i tipi nuovi della 0.3.0 sono tutti rilevati come bloccanti', () => {
    const fresh = SUBACTION_CATALOG.map((s) => s.type).filter((t) => !V020_SUBACTIONS.includes(t));
    expect(fresh.length).toBeGreaterThan(0);
    for (const t of fresh) expect(codes(bundle([action('a', [node(t)])]), 'a')).toContain('subaction_type');
    const freshT = TRIGGER_CATALOG.map((t) => t.type).filter((t) => !V020_TRIGGERS.includes(t));
    for (const t of freshT) expect(codes(bundle([action('a', [node('core.delay', { ms: '1' })])], [trigger('a', t)]), 'a')).toContain('trigger_type');
  });
  it('parametri: un tipo 0.2.0 con parametri nuovi che cambiano l’instradamento è sorvegliato', () => {
    // Semantica, non solo schema: un parametro "platform" aggiunto a una sub-action che nella 0.2.0
    // andava sempre a Twitch cambierebbe dove agisce. Ognuna di queste deve essere in TWITCH_ONLY_IN_V020.
    const byType = new Map(SUBACTION_CATALOG.map((s) => [s.type, (s.params ?? []).map((p) => p.key)]));
    const old = new Map(V020.subactions.map((s) => [s.type, s.params]));
    const gainedPlatform = V020.routing.twitchOnly.filter((t) => byType.get(t)?.includes('platform') && !old.get(t)?.includes('platform'));
    expect(gainedPlatform.sort()).toEqual([...TWITCH_ONLY_IN_V020].sort());
    // Gli altri parametri aggiunti a tipi esistenti: solo quel "platform" (nessun altro cambio silenzioso).
    const added = V020.subactions.flatMap((s) => (byType.get(s.type) ?? []).filter((k) => !s.params.includes(k)).map((k) => `${s.type}.${k}`));
    expect(added.sort()).toEqual([...TWITCH_ONLY_IN_V020].map((t) => `${t}.platform`).sort());
    expect(V020.routing.followsPlatform).toEqual(['chat.send']);
  });
  it('trigger: nessun parametro nuovo sui tipi 0.2.0 oltre a quelli dichiarati e sorvegliati; quelli solo YouTube sono marcati', () => {
    const byType = new Map(TRIGGER_CATALOG.map((t) => [t.type, (t.params ?? []).map((p) => p.key)]));
    for (const t of V020.triggers) expect(byType.get(t.type), t.type).toEqual([...t.params, ...(V020_TRIGGER_PARAM_ADDITIONS[t.type] ?? [])]);
    // L'unica aggiunta (SR-02) è sorvegliata: un'azione che risponde al proprio trigger di chat è segnalata.
    expect(Object.keys(V020_TRIGGER_PARAM_ADDITIONS)).toEqual(['event.chat_message']);
    expect(codes(bundle([action('a', [node('chat.send', { platform: 'twitch', message: 'ciao' })])], [trigger('a', 'event.chat_message', { includeOwnMessages: true })]), 'a')).toContain('own_message_loop');
    for (const t of V020.triggers.filter((x) => x.source === 'youtube')) expect(codes(bundle([action('a', [])], [trigger('a', t.type)]), 'a')).toContain('platform_trigger');
  });
});

describe('R1: rapporto di compatibilità', () => {
  // Prima di SR-02 questo caso usava il trigger «Messaggio in chat» senza filtro: con la risposta «ciao»
  // nella 0.2.0 si riattiva da solo (il ciclo corretto nella 0.3.0), quindi non è più «puro». Stessa azione
  // con un trigger che il proprio messaggio non soddisfa; il caso del ciclo è nel test seguente.
  it('azione 0.2.0 pura: compatibile, nessuna voce', () => {
    const b = bundle([action('a', [node('chat.send', { platform: 'source', message: 'ciao' }), node('chat.timeout', { platform: 'twitch', user: 'x' })])], [trigger('a', 'event.chat_message', { contains: '!saluta' })]);
    const r = automationV020Report(b);
    expect(r).toMatchObject({ compatible: true, entries: [], includedActions: ['a'], excludedActions: [] });
  });
  it('SR-02: risposta in chat che può riattivare il proprio trigger di chat → segnalata ed esclusa per la 0.2.0', () => {
    const loop = (message: string, criteria: Record<string, unknown> = {}) => codes(bundle([action('a', [node('chat.send', { platform: 'source', message })])], [trigger('a', 'event.chat_message', criteria)]), 'a');
    expect(loop('ciao')).toContain('own_message_loop'); // nessun filtro: qualsiasi messaggio
    expect(loop('Benvenuto %user%', { contains: '!saluta' })).toContain('own_message_loop'); // testo variabile: non si può escludere
    expect(loop('usa !saluta', { contains: '!saluta' })).toContain('own_message_loop'); // il messaggio contiene il filtro
    expect(loop('ciao', { contains: '!saluta' })).not.toContain('own_message_loop'); // il messaggio non soddisfa il filtro
    const r = automationV020Report(bundle([action('a', [node('chat.send', { platform: 'source', message: 'ciao' })])], [trigger('a', 'event.chat_message')]));
    expect(r).toMatchObject({ compatible: false, excludedActions: ['a'] });
    expect(r.entries[0]!.issues.find((i) => i.code === 'own_message_loop')!.severity).toBe('behaviour');
  });
  it('moderazione: solo platform "twitch" esplicito resta; YouTube, Kick, sorgente e mancante sono esclusi', () => {
    for (const platform of ['youtube', 'kick', 'source', undefined]) {
      for (const type of TWITCH_ONLY_IN_V020) {
        const p = platform === undefined ? { user: 'x' } : { platform, user: 'x' };
        const b = bundle([action('a', [node('logic.if', {}, { children: [node(type, p)] })])]);
        expect(codes(b, 'a'), `${type}/${platform}`).toContain('moderation_platform');
        expect(toV020Bundle(b).actions).toEqual([]);
      }
    }
  });
  it('un’azione YouTube non diventa mai Twitch: il file per la 0.2.0 non la contiene', () => {
    const b = bundle([action('yt', [node('chat.ban', { platform: 'youtube', user: 'troll' })]), action('tw', [node('chat.ban', { platform: 'twitch', user: 'troll' })])]);
    const out = toV020Bundle(b);
    expect(out.actions.map((a) => a.id)).toEqual(['tw']);
    expect(out.actions[0]!.subActions[0]!.params.platform).toBe('twitch');
  });
  it('invio in chat su YouTube o Kick: escluso; "source" e Twitch restano', () => {
    expect(codes(bundle([action('a', [node('chat.send', { platform: 'youtube', message: 'x' })])]), 'a')).toEqual(['chat_platform']);
    expect(codes(bundle([action('a', [node('chat.send', { platform: 'kick', message: 'x' })])]), 'a')).toEqual(['chat_platform']);
    expect(codes(bundle([action('a', [node('chat.send', { platform: 'source', message: 'x' })])]), 'a')).toEqual([]);
  });
  it('trigger con piattaforma YouTube/Kick: escluso', () => {
    expect(codes(bundle([action('a', [])], [trigger('a', 'event.chat_message', { platform: 'youtube' })]), 'a')).toEqual(['platform_trigger']);
    expect(codes(bundle([action('a', [])], [trigger('a', 'event.chat_message', { platform: '*' })]), 'a')).toEqual([]);
  });
  it('macro, priorità, cooldown: mai persi in silenzio', () => {
    expect(codes(bundle([action('a', [], { kind: 'macro', inputs: [{ name: 'x' }] })]), 'a')).toEqual(['macro']);
    expect(codes(bundle([action('a', [], { priority: 90 })]), 'a')).toEqual(['priority']);
    expect(codes(bundle([action('a', [], { priority: 50 })]), 'a')).toEqual([]);
    expect(codes(bundle([action('a', [], { cooldownSec: 10 })]), 'a')).toEqual(['cooldown']);
    expect(codes(bundle([action('a', [], { userCooldownSec: 5 })]), 'a')).toEqual(['cooldown']);
    expect(codes(bundle([action('a', [], { cooldownSec: 0, userCooldownSec: 0 })]), 'a')).toEqual([]);
  });
  it('posizioni nell’editor: solo cosmetiche, l’azione resta (senza layout)', () => {
    const b = bundle([action('a', [node('core.delay', { ms: '1' })], { layout: { n1: { x: 1, y: 2 } } })]);
    const r = automationV020Report(b);
    expect(r.compatible).toBe(true);
    expect(r.entries[0]!.issues.map((i) => i.severity)).toEqual(['cosmetic']);
    expect(toV020Bundle(b).actions[0]).not.toHaveProperty('layout');
  });
  it('comandi solo YouTube/Kick: esclusi, e con loro le azioni che li usano', () => {
    const b = bundle([action('a', [node('chat.send', { platform: 'source', message: 'x' })])], [trigger('a', 'command', { commandId: 'c1' })], [command('c1', ['youtube']), command('c2', ['twitch', 'youtube']), command('c3', [])]);
    const r = automationV020Report(b);
    expect(r.excludedCommands).toEqual(['c1']);
    expect(codes(b, 'a')).toContain('depends_on');
    const out = toV020Bundle(b, r);
    expect(out.commands.map((c) => c.id)).toEqual(['c2', 'c3']);
    expect(out.actions).toEqual([]);
    expect(out.triggers).toEqual([]);
  });
  it('riferimenti mancanti: azione chiamata o comando assente', () => {
    expect(codes(bundle([action('a', [node('core.run_action', { actionId: 'manca' })])]), 'a')).toEqual(['missing_reference']);
    expect(codes(bundle([action('a', [node('core.run_action', { actionId: '%dinamico%' })])]), 'a')).toEqual([]);
    expect(codes(bundle([action('a', [])], [trigger('a', 'command', { commandId: 'manca' })]), 'a')).toEqual(['missing_reference']);
    expect(codes(bundle([action('a', [])], [trigger('a', 'timer', { timerId: 'manca' })]), 'a')).toEqual(['missing_reference']);
  });
  it('esclusione a catena: chi chiama un’azione esclusa resta fuori', () => {
    const b = bundle([
      action('c', [node('core.run_action', { actionId: 'b' })]),
      action('b', [node('core.run_action', { actionId: 'a' })]),
      action('a', [node('chat.ban', { platform: 'youtube', user: 'x' })]),
      action('d', [node('core.delay', { ms: '1' })]),
    ]);
    const r = automationV020Report(b);
    expect(r.excludedActions.sort()).toEqual(['a', 'b', 'c']);
    expect(r.includedActions).toEqual(['d']);
    expect(codes(b, 'c')).toEqual(['depends_on']);
  });
  it('file per la 0.2.0: versione 1, campi neutri tolti, code e trigger solo delle azioni incluse', () => {
    const b = { ...bundle([action('ok', [node('core.delay', { ms: '1' })], { priority: 50, cooldownSec: 0, userCooldownSec: 0, queueId: 'q1' }), action('no', [], { priority: 10, queueId: 'q2' })], [trigger('ok', 'event.chat_message'), trigger('no', 'event.chat_message')]), version: 2 as const, requires: '0.3.0', queues: [{ id: 'q1', name: 'Q1', blocking: false, paused: false }, { id: 'q2', name: 'Q2', blocking: false, paused: false }] };
    const out = toV020Bundle(b);
    expect(out.version).toBe(1);
    expect(out).not.toHaveProperty('requires');
    expect(out.actions.map((a) => a.id)).toEqual(['ok']);
    for (const k of ['priority', 'cooldownSec', 'userCooldownSec', 'kind', 'inputs', 'outputs', 'layout']) expect(out.actions[0]).not.toHaveProperty(k);
    expect(out.triggers.map((t) => t.actionId)).toEqual(['ok']);
    expect(out.queues.map((q) => q.id)).toEqual(['q1']);
    expect(automationV020Report(out).compatible).toBe(true);
  });
});
