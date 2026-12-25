import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BackupInfoDto, InventoryAdjustResponse, InventoryHistoryPage, InventoryItem, InventoryLotsResponse, ProfileInventoryResponse } from '@streamforge/shared';
import { AUDIT_MIGRATIONS } from '../src/core/audit.ts';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import { EVENT_BUS_MIGRATIONS } from '../src/core/events/bus.ts';
import { MODULE_REGISTRY_MIGRATIONS } from '../src/core/module-registry.ts';
import { KEY_MIGRATIONS } from '../src/core/security/keys.ts';
import { INTEGRATION_MIGRATIONS } from '../src/integrations/config-store.ts';
import { AUTH_MIGRATIONS } from '../src/modules/auth/service.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import { inventoryVerify } from '../src/modules/community/inventory-verify.ts';
import { COMMUNITY_MIGRATIONS, CommunityStore } from '../src/modules/community/store.ts';
import { CREATOR_MIGRATIONS } from '../src/modules/creator/store.ts';
import { EFFECTS_MIGRATIONS } from '../src/modules/effects/store.ts';
import { EXTAPI_MIGRATIONS } from '../src/modules/extapi/migrations.ts';
import { MODERATION_MIGRATIONS } from '../src/modules/moderation/store.ts';
import { OVERLAY_MIGRATIONS } from '../src/modules/overlays/service.ts';
import { STUDIO_MIGRATIONS } from '../src/modules/overlays/studio-store.ts';
import { SOUNDBOARD_MIGRATIONS } from '../src/modules/soundboard/store.ts';
import { ADMIN_PASSWORD, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Step 4.5.9 — validazione complessiva dell'inventario: solo ciò che i test per componente non coprono insieme.
// Server reale, SQLite temporaneo e chat simulata sull'Event Bus: nessuna piattaforma esterna è collegata.

const CM = '/api/v1/community';
const TABLES = ['community_inventory_items', 'community_inventory', 'community_inventory_ops', 'community_inventory_moves', 'community_redemptions', 'community_shop_items', 'automation_points', 'points_ledger'];

type Run = { action_id: string; status: string; args: string };

class World {
  srv!: TestServer;
  s!: Session;
  seq = 0;
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  get db() {
    return this.srv.sf.ctx.db;
  }
  async start() {
    this.srv = await startServer({ dataDir: this.dir });
    this.s = await login(this.srv.base);
  }
  async restart() {
    await this.srv.close();
    await this.start();
  }
  async ok<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await call<T>(this.srv.base, this.s, method, path, body);
    expect(r.status, `${method} ${path} ${JSON.stringify(r.body)}`).toBeLessThan(300);
    return r.body;
  }
  runs = () => this.db.all<Run>('SELECT action_id, status, args FROM automation_runs ORDER BY rowid');
  commandRuns = (alias: string) => this.runs().filter((r) => (JSON.parse(r.args) as Record<string, unknown>).alias === alias);
  /** Messaggio di chat simulato, come lo pubblicherebbe un connettore. Restituisce gli argomenti finali del comando. */
  async say(user: string, text: string): Promise<Record<string, unknown>> {
    const [platform, loginName] = user.split(':') as ['twitch' | 'youtube', string];
    const alias = text.split(' ')[0]!;
    const n = this.commandRuns(alias).length + 1;
    const id = `e2e-${Date.now()}-${++this.seq}`;
    this.srv.sf.ctx.bus.publish({ platform, type: 'chat_message', sourceId: id, user: { id: loginName, login: loginName, displayName: loginName }, message: text, data: { roles: ['viewer'], messageId: id } });
    await waitUntil(() => this.commandRuns(alias).length === n && this.commandRuns(alias).every((r) => r.status !== 'queued' && r.status !== 'running'), 8000);
    return JSON.parse(this.commandRuns(alias).at(-1)!.args) as Record<string, unknown>;
  }
  async enableCommands() {
    await this.ok('POST', `${CM}/commands/install`);
    for (const c of await this.ok<{ id: string; aliases: string[] }[]>('GET', '/api/v1/automation/commands')) {
      if (['!inv', '!use', '!buy'].some((a) => c.aliases.includes(a))) await this.ok('PUT', `/api/v1/automation/commands/${c.id}`, { ...c, enabled: true, userCooldownSec: 0 });
    }
  }
  points = (user: string) => this.db.get<{ points: number }>('SELECT points FROM automation_points WHERE user = ?', [user])?.points ?? 0;
  snap = (tables = TABLES) => JSON.stringify(tables.map((t) => this.db.all(`SELECT * FROM ${t} ORDER BY rowid`)));
  verified() {
    expect(inventoryVerify(this.db)).toEqual({ ok: true, issues: [], truncated: false });
    expect(this.db.get<{ integrity_check: string }>('PRAGMA integrity_check')!.integrity_check).toBe('ok');
  }
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    await w.srv?.close().catch(() => undefined);
    cleanup(w.dir);
  }
});

