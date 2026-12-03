import { randomBytes } from 'node:crypto';
import { Type } from 'typebox';
import { SOUNDBOARD_LIMITS, type SoundboardSettings, type SoundboardTokenDto, type SoundDef, type SoundRule } from '@streamforge/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppModule } from '../../core/modules.ts';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { ulid } from '../../core/ids.ts';
import { readZip, writeZip, ZipError, type ZipEntry } from '../../core/zip.ts';
import type { AutomationModule } from '../automation/module.ts';
import type { RunCtx } from '../automation/engine.ts';
import type { EffectsModule } from '../effects/module.ts';
import type { OverlaysModule } from '../overlays/module.ts';
import { AssetQuotaError } from '../overlays/studio-store.ts';
import { AudioError, probeAudio } from './audio.ts';
import { SoundboardEngine, defaultRule } from './engine.ts';
import { SoundboardStore, hashToken } from './store.ts';
import { ifFlag, installCommands, node, reply } from '../automation/install.ts';
import { DEFAULT_QUEUE_ID } from '@streamforge/shared';
import { REMOTE_CSS, REMOTE_HTML, REMOTE_JS } from './remote-page.ts';

/**
 * Modulo Soundboard (M4, docs/M4_ARCHITECTURE.md §3.5). Opzionale, spento per impostazione
 * predefinita, dipende dagli Effetti (libreria dei suoni e canale dell'overlay).
 */

export interface SoundboardModule extends AppModule {
  store: SoundboardStore;
  engine: SoundboardEngine;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), min), max) : d);
const ROLES = ['broadcaster', 'moderator', 'vip', 'subscriber'];
const COMMAND_RE = /^[a-z0-9]{1,30}$/;

export function cleanSoundboardSettings(b: unknown, cur: SoundboardSettings): SoundboardSettings {
  const o = isObj(b) ? b : {};
  const r = isObj(o.remote) ? o.remote : {};
  let publicUrl = typeof r.publicUrl === 'string' ? r.publicUrl.trim().replace(/\/+$/, '') : cur.remote.publicUrl;
  if (publicUrl) {
    let u: URL;
    try {
      u = new URL(publicUrl);
    } catch {
      throw new HttpError(400, 'invalid_input', 'URL pubblico non valido');
    }
    const local = u.hostname === 'localhost' || u.hostname.endsWith('.local') || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new HttpError(400, 'invalid_input', 'L’URL pubblico deve usare https (http solo per localhost o .local)');
    if (u.username || u.password || u.search || u.hash) throw new HttpError(400, 'invalid_input', 'L’URL pubblico non deve contenere credenziali, query o frammenti');
    publicUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  }
  const enabled = typeof r.enabled === 'boolean' ? r.enabled : cur.remote.enabled;
  if (enabled && !publicUrl) throw new HttpError(400, 'invalid_input', 'Per attivare la soundboard web serve un URL pubblico configurato (tunnel o proxy)');
  return {
    volume: int(o.volume, cur.volume, 0, 100),
    overlap: o.overlap === 'overlap' || o.overlap === 'interrupt' || o.overlap === 'queue' ? o.overlap : cur.overlap,
    maxConcurrent: int(o.maxConcurrent, cur.maxConcurrent, 1, 8),
    maxQueue: int(o.maxQueue, cur.maxQueue, 1, 100),
    globalCooldownSec: int(o.globalCooldownSec, cur.globalCooldownSec, 0, 3600),
    userCooldownSec: int(o.userCooldownSec, cur.userCooldownSec, 0, 86400),
    maxPerMinute: int(o.maxPerMinute, cur.maxPerMinute, 0, 600),
    killed: typeof o.killed === 'boolean' ? o.killed : cur.killed,
    maxDurationSec: int(o.maxDurationSec, cur.maxDurationSec, 1, SOUNDBOARD_LIMITS.maxDurationSec),
    maxFileKb: int(o.maxFileKb, cur.maxFileKb, 50, SOUNDBOARD_LIMITS.maxFileKb),
    remote: { enabled, publicUrl, perTokenPerMinute: int(r.perTokenPerMinute, cur.remote.perTokenPerMinute, 1, 60) },
  };
}

