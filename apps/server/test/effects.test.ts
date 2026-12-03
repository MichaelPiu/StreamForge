import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_EFFECTS_SETTINGS, OVERLAY_PROTOCOL_VERSION, newEffect, type EffectCommand, type EffectJob, type EffectsSettings, type OverlayDto } from '@streamforge/shared';
import { EffectQueue } from '../src/modules/effects/queue.ts';
import { giphyProvider, tenorProvider, ProviderError } from '../../../packages/overlay-runtime/src/providers.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, waitUntil } from './helpers.ts';

function queue(over: Partial<EffectsSettings> = {}) {
  let settings: EffectsSettings = { ...DEFAULT_EFFECTS_SETTINGS, ...over };
  const sent: EffectCommand[] = [];
  let clients = 1;
  let now = 1_000_000;
  const q = new EffectQueue({ settings: () => settings, deliver: (c) => (sent.push(c), clients), persist: () => undefined, now: () => now });
  return { q, sent, set: (s: Partial<EffectsSettings>) => (settings = { ...settings, ...s }), tick: (ms: number) => (now += ms), noClients: () => (clients = 0) };
}
const fx = (name: string, p: Partial<ReturnType<typeof newEffect>> = {}) => newEffect({ id: name, name, media: [{ provider: 'builtin', name: 'confetti' }], ...p });
const plays = (sent: EffectCommand[]) => sent.filter((c): c is Extract<EffectCommand, { op: 'play' }> => c.op === 'play').map((c) => c.job.effect.name);

