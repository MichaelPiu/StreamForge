import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SOUNDBOARD_SETTINGS, type EffectCommand, type SoundboardSettings, type SoundDef } from '@streamforge/shared';
import { Database } from '../src/core/db/database.ts';
import { migrate } from '../src/core/db/migrate.ts';
import type { StreamForgeOrigin } from '../src/core/origin.ts';
import { QueueManager } from '../src/core/queue.ts';
import { writeZip } from '../src/core/zip.ts';
import { AUTOMATION_MIGRATIONS, AutomationStore } from '../src/modules/automation/store.ts';
import type { AudioError} from '../src/modules/soundboard/audio.ts';
import { probeAudio } from '../src/modules/soundboard/audio.ts';
import { SoundboardEngine } from '../src/modules/soundboard/engine.ts';
import { SOUNDBOARD_MIGRATIONS, SoundboardStore } from '../src/modules/soundboard/store.ts';
import { type Session, type TestServer, call, cleanup, login, startServer, tempDir } from './helpers.ts';

// M4 — Soundboard. Test automatici: file audio generati qui, overlay simulato (nessun browser).

// --- File audio sintetici -------------------------------------------------------------------
export function wav(seconds: number, rate = 8000): Buffer {
  const data = Math.round(seconds * rate) * 2;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + data, 4);
  b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(data, 40);
  return b;
}
/** MPEG-1 Layer III, 128 kbit/s, 44,1 kHz: 417 byte e 1152 campioni per frame. */
function mp3(frames: number, id3 = true): Buffer {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  const tag = Buffer.alloc(20);
  tag.write('ID3', 0, 'latin1');
  tag.set([3, 0, 0, 0, 0, 0, 10], 3);
  return Buffer.concat([...(id3 ? [tag] : []), ...Array.from({ length: frames }, () => frame)]);
}
function oggPage(body: Buffer, granule: bigint, seq: number): Buffer {
  const segs: number[] = [];
  let n = body.length;
  while (n >= 255) {
    segs.push(255);
    n -= 255;
  }
  segs.push(n);
  const h = Buffer.alloc(27 + segs.length);
  h.write('OggS', 0, 'latin1');
  h.writeBigInt64LE(granule, 6);
  h.writeUInt32LE(seq, 18);
  h[26] = segs.length;
  h.set(segs, 27);
  return Buffer.concat([h, body]);
}
function opus(seconds: number): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = 2;
  head.writeUInt16LE(312, 10);
  head.writeUInt32LE(48000, 12);
  return Buffer.concat([oggPage(head, 0n, 0), oggPage(Buffer.from('OpusTags'), 0n, 1), oggPage(Buffer.alloc(100), BigInt(Math.round(seconds * 48000) + 312), 2)]);
}
function box(type: string, ...body: Buffer[]): Buffer {
  const b = Buffer.concat(body);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + b.length);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, b]);
}
function m4a(seconds: number): Buffer {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  return Buffer.concat([box('ftyp', Buffer.from('M4A \0\0\0\0isom', 'latin1')), box('moov', box('mvhd', mvhd))]);
}

const LIM = { maxBytes: 2 * 1024 * 1024, maxDurationMs: 10_000 };