export function cleanRule(b: unknown, base: SoundRule, takenCommands: Set<string>): SoundRule {
  const o = isObj(b) ? b : {};
  const command = typeof o.command === 'string' ? o.command.trim().toLowerCase().replace(/^!/, '') : base.command;
  if (!COMMAND_RE.test(command)) throw new HttpError(400, 'invalid_input', 'Il nome per !sound usa solo lettere minuscole e numeri (massimo 30)');
  if (takenCommands.has(command)) throw new HttpError(409, 'conflict', `Il nome «${command}» è già usato da un altro suono`);
  return {
    soundId: base.soundId,
    enabled: typeof o.enabled === 'boolean' ? o.enabled : base.enabled,
    command,
    volume: int(o.volume, base.volume, 0, 100),
    cost: int(o.cost, base.cost, 0, 1_000_000),
    cooldownSec: int(o.cooldownSec, base.cooldownSec, 0, 86400),
    userCooldownSec: int(o.userCooldownSec, base.userCooldownSec, 0, 86400),
    roles: Array.isArray(o.roles) ? o.roles.map(String).filter((r) => ROLES.includes(r)) : base.roles,
    priority: int(o.priority, base.priority, 0, 100),
    durationMs: base.durationMs,
    remote: typeof o.remote === 'boolean' ? o.remote : base.remote,
  };
}