function enableCommunity(dir: string) {
  const d = new Database(join(dir, 'streamforge.db'));
  d.run('INSERT INTO module_settings (id, enabled, updated_at) VALUES (?, 1, ?)', ['community', '']);
  d.close();
}
async function world(): Promise<World> {
  const w = new World(tempDir('sf-p459-'));
  worlds.push(w);
  await (await startServer({ dataDir: w.dir })).close();
  enableCommunity(w.dir);
  await w.start();
  return w;
}
const codeOf = (args: Record<string, unknown>) => /conferma ([A-Za-z0-9_-]{16})/.exec(String(args.chatReply ?? args.buyError))![1]!;
const VIEWER = 'twitch:ada';

/** Catalogo e premio via API, punti, acquisto confermato in chat. */
async function shopWorld() {
  const w = await world();
  await w.enableCommands();
  const pozione = await w.ok<InventoryItem>('PUT', `${CM}/inventory-items/new`, { name: 'Pozione', ttlSec: 86_400 });
  const chiave = await w.ok<InventoryItem>('PUT', `${CM}/inventory-items/new`, { name: 'Chiave' });
  const premio = await w.ok<{ id: string }>('PUT', `${CM}/items/new`, { name: 'Scrigno', cost: 40, stock: 2, fulfil: { kind: 'items', grants: [{ itemId: pozione.id, quantity: 2 }, { itemId: chiave.id, quantity: 1 }] } });
  await w.ok('POST', '/api/v1/automation/points', { user: VIEWER, delta: 100, reason: 'fondi di prova' });
  const buy = async () => {
    const code = codeOf(await w.say(VIEWER, '!buy scrigno'));
    return { code, args: await w.say(VIEWER, `!buy scrigno conferma ${code}`) };
  };
  return { w, pozione, chiave, premio, buy };
}

