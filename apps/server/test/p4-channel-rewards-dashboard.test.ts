import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { OVERLAY_PROTOCOL_VERSION, v020Losses, type ChannelRewardListResponse, type ChannelRewardRedemption, type ChannelRewardRedemptionsResponse, type ChannelRewardState, type InventoryItem, type OverlayDoc, type OverlayDto, type OverlayState, type RestoreHoldsPage, type StreamEvent } from '@streamforge/shared';
import { ApiError } from '../../dashboard/src/lib/api-error.ts';
import { EMPTY_LINK, EMPTY_REDEMPTION_FILTERS, LINKS_URL, adminFailure, createRequest, draftFromLink, linkBadge, linkUrl, localOutcome, needsCoexistence, patchRequest, redemptionsUrl, remoteOutcome, type LinkDraft } from '../../dashboard/src/lib/channel-rewards.ts';
import { holdUrl, holdsUrl } from '../../dashboard/src/lib/recovery.ts';
import { Database } from '../src/core/db/database.ts';
import { mapNotification } from '../src/integrations/twitch/connector.ts';
import { ChannelRewardsStore } from '../src/modules/community/channel-rewards-store.ts';
import { COMMUNITY_OVERLAY_LIMIT, communityOverlayState } from '../src/modules/community/overlay-state.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

// Contratto tra la logica della Dashboard e le rotte vere dei Channel Points, e stato pubblico degli overlay: URL e corpi sono quelli
// prodotti dalla Dashboard, server, ruoli, SQLite, motore e WebSocket degli overlay sono quelli reali. Twitch è un server SIMULATO.

const PW = { admin: 'Amministratore-di-prova-1234', mod: 'Moderatore-di-prova-9876' };
const REWARDS = '/helix/channel_points/custom_rewards';
const tw = { http: null as unknown as Server, wss: null as unknown as WebSocketServer, broken: false, patches: 0 };
let srv: TestServer;
let dir: string;
let adm: Session;
let mod: Session;
let item: InventoryItem;
let seq = 0;
const db = () => srv.sf.ctx.db;
const auto = () => srv.sf.modules.automation.engine.store;

/** Stesso contratto di `lib/api.ts`: corpo in caso di successo, `ApiError` altrimenti. */
async function http<T>(method: string, path: string, body?: unknown, s: Session = adm): Promise<T> {
  const r = await call<T & { error?: string; message?: string }>(srv.base, s, method, path, body);
  if (r.status >= 400) throw new ApiError(r.status, r.body?.error ?? 'error', r.body?.message ?? '');
  return r.body;
}
const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => adminFailure(e));
const codeOf = async (p: Promise<unknown>) => (await failure(p))?.code ?? 'ok';
const draft = (o: Partial<LinkDraft> = {}): LinkDraft => ({ ...EMPTY_LINK, rewardId: `rw-${++seq}`, itemId: item.id, quantity: '2', ...o });
const body = (d: LinkDraft, confirm = false) => {
  const r = createRequest(d, confirm);
  if ('errors' in r) throw new Error(JSON.stringify(r.errors));
  return r.request;
};
const create = (o: Partial<LinkDraft> = {}, confirm = false) => http<ChannelRewardState>('POST', LINKS_URL, body(draft(o), confirm));
const list = async () => (await http<ChannelRewardListResponse>('GET', `${LINKS_URL}?includeArchived=true`)).links;
const stateOf = async (id: string) => (await list()).find((s) => s.link.id === id)!;
const activate = (s: ChannelRewardState, confirm = s.conflictsKey) => http<ChannelRewardState>('POST', linkUrl(s.link.id, 'activate'), confirm ? { confirmConflicts: confirm } : {});
const register = async (linkId: string) => (await http<ChannelRewardRedemptionsResponse>('GET', redemptionsUrl({ ...EMPTY_REDEMPTION_FILTERS, linkId }))).redemptions;
const redeem = (s: ChannelRewardState, login = 'anna'): StreamEvent => {
  const ev = mapNotification('channel.channel_points_custom_reward_redemption.add', { id: `red-${++seq}`, user_id: '7', user_login: login, user_name: login.toUpperCase(), user_input: 'testo privato', status: 'unfulfilled', broadcaster_user_id: '1001', redeemed_at: new Date().toISOString(), reward: { id: s.link.rewardId, title: s.link.rewardTitle, cost: 100 } }, `msg-${seq}`, '1001')!;
  return srv.sf.ctx.bus.publish({ ...ev, platform: 'twitch' }).event;
};
const settled = (s: ChannelRewardState, n = 1) => waitUntil(async () => (await register(s.link.id)).filter((r) => r.status !== 'received').length >= n, 8000);
const RESTORE = '00000000-0000-4000-8000-0000000000cc';
function hold(kind: 'link' | 'redemption', ref: string): string {
  db().run("INSERT INTO restore_finalizations VALUES (?, 5, 'b-cc', '2026-06-05', '2026-06-10', 0, 0) ON CONFLICT DO NOTHING", [RESTORE]);
  const id = `hold-${++seq}`;
  db().run('INSERT INTO restore_holds VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, NULL)', [id, RESTORE, kind, ref, kind === 'link' ? 'link_active' : 'redemption_open', '2026-06-10']);
  return id;
}