describe('validazione dei file audio', () => {
  it('misura la durata di WAV, MP3, Ogg Opus e M4A', () => {
    expect(probeAudio(wav(1.5), LIM)).toMatchObject({ format: 'wav', mime: 'audio/wav', durationMs: 1500 });
    expect(probeAudio(mp3(100), LIM)).toMatchObject({ format: 'mp3', durationMs: Math.round((100 * 1152 * 1000) / 44100) });
    expect(probeAudio(mp3(50, false), LIM).durationMs).toBe(Math.round((50 * 1152 * 1000) / 44100));
    expect(probeAudio(opus(2.25), LIM)).toMatchObject({ format: 'ogg', durationMs: 2250 });
    expect(probeAudio(m4a(3.2), LIM)).toMatchObject({ format: 'm4a', mime: 'audio/mp4', durationMs: 3200 });
  });

  it('rifiuta file non audio, rinominati, danneggiati, troppo grandi o troppo lunghi', () => {
    const code = (b: Buffer, lim = LIM) => {
      try {
        probeAudio(b, lim);
        return 'ok';
      } catch (e) {
        return (e as AudioError).code;
      }
    };
    expect(code(Buffer.from('MZ\x90\x00 eseguibile rinominato in .mp3'))).toBe('format');
    expect(code(Buffer.from('#!/bin/sh\nrm -rf /\n'))).toBe('format');
    expect(code(Buffer.from('<svg onload=alert(1)>'))).toBe('format');
    expect(code(Buffer.alloc(0))).toBe('format');
    expect(code(wav(1).subarray(0, 30))).toBe('corrupt');
    expect(code(mp3(1))).toBe('corrupt');
    expect(code(Buffer.concat([box('ftyp', Buffer.from('M4A \0\0\0\0', 'latin1'))]))).toBe('corrupt');
    expect(code(opus(1).subarray(0, 40))).toBe('corrupt');
    expect(code(wav(11))).toBe('duration');
    expect(code(wav(1), { maxBytes: 1000, maxDurationMs: 10_000 })).toBe('size');
  });
});

// --- Motore con overlay simulato --------------------------------------------------------------
async function engineSetup(o: { settings?: (s: SoundboardSettings) => void; clients?: number; blocked?: string[]; origin?: () => StreamForgeOrigin | undefined } = {}) {
  const dir = tempDir('sf-sb-');
  const db = new Database(join(dir, 'db.sqlite'));
  await migrate(db, [...AUTOMATION_MIGRATIONS, ...SOUNDBOARD_MIGRATIONS], join(dir, 'bk'));
  const auto = new AutomationStore(db);
  const store = new SoundboardStore(db);
  const s = structuredClone(DEFAULT_SOUNDBOARD_SETTINGS);
  Object.assign(s, { globalCooldownSec: 0, userCooldownSec: 0, maxPerMinute: 0 });
  o.settings?.(s);
  store.saveSettings(s);
  const sounds: SoundDef[] = [
    { id: 'a', name: 'Airhorn', pack: 'Base', src: 'synth:airhorn', volume: 80, tags: [] },
    { id: 'b', name: 'Bonk', pack: 'Base', src: 'synth:bonk', volume: 80, tags: [] },
    { id: 'c', name: 'Coin', pack: 'Altro', src: 'synth:coin', volume: 80, tags: [] },
  ];
  const sent: EffectCommand[] = [];
  const published: string[] = [];
  const origins: (StreamForgeOrigin | null)[] = [];
  const clock = { t: 1_000_000 };
  const queues = new QueueManager();
  const engine = new SoundboardEngine(store, {
    sounds: () => sounds,
    deliver: (cmd) => (sent.push(cmd), o.clients ?? 1),
    ledger: auto.ledger,
    blocked: (p, l) => (o.blocked ?? []).includes(`${p}:${l}`),
    publish: (e, origin) => (published.push(e.type), origins.push(origin)),
    origin: o.origin,
    notify: () => {},
    queues,
    now: () => clock.t,
  });
  const playIds = () => sent.filter((c) => c.op === 'play').map((c) => (c as Extract<EffectCommand, { op: 'play' }>).job.id);
  const tick = () => new Promise((r) => setImmediate(r));
  return { dir, db, auto, store, engine, sent, published, origins, clock, queues, playIds, tick, close: () => (engine.dispose(), db.close(), cleanup(dir)) };
}