describe('percorso completo: catalogo → premio → offerta → acquisto → consumo → evento → automazione → cronologia', () => {
  it('ogni passaggio è coerente, il replay e i fallimenti non hanno effetti, e tutto sopravvive al riavvio', { timeout: 60_000 }, async () => {
    const { w, pozione, chiave, premio, buy } = await shopWorld();
    const reaction = await w.ok<{ id: string }>('POST', '/api/v1/automation/actions', {
      name: 'reazione', queueId: 'default', triggers: [{ type: 'community_item_used', criteria: { itemId: pozione.id } }],
      subActions: [{ id: 'g', type: 'community.give_item', enabled: true, params: { user: '%userKey%', item: 'Chiave', quantity: '1', reason: 'premio uso' } }],
    });
    const reactions = () => w.runs().filter((r) => r.action_id === reaction.id);

    // Offerta: nessun effetto. Conferma: addebito, riscatto evaso e consegna insieme.
    const start = w.snap();
    const code = codeOf(await w.say(VIEWER, '!buy scrigno'));
    expect(w.snap()).toBe(start);
    expect(await w.say(VIEWER, `!buy scrigno conferma ${code}`)).toMatchObject({ buyOk: true });
    expect(w.points(VIEWER)).toBe(60);
    const red = w.db.all<{ id: string; status: string; cost: number; item_id: string }>('SELECT id, status, cost, item_id FROM community_redemptions');
    expect(red).toMatchObject([{ status: 'fulfilled', cost: 40, item_id: premio.id }]);
    expect(w.db.all('SELECT kind, ref FROM community_inventory_ops')).toEqual([{ kind: 'purchase', ref: red[0]!.id }, { kind: 'purchase', ref: red[0]!.id }]);

    // Replay dell'acquisto completato: stesso esito, nessun addebito, consegna o decremento.
    const bought = w.snap();
    expect(await w.say(VIEWER, `!buy scrigno conferma ${code}`)).toMatchObject({ buyOk: true, buyDuplicate: true });
    expect(w.snap()).toBe(bought);

    // Consultazione via API: totali e lotti concordano, il TTL del catalogo vale per la pozione.
    const inv = await w.ok<ProfileInventoryResponse>('GET', `${CM}/profiles/${VIEWER}/inventory`);
    expect(inv.items.map((i) => [i.name, i.quantity, i.lots]).sort()).toEqual([['Chiave', 1, 1], ['Pozione', 2, 1]]);
    const lots = await w.ok<InventoryLotsResponse>('GET', `${CM}/profiles/${VIEWER}/inventory/${pozione.id}/lots`);
    expect(lots.lots).toEqual([{ quantity: 2, expiresAt: inv.items.find((i) => i.itemId === pozione.id)!.nextExpiry, permanent: false }]);
    expect(lots.lots[0]!.expiresAt).toBeGreaterThan(lots.asOf);

    // Consumo in chat → un evento → l'automazione collegata, una volta, per lo spettatore giusto.
    expect(await w.say(VIEWER, '!use pozione')).toMatchObject({ chatUseOk: true });
    await waitUntil(() => reactions().length === 1 && reactions()[0]!.status !== 'queued' && reactions()[0]!.status !== 'running', 8000);
    expect(JSON.parse(reactions()[0]!.args)).toMatchObject({ userKey: VIEWER, usedQuantity: 1, usedRemaining: 1, itemOk: true });
    const used = () => w.db.all<{ source_id: string }>("SELECT source_id FROM events WHERE type = 'community_item_used'");
    const useOp = w.db.get<{ id: string }>("SELECT id FROM community_inventory_ops WHERE kind = 'use'")!.id;
    expect(used()).toEqual([{ source_id: `use:${useOp}` }]); // né acquisto né assegnazione producono l'evento

    // Cronologia: tutti e soli i movimenti, dal più recente.
    const history = () => w.ok<InventoryHistoryPage>('GET', `${CM}/inventory/moves?user=${encodeURIComponent(VIEWER)}`);
    const page = await history();
    expect(page.entries.map((e) => [e.kind, e.itemId === chiave.id ? 'Chiave' : 'Pozione', e.delta])).toEqual([['grant', 'Chiave', 1], ['use', 'Pozione', -1], ...page.entries.slice(2).map((e) => ['purchase', e.itemName, e.delta])]);
    expect(page.entries.slice(2).map((e) => [e.itemName, e.delta]).sort()).toEqual([['Chiave', 1], ['Pozione', 2]]);

    // Non rimborsabile dopo la consegna, anche se consumata in parte.
    const settled = w.snap();
    const refund = await call<{ error: string }>(w.srv.base, w.s, 'POST', `${CM}/redemptions/${red[0]!.id}/refund`, {});
    expect(refund).toMatchObject({ status: 409, body: { error: 'items_delivered' } });
    // Acquisto fallito per punti insufficienti: nessun effetto parziale su saldo, scorte, riscatti e inventario.
    await w.ok('POST', '/api/v1/automation/points', { user: VIEWER, delta: -30, reason: 'prova insufficiente' });
    const poor = w.snap();
    const code2 = codeOf(await w.say(VIEWER, '!buy scrigno'));
    expect((await w.say(VIEWER, `!buy scrigno conferma ${code2}`)).buyOk).toBe(false);
    expect(w.snap()).toBe(poor);
    expect(w.snap(TABLES.filter((t) => !t.includes('points')))).toBe(JSON.stringify((JSON.parse(settled) as unknown[]).slice(0, 6)));
    w.verified();

    // Riavvio con un'offerta pendente ora pagabile: l'offerta si perde e il suo codice non compra; l'acquisto completato si ritrova.
    await w.ok('POST', '/api/v1/automation/points', { user: VIEWER, delta: 500, reason: 'fondi' });
    const pending = codeOf(await w.say(VIEWER, '!buy scrigno'));
    const provenance = w.db.get<{ result: string }>('SELECT result FROM community_inventory_ops WHERE id = ?', [useOp])!.result;
    const beforeRestart = w.snap();
    await w.restart();
    expect(w.snap()).toBe(beforeRestart);
    expect((await w.say(VIEWER, `!buy scrigno conferma ${pending}`)).buyOk).toBe(false);
    expect(await w.say(VIEWER, `!buy scrigno conferma ${code}`)).toMatchObject({ buyOk: true, buyDuplicate: true });
    expect(w.snap()).toBe(beforeRestart);
    expect(await history()).toEqual(page);
    expect(w.db.get<{ result: string }>('SELECT result FROM community_inventory_ops WHERE id = ?', [useOp])!.result).toBe(provenance);
    expect(JSON.parse(provenance)).toMatchObject({ prov: { actor: VIEWER } });
    expect(JSON.stringify(page)).not.toContain('"prov"'); // dato interno: mai nelle API
    expect(used()).toHaveLength(1);
    expect(reactions()).toHaveLength(1);

    // Scorta 2: replay e fallimenti non l'hanno consumata, quindi un secondo acquisto riesce e il terzo no.
    expect((await buy()).args).toMatchObject({ buyOk: true });
    expect(w.points(VIEWER)).toBe(490);
    const soldOut = w.snap();
    const third = (await buy()).args; // l'offerta non prenota la scorta: il rifiuto arriva alla conferma
    expect(third.buyOk).toBe(false);
    expect(String(third.buyError)).toMatch(/esaurito/i);
    expect(w.snap()).toBe(soldOut);
    w.verified();
  });
});