beforeAll(async () => {
  tw.http = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const json = (code: number, o: unknown) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)));
    req.resume();
    if (url.pathname === '/oauth2/device') return json(200, { device_code: 'dev', user_code: 'ABCD', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 });
    if (url.pathname === '/oauth2/token') return json(200, { access_token: 'tok-finto', refresh_token: 'ref-finto', scope: ['channel:manage:redemptions'] });
    if (url.pathname === '/oauth2/validate') return json(200, { user_id: '1001', scopes: ['channel:manage:redemptions'] });
    if (url.pathname === '/helix/users') return json(200, { data: [{ id: '1001', login: 'streamer', display_name: 'Streamer' }] });
    if (url.pathname === '/helix/eventsub/subscriptions') return json(202, { data: [{ id: 's' }] });
    if (url.pathname === REWARDS) return tw.broken ? json(500, {}) : json(200, { data: Array.from({ length: 49 }, (_, i) => ({ id: `rw-${seq - 24 + i}`, title: `Ricompensa ${seq - 24 + i}`, cost: 100, is_enabled: true, is_paused: false, is_user_input_required: false })) });
    if (url.pathname.startsWith(REWARDS) && req.method === 'PATCH') {
      tw.patches++;
      return json(500, {});
    }
    return json(404, {});
  });
  await new Promise<void>((r) => tw.http.listen(0, '127.0.0.1', r));
  const port = (tw.http.address() as { port: number }).port;
  tw.wss = new WebSocketServer({ server: tw.http, path: '/ws' });
  tw.wss.on('connection', (ws) => ws.send(JSON.stringify({ metadata: { message_id: 'w1', message_type: 'session_welcome' }, payload: { session: { id: 'sess1', keepalive_timeout_seconds: 600 } } })));
  process.env.SF_TEST_TWITCH_ID_URL = `http://127.0.0.1:${port}`;
  process.env.SF_TEST_TWITCH_API_URL = `http://127.0.0.1:${port}/helix`;
  process.env.SF_TEST_TWITCH_EVENTSUB_URL = `ws://127.0.0.1:${port}/ws`;
  dir = tempDir('sf-crdash-');
  await (await startServer({ dataDir: dir })).close();
  const d = new Database(join(dir, 'streamforge.db'));
  d.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('community', 1, '') ON CONFLICT(id) DO UPDATE SET enabled = 1");
  d.close();
  srv = await startServer({ dataDir: dir });
  const owner = await login(srv.base);
  for (const [username, role, password] of [['d-adm', 'admin', PW.admin], ['d-mod', 'moderator', PW.mod]] as const) await http('POST', '/api/v1/auth/users', { username, role, password }, owner);
  adm = await login(srv.base, 'd-adm', PW.admin);
  mod = await login(srv.base, 'd-mod', PW.mod);
  item = await http<InventoryItem>('PUT', '/api/v1/community/inventory-items/new', { name: 'Pozione', icon: '🧪' });
  await http('PUT', '/api/v1/integrations/twitch', { clientId: 'abcdefghijklmnopqrstuvwxyz1234' }, owner);
  await http('POST', '/api/v1/integrations/twitch/device', undefined, owner);
  await http('POST', '/api/v1/integrations/twitch/device/poll', undefined, owner);
  await waitUntil(() => srv.sf.ctx.integrations.status('twitch') === 'connected', 8000);
}, 40_000);
afterAll(async () => {
  await srv.close();
  cleanup(dir);
  tw.wss.close();
  tw.http.closeAllConnections();
  tw.http.close();
  for (const k of ['ID', 'API', 'EVENTSUB']) delete process.env[`SF_TEST_TWITCH_${k}_URL`];
});
beforeEach(() => {
  tw.broken = false;
  (srv.sf.ctx.outbound as unknown as { windows: Map<string, number[]> }).windows.clear();
});