export function soundboardModule(ctx: AppContext, deps: { automation: AutomationModule; effects: EffectsModule; overlays: OverlaysModule }): SoundboardModule {
  const store = new SoundboardStore(ctx.db);
  const fx = deps.effects;
  const engine = new SoundboardEngine(store, {
    sounds: () => fx.store.sounds(),
    deliver: (cmd) => fx.deliver(cmd),
    ledger: deps.automation.store.ledger,
    blocked: (platform, login) => ctx.chatPolicy?.blocksCommands(platform, login) ?? false,
    publish: (e, origin) => deps.automation.engine.publish(e, origin),
    origin: () => deps.automation.engine.activeOrigin(),
    notify: (topic, play) => ctx.adminHub.broadcast({ type: 'soundboard', topic, ...(play ? { play } : {}) }),
    queues: ctx.queues,
    now: () => Date.now(),
  });
  let unAck: (() => void) | null = null;
  const tokenHits = new Map<string, number[]>();

  const audit = (req: FastifyRequest | null, action: string, target: string | null, details: Record<string, unknown> = {}) =>
    ctx.audit.record({ actorType: req ? 'user' : 'system', actorId: req?.session?.user.id ?? null, action, target, details, ip: req?.ip ?? null });
  const who = (req: FastifyRequest) => req.session!.user.username;

  /** Valida e salva un suono (caricamento o pacchetto): asset deduplicato + suono degli effetti + regola. */
  const addSound = (o: { name: string; pack: string; data: Buffer; volume?: number; command?: string; author?: string | null; license?: string | null; source: string }) => {
    const s = engine.settings();
    const info = probeAudio(o.data, { maxBytes: s.maxFileKb * 1024, maxDurationMs: s.maxDurationSec * 1000 });
    const r = deps.overlays.studio.putAsset({ name: o.name.slice(0, 100), mime: info.mime, cls: 'audio', data: o.data, source: o.source, author: o.author ?? null, license: o.license ?? null, tags: ['soundboard'] });
    const existing = fx.store.sounds().find((x) => x.src === `asset:${r.asset.id}`);
    const sound: SoundDef = existing ?? { id: ulid(), name: o.name.slice(0, 60), pack: o.pack.slice(0, 60) || 'Personali', src: `asset:${r.asset.id}`, volume: int(o.volume, 80, 0, 100), tags: ['soundboard'] };
    if (!existing) fx.store.saveSound(sound);
    const taken = new Set(engine.sounds().filter((x) => x.soundId !== sound.id).map((x) => x.command));
    const base = { ...(store.rule(sound.id) ?? defaultRule(sound)), durationMs: info.durationMs };
    let command = (o.command ?? base.command).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 30) || base.command;
    for (let i = 2; taken.has(command); i++) command = `${base.command.slice(0, 27)}${i}`;
    store.saveRule({ ...base, command });
    return { sound, durationMs: info.durationMs, duplicate: !!existing, format: info.format };
  };
  const httpFrom = (e: unknown): never => {
    if (e instanceof AudioError) throw new HttpError(e.code === 'size' ? 413 : 400, 'invalid_audio', e.message);
    if (e instanceof AssetQuotaError) throw new HttpError(507, 'quota', e.message);
    if (e instanceof ZipError) throw new HttpError(400, 'invalid_zip', e.message);
    throw e;
  };

  // --- Sotto-azioni (M2) -------------------------------------------------------------------
  const userOf = (c: RunCtx) => {
    const login = String(c.args.get('userLogin') ?? '').toLowerCase();
    if (!login) return null;
    const platform = String(c.args.get('platform') ?? 'twitch');
    const roles = Array.isArray(c.args.get('roles')) ? (c.args.get('roles') as string[]).map(String) : [];
    return { key: `${['twitch', 'youtube', 'kick'].includes(platform) ? platform : 'twitch'}:${login}`, name: String(c.args.get('user') || login), roles };
  };
  const report = (c: RunCtx, r: ReturnType<SoundboardEngine['play']>) => {
    c.args.set('soundQueued', r.ok);
    c.args.set('soundError', r.ok ? '' : r.reason);
    if (r.ok) c.args.set('soundName', r.play.soundName);
  };

  return {
    name: 'soundboard',
    dependsOn: ['auth', 'automation', 'effects', 'overlays'],
    store,
    engine,
    init() {
      const { app, guards } = ctx;
      const auto = deps.automation.engine;
      auto.register('soundboard.play', (c, p) => {
        const checks = p.checks !== false;
        report(c, engine.play({ ref: c.sub(p.sound).split(/\s+/)[0] ?? '', user: userOf(c), source: `action:${c.action.id}`, checks, charge: p.charge !== false }));
      });
      auto.register('soundboard.play_pack', (c, p) => {
        const pack = c.sub(p.pack).trim().toLowerCase();
        const list = engine.sounds().filter((s) => s.enabled && s.pack.toLowerCase() === pack);
        const pick = list[Math.floor(Math.random() * list.length)];
        if (!pick) {
          report(c, { ok: false, reason: 'Pacchetto vuoto o inesistente' });
          return;
        }
        report(c, engine.play({ ref: pick.soundId, user: userOf(c), source: `action:${c.action.id}`, checks: p.checks !== false }));
      });
      auto.register('soundboard.kill', (c, p) => {
        const n = engine.setKilled(p.on !== false);
        audit(null, p.on !== false ? 'soundboard.killed' : 'soundboard.resumed', null, { by: 'automation', actionId: c.action.id, stopped: n });
      });
      auto.register('soundboard.mute_user', (c, p) => {
        const raw = c.sub(p.user ?? '%userLogin%').replace(/^@/, '').trim().toLowerCase();
        if (!raw) throw new Error('Utente mancante');
        const platform = String(c.args.get('platform') ?? 'twitch');
        const key = raw.includes(':') ? raw : `${['twitch', 'youtube', 'kick'].includes(platform) ? platform : 'twitch'}:${raw}`;
        engine.mute(key, p.muted !== false, 'automation');
        audit(null, 'soundboard.user_muted', key, { muted: p.muted !== false, by: 'automation', actionId: c.action.id });
      });

      // --- API della dashboard -----------------------------------------------------------
      const SoundId = Type.Object({ id: Type.String({ pattern: '^[0-9A-Za-z_-]{1,60}$' }) });
      app.get('/api/v1/soundboard', { preHandler: guards.auth }, async () => ({ settings: engine.settings(), sounds: engine.sounds(), muted: store.mutedUsers(), ...engine.snapshot() }));
      app.get('/api/v1/soundboard/plays', { preHandler: guards.auth, schema: { querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }) } }, async (req) => store.plays((req.query as { limit?: number }).limit ?? 100));
      app.put('/api/v1/soundboard/settings', { preHandler: guards.mutate, schema: { body: Type.Unknown() } }, async (req) => {
        const prev = engine.settings();
        const s = cleanSoundboardSettings(req.body, prev);
        store.saveSettings(s);
        if (s.killed !== prev.killed) engine.setKilled(s.killed);
        audit(req, 'soundboard.settings_changed', null, { killed: s.killed, overlap: s.overlap, remote: s.remote.enabled, publicUrl: s.remote.publicUrl || null });
        return s;
      });
      app.put('/api/v1/soundboard/sounds/:id', { preHandler: guards.mutate, schema: { params: SoundId, body: Type.Unknown() } }, async (req) => {
        const { id } = req.params as { id: string };
        const snd = engine.sounds().find((s) => s.soundId === id);
        if (!snd) throw new HttpError(404, 'not_found', 'Suono non trovato');
        const taken = new Set(engine.sounds().filter((x) => x.soundId !== id).map((x) => x.command));
        const rule = cleanRule(req.body, snd, taken);
        store.saveRule(rule);
        audit(req, 'soundboard.sound_saved', id, { command: rule.command, cost: rule.cost, enabled: rule.enabled, remote: rule.remote });
        return engine.sounds().find((s) => s.soundId === id);
      });
      app.delete('/api/v1/soundboard/sounds/:id', { preHandler: guards.mutate, schema: { params: SoundId } }, async (req) => {
        const { id } = req.params as { id: string };
        const snd = fx.store.sound(id);
        if (!snd) throw new HttpError(404, 'not_found', 'Suono non trovato');
        if (snd.src.startsWith('synth:')) throw new HttpError(409, 'conflict', 'I suoni sintetizzati predefiniti non si eliminano: disattivali');
        fx.store.deleteSound(id);
        store.deleteRule(id);
        audit(req, 'soundboard.sound_deleted', id, { name: snd.name });
        return { ok: true };
      });
      // Riproduzione dalla dashboard: nessun utente, nessun costo; il kill switch vale comunque.
      app.post('/api/v1/soundboard/sounds/:id/play', { preHandler: guards.mutate, config: { rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { params: SoundId } }, async (req) => {
        const r = engine.play({ ref: (req.params as { id: string }).id, user: null, source: `dashboard:${who(req)}`, checks: false });
        if (!r.ok) throw new HttpError(409, 'not_played', r.reason);
        return r.play;
      });
      app.post('/api/v1/soundboard/control/:op', { preHandler: guards.mutate, schema: { params: Type.Object({ op: Type.Union(['kill', 'resume', 'stop_all'].map((x) => Type.Literal(x))) }) } }, async (req) => {
        const { op } = req.params as { op: string };
        const n = op === 'stop_all' ? engine.stopAll('Fermato dalla dashboard') : engine.setKilled(op === 'kill');
        audit(req, op === 'kill' ? 'soundboard.killed' : op === 'resume' ? 'soundboard.resumed' : 'soundboard.stopped', null, { stopped: n });
        return { ok: true, stopped: n, ...engine.snapshot() };
      });
      app.put(
        '/api/v1/soundboard/users/:user',
        { preHandler: guards.mutate, schema: { params: Type.Object({ user: Type.String({ minLength: 3, maxLength: 120, pattern: '^[a-z0-9_-]+:[A-Za-z0-9_.@-]+$' }) }), body: Type.Object({ muted: Type.Boolean() }, { additionalProperties: false }) } },
        async (req) => {
          const { user } = req.params as { user: string };
          const { muted } = req.body as { muted: boolean };
          const stopped = engine.mute(user.toLowerCase(), muted, who(req));
          audit(req, 'soundboard.user_muted', user.toLowerCase(), { muted, stopped });
          return { ok: true, stopped };
        },
      );

      // Caricamento e pacchetti: contesto con il parser binario e il limite solo qui.
      app.register(async (sub) => {
        const LIMIT = SOUNDBOARD_LIMITS.maxFileKb * 1024;
        const PACK_LIMIT = SOUNDBOARD_LIMITS.maxPackSounds * LIMIT;
        sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: PACK_LIMIT }, (_req, body, done) => done(null, body));
        sub.post(
          '/api/v1/soundboard/upload',
          { onRequest: guards.mutate, bodyLimit: LIMIT, schema: { querystring: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }), pack: Type.Optional(Type.String({ maxLength: 60 })), command: Type.Optional(Type.String({ maxLength: 30 })) }) } },
          async (req, reply) => {
            if (!Buffer.isBuffer(req.body)) throw new HttpError(415, 'content_type', 'Invia il file come application/octet-stream');
            const q = req.query as { name: string; pack?: string; command?: string };
            try {
              const r = addSound({ name: q.name.trim(), pack: q.pack?.trim() || 'Personali', data: req.body, command: q.command, source: 'upload' });
              audit(req, 'soundboard.sound_uploaded', r.sound.id, { name: r.sound.name, format: r.format, size: req.body.length, durationMs: r.durationMs });
              return reply.code(r.duplicate ? 200 : 201).send({ sound: engine.sounds().find((s) => s.soundId === r.sound.id), durationMs: r.durationMs, duplicate: r.duplicate });
            } catch (e) {
              return httpFrom(e);
            }
          },
        );
        sub.post('/api/v1/soundboard/import', { onRequest: guards.mutate, bodyLimit: PACK_LIMIT }, async (req) => {
          if (!Buffer.isBuffer(req.body)) throw new HttpError(415, 'content_type', 'Invia il pacchetto come application/octet-stream');
          try {
            const entries = readZip(req.body, { maxEntries: SOUNDBOARD_LIMITS.maxPackSounds + 5, maxEntryBytes: LIMIT, maxTotalBytes: PACK_LIMIT, maxRatio: 50 });
            const manifestEntry = entries.find((e) => e.path === 'soundpack.json');
            if (!manifestEntry) throw new HttpError(400, 'invalid_pack', 'Manca soundpack.json');
            let m: { name?: unknown; author?: unknown; license?: unknown; sounds?: unknown };
            try {
              m = JSON.parse(manifestEntry.data.toString('utf8')) as typeof m;
            } catch {
              throw new HttpError(400, 'invalid_pack', 'soundpack.json non è JSON valido');
            }
            const pack = typeof m.name === 'string' ? m.name.trim().slice(0, 60) : '';
            if (!pack) throw new HttpError(400, 'invalid_pack', 'Il pacchetto non ha un nome');
            const list = Array.isArray(m.sounds) ? m.sounds.slice(0, SOUNDBOARD_LIMITS.maxPackSounds + 1) : [];
            if (!list.length || list.length > SOUNDBOARD_LIMITS.maxPackSounds) throw new HttpError(400, 'invalid_pack', `Da 1 a ${SOUNDBOARD_LIMITS.maxPackSounds} suoni per pacchetto`);
            const author = typeof m.author === 'string' ? m.author.slice(0, 100) : null;
            const license = typeof m.license === 'string' ? m.license.slice(0, 100) : null;
            // Prima si valida tutto (tipo e durata di ogni file), poi si scrive: o tutto o niente.
            const s = engine.settings();
            const items = list.map((x, i) => {
              const o = isObj(x) ? x : {};
              const file = typeof o.file === 'string' ? o.file : '';
              const entry = entries.find((e: ZipEntry) => e.path === file);
              if (!entry) throw new HttpError(400, 'invalid_pack', `Suono ${i + 1}: file «${file.slice(0, 80)}» non trovato nel pacchetto`);
              try {
                probeAudio(entry.data, { maxBytes: s.maxFileKb * 1024, maxDurationMs: s.maxDurationSec * 1000 });
              } catch (e) {
                if (e instanceof AudioError) throw new HttpError(400, 'invalid_audio', `«${file.slice(0, 80)}»: ${e.message}`);
                throw e;
              }
              const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 60) : file.split('/').pop()!.replace(/\.[a-z0-9]+$/i, '').slice(0, 60);
              return { name, data: entry.data, volume: typeof o.volume === 'number' ? o.volume : undefined, command: typeof o.command === 'string' ? o.command : undefined };
            });
            const added = ctx.db.transaction(() => items.map((it) => addSound({ ...it, pack, author, license, source: 'import' })));
            audit(req, 'soundboard.pack_imported', pack, { sounds: added.length, author, license });
            return { pack, sounds: added.map((a) => ({ id: a.sound.id, name: a.sound.name, durationMs: a.durationMs, duplicate: a.duplicate })) };
          } catch (e) {
            return httpFrom(e);
          }
        });
      });
      app.get('/api/v1/soundboard/packs/:pack/export', { preHandler: guards.auth, schema: { params: Type.Object({ pack: Type.String({ minLength: 1, maxLength: 60 }) }) } }, async (req, reply) => {
        const pack = (req.params as { pack: string }).pack;
        const sounds = engine.sounds().filter((s) => s.pack.toLowerCase() === pack.toLowerCase());
        if (!sounds.length) throw new HttpError(404, 'not_found', 'Pacchetto vuoto o inesistente');
        const files: ZipEntry[] = [];
        const manifest = { name: pack, author: null as string | null, license: null as string | null, sounds: [] as Record<string, unknown>[] };
        sounds.forEach((s, i) => {
          if (s.src.startsWith('synth:')) {
            manifest.sounds.push({ name: s.name, synth: s.src.slice(6), volume: s.volume, command: s.command });
            return;
          }
          const a = deps.overlays.studio.assetData(s.src.slice(6));
          if (!a) return;
          const ext = a.mime === 'audio/mpeg' ? 'mp3' : a.mime === 'audio/ogg' ? 'ogg' : a.mime === 'audio/wav' ? 'wav' : 'm4a';
          const file = `sounds/${String(i + 1).padStart(3, '0')}.${ext}`;
          files.push({ path: file, data: a.data });
          manifest.sounds.push({ file, name: s.name, volume: s.volume, command: s.command });
        });
        files.unshift({ path: 'soundpack.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
        audit(req, 'soundboard.pack_exported', pack, { sounds: manifest.sounds.length });
        const safe = pack.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'pack';
        return reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="${safe}.soundpack.zip"`).send(writeZip(files));
      });

      // Comandi di chat predefiniti (disattivati) e collegamento a una ricompensa Twitch.
      app.post('/api/v1/soundboard/commands/install', { preHandler: guards.mutate }, async (req) => {
        const r = installCommands(deps.automation.store, 'Soundboard', [
          { name: 'sound', alias: '!sound', description: 'Riproduce un suono: !sound <nome>', userCooldownSec: 0, nodes: [node('soundboard.play', { sound: '%input0%', checks: true }), ifFlag('soundQueued', [], [reply('@%user% %soundError%')])] },
          { name: 'soundpack', alias: '!soundpack', description: 'Suono casuale da un pacchetto: !soundpack <pacchetto>', userCooldownSec: 0, nodes: [node('soundboard.play_pack', { pack: '%rawInput%', checks: true }), ifFlag('soundQueued', [], [reply('@%user% %soundError%')])] },
        ]);
        audit(req, 'soundboard.commands_installed', null, r);
        return r;
      });
      app.post(
        '/api/v1/soundboard/rewards',
        { preHandler: guards.mutate, schema: { body: Type.Object({ soundId: Type.String({ minLength: 1, maxLength: 60 }), rewardId: Type.Optional(Type.String({ maxLength: 80 })), rewardTitle: Type.Optional(Type.String({ maxLength: 80 })), manageRedemption: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } },
        async (req, reply_) => {
          const b = req.body as { soundId: string; rewardId?: string; rewardTitle?: string; manageRedemption?: boolean };
          const snd = engine.sounds().find((s) => s.soundId === b.soundId);
          if (!snd) throw new HttpError(404, 'not_found', 'Suono non trovato');
          if (!b.rewardId && !b.rewardTitle) throw new HttpError(400, 'invalid_input', 'Indica la ricompensa (id o titolo)');
          const actionId = ulid();
          // Il costo è già pagato con i punti canale di Twitch: nessun addebito di punti virtuali.
          const nodes = [node('soundboard.play', { sound: snd.soundId, checks: true, charge: false })];
          // Solo per ricompense create da StreamForge: completata se il suono entra in coda, altrimenti rimborsata da Twitch.
          if (b.manageRedemption) nodes.push(ifFlag('soundQueued', [node('twitch.redemption_status', { status: 'FULFILLED' })], [node('twitch.redemption_status', { status: 'CANCELED' })]));
          ctx.db.transaction(() => {
            deps.automation.store.saveAction({ id: actionId, name: `Soundboard · ${snd.name} (ricompensa)`, group: 'Soundboard', queueId: DEFAULT_QUEUE_ID, enabled: true, random: false, concurrent: false, alwaysRun: false, maxAttempts: 1, retryDelayMs: 1000, onError: 'continue', timeoutMs: 30_000, subActions: nodes });
            deps.automation.store.saveTrigger({ id: ulid(), actionId, type: 'event.channel_points', enabled: true, criteria: { platform: 'twitch', ...(b.rewardId ? { rewardId: b.rewardId } : { rewardTitle: b.rewardTitle }) } });
          });
          audit(req, 'soundboard.reward_bound', snd.soundId, { rewardId: b.rewardId ?? null, rewardTitle: b.rewardTitle ?? null, actionId });
          return reply_.code(201).send({ actionId });
        },
      );

      // --- Soundboard web: token (dashboard) ------------------------------------------------
      app.get('/api/v1/soundboard/remote/tokens', { preHandler: guards.auth }, async () => store.tokens());
      app.post(
        '/api/v1/soundboard/remote/tokens',
        { preHandler: guards.mutate, schema: { body: Type.Object({ label: Type.String({ minLength: 1, maxLength: 60 }), days: Type.Integer({ minimum: 1, maximum: SOUNDBOARD_LIMITS.maxTokenDays }), user: Type.Optional(Type.String({ maxLength: 80 })), sounds: Type.Optional(Type.Array(Type.String({ maxLength: 60 }), { maxItems: 500 })), maxPlays: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })) }, { additionalProperties: false }) } },
        async (req) => {
          const s = engine.settings();
          if (!s.remote.enabled || !s.remote.publicUrl) throw new HttpError(409, 'remote_disabled', 'Attiva prima la soundboard web e configura l’URL pubblico');
          if (store.countActiveTokens(Date.now()) >= SOUNDBOARD_LIMITS.maxTokens) throw new HttpError(409, 'limit', `Massimo ${SOUNDBOARD_LIMITS.maxTokens} token attivi`);
          const b = req.body as { label: string; days: number; user?: string; sounds?: string[]; maxPlays?: number };
          const token = randomBytes(32).toString('base64url');
          const user = b.user?.trim().toLowerCase().replace(/^@/, '');
          const dto: SoundboardTokenDto = { id: ulid(), label: b.label.trim(), userKey: user ? (user.includes(':') ? user : `twitch:${user}`) : null, sounds: b.sounds ?? [], expiresAt: Date.now() + b.days * 86400_000, revokedAt: null, maxPlays: b.maxPlays ?? 0, plays: 0, createdAt: Date.now(), lastUsedAt: null };
          store.insertToken(dto, hashToken(token));
          audit(req, 'soundboard.token_created', dto.id, { label: dto.label, days: b.days, user: dto.userKey, sounds: dto.sounds.length });
          // Il token si mostra solo ora. Sta nel frammento (#): il browser non lo invia mai al server nei log.
          return { ...dto, token, url: `${s.remote.publicUrl}/sb/#${token}` };
        },
      );
      app.delete('/api/v1/soundboard/remote/tokens/:id', { preHandler: guards.mutate, schema: { params: SoundId } }, async (req) => {
        const { id } = req.params as { id: string };
        const ok = store.revokeToken(id, Date.now());
        if (ok) audit(req, 'soundboard.token_revoked', id);
        return { ok };
      });

      // --- Soundboard web: rotte pubbliche (solo con token, mai la sessione della dashboard) --
      const remoteOn = () => {
        const s = engine.settings();
        return s.remote.enabled && !!s.remote.publicUrl;
      };
      const notFound = (reply: FastifyReply) => reply.code(404).send({ statusCode: 404, error: 'not_found', message: 'Risorsa non trovata' });
      const tokenOf = (req: FastifyRequest) => {
        const h = String(req.headers.authorization ?? '');
        const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(h);
        if (!m) return null;
        const t = store.tokenByHash(hashToken(m[1]!));
        if (!t || t.revokedAt || t.expiresAt <= Date.now()) return null;
        return t;
      };
      const page = (body: string, type: string) => async (_req: FastifyRequest, reply: FastifyReply) => {
        if (!remoteOn()) return notFound(reply);
        return reply.header('Content-Type', type).header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex').send(body);
      };
      const R = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };
      app.get('/sb/', R, page(REMOTE_HTML, 'text/html; charset=utf-8'));
      app.get('/sb/app.js', R, page(REMOTE_JS, 'text/javascript; charset=utf-8'));
      app.get('/sb/app.css', R, page(REMOTE_CSS, 'text/css; charset=utf-8'));
      app.get('/api/sb/v1/sounds', R, async (req, reply) => {
        if (!remoteOn()) return notFound(reply);
        const t = tokenOf(req);
        if (!t) return reply.code(401).send({ statusCode: 401, error: 'invalid_token', message: 'Link non valido, scaduto o revocato' });
        const list = engine.sounds().filter((s) => s.enabled && s.remote && (!t.sounds.length || t.sounds.includes(s.soundId)));
        return reply.header('Cache-Control', 'no-store').send({ label: t.label, killed: engine.settings().killed, sounds: list.map((s) => ({ id: s.soundId, name: s.name, pack: s.pack, cost: t.userKey ? s.cost : 0 })), playsLeft: t.maxPlays ? Math.max(0, t.maxPlays - t.plays) : null });
      });
      app.post('/api/sb/v1/play', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { body: Type.Object({ sound: Type.String({ minLength: 1, maxLength: 60 }) }, { additionalProperties: false }) } }, async (req, reply) => {
        if (!remoteOn()) return notFound(reply);
        const t = tokenOf(req);
        if (!t) return reply.code(401).send({ statusCode: 401, error: 'invalid_token', message: 'Link non valido, scaduto o revocato' });
        const now = Date.now();
        const hits = (tokenHits.get(t.id) ?? []).filter((x) => now - x < 60_000);
        if (hits.length >= engine.settings().remote.perTokenPerMinute) return reply.code(429).send({ statusCode: 429, error: 'rate_limited', message: 'Troppi suoni: aspetta un momento' });
        hits.push(now);
        tokenHits.set(t.id, hits);
        if (tokenHits.size > 1000) tokenHits.clear();
        if (!store.useToken(t.id, now)) return reply.code(403).send({ statusCode: 403, error: 'exhausted', message: 'Riproduzioni esaurite per questo link' });
        const sound = (req.body as { sound: string }).sound;
        const user = t.userKey ? { key: t.userKey, name: t.userKey.split(':').pop()!, roles: [] } : null;
        const r = engine.play({ ref: sound, user, source: `remote:${t.id}`, checks: true, allowed: t.sounds.length ? t.sounds : null, remote: true });
        if (!r.ok) {
          // Un suono rifiutato (cooldown, kill switch, non consentito…) non consuma le riproduzioni del link.
          store.releaseToken(t.id);
          return reply.code(409).send({ statusCode: 409, error: 'not_played', message: r.reason });
        }
        return { ok: true, sound: r.play.soundName };
      });
    },
    start() {
      unAck = fx.onForeignAck((id) => engine.ack(id));
      const n = engine.recover();
      if (n) ctx.log.info({ closed: n }, 'Soundboard: riproduzioni interrotte dal riavvio chiuse');
      store.prunePlays(Date.now() - 30 * 86400_000);
    },
    stop() {
      unAck?.();
      unAck = null;
      engine.dispose();
    },
  };
}