describe('aggiornamento da uno schema 0.3.0 (fixture rappresentativa, non un’installazione reale)', () => {
  // Migrazioni aggiunte dalla 0.4.0. Le 18 restanti sono quelle della 0.3.0: l'impronta di id e checksum è stata
  // letta da un database creato dal codice del tag v0.3.0.
  const NEW = ['automation/0006_ledger_history_index', 'bridge/0001_desktop_bridge', 'community/0002_presence', 'community/0003_inventory', 'community/0004_channel_rewards', 'core/0011_restore_safety', 'extapi/0002_key_revocation'];
  const V030_FINGERPRINT = 'a000e147991c832249a30c5fdef85bb12d5aa05315ce05b946fafce01c571aea';
  const V030 = [
    ...EVENT_BUS_MIGRATIONS, ...AUDIT_MIGRATIONS, ...KEY_MIGRATIONS, ...MODULE_REGISTRY_MIGRATIONS, ...AUTH_MIGRATIONS, ...INTEGRATION_MIGRATIONS, ...OVERLAY_MIGRATIONS, ...STUDIO_MIGRATIONS,
    ...AUTOMATION_MIGRATIONS, ...EFFECTS_MIGRATIONS, ...EXTAPI_MIGRATIONS, ...MODERATION_MIGRATIONS, ...COMMUNITY_MIGRATIONS, ...SOUNDBOARD_MIGRATIONS, ...CREATOR_MIGRATIONS,
  ].filter((m) => !NEW.includes(m.id));

  it('il server migra una volta, conserva i dati Community e l’inventario funziona sui profili esistenti', { timeout: 30_000 }, async () => {
    const w = new World(tempDir('sf-p459u-'));
    worlds.push(w);
    const old = new Database(join(w.dir, 'streamforge.db'));
    await migrate(old, V030, null);
    const applied = old.all<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations ORDER BY id');
    expect(createHash('sha256').update(applied.map((m) => `${m.id} ${m.checksum}`).join('\n')).digest('hex')).toBe(V030_FINGERPRINT);
    const cs = new CommunityStore(old);
    const at = Date.UTC(2026, 11, 5);
    cs.touch(VIEWER, 'Ada', at);
    cs.setXp(VIEWER, 'Ada', 120, 3, at);
    cs.saveItem({ id: 'saluto', name: 'Saluto', description: '', cost: 10, stock: 3, perUserLimit: 0, perUserWindow: 'ever', cooldownSec: 0, minLevel: 0, roles: [], fulfil: { kind: 'manual' }, enabled: true });
    cs.insertRedemption({ id: 'r1', itemId: 'saluto', itemName: 'Saluto', user: VIEWER, displayName: 'Ada', cost: 10, status: 'pending', input: '', note: '', ledgerId: null, createdAt: at, updatedAt: at, actor: null }, 'buy:r1');
    new AutomationStore(old, () => at).ledger.post({ user: VIEWER, displayName: 'Ada', delta: 50, kind: 'admin', reason: 'dati 0.3.0' });
    const kept = ['community_profiles', 'community_shop_items', 'community_redemptions', 'automation_points', 'points_ledger'];
    const before = JSON.stringify(kept.map((t) => old.all(`SELECT * FROM ${t} ORDER BY rowid`)));
    old.close();
    enableCommunity(w.dir);

    await w.start();
    const ids = () => w.db.all<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id').map((r) => r.id);
    expect(ids().filter((id) => !applied.some((a) => a.id === id))).toEqual(NEW);
    expect(readdirSync(join(w.dir, 'backups')).filter((f) => f.startsWith('pre-migration-'))).toHaveLength(1);
    expect(w.snap(kept)).toBe(before);
    const item = await w.ok<InventoryItem>('PUT', `${CM}/inventory-items/new`, { name: 'Pozione' });
    await w.ok('POST', `${CM}/profiles/${VIEWER}/inventory/adjust`, { op: 'grant', item: item.id, quantity: 4, reason: 'dopo aggiornamento', requestId: 'p459-upgrade-1' });
    // Il riscatto in attesa della 0.3.0 resta rimborsabile come prima.
    await w.ok('POST', `${CM}/redemptions/r1/refund`, {});
    expect(w.points(VIEWER)).toBe(60);
    const [state, all] = [w.snap(), ids()];

    await w.restart();
    expect(ids()).toEqual(all);
    expect(readdirSync(join(w.dir, 'backups')).filter((f) => f.startsWith('pre-migration-'))).toHaveLength(1);
    expect(w.snap()).toBe(state);
    w.verified();
  });
});