describe('collegamenti', () => {
  it('creazione dal modulo: spento, con la durata scelta e senza aggiornamenti remoti; la modifica invia solo ciò che cambia e non attiva', async () => {
    const s = await create({ customDuration: true, ttl: '3', ttlUnit: 'd' });
    expect(s.link).toMatchObject({ enabled: false, activeSince: null, quantity: 2, expiresInSec: 259_200, autoFulfill: false, autoCancel: false });
    expect(linkBadge(s)).toEqual({ label: 'spento', tone: 'neutral' });
    const again = draftFromLink(s.link);
    expect(patchRequest(again, s.link, false)).toEqual({ request: null });
    const p = patchRequest({ ...again, quantity: '5', customDuration: false }, s.link, false);
    expect(p).toEqual({ request: { quantity: 5, expiresInSec: null } });
    const r = await http<ChannelRewardState>('PATCH', linkUrl(s.link.id), (p as { request: unknown }).request);
    expect(r.link).toMatchObject({ enabled: false, quantity: 5, expiresInSec: null });
  });

  it('errori: ricompensa già collegata, Twitch illeggibile, ruolo insufficiente; nessuno è un esito incerto', async () => {
    const d = draft();
    await http('POST', LINKS_URL, body(d));
    expect(await failure(http('POST', LINKS_URL, body(d)))).toMatchObject({ code: 'duplicate', uncertain: false });
    expect(await failure(http('POST', LINKS_URL, body(draft()), mod))).toMatchObject({ code: 'forbidden', uncertain: false });
    tw.broken = true;
    expect(await failure(http('POST', LINKS_URL, body(draft())))).toMatchObject({ code: 'reward_unverifiable', uncertain: false });
  });

  it('attivazione con conflitti: senza conferma o con una conferma superata è rifiutata; doppio invio = una sola attivazione', async () => {
    const s = await create();
    expect(needsCoexistence(s)).toBe(false);
    const other = (name: string) => http<{ id: string }>('POST', '/api/v1/automation/actions', { name, queueId: 'default', subActions: [{ id: 'x', type: 'twitch.redemption_status', enabled: true, params: { status: 'FULFILLED' } }], triggers: [{ type: 'event.channel_points', criteria: { rewardId: s.link.rewardId } }] });
    await other('Prima');
    const one = await stateOf(s.link.id);
    expect(needsCoexistence(one)).toBe(true);
    expect(await codeOf(activate(s))).toBe('coexistence_confirmation_required');
    await other('Seconda');
    // Ciò che era sullo schermo non è più ciò che si sta confermando.
    expect(await codeOf(activate(one))).toBe('coexistence_confirmation_required');
    const two = await stateOf(s.link.id);
    expect(two.link.enabled).toBe(false);
    const [a, b] = await Promise.all([activate(two), activate(two)]);
    expect([a.link.enabled, b.link.activeSince]).toEqual([true, a.link.activeSince]);
    expect(db().all("SELECT 1 FROM audit_log WHERE target = ? AND action = 'community.channel_reward_activated'", [s.link.id])).toHaveLength(1);
  });

  it('wrapper alterato: si ripara solo confermando, e il collegamento torna spento', async () => {
    const s = await activate(await create());
    auto().saveAction({ ...auto().action(s.link.actionId)!, subActions: [] });
    const bad = await stateOf(s.link.id);
    expect([bad.wrapper, linkBadge(bad).label]).toEqual(['modified', 'attivo, configurazione non valida']);
    expect(await codeOf(http('POST', linkUrl(s.link.id, 'repair'), {}))).toBe('repair_confirmation_required');
    const r = await http<ChannelRewardState>('POST', linkUrl(s.link.id, 'repair'), { replaceModified: true });
    expect([r.wrapper, r.link.enabled]).toEqual(['ok', false]);
  });
});