describe('motore della soundboard', () => {
  // SR-02: soundboard_played si pubblica a riproduzione finita, quando l'esecuzione che l'ha
  // chiesta è già terminata. L'origine va catturata alla richiesta, altrimenti l'evento
  // arriverebbe senza provenienza e potrebbe riattivare l'azione che ha suonato.
  it('soundboard_played porta l\'origine di chi ha chiesto la riproduzione (SR-02)', async () => {
    let active: StreamForgeOrigin | undefined = { kind: 'streamforge', source: 'action', actionId: 'act1', runId: 'r1', chain: 2, root: 'root1' };
    const t = await engineSetup({ origin: () => active });
    expect(t.engine.play({ ref: 'airhorn', source: 'test', checks: false }).ok).toBe(true);
    active = undefined; // l'esecuzione è finita prima della fine del suono
    t.engine.ack(t.playIds()[0]!);
    await t.tick();
    expect(t.published).toEqual(['soundboard_played']);
    expect(t.origins[0]).toMatchObject({ actionId: 'act1', chain: 2, root: 'root1' });
    // Senza origine attiva (dashboard, chat): nessuna provenienza.
    expect(t.engine.play({ ref: 'bonk', source: 'test', checks: false }).ok).toBe(true);
    t.engine.ack(t.playIds()[1]!);
    await t.tick();
    expect(t.origins[1]).toBeNull();
    t.close();
  });

  it('usa la lane del Queue Manager comune; in coda uno alla volta, ordine per priorità', async () => {
    const t = await engineSetup();
    t.store.saveRule({ ...t.engine.sounds().find((s) => s.soundId === 'c')!, priority: 90 });
    for (const ref of ['airhorn', 'bonk', 'coin']) expect(t.engine.play({ ref, source: 'test', checks: false }).ok).toBe(true);
    expect(t.queues.stats().map((l) => l.name)).toEqual(['soundboard']);
    expect(t.playIds()).toHaveLength(1);
    t.engine.ack(t.playIds()[0]!);
    await t.tick();
    expect(t.sent.at(-1)).toMatchObject({ op: 'play', job: { effect: { name: 'Soundboard: Coin' } } });
    expect(t.published).toEqual(['soundboard_played']);
    t.close();
  });

  it('sovrapposizione fino a N e interruzione', async () => {
    const t = await engineSetup({ settings: (s) => Object.assign(s, { overlap: 'overlap', maxConcurrent: 2 }) });
    for (const ref of ['a', 'b', 'c']) t.engine.play({ ref, source: 'test', checks: false });
    expect(t.engine.snapshot()).toMatchObject({ playing: [{}, {}], queued: [{}] });
    t.close();
    const u = await engineSetup({ settings: (s) => (s.overlap = 'interrupt') });
    u.engine.play({ ref: 'a', source: 'test', checks: false });
    u.engine.play({ ref: 'b', source: 'test', checks: false });
    await u.tick();
    expect(u.sent.map((c) => c.op)).toEqual(['play', 'stop', 'play']);
    expect(u.store.plays().find((p) => p.soundName === 'Airhorn')).toMatchObject({ status: 'stopped', reason: 'Interrotto da un nuovo suono' });
    u.close();
  });

  it('cooldown globale, per suono, per utente e per minuto; il broadcaster non ha limiti', async () => {
    const t = await engineSetup({ settings: (s) => Object.assign(s, { globalCooldownSec: 1, userCooldownSec: 10, maxPerMinute: 3, overlap: 'overlap', maxConcurrent: 8 }) });
    t.store.saveRule({ ...t.engine.sounds()[0]!, cooldownSec: 60 });
    const anna = { key: 'twitch:anna', name: 'anna' };
    expect(t.engine.play({ ref: 'a', user: anna, source: 'chat', checks: true }).ok).toBe(true);
    expect(t.engine.play({ ref: 'b', user: { key: 'twitch:bob', name: 'bob' }, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: /Cooldown/ });
    t.clock.t += 2000;
    expect(t.engine.play({ ref: 'a', user: { key: 'twitch:bob', name: 'bob' }, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: /Cooldown/ });
    expect(t.engine.play({ ref: 'b', user: anna, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: /Cooldown/ });
    expect(t.engine.play({ ref: 'b', user: { key: 'twitch:bob', name: 'bob' }, source: 'chat', checks: true }).ok).toBe(true);
    t.clock.t += 2000;
    expect(t.engine.play({ ref: 'c', user: { key: 'twitch:carla', name: 'carla' }, source: 'chat', checks: true }).ok).toBe(true);
    t.clock.t += 2000;
    expect(t.engine.play({ ref: 'c', user: { key: 'twitch:dan', name: 'dan' }, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: 'Troppi suoni in questo minuto' });
    expect(t.engine.play({ ref: 'a', user: { key: 'twitch:boss', name: 'boss', roles: ['broadcaster'] }, source: 'chat', checks: true }).ok).toBe(true);
    t.close();
  });

  it('costo in punti: addebito, rimborso se non suona (kill switch, nessun overlay, riavvio)', async () => {
    const t = await engineSetup();
    t.store.saveRule({ ...t.engine.sounds()[0]!, cost: 10 });
    t.auto.addPoints('twitch:anna', 'anna', 25, false, { kind: 'admin' });
    const anna = { key: 'twitch:anna', name: 'anna' };
    expect(t.engine.play({ ref: 'a', user: anna, source: 'chat', checks: true }).ok).toBe(true);
    expect(t.engine.play({ ref: 'a', user: anna, source: 'chat', checks: true }).ok).toBe(true);
    expect(t.engine.play({ ref: 'a', user: anna, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: /Punti insufficienti/ });
    expect(t.auto.points('twitch:anna')).toBe(5);
    expect(t.engine.setKilled(true)).toBe(2); // uno in riproduzione (pagato, già partito) e uno in coda (rimborsato)
    expect(t.auto.points('twitch:anna')).toBe(15);
    expect(t.engine.play({ ref: 'a', user: anna, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: /kill switch/ });
    t.engine.setKilled(false);
    t.close();
    const n = await engineSetup({ clients: 0 });
    n.store.saveRule({ ...n.engine.sounds()[0]!, cost: 10 });
    n.auto.addPoints('twitch:anna', 'anna', 10, false, { kind: 'admin' });
    n.engine.play({ ref: 'a', user: { key: 'twitch:anna', name: 'anna' }, source: 'chat', checks: true });
    expect(n.store.plays()[0]).toMatchObject({ status: 'dropped', reason: /Nessun overlay/ });
    expect(n.auto.points('twitch:anna')).toBe(10);
    expect(n.auto.ledger.verify().ok).toBe(true);
    n.close();
  });

  it('dopo un riavvio i suoni rimasti in coda vengono chiusi e rimborsati', async () => {
    const t = await engineSetup();
    t.store.saveRule({ ...t.engine.sounds()[1]!, cost: 5 });
    t.auto.addPoints('twitch:anna', 'anna', 5, false, { kind: 'admin' });
    t.engine.play({ ref: 'a', source: 'test', checks: false });
    t.engine.play({ ref: 'b', user: { key: 'twitch:anna', name: 'anna' }, source: 'chat', checks: true });
    expect(t.auto.points('twitch:anna')).toBe(0);
    // Simula il riavvio: un nuovo motore sullo stesso database.
    const again = new SoundboardEngine(t.store, { sounds: () => [], deliver: () => 1, ledger: t.auto.ledger, blocked: () => false, publish: () => {}, notify: () => {}, queues: new QueueManager(), now: () => t.clock.t });
    expect(again.recover()).toBe(2);
    expect(t.auto.points('twitch:anna')).toBe(5);
    expect(t.store.stalePlays()).toHaveLength(0);
    again.dispose();
    t.close();
  });

  it('utente silenziato o bloccato (M3), suono riservato, coda piena', async () => {
    const t = await engineSetup({ blocked: ['twitch:cattivo'], settings: (s) => (s.maxQueue = 1) });
    t.store.saveRule({ ...t.engine.sounds()[2]!, roles: ['subscriber'] });
    expect(t.engine.play({ ref: 'a', user: { key: 'twitch:cattivo', name: 'c' }, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: 'Utente bloccato' });
    expect(t.engine.play({ ref: 'c', user: { key: 'twitch:anna', name: 'a' }, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: 'Suono riservato' });
    expect(t.engine.play({ ref: 'c', user: { key: 'twitch:anna', name: 'a', roles: ['subscriber'] }, source: 'chat', checks: true }).ok).toBe(true);
    expect(t.engine.play({ ref: 'a', user: { key: 'twitch:anna', name: 'a' }, source: 'chat', checks: true }).ok).toBe(true);
    expect(t.engine.play({ ref: 'b', source: 'test', checks: false })).toMatchObject({ ok: false, reason: 'Coda piena' });
    expect(t.engine.mute('twitch:anna', true, 'mod')).toBe(2);
    expect(t.engine.play({ ref: 'a', user: { key: 'twitch:anna', name: 'a' }, source: 'chat', checks: true })).toMatchObject({ ok: false, reason: /silenziato/ });
    expect(t.queues.stats()[0]).toMatchObject({ rejected: 1 });
    t.close();
  });
});

// --- API --------------------------------------------------------------------------------
describe('modulo Soundboard dall’API', () => {
  let srv: TestServer;
  let s: Session;
  let dir: string;
  beforeAll(async () => {
    dir = tempDir();
    const first = await startServer({ dataDir: dir });
    await first.close();
    const db = new Database(join(dir, 'streamforge.db'));
    db.run("INSERT INTO module_settings (id, enabled, updated_at) VALUES ('soundboard', 1, '')");
    db.close();
    srv = await startServer({ dataDir: dir });
    s = await login(srv.base);
  });
  afterAll(async () => {
    await srv.close();
    cleanup(dir);
  });
  const upload = (data: Buffer, q: string) => fetch(`${srv.base}/api/v1/soundboard/upload?${q}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', cookie: s.cookie, 'x-csrf-token': s.csrf }, body: data });

  it('caricamento: valido accettato con durata, eseguibile e file lunghi rifiutati', async () => {
    const ok = await upload(wav(1.2), 'name=Applauso&pack=Mio');
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ durationMs: 1200, sound: { name: 'Applauso', pack: 'Mio', command: 'applauso' } });
    expect((await upload(wav(1.2), 'name=Copia')).status).toBe(200); // stesso contenuto: deduplicato
    expect((await upload(Buffer.from('MZ\x90\x00 non sono audio'), 'name=virus.mp3')).status).toBe(400);
    expect((await upload(wav(30), 'name=Lungo')).status).toBe(400);
    expect((await upload(wav(190), 'name=Enorme')).status).toBe(413); // 3 MB > 2 MB predefiniti
  });

  it('pacchetti: import tutto-o-niente, ZIP Slip rifiutato, export e reimport', async () => {
    const post = (zip: Buffer) => fetch(`${srv.base}/api/v1/soundboard/import`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', cookie: s.cookie, 'x-csrf-token': s.csrf }, body: zip });
    const manifest = (sounds: unknown[]) => ({ path: 'soundpack.json', data: Buffer.from(JSON.stringify({ name: 'Pacchetto', author: 'Io', license: 'CC0', sounds })) });
    const bad = await post(writeZip([manifest([{ file: 'a.wav' }, { file: 'b.wav' }]), { path: 'a.wav', data: wav(1) }, { path: 'b.wav', data: Buffer.from('non audio') }]));
    expect(bad.status).toBe(400);
    const before = (await call<{ sounds: unknown[] }>(srv.base, s, 'GET', '/api/v1/soundboard')).body.sounds.length;
    expect((await call<{ sounds: unknown[] }>(srv.base, s, 'GET', '/api/v1/soundboard')).body.sounds.length).toBe(before);
    // writeZip rifiuta già i percorsi pericolosi: il nome si altera nei byte dell'archivio.
    const raw = writeZip([manifest([{ file: '../evil.wav' }]), { path: 'xx/evil.wav', data: wav(1) }]);
    const slip = await post(Buffer.from(raw.toString('latin1').replaceAll('xx/evil.wav', '../evil.wav'), 'latin1'));
    expect(slip.status).toBe(400);
    const good = await post(writeZip([manifest([{ file: 'sounds/uno.wav', name: 'Uno' }, { file: 'sounds/due.wav', name: 'Due', command: 'due' }]), { path: 'sounds/uno.wav', data: wav(0.5) }, { path: 'sounds/due.wav', data: wav(0.7) }]));
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({ pack: 'Pacchetto', sounds: [{ name: 'Uno', durationMs: 500 }, { name: 'Due', durationMs: 700 }] });
    const exp = await fetch(`${srv.base}/api/v1/soundboard/packs/Pacchetto/export`, { headers: { cookie: s.cookie } });
    expect(exp.headers.get('content-type')).toBe('application/zip');
    const again = await post(Buffer.from(await exp.arrayBuffer()));
    expect(await again.json()).toMatchObject({ sounds: [{ duplicate: true }, { duplicate: true }] });
  });

  it('kill switch e silenziamento dall’API, con audit', async () => {
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/control/kill')).body).toMatchObject({ killed: true });
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/sounds/synth-pop/play')).status).toBe(409);
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/control/resume')).body).toMatchObject({ killed: false });
    expect((await call(srv.base, s, 'PUT', '/api/v1/soundboard/users/twitch:anna', { muted: true })).body).toMatchObject({ ok: true });
    const actions = srv.sf.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'soundboard.%'").map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['soundboard.killed', 'soundboard.resumed', 'soundboard.user_muted', 'soundboard.sound_uploaded', 'soundboard.pack_imported']));
  });

  it('soundboard web: spenta di default, richiede URL pubblico, token con hash, scope, scadenza, revoca e limiti', async () => {
    expect((await fetch(`${srv.base}/sb/`)).status).toBe(404);
    expect((await fetch(`${srv.base}/api/sb/v1/sounds`)).status).toBe(404);
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/remote/tokens', { label: 'x', days: 1 })).status).toBe(409);
    expect((await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { remote: { enabled: true } })).status).toBe(400);
    expect((await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { remote: { enabled: true, publicUrl: 'http://esempio.com' } })).status).toBe(400);
    expect((await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { remote: { enabled: true, publicUrl: 'https://user:pw@esempio.com' } })).status).toBe(400);
    expect((await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { remote: { enabled: true, publicUrl: 'https://sb.esempio.com/', perTokenPerMinute: 2 } })).status).toBe(200);
    await call(srv.base, s, 'PUT', '/api/v1/soundboard/sounds/synth-pop', { remote: true });
    const tk = await call<{ id: string; token: string; url: string }>(srv.base, s, 'POST', '/api/v1/soundboard/remote/tokens', { label: 'Amici', days: 1, maxPlays: 3, sounds: ['synth-pop', 'synth-ding'] });
    expect(tk.body.url).toBe(`https://sb.esempio.com/sb/#${tk.body.token}`);
    expect(JSON.stringify(srv.sf.ctx.db.all('SELECT * FROM soundboard_tokens'))).not.toContain(tk.body.token);
    expect(JSON.stringify((await call(srv.base, s, 'GET', '/api/v1/soundboard/remote/tokens')).body)).not.toContain(tk.body.token);
    const H = { authorization: `Bearer ${tk.body.token}` };
    const page = await fetch(`${srv.base}/sb/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const list = (await (await fetch(`${srv.base}/api/sb/v1/sounds`, { headers: H })).json()) as { sounds: { id: string }[] };
    expect(list.sounds.map((x: { id: string }) => x.id)).toEqual(['synth-pop']); // synth-ding non è abilitato al web
    expect((await fetch(`${srv.base}/api/sb/v1/sounds`)).status).toBe(401);
    expect((await fetch(`${srv.base}/api/sb/v1/sounds`, { headers: { authorization: 'Bearer ' + 'x'.repeat(43) } })).status).toBe(401);
    // Il token non apre nulla della dashboard.
    for (const p of ['/api/v1/soundboard', '/api/v1/soundboard/remote/tokens', '/api/v1/automation/actions', '/api/v1/system/diagnostics']) {
      const r = await fetch(`${srv.base}${p}`, { headers: H });
      expect([401, 403, 404]).toContain(r.status);
      expect(await r.text()).not.toContain('synth-pop');
    }
    const play = (sound: string) => fetch(`${srv.base}/api/sb/v1/play`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ sound }) });
    expect((await play('synth-ding')).status).toBe(409);
    expect((await play('synth-pop')).status).toBe(200);
    expect((await play('synth-pop')).status).toBe(429);
    // Riproduzioni massime: un suono rifiutato non le consuma; poi il link è esaurito. Poi la scadenza.
    await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { globalCooldownSec: 0, maxPerMinute: 0, remote: { perTokenPerMinute: 10 } });
    const one = await call<{ id: string; token: string }>(srv.base, s, 'POST', '/api/v1/soundboard/remote/tokens', { label: 'Uno', days: 1, maxPlays: 1, sounds: ['synth-pop'] });
    const H1 = { authorization: `Bearer ${one.body.token}`, 'content-type': 'application/json' };
    const play1 = (sound: string) => fetch(`${srv.base}/api/sb/v1/play`, { method: 'POST', headers: H1, body: JSON.stringify({ sound }) });
    expect((await play1('synth-ding')).status).toBe(409);
    expect((await play1('synth-pop')).status).toBe(200);
    await call(srv.base, s, 'POST', '/api/v1/soundboard/control/stop_all');
    const third = await play1('synth-pop');
    expect(third.status).toBe(403);
    expect(await third.json()).toMatchObject({ error: 'exhausted' });
    expect(srv.sf.ctx.db.get<{ plays: number }>('SELECT plays FROM soundboard_tokens WHERE id = ?', [one.body.id])!.plays).toBe(1);
    const late = await call<{ id: string; token: string }>(srv.base, s, 'POST', '/api/v1/soundboard/remote/tokens', { label: 'Scade', days: 1 });
    expect((await fetch(`${srv.base}/api/sb/v1/sounds`, { headers: { authorization: `Bearer ${late.body.token}` } })).status).toBe(200);
    srv.sf.ctx.db.run('UPDATE soundboard_tokens SET expires_at = ? WHERE id = ?', [Date.now() - 1000, late.body.id]);
    expect((await fetch(`${srv.base}/api/sb/v1/sounds`, { headers: { authorization: `Bearer ${late.body.token}` } })).status).toBe(401);
    expect((await call(srv.base, s, 'POST', '/api/v1/soundboard/remote/tokens', { label: 'Troppo lungo', days: 31 })).status).toBe(400);
    await call(srv.base, s, 'DELETE', `/api/v1/soundboard/remote/tokens/${tk.body.id}`);
    expect((await fetch(`${srv.base}/api/sb/v1/sounds`, { headers: H })).status).toBe(401);
    await call(srv.base, s, 'PUT', '/api/v1/soundboard/settings', { remote: { enabled: false } });
    expect((await fetch(`${srv.base}/sb/`)).status).toBe(404);
  });

  it('permessi: il moderatore suona e ferma, non carica, non configura, non crea token', async () => {
    await call(srv.base, s, 'POST', '/api/v1/auth/users', { username: 'mod-sb', password: 'password-moderatore-sb', role: 'moderator' });
    const m = await login(srv.base, 'mod-sb', 'password-moderatore-sb');
    expect((await call(srv.base, m, 'GET', '/api/v1/soundboard')).status).toBe(200);
    expect((await call(srv.base, m, 'POST', '/api/v1/soundboard/control/stop_all')).status).toBe(200);
    expect((await call(srv.base, m, 'PUT', '/api/v1/soundboard/settings', { volume: 10 })).status).toBe(403);
    expect((await call(srv.base, m, 'GET', '/api/v1/soundboard/remote/tokens')).status).toBe(403);
    expect((await call(srv.base, m, 'DELETE', '/api/v1/soundboard/sounds/synth-pop')).status).toBe(403);
    const up = await fetch(`${srv.base}/api/v1/soundboard/upload?name=x`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', cookie: m.cookie, 'x-csrf-token': m.csrf }, body: wav(0.5) });
    expect(up.status).toBe(403);
  });
});