describe('backup e ripristino con dati Inventory', () => {
  it('.sfbak ripristinato su un’altra installazione: tabelle identiche, replay riconosciuti, inventario coerente', { timeout: 60_000 }, async () => {
    const { w, pozione, buy } = await shopWorld();
    const { code } = await buy();
    const grant = { op: 'grant', item: pozione.id, quantity: 3, reason: 'prima del backup', requestId: 'p459-backup-1' };
    const original = await w.ok<InventoryAdjustResponse>('POST', `${CM}/profiles/${VIEWER}/inventory/adjust`, grant);
    await w.say(VIEWER, '!use pozione 2');
    const { recoveryKey } = await w.ok<{ recoveryKey: string }>('POST', '/api/v1/security/recovery-key', { password: ADMIN_PASSWORD });
    const saved = w.snap();
    const res = await fetch(`${w.srv.base}/api/v1/backup`, { method: 'POST', headers: { cookie: w.s.cookie, 'x-csrf-token': w.s.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
    expect(res.status).toBe(200);
    const file = Buffer.from(await res.arrayBuffer());

    const dst = await world();
    const headers = { cookie: dst.s.cookie, 'x-csrf-token': dst.s.csrf, 'content-type': 'application/octet-stream' };
    const up = await fetch(`${dst.srv.base}/api/v1/backup/restore/upload`, { method: 'POST', headers, body: file });
    expect((await up.json()) as BackupInfoDto).toMatchObject({ sameInstallation: false, restorable: true });
    await dst.ok('POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD, recoveryKey });
    expect(await dst.srv.sf.restartRequested).toBe('restore');
    await dst.restart();

    expect(dst.snap()).toBe(saved);
    dst.verified();
    // Gli esiti idempotenti valgono anche dopo il ripristino: né la rettifica né l'acquisto si ripetono.
    expect(await dst.ok('POST', `${CM}/profiles/${VIEWER}/inventory/adjust`, grant)).toEqual({ ...original, duplicate: true });
    expect(await dst.say(VIEWER, `!buy scrigno conferma ${code}`)).toMatchObject({ buyOk: true, buyDuplicate: true });
    expect(dst.snap()).toBe(saved);
  });
});