describe('registro', () => {
  it('esito locale e remoto separati, filtri e pagine; il moderatore legge', async () => {
    const s = await activate(await create());
    for (let i = 0; i < 3; i++) redeem(s, `utente${i}`);
    await settled(s, 3);
    const rows = await register(s.link.id);
    expect(rows.map((r) => [localOutcome(r).label, remoteOutcome(r)!.label, r.held])).toEqual(Array.from({ length: 3 }, () => ['Consegnato', 'Stato su Twitch non noto', false]));
    const url = redemptionsUrl({ linkId: s.link.id, status: 'delivered' }).replace('limit=50', 'limit=2');
    const p1 = await http<ChannelRewardRedemptionsResponse>('GET', url, undefined, mod);
    const p2 = await http<ChannelRewardRedemptionsResponse>('GET', `${url}&before=${encodeURIComponent(p1.nextBefore!)}`, undefined, mod);
    expect([...p1.redemptions, ...p2.redemptions].map((r) => r.redemptionId)).toEqual(rows.map((r) => r.redemptionId));
    expect(p2.nextBefore).toBeNull();
    expect((await http<ChannelRewardRedemptionsResponse>('GET', redemptionsUrl({ linkId: s.link.id, status: 'rejected' }))).redemptions).toEqual([]);
  });

  it('sospeso dopo un ripristino: il registro lo dice, il rilascio dalla pagina Recupero non consegna né attiva', async () => {
    const s = await create();
    const links = new ChannelRewardsStore(db());
    links.acquire({ linkId: s.link.id, redemptionId: 'red-sospeso', user: 'twitch:anna', redeemedAt: 1, at: Date.now() });
    const id = hold('redemption', 'twitch:1001:red-sospeso');
    const row = async () => (await register(s.link.id))[0] as ChannelRewardRedemption;
    expect(localOutcome(await row()).label).toBe('Sospeso dopo ripristino');
    const page = await http<RestoreHoldsPage>('GET', holdsUrl('redemption', { state: 'active', restoreId: RESTORE }));
    expect(page.holds.map((h) => h.id)).toContain(id);
    expect(await codeOf(http('POST', holdUrl('redemption', id, 'release'), { reason: 'prova' }, mod))).toBe('forbidden');
    const before = db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops')!.n;
    await http('POST', holdUrl('redemption', id, 'release'), { reason: 'esaminato a mano' });
    expect(await row()).toMatchObject({ held: false, status: 'received' });
    expect(db().get<{ n: number }>('SELECT COUNT(*) AS n FROM community_inventory_ops')!.n).toBe(before);
    expect((await stateOf(s.link.id)).link.enabled).toBe(false);
  });
});