describe('GIF Queue Manager', () => {
  it('sequential: uno alla volta, poi per priorità e arrivo', () => {
    const { q, sent } = queue();
    q.enqueue({ effect: fx('A'), source: 't' });
    q.enqueue({ effect: fx('B', { priority: 10 }), source: 't' });
    q.enqueue({ effect: fx('C', { priority: 90 }), source: 't' });
    expect(plays(sent)).toEqual(['A']);
    q.complete(q.snapshot().playing[0]!.id, 'done');
    return new Promise<void>((r) => setImmediate(() => {
      expect(plays(sent)).toEqual(['A', 'C']);
      r();
    }));
  });

  it('stack: fino a N contemporanei; chaos: limite al minuto', () => {
    const a = queue({ mode: 'stack', maxConcurrent: 3 });
    for (let i = 0; i < 5; i++) a.q.enqueue({ effect: fx(`S${i}`), source: 't' });
    expect(a.q.snapshot().playing).toHaveLength(3);
    const c = queue({ mode: 'chaos', chaos: { maxConcurrent: 10, maxPerMinute: 4 } });
    for (let i = 0; i < 8; i++) c.q.enqueue({ effect: fx(`C${i}`), source: 't' });
    expect(c.q.snapshot().playing).toHaveLength(4);
    expect(c.q.snapshot().queued).toHaveLength(4);
  });

  it('cooldown per utente e globale, deduplicazione', () => {
    const { q, tick } = queue({ userCooldownMs: 5000, dedupWindowMs: 0, globalCooldownMs: 0 });
    expect(q.enqueue({ effect: fx('A'), user: 'bob', source: 't' }).ok).toBe(true);
    const r = q.enqueue({ effect: fx('B'), user: 'bob', source: 't' });
    expect(r.ok ? '' : r.reason).toBe('Cooldown per utente');
    expect(q.enqueue({ effect: fx('B'), user: 'alice', source: 't' }).ok).toBe(true);
    tick(6000);
    expect(q.enqueue({ effect: fx('B'), user: 'bob', source: 't' }).ok).toBe(true);
    const g = queue({ globalCooldownMs: 3000, userCooldownMs: 0, dedupWindowMs: 0 });
    g.q.enqueue({ effect: fx('A'), user: 'x', source: 't' });
    expect(g.q.enqueue({ effect: fx('A'), user: 'y', source: 't' }).ok).toBe(false);
    const d = queue({ userCooldownMs: 0, dedupWindowMs: 5000 });
    d.q.enqueue({ effect: fx('A'), user: 'x', source: 't' });
    const dd = d.q.enqueue({ effect: fx('A'), user: 'x', source: 't' });
    expect(dd.ok ? '' : dd.reason).toBe('Richiesta duplicata');
    // Il broadcaster/dashboard può saltare i limiti.
    expect(d.q.enqueue({ effect: fx('A'), user: 'x', source: 't', bypassLimits: true }).ok).toBe(true);
  });

  it('coda piena: scarta, oppure sostituisce il meno prioritario', () => {
    const { q } = queue({ maxQueue: 2, userCooldownMs: 0, dedupWindowMs: 0 });
    for (const n of ['P', 'Q1', 'Q2']) q.enqueue({ effect: fx(n, { priority: 10 }), source: 't' });
    const r = q.enqueue({ effect: fx('X', { priority: 99 }), source: 't' });
    expect(r.ok ? '' : r.reason).toBe('Coda piena');
    const b = queue({ maxQueue: 2, overflow: 'replace-lowest', userCooldownMs: 0, dedupWindowMs: 0 });
    for (const n of ['P', 'Q1', 'Q2']) {
      b.q.enqueue({ effect: fx(n, { priority: 10 }), source: 't' });
      b.tick(10);
    }
    expect(b.q.enqueue({ effect: fx('X', { priority: 99 }), source: 't' }).ok).toBe(true);
    expect(b.q.snapshot().queued.map((j) => j.effectName)).toEqual(['X', 'Q1']);
  });

  it('esclusivo: aspetta lo schermo libero e blocca gli altri; pausa, svuota, salta, stop', () => {
    const { q, sent } = queue({ mode: 'stack', maxConcurrent: 5, userCooldownMs: 0, dedupWindowMs: 0 });
    q.enqueue({ effect: fx('A'), source: 't' });
    q.enqueue({ effect: fx('BIG', { exclusive: true, priority: 99 }), source: 't' });
    q.enqueue({ effect: fx('C'), source: 't' });
    expect(plays(sent)).toEqual(['A']);
    q.skip();
    expect(sent.some((c) => c.op === 'stop')).toBe(true);
    return new Promise<void>((r) => setImmediate(() => {
      expect(plays(sent)).toEqual(['A', 'BIG']);
      expect(q.stopAll()).toBe(1);
      expect(q.clear()).toBeGreaterThanOrEqual(0);
      r();
    }));
  });

  it('nessun overlay collegato: job scartato con motivo', () => {
    const { q, noClients } = queue();
    noClients();
    const r = q.enqueue({ effect: fx('A'), source: 't' });
    expect(r.ok && r.job.status).toBe('dropped');
    expect(r.ok && r.job.reason).toMatch(/Nessun overlay/);
  });

  it('approvazione dei moderatori', () => {
    const { q, sent } = queue();
    const r = q.enqueue({ effect: fx('Rich'), source: 't', needsApproval: true });
    expect(r.ok && r.job.status).toBe('pending_approval');
    expect(plays(sent)).toEqual([]);
    q.approve((r as { job: EffectJob }).job.id, true);
    expect(plays(sent)).toEqual(['Rich']);
  });
});

