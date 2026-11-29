import {
  BUILTIN_VISUALS,
  DEFAULT_EFFECTS_SETTINGS,
  SYNTH_PRESETS,
  newEffect,
  type EffectDef,
  type EffectJob,
  type EffectsSettings,
  type SoundDef,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';

export const EFFECTS_MIGRATIONS: Migration[] = [
  {
    id: 'effects/0001_engine',
    sql: `
      CREATE TABLE effects (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE effect_sounds (
        id  TEXT PRIMARY KEY,
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      CREATE TABLE effect_settings (
        id  INTEGER PRIMARY KEY CHECK (id = 1),
        def TEXT NOT NULL CHECK (json_valid(def))
      );
      -- Chiavi API dei provider, cifrate con la master key (come i token degli overlay).
      CREATE TABLE effect_provider_keys (
        id        TEXT PRIMARY KEY,
        value_enc TEXT NOT NULL,
        hint      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Collegamenti tra effetti e comandi/ricompense (l'azione generata è nel motore di automazione).
      CREATE TABLE effect_bindings (
        id         TEXT PRIMARY KEY,
        kind       TEXT NOT NULL CHECK (kind IN ('command','reward','request')),
        ref        TEXT NOT NULL,
        action_id  TEXT NOT NULL,
        config     TEXT NOT NULL CHECK (json_valid(config)),
        created_at TEXT NOT NULL
      );
      CREATE TABLE effect_jobs (
        id          TEXT PRIMARY KEY,
        effect_id   TEXT,
        effect_name TEXT NOT NULL,
        job         TEXT NOT NULL CHECK (json_valid(job)),
        status      TEXT NOT NULL,
        reason      TEXT,
        user        TEXT,
        queued_at   INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX effect_jobs_queued ON effect_jobs(queued_at);
      -- GIF preferite e cronologia: per GIPHY si salvano solo id e titolo (niente URL in cache).
      CREATE TABLE gif_favorites (
        provider   TEXT NOT NULL,
        gif_id     TEXT NOT NULL,
        title      TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (provider, gif_id)
      );
      CREATE TABLE gif_history (
        query   TEXT PRIMARY KEY,
        used_at INTEGER NOT NULL,
        uses    INTEGER NOT NULL DEFAULT 1
      );
    `,
  },
];

const SEED: { name: string; visual: string; sound: string | null; tags: string[]; caption?: string; full?: boolean }[] = [
  { name: 'Bonk', visual: 'bonk', sound: 'bonk', tags: ['meme', 'bonk'], caption: '{{user}} ha bonkato {{target}}' },
  { name: 'Esplosione', visual: 'explosion', sound: 'explosion', tags: ['caos'] },
  { name: 'Coriandoli', visual: 'confetti', sound: 'tada', tags: ['festa'] },
  { name: 'Cuori', visual: 'hearts', sound: 'sparkle', tags: ['amore'] },
  { name: 'Stelle', visual: 'stars', sound: 'sparkle', tags: ['festa'] },
  { name: 'Fulmine', visual: 'lightning', sound: 'thud', tags: ['caos'] },
  { name: 'Arcobaleno', visual: 'rainbow', sound: 'ding', tags: ['festa'] },
  { name: 'Neve', visual: 'snow', sound: null, tags: ['atmosfera'] },
  { name: 'Fuoco', visual: 'fire', sound: 'whoosh', tags: ['caos'] },
  { name: 'Pioggia di emoji', visual: 'emoji-rain', sound: 'pop', tags: ['meme'] },
  { name: 'Onda d’urto', visual: 'shockwave', sound: 'boing', tags: ['caos'] },
  { name: 'Festa a tutto schermo', visual: 'party', sound: 'airhorn', tags: ['festa', 'fullscreen'], full: true },
];

export class EffectsStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /** Effetti e suoni predefiniti (originali: visual CSS/canvas e suoni sintetizzati). Solo al primo avvio. */
  seedDefaults(): void {
    if (this.db.get('SELECT 1 FROM effect_settings WHERE id = 1')) return;
    this.db.transaction(() => {
      this.db.run('INSERT INTO effect_settings (id, def) VALUES (1, ?)', [JSON.stringify(DEFAULT_EFFECTS_SETTINGS)]);
      for (const p of SYNTH_PRESETS) {
        const s: SoundDef = { id: `synth-${p}`, name: p.replace(/^\w/, (c) => c.toUpperCase()), pack: 'StreamForge Synth', src: `synth:${p}`, volume: 80, tags: [] };
        this.db.run('INSERT INTO effect_sounds (id, def) VALUES (?, ?)', [s.id, JSON.stringify(s)]);
      }
      for (const e of SEED) {
        if (!(BUILTIN_VISUALS as readonly string[]).includes(e.visual)) continue;
        const def = newEffect({
          id: ulid(),
          name: e.name,
          tags: e.tags,
          media: [{ provider: 'builtin', name: e.visual }],
          sounds: e.sound ? [{ src: `synth:${e.sound}`, volume: 80, delayMs: 0, fadeInMs: 0, fadeOutMs: 0 }] : [],
          caption: e.caption ?? '',
          size: e.full ? 100 : 60,
          durationMs: 3500,
          position: { mode: e.full ? 'fullscreen' : 'fixed', x: 50, y: 50, area: { x: 15, y: 15, w: 70, h: 70 } },
          exclusive: !!e.full,
          priority: e.full ? 80 : 50,
        });
        this.db.run('INSERT INTO effects (id, def) VALUES (?, ?)', [def.id, JSON.stringify(def)]);
      }
    });
  }

  settings(): EffectsSettings {
    const r = this.db.get<{ def: string }>('SELECT def FROM effect_settings WHERE id = 1');
    const saved = r ? (JSON.parse(r.def) as Partial<EffectsSettings>) : {};
    return {
      ...DEFAULT_EFFECTS_SETTINGS,
      ...saved,
      chaos: { ...DEFAULT_EFFECTS_SETTINGS.chaos, ...(saved.chaos ?? {}) },
      mixer: { ...DEFAULT_EFFECTS_SETTINGS.mixer, ...(saved.mixer ?? {}) },
      requests: { ...DEFAULT_EFFECTS_SETTINGS.requests, ...(saved.requests ?? {}) },
      providers: { giphy: { enabled: !!saved.providers?.giphy?.enabled, hasKey: this.hasKey('giphy') }, tenor: { enabled: !!saved.providers?.tenor?.enabled, hasKey: this.hasKey('tenor') } },
    };
  }
  saveSettings(s: EffectsSettings): void {
    this.db.run('INSERT INTO effect_settings (id, def) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [JSON.stringify(s)]);
  }

  hasKey(id: string): boolean {
    return !!this.db.get("SELECT 1 FROM effect_provider_keys WHERE id = ? AND value_enc <> ''", [id]);
  }
  keyRow(id: string): { value_enc: string; hint: string } | undefined {
    return this.db.get<{ value_enc: string; hint: string }>('SELECT value_enc, hint FROM effect_provider_keys WHERE id = ?', [id]);
  }
  setKeyRow(id: string, enc: string, hint: string): void {
    this.db.run('INSERT INTO effect_provider_keys (id, value_enc, hint, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET value_enc = excluded.value_enc, hint = excluded.hint, updated_at = excluded.updated_at', [id, enc, hint, new Date().toISOString()]);
  }
  deleteKey(id: string): void {
    this.db.run('DELETE FROM effect_provider_keys WHERE id = ?', [id]);
  }

  effects(): EffectDef[] {
    return this.db.all<{ def: string }>('SELECT def FROM effects').map((r) => JSON.parse(r.def) as EffectDef).sort((a, b) => a.name.localeCompare(b.name));
  }
  effect(id: string): EffectDef | null {
    const r = this.db.get<{ def: string }>('SELECT def FROM effects WHERE id = ?', [id]);
    return r ? (JSON.parse(r.def) as EffectDef) : null;
  }
  effectByName(name: string): EffectDef | null {
    return this.effects().find((e) => e.name.toLowerCase() === name.toLowerCase()) ?? null;
  }
  saveEffect(e: EffectDef): void {
    this.db.run('INSERT INTO effects (id, def) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [e.id, JSON.stringify(e)]);
  }
  deleteEffect(id: string): boolean {
    return this.db.run('DELETE FROM effects WHERE id = ?', [id]).changes > 0;
  }

  sounds(): SoundDef[] {
    return this.db.all<{ def: string }>('SELECT def FROM effect_sounds').map((r) => JSON.parse(r.def) as SoundDef).sort((a, b) => a.pack.localeCompare(b.pack) || a.name.localeCompare(b.name));
  }
  sound(id: string): SoundDef | null {
    const r = this.db.get<{ def: string }>('SELECT def FROM effect_sounds WHERE id = ?', [id]);
    return r ? (JSON.parse(r.def) as SoundDef) : null;
  }
  saveSound(s: SoundDef): void {
    this.db.run('INSERT INTO effect_sounds (id, def) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET def = excluded.def', [s.id, JSON.stringify(s)]);
  }
  deleteSound(id: string): boolean {
    return this.db.run('DELETE FROM effect_sounds WHERE id = ?', [id]).changes > 0;
  }

  saveJob(j: EffectJob): void {
    this.db.run(
      `INSERT INTO effect_jobs (id, effect_id, effect_name, job, status, reason, user, queued_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, reason = excluded.reason, job = excluded.job, finished_at = excluded.finished_at`,
      [j.id, j.effectId, j.effectName, JSON.stringify(j), j.status, j.reason, j.user, j.queuedAt, j.finishedAt],
    );
  }
  jobs(limit = 100): EffectJob[] {
    return this.db.all<{ job: string }>('SELECT job FROM effect_jobs ORDER BY queued_at DESC LIMIT ?', [Math.min(Math.max(limit, 1), 500)]).map((r) => JSON.parse(r.job) as EffectJob);
  }
  /** Dopo un riavvio i job rimasti in coda o in riproduzione non hanno più senso: chiusi. */
  closeStale(): number {
    return this.db.run("UPDATE effect_jobs SET status = 'dropped', reason = 'Riavvio del server', finished_at = ? WHERE status IN ('queued','playing','pending_approval')", [Date.now()]).changes;
  }
  pruneJobs(olderThanMs: number): void {
    this.db.run('DELETE FROM effect_jobs WHERE queued_at < ?', [Date.now() - olderThanMs]);
  }
  countRecent(field: 'user', value: string, sinceMs: number): number {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM effect_jobs WHERE ${field} = ? AND queued_at >= ? AND status IN ('done','playing','queued')`, [value, Date.now() - sinceMs])?.n ?? 0;
  }

  bindings(): { id: string; kind: string; ref: string; actionId: string; config: Record<string, unknown>; createdAt: string }[] {
    return this.db.all<{ id: string; kind: string; ref: string; action_id: string; config: string; created_at: string }>('SELECT * FROM effect_bindings ORDER BY created_at').map((r) => ({ id: r.id, kind: r.kind, ref: r.ref, actionId: r.action_id, config: JSON.parse(r.config) as Record<string, unknown>, createdAt: r.created_at }));
  }
  saveBinding(b: { id: string; kind: string; ref: string; actionId: string; config: Record<string, unknown> }): void {
    this.db.run('INSERT INTO effect_bindings (id, kind, ref, action_id, config, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ref = excluded.ref, action_id = excluded.action_id, config = excluded.config', [b.id, b.kind, b.ref, b.actionId, JSON.stringify(b.config), new Date().toISOString()]);
  }
  deleteBinding(id: string): { actionId: string; kind: string; ref: string } | null {
    const r = this.db.get<{ action_id: string; kind: string; ref: string }>('SELECT action_id, kind, ref FROM effect_bindings WHERE id = ?', [id]);
    if (!r) return null;
    this.db.run('DELETE FROM effect_bindings WHERE id = ?', [id]);
    return { actionId: r.action_id, kind: r.kind, ref: r.ref };
  }

  favorites(): { provider: string; id: string; title: string }[] {
    return this.db.all<{ provider: string; gif_id: string; title: string }>('SELECT provider, gif_id, title FROM gif_favorites ORDER BY created_at DESC LIMIT 500').map((r) => ({ provider: r.provider, id: r.gif_id, title: r.title }));
  }
  setFavorite(provider: string, id: string, title: string, on: boolean): void {
    if (on) this.db.run('INSERT INTO gif_favorites (provider, gif_id, title, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', [provider, id, title.slice(0, 140), Date.now()]);
    else this.db.run('DELETE FROM gif_favorites WHERE provider = ? AND gif_id = ?', [provider, id]);
  }
  history(): { query: string; uses: number }[] {
    return this.db.all<{ query: string; uses: number }>('SELECT query, uses FROM gif_history ORDER BY used_at DESC LIMIT 30');
  }
  addHistory(q: string): void {
    this.db.run('INSERT INTO gif_history (query, used_at, uses) VALUES (?, ?, 1) ON CONFLICT(query) DO UPDATE SET used_at = excluded.used_at, uses = uses + 1', [q.slice(0, 100), Date.now()]);
  }
}