describe('overlay', () => {
  const doc = (types: string[]): OverlayDoc =>
    ({ format: 'streamforge.overlay', version: 1, width: 1920, height: 1080, background: 'transparent', alertDurationMs: 3000, settings: { reducedMotion: 'respect', effects: true, intensity: 1, speed: 1 }, variables: [], layers: types.map((type, i) => ({ id: `l${i}`, name: type, kind: 'widget', x: 0, y: 0, w: 300, h: 100, rotation: 0, opacity: 1, visible: true, locked: false, style: {}, anim: { enter: { preset: 'none', durationMs: 1, delayMs: 0, intensity: 1 }, loop: { preset: 'none', durationMs: 1, delayMs: 0, intensity: 1 }, exit: { preset: 'none', durationMs: 1, delayMs: 0, intensity: 1 } }, bind: { show: 'always' }, widget: { type, max: 3, ...(type === 'points-balance' ? { user: 'twitch:Titolare' } : {}) } })) }) as unknown as OverlayDoc;
  const connect = async (types: string[]) => {
    const { id } = await http<{ id: string }>('POST', '/api/v1/studio/overlays', { name: `o${++seq}`, mode: 'studio', templateId: 'hud-goal-bar' });
    await http('PUT', `/api/v1/studio/overlays/${id}/doc`, { doc: doc(types) });
    const saved = (await http<{ doc: OverlayDoc }>('GET', `/api/v1/studio/overlays/${id}`)).doc;
    expect(saved.layers.map((l) => l.widget?.type)).toEqual(types);
    const o = (await http<OverlayDto[]>('GET', '/api/v1/overlays')).find((x) => x.id === id)!;
    const c = new RawOverlayClient(`${srv.wsBase}/ws/overlay`);
    await c.opened();
    c.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token: o.url!.split('/').pop()!, lastSeq: null });
    await c.waitFor((x) => x.messages.some((m) => m.type === 'config'));
    return c;
  };
  const last = (c: RawOverlayClient): OverlayState => ([...c.messages].reverse().find((m) => m.type === 'state' || m.type === 'config') as { state: OverlayState }).state;

  it('un riscatto aggiorna gli overlay che lo mostrano, con soli dati pubblici; gli altri non ricevono nulla della Community', async () => {
    const s = await activate(await create());
    const plain = await connect(['clock']);
    expect(last(plain)).not.toHaveProperty('community');
    plain.close();
    const c = await connect(['redemptions', 'points-balance', 'inventory-drops']);
    expect(last(c)).toHaveProperty('community');
    redeem(s, 'titolare');
    const e = redeem(s, 'spettatrice');
    await c.waitFor(() => last(c).community?.redemptions[0]?.displayName === 'SPETTATRICE' && last(c).community?.redemptions[0]?.outcome === 'delivered');
    const seen = last(c).community!;
    expect(seen.redemptions[0]).toEqual({ source: 'channel_points', displayName: 'SPETTATRICE', title: s.link.rewardTitle, outcome: 'delivered', items: [{ name: 'Pozione', icon: '🧪', quantity: 2 }], at: expect.any(String) as string });
    expect(Object.keys(seen).sort()).toEqual(['balances', 'currency', 'redemptions']);
    // L-5: il saldo è solo quello dell'utente configurato, non di chi ha appena riscattato.
    expect(seen.balances.map((b) => b.user)).toEqual(['twitch:titolare']);
    const text = JSON.stringify(seen.redemptions);
    for (const secret of [String(e.data.redemptionId), s.link.id, s.link.rewardId, s.link.actionId, '1001', 'twitch:', 'testo privato', 'fulfil', 'remote', 'held', 'error']) expect(text, secret).not.toContain(secret);
    c.close();
  });

  it('sospesi e bloccati non compaiono; un avvio non diventa una consegna; un profilo assente resta senza nome', async () => {
    const s = await create();
    const links = new ChannelRewardsStore(db());
    const add = (redemptionId: string, user: string) => {
      links.acquire({ linkId: s.link.id, redemptionId, user, redeemedAt: 1, at: Date.now() + ++seq });
      return { platform: 'twitch' as const, broadcasterId: '1001', redemptionId };
    };
    const state = () => communityOverlayState(db(), { currency: 'punti', users: ['twitch:zoe', 'twitch:ignoto'], profile: (u) => (u === 'twitch:zoe' ? { displayName: '', points: 12 } : null) });
    const mine = () => state().redemptions.filter((r) => r.title === s.link.rewardTitle).map((r) => [r.displayName, r.outcome]);
    add('o-1', 'twitch:maisentito');
    links.settle(add('o-2', 'twitch:maisentito'), { status: 'rejected', errorCode: 'limit' }, Date.now());
    links.settle(add('o-3', 'twitch:maisentito'), { status: 'rejected', errorCode: 'blocked' }, Date.now());
    add('o-4', 'twitch:maisentito');
    hold('redemption', 'twitch:1001:o-4');
    expect(mine()).toEqual([['Spettatore', 'rejected'], ['Spettatore', 'processing']]);
    expect(state().balances).toEqual([{ user: 'twitch:zoe', displayName: 'Spettatore', points: 12 }]);
    const l = hold('link', s.link.id);
    expect(mine()).toEqual([]);
    db().run("UPDATE restore_holds SET released_at = '2026-06-11', released_by = 'x' WHERE id = ?", [l]);
    // Shop: l'azione avviata e quella in attesa non sono consegne; il rimborso si dice.
    const shop = (id: string, status: string, note: string) => db().run('INSERT INTO community_redemptions (id, item_id, item_name, user, display_name, cost, status, input, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1)', [id, 'x', 'Premio shop', 'twitch:zoe', 'Zoe', status, 'messaggio privato', note, Date.now() + ++seq]);
    shop('s1', 'fulfilled', 'Azione avviata');
    shop('s2', 'pending', '');
    shop('s3', 'refunded', 'motivo riservato');
    shop('s4', 'fulfilled', 'fatto a mano');
    const z = state();
    expect(z.redemptions.filter((r) => r.title === 'Premio shop').map((r) => r.outcome)).toEqual(['delivered', 'refunded', 'processing', 'started']);
    expect(JSON.stringify(z.redemptions)).not.toMatch(/riservato|privato|a mano|twitch:/);
    expect(z.redemptions.length).toBeLessThanOrEqual(COMMUNITY_OVERLAY_LIMIT);
  });

  it('esportazione per la 0.2.0: i widget nuovi sono dichiarati come perdita, gli altri no', () => {
    expect(v020Losses([doc(['redemptions', 'clock', 'points-balance', 'inventory-drops'])])).toMatchObject([{ feature: 'community-widgets', layers: ['redemptions', 'points-balance', 'inventory-drops'] }]);
    expect(v020Losses([doc(['clock', 'leaderboard'])])).toEqual([]);
  });
});