describe('provider GIF (risposte simulate: nessuna chiave reale)', () => {
  const giphyBody = { data: [{ id: 'abc', title: 'Gatto', rating: 'g', images: { fixed_height: { url: 'https://media0.giphy.com/media/abc/200.gif', webp: 'https://media0.giphy.com/media/abc/200.webp', mp4: 'https://media0.giphy.com/media/abc/200.mp4', width: '200', height: '150' }, fixed_width_small: { url: 'https://media0.giphy.com/media/abc/100w.gif' } } }, { id: 'bad', images: { fixed_height: { url: 'javascript:alert(1)' } } }], pagination: { offset: 0, count: 2, total_count: 10 } };
  it('GIPHY: parametri, rating, rendition ottimizzata, URL non https scartati, attribuzione', async () => {
    let asked = '';
    const p = giphyProvider('KEY123', (async (u: string) => {
      asked = u;
      return new Response(JSON.stringify(giphyBody), { status: 200 });
    }) as unknown as typeof fetch);
    const r = await p.search('gatto ballerino', { rating: 'g', limit: 10 });
    expect(asked).toContain('api.giphy.com/v1/gifs/search');
    expect(asked).toContain('rating=g');
    expect(asked).toContain('q=gatto+ballerino');
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ provider: 'giphy', id: 'abc', url: 'https://media0.giphy.com/media/abc/200.webp', video: 'https://media0.giphy.com/media/abc/200.mp4' });
    expect(r.next).toBe('2');
    expect(p.attribution).toBe('Powered By GIPHY');
  });
  it('Tenor: contentfilter dal rating, formati, attribuzione', async () => {
    let asked = '';
    const p = tenorProvider('K', (async (u: string) => {
      asked = u;
      return new Response(JSON.stringify({ results: [{ id: '1', title: 'Cane', media_formats: { gif: { url: 'https://media.tenor.com/x.gif', dims: [220, 180] }, tinygif: { url: 'https://media.tenor.com/t.gif' }, mp4: { url: 'https://media.tenor.com/x.mp4' } } }], next: 'abc' }), { status: 200 });
    }) as unknown as typeof fetch);
    const r = await p.search('cane', { rating: 'pg' });
    expect(asked).toContain('contentfilter=medium');
    expect(r.results[0]).toMatchObject({ provider: 'tenor', preview: 'https://media.tenor.com/t.gif', video: 'https://media.tenor.com/x.mp4' });
    expect(p.attribution).toBe('Via Tenor');
  });
  it('errori: limite di richieste, chiave non valida, provider offline', async () => {
    const mk = (fn: () => Promise<Response>) => giphyProvider('K', fn as unknown as typeof fetch);
    await expect(mk(async () => new Response('{}', { status: 429 })).search('x')).rejects.toMatchObject({ status: 429 });
    await expect(mk(async () => new Response('{}', { status: 403 })).search('x')).rejects.toThrow(/Chiave/);
    await expect(mk(async () => {
      throw new TypeError('fetch failed');
    }).search('x')).rejects.toBeInstanceOf(ProviderError);
  });
});

describe('effetti interattivi: server', () => {
  let s: TestServer;
  let sess: Session;
  let fxOverlay: OverlayDto;
  beforeAll(async () => {
    s = await startServer();
    sess = await login(s.base);
    const r = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/studio/overlays', { name: 'GIF', mode: 'effects' });
    fxOverlay = (await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body.find((o) => o.id === r.body.id)!;
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });
  const connect = async () => {
    const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
    await c.opened();
    c.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token: fxOverlay.url!.split('/').pop(), lastSeq: null });
    await c.waitFor((x) => x.messages.some((m) => m.type === 'config'));
    return c;
  };
  const fxMsgs = (c: RawOverlayClient) => c.messages.filter((m): m is Extract<typeof m, { type: 'event' }> => m.type === 'event' && m.payload.type === 'sf.effect');

  it('effetti e suoni predefiniti originali, configurazione inviata all’overlay', async () => {
    const d = await call<{ effects: { name: string }[]; sounds: { src: string }[] }>(s.base, sess, 'GET', '/api/v1/effects');
    expect(d.body.effects.length).toBeGreaterThanOrEqual(10);
    expect(d.body.sounds.every((x) => x.src.startsWith('synth:'))).toBe(true);
    const c = await connect();
    const cfg = c.messages.find((m) => m.type === 'config') as { mode: string; effects?: EffectCommand };
    expect(cfg.mode).toBe('effects');
    expect(cfg.effects?.op).toBe('config');
    c.close();
  });

  it('comando !bonk → coda → overlay → ack → completato, con evento “effetto riprodotto”', async () => {
    const effects = (await call<{ effects: { id: string; name: string }[] }>(s.base, sess, 'GET', '/api/v1/effects')).body.effects;
    const bonk = effects.find((e) => e.name === 'Bonk')!;
    const b = await call(s.base, sess, 'POST', '/api/v1/effects/bindings', { kind: 'command', name: 'bonk', aliases: ['!bonk'], effectId: bonk.id, userCooldownSec: 0 });
    expect(b.status).toBe(201);
    const c = await connect();
    s.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', user: { id: '9', login: 'viewer9', displayName: 'Viewer9' }, message: '!bonk @amico', data: { roles: ['viewer'] } });
    await c.waitFor((x) => fxMsgs(x).length === 1, 5000);
    const m = fxMsgs(c)[0]!;
    const cmd = (m.payload as { effect: EffectCommand }).effect as Extract<EffectCommand, { op: 'play' }>;
    expect(cmd.job.effect.name).toBe('Bonk');
    expect(cmd.job.vars.user).toBe('Viewer9');
    expect(cmd.job.vars.target).toBe('amico');
    c.send({ type: 'ack', seq: m.seq });
    await waitUntil(() => s.sf.ctx.db.get<{ status: string }>('SELECT status FROM effect_jobs WHERE id = ?', [cmd.job.id])?.status === 'done');
    await waitUntil(() => !!s.sf.ctx.db.get("SELECT 1 FROM events WHERE type = 'effect_played'"));
    c.close();
  });

  it('riscatto dei punti canale → effetto (evento EventSub simulato)', async () => {
    const effects = (await call<{ effects: { id: string; name: string }[] }>(s.base, sess, 'GET', '/api/v1/effects')).body.effects;
    await call(s.base, sess, 'POST', '/api/v1/effects/bindings', { kind: 'reward', name: 'Esplodi', rewardTitle: 'Esplosione!', effectId: effects.find((e) => e.name === 'Esplosione')!.id });
    const c = await connect();
    s.sf.ctx.bus.publish({ platform: 'twitch', type: 'channel_points', user: { id: '7', login: 'fan', displayName: 'Fan' }, message: null, data: { rewardId: 'r1', rewardTitle: 'Esplosione!', redemptionId: 'x1' } });
    await c.waitFor((x) => fxMsgs(x).some((mm) => ((mm.payload as { effect: Extract<EffectCommand, { op: 'play' }> }).effect.job?.effect.name === 'Esplosione')), 5000);
    c.close();
  });

  it('richieste GIF: disattivate di default, blocklist, ricerca risolta dal client (GIPHY)', async () => {
    // L'effetto del test precedente è ancora "in riproduzione" (modalità sequenziale): stop.
    await call(s.base, sess, 'POST', '/api/v1/effects/queue/stop_all');
    await call(s.base, sess, 'POST', '/api/v1/effects/bindings', { kind: 'request', name: 'gifrequest', aliases: ['!gifrequest'], provider: 'giphy' });
    const c = await connect();
    const send = (t: string, login = 'r1') => s.sf.ctx.bus.publish({ platform: 'twitch', type: 'chat_message', user: { id: login, login, displayName: login }, message: t, data: { roles: ['viewer'] } });
    send('!gifrequest gatto');
    await waitUntil(() => !!s.sf.ctx.db.get("SELECT 1 FROM automation_runs WHERE action_name = 'Effetto · gifrequest' AND status = 'done'"));
    expect(fxMsgs(c)).toHaveLength(0);
    await call(s.base, sess, 'PUT', '/api/v1/effects/providers/giphy/key', { key: 'chiave-di-test-giphy' });
    await call(s.base, sess, 'PUT', '/api/v1/effects/settings', { requests: { enabled: true, source: 'free', blocklist: ['vietato'], rating: 'g' }, userCooldownMs: 0 });
    send('!gifrequest qualcosa di vietato', 'r2');
    send('!gifrequest gatto ballerino', 'r3');
    await c.waitFor((x) => fxMsgs(x).some((mm) => (mm.payload as { effect: EffectCommand }).effect.op === 'play'), 5000);
    const play = fxMsgs(c).map((mm) => (mm.payload as { effect: Extract<EffectCommand, { op: 'play' }> }).effect).find((e) => e.op === 'play')!;
    expect(play.job.search).toEqual({ provider: 'giphy', query: 'gatto ballerino', rating: 'g' });
    // La chiave arriva all'overlay (le ricerche GIPHY partono dal client), ma nel database è cifrata.
    const row = s.sf.ctx.db.get<{ value_enc: string }>("SELECT value_enc FROM effect_provider_keys WHERE id = 'giphy'")!;
    expect(row.value_enc).not.toContain('chiave-di-test-giphy');
    const cfgs = c.messages.filter((m) => m.type === 'config') as { effects?: { providers?: { giphy: string | null } } }[];
    expect(cfgs[0]!.effects?.providers?.giphy).toBeNull();
    expect(cfgs.at(-1)!.effects?.providers?.giphy).toBe('chiave-di-test-giphy');
    const reasons = s.sf.ctx.db.all<{ status: string }>("SELECT status FROM effect_jobs WHERE job LIKE '%vietato%'");
    expect(reasons).toHaveLength(0);
    c.close();
  });

  // SR-02: effect_played arriva a effetto finito, dopo la fine dell'esecuzione che l'ha chiesto.
  // Senza l'origine catturata alla richiesta, un'azione «su effetto riprodotto → riproduci effetto»
  // si riattiverebbe all'infinito (una volta per riproduzione).
  it('azione su «effetto riprodotto» che riproduce un effetto: nessuna autoriattivazione (SR-02)', async () => {
    const effects = (await call<{ effects: { id: string; name: string }[] }>(s.base, sess, 'GET', '/api/v1/effects')).body.effects;
    const bonk = effects.find((e) => e.name === 'Bonk')!;
    const node = { id: 'fx1', type: 'effects.play', enabled: true, params: { effectId: bonk.id, priority: 50 } };
    const a = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/automation/actions', { name: 'Eco effetto', queueId: 'default', subActions: [node], triggers: [{ type: 'effect_played', criteria: {} }] });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    // Cooldown e deduplicazione azzerati: altrimenti la coda scarterebbe l'effetto dell'azione e
    // il ciclo non verrebbe mai messo alla prova.
    const prev = (await call<{ settings: EffectsSettings }>(s.base, sess, 'GET', '/api/v1/effects')).body.settings;
    expect((await call(s.base, sess, 'PUT', '/api/v1/effects/settings', { ...prev, userCooldownMs: 0, globalCooldownMs: 0, dedupWindowMs: 0 })).status).toBe(200);
    // Coda libera: i test precedenti possono aver lasciato un effetto «in riproduzione».
    for (const op of ['stop_all', 'clear']) expect((await call(s.base, sess, 'POST', `/api/v1/effects/queue/${op}`)).status).toBeLessThan(300);
    const c = await connect();
    let acked = 0;
    const pump = setInterval(() => {
      for (const m of fxMsgs(c).slice(acked)) {
        c.send({ type: 'ack', seq: m.seq });
        acked++;
      }
    }, 20);
    try {
      // Un effetto esterno (dalla dashboard) avvia la catena.
      const runs = () => s.sf.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM automation_runs WHERE action_id = ?', [a.body.id])!.n;
      const before = s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'effect_played'")!.n;
      expect((await call(s.base, sess, 'POST', `/api/v1/effects/items/${bonk.id}/test`)).status).toBeLessThan(300);
      await waitUntil(() => runs() >= 1, 5000);
      // Attesa ampia: l'effetto dell'azione finisce e pubblica effect_played con la sua origine.
      await waitUntil(() => s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'effect_played'")!.n >= before + 2, 8000);
      await new Promise((r) => setTimeout(r, 1500));
      expect(runs()).toBe(1);
      const blocked = s.sf.ctx.db.all<{ details: string }>("SELECT details FROM audit_log WHERE action = 'automation.loop_blocked' AND target = ?", [a.body.id]);
      expect(blocked.map((r) => JSON.parse(r.details).reason)).toContain('self_trigger');
    } finally {
      clearInterval(pump);
      c.close();
      s.sf.modules.automation.store.setActionEnabled(a.body.id, false);
      await call(s.base, sess, 'PUT', '/api/v1/effects/settings', prev);
    }
  }, 20_000);

  it('effetto non valido o API senza sessione: rifiutati', async () => {
    expect((await call(s.base, sess, 'PUT', '/api/v1/effects/items/new', { name: '' })).status).toBe(400);
    expect((await call(s.base, null, 'GET', '/api/v1/effects')).status).toBe(401);
    expect((await call(s.base, null, 'GET', '/api/v1/effects/providers/keys')).status).toBe(401);
  });
});
