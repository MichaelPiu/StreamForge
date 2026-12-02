import { createHash } from 'node:crypto';
import type { OverlayDoc, OverlayMode } from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import { ulid } from '../../core/ids.ts';

/**
 * Overlay Studio: documenti degli overlay, risorse (immagini, video, audio, font, SVG) e pacchetti
 * importati. Le risorse sono salvate nel database SQLite (BLOB, deduplicate per SHA-256): così
 * fanno parte dei backup cifrati .sfbak e del ripristino, senza cartelle da copiare a mano.
 * Limite totale: 300 MB (vedi DECISIONS D-12).
 */

export const STUDIO_MIGRATIONS: Migration[] = [
  {
    id: 'overlays/0002_studio',
    sql: `
      -- Tipo e documento dell'overlay. La colonna overlays.kind resta 'events' (trasporto);
      -- il comportamento è deciso da mode: events (card 0.1.0), studio, effects.
      CREATE TABLE overlay_docs (
        overlay_id  TEXT PRIMARY KEY REFERENCES overlays(id) ON DELETE CASCADE,
        mode        TEXT NOT NULL CHECK (mode IN ('events','studio','effects')),
        template_id TEXT,
        package_id  TEXT,
        doc         TEXT CHECK (doc IS NULL OR json_valid(doc)),
        revision    INTEGER NOT NULL DEFAULT 1,
        updated_at  TEXT NOT NULL
      );

      CREATE TABLE assets (
        id         TEXT PRIMARY KEY,
        sha256     TEXT NOT NULL UNIQUE,
        name       TEXT NOT NULL,
        mime       TEXT NOT NULL,
        cls        TEXT NOT NULL,
        size       INTEGER NOT NULL,
        data       BLOB NOT NULL,
        source     TEXT NOT NULL DEFAULT 'upload',
        author     TEXT,
        license    TEXT,
        tags       TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
        created_at TEXT NOT NULL
      );

      -- Pacchetti importati (.sf-overlay, ZIP HTML/CSS/JS, widget StreamElements): restano in
      -- "review" finché l'utente non li approva; il codice non viene mai eseguito prima.
      CREATE TABLE overlay_packages (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        version       TEXT NOT NULL,
        author        TEXT NOT NULL,
        license       TEXT NOT NULL,
        source        TEXT,
        description   TEXT NOT NULL DEFAULT '',
        format        TEXT NOT NULL,
        manifest      TEXT NOT NULL CHECK (json_valid(manifest)),
        findings      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(findings)),
        hosts         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hosts)),
        granted_hosts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(granted_hosts)),
        status        TEXT NOT NULL CHECK (status IN ('review','approved','rejected')),
        created_at    TEXT NOT NULL,
        reviewed_at   TEXT
      );
      CREATE TABLE overlay_package_files (
        package_id TEXT NOT NULL REFERENCES overlay_packages(id) ON DELETE CASCADE,
        path       TEXT NOT NULL,
        asset_id   TEXT NOT NULL REFERENCES assets(id),
        PRIMARY KEY (package_id, path)
      );

      CREATE TABLE library_favorites (ref TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      CREATE TABLE library_recent (ref TEXT PRIMARY KEY, used_at INTEGER NOT NULL);
      CREATE TABLE library_collections (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE library_collection_items (
        collection_id TEXT NOT NULL REFERENCES library_collections(id) ON DELETE CASCADE,
        ref           TEXT NOT NULL,
        added_at      INTEGER NOT NULL,
        PRIMARY KEY (collection_id, ref)
      );
    `,
  },
];

export const MAX_ASSETS_BYTES = 300 * 1024 * 1024;

export interface AssetRow {
  id: string;
  sha256: string;
  name: string;
  mime: string;
  cls: string;
  size: number;
  source: string;
  author: string | null;
  license: string | null;
  tags: string[];
  createdAt: string;
}

export interface PackageRow {
  id: string;
  name: string;
  version: string;
  author: string;
  license: string;
  source: string | null;
  description: string;
  format: string;
  manifest: Record<string, unknown>;
  findings: unknown[];
  hosts: string[];
  grantedHosts: string[];
  status: 'review' | 'approved' | 'rejected';
  createdAt: string;
  reviewedAt: string | null;
  files?: { path: string; assetId: string; mime: string; size: number }[];
}

export class AssetQuotaError extends Error {}

export class StudioStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  // --- Documenti -----------------------------------------------------------
  docInfo(overlayId: string): { mode: OverlayMode; templateId: string | null; packageId: string | null; doc: OverlayDoc | null; revision: number; updatedAt: string } | null {
    const r = this.db.get<{ mode: OverlayMode; template_id: string | null; package_id: string | null; doc: string | null; revision: number; updated_at: string }>('SELECT * FROM overlay_docs WHERE overlay_id = ?', [overlayId]);
    return r ? { mode: r.mode, templateId: r.template_id, packageId: r.package_id, doc: r.doc ? (JSON.parse(r.doc) as OverlayDoc) : null, revision: r.revision, updatedAt: r.updated_at } : null;
  }
  setDoc(overlayId: string, v: { mode: OverlayMode; templateId?: string | null; packageId?: string | null; doc: OverlayDoc | null }): number {
    const prev = this.docInfo(overlayId);
    const rev = (prev?.revision ?? 0) + 1;
    this.db.run(
      `INSERT INTO overlay_docs (overlay_id, mode, template_id, package_id, doc, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(overlay_id) DO UPDATE SET mode = excluded.mode, template_id = excluded.template_id, package_id = excluded.package_id, doc = excluded.doc, revision = excluded.revision, updated_at = excluded.updated_at`,
      [overlayId, v.mode, v.templateId ?? prev?.templateId ?? null, v.packageId ?? prev?.packageId ?? null, v.doc ? JSON.stringify(v.doc) : null, rev, new Date().toISOString()],
    );
    return rev;
  }
  /** Revisione del documento (0 se assente): lettura leggera, senza decodificare il JSON. */
  revisionOf(overlayId: string): number {
    return this.db.get<{ revision: number }>('SELECT revision FROM overlay_docs WHERE overlay_id = ?', [overlayId])?.revision ?? 0;
  }
  modeOf(overlayId: string): OverlayMode {
    return this.db.get<{ mode: OverlayMode }>('SELECT mode FROM overlay_docs WHERE overlay_id = ?', [overlayId])?.mode ?? 'events';
  }
  overlaysWithMode(mode: OverlayMode): string[] {
    if (mode === 'events') return this.db.all<{ id: string }>('SELECT o.id FROM overlays o LEFT JOIN overlay_docs d ON d.overlay_id = o.id WHERE d.mode IS NULL OR d.mode = ?', ['events']).map((r) => r.id);
    return this.db.all<{ overlay_id: string }>('SELECT overlay_id FROM overlay_docs WHERE mode = ?', [mode]).map((r) => r.overlay_id);
  }

  // --- Risorse -----------------------------------------------------------------
  totalAssetBytes(): number {
    return this.db.get<{ n: number | null }>('SELECT SUM(size) AS n FROM assets')?.n ?? 0;
  }
  /** Salva una risorsa (deduplicata: lo stesso contenuto restituisce la risorsa esistente). */
  putAsset(a: { name: string; mime: string; cls: string; data: Buffer; source?: string; author?: string | null; license?: string | null; tags?: string[] }): { asset: AssetRow; duplicate: boolean } {
    const sha = createHash('sha256').update(a.data).digest('hex');
    const existing = this.db.get<{ id: string }>('SELECT id FROM assets WHERE sha256 = ?', [sha]);
    if (existing) return { asset: this.asset(existing.id)!, duplicate: true };
    if (this.totalAssetBytes() + a.data.length > MAX_ASSETS_BYTES) throw new AssetQuotaError(`Spazio per le risorse esaurito (massimo ${MAX_ASSETS_BYTES / 1048576} MB): elimina risorse non usate`);
    const id = ulid();
    this.db.run('INSERT INTO assets (id, sha256, name, mime, cls, size, data, source, author, license, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
      id,
      sha,
      a.name.slice(0, 200),
      a.mime,
      a.cls,
      a.data.length,
      a.data,
      a.source ?? 'upload',
      a.author ?? null,
      a.license ?? null,
      JSON.stringify(a.tags ?? []),
      new Date().toISOString(),
    ]);
    return { asset: this.asset(id)!, duplicate: false };
  }
  private assetRow(r: { id: string; sha256: string; name: string; mime: string; cls: string; size: number; source: string; author: string | null; license: string | null; tags: string; created_at: string }): AssetRow {
    return { id: r.id, sha256: r.sha256, name: r.name, mime: r.mime, cls: r.cls, size: r.size, source: r.source, author: r.author, license: r.license, tags: JSON.parse(r.tags) as string[], createdAt: r.created_at };
  }
  asset(id: string): AssetRow | null {
    const r = this.db.get<{ id: string; sha256: string; name: string; mime: string; cls: string; size: number; source: string; author: string | null; license: string | null; tags: string; created_at: string }>('SELECT id, sha256, name, mime, cls, size, source, author, license, tags, created_at FROM assets WHERE id = ?', [id]);
    return r ? this.assetRow(r) : null;
  }
  assetData(id: string): { mime: string; data: Buffer; sha256: string } | null {
    const r = this.db.get<{ mime: string; data: Uint8Array; sha256: string }>('SELECT mime, data, sha256 FROM assets WHERE id = ?', [id]);
    return r ? { mime: r.mime, data: Buffer.from(r.data), sha256: r.sha256 } : null;
  }
  assets(opts: { cls?: string; source?: string } = {}): AssetRow[] {
    const where: string[] = [];
    const p: string[] = [];
    if (opts.cls) {
      where.push('cls = ?');
      p.push(opts.cls);
    }
    if (opts.source) {
      where.push('source = ?');
      p.push(opts.source);
    }
    return this.db
      .all<{ id: string; sha256: string; name: string; mime: string; cls: string; size: number; source: string; author: string | null; license: string | null; tags: string; created_at: string }>(
        `SELECT id, sha256, name, mime, cls, size, source, author, license, tags, created_at FROM assets ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 2000`,
        p,
      )
      .map((r) => this.assetRow(r));
  }
  /** Elimina una risorsa se nessun pacchetto la usa. I documenti che la citano mostrano un segnaposto. */
  deleteAsset(id: string): 'deleted' | 'in_use' | 'not_found' {
    if (this.db.get('SELECT 1 FROM overlay_package_files WHERE asset_id = ? LIMIT 1', [id])) return 'in_use';
    return this.db.run('DELETE FROM assets WHERE id = ?', [id]).changes ? 'deleted' : 'not_found';
  }
  updateAssetMeta(id: string, m: { name?: string; tags?: string[]; license?: string | null; author?: string | null }): boolean {
    const a = this.asset(id);
    if (!a) return false;
    this.db.run('UPDATE assets SET name = ?, tags = ?, license = ?, author = ? WHERE id = ?', [m.name ?? a.name, JSON.stringify(m.tags ?? a.tags), m.license === undefined ? a.license : m.license, m.author === undefined ? a.author : m.author, id]);
    return true;
  }

  // --- Pacchetti ---------------------------------------------------------------
  createPackage(p: Omit<PackageRow, 'id' | 'createdAt' | 'reviewedAt' | 'files' | 'grantedHosts' | 'status'> & { files: { path: string; assetId: string }[] }): string {
    const id = ulid();
    this.db.transaction(() => {
      this.db.run('INSERT INTO overlay_packages (id, name, version, author, license, source, description, format, manifest, findings, hosts, granted_hosts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        p.name.slice(0, 100),
        p.version.slice(0, 40),
        p.author.slice(0, 100),
        p.license.slice(0, 100),
        p.source?.slice(0, 500) ?? null,
        p.description.slice(0, 2000),
        p.format,
        JSON.stringify(p.manifest),
        JSON.stringify(p.findings.slice(0, 500)),
        JSON.stringify(p.hosts),
        '[]',
        'review',
        new Date().toISOString(),
      ]);
      for (const f of p.files) this.db.run('INSERT INTO overlay_package_files (package_id, path, asset_id) VALUES (?, ?, ?)', [id, f.path, f.assetId]);
    });
    return id;
  }
  private pkgRow(r: Record<string, unknown>): PackageRow {
    return {
      id: r.id as string,
      name: r.name as string,
      version: r.version as string,
      author: r.author as string,
      license: r.license as string,
      source: (r.source as string | null) ?? null,
      description: r.description as string,
      format: r.format as string,
      manifest: JSON.parse(r.manifest as string) as Record<string, unknown>,
      findings: JSON.parse(r.findings as string) as unknown[],
      hosts: JSON.parse(r.hosts as string) as string[],
      grantedHosts: JSON.parse(r.granted_hosts as string) as string[],
      status: r.status as PackageRow['status'],
      createdAt: r.created_at as string,
      reviewedAt: (r.reviewed_at as string | null) ?? null,
    };
  }
  packages(): PackageRow[] {
    return this.db.all<Record<string, unknown>>('SELECT * FROM overlay_packages ORDER BY created_at DESC').map((r) => this.pkgRow(r));
  }
  pkg(id: string, withFiles = false): PackageRow | null {
    const r = this.db.get<Record<string, unknown>>('SELECT * FROM overlay_packages WHERE id = ?', [id]);
    if (!r) return null;
    const p = this.pkgRow(r);
    if (withFiles) p.files = this.db.all<{ path: string; asset_id: string; mime: string; size: number }>('SELECT f.path, f.asset_id, a.mime, a.size FROM overlay_package_files f JOIN assets a ON a.id = f.asset_id WHERE f.package_id = ? ORDER BY f.path', [id]).map((f) => ({ path: f.path, assetId: f.asset_id, mime: f.mime, size: f.size }));
    return p;
  }
  packageFile(packageId: string, path: string): { mime: string; data: Buffer; sha256: string } | null {
    const r = this.db.get<{ asset_id: string }>('SELECT asset_id FROM overlay_package_files WHERE package_id = ? AND path = ?', [packageId, path]);
    return r ? this.assetData(r.asset_id) : null;
  }
  reviewPackage(id: string, status: 'approved' | 'rejected', grantedHosts: string[]): boolean {
    return this.db.run('UPDATE overlay_packages SET status = ?, granted_hosts = ?, reviewed_at = ? WHERE id = ?', [status, JSON.stringify(grantedHosts), new Date().toISOString(), id]).changes > 0;
  }
  deletePackage(id: string): boolean {
    return this.db.transaction(() => {
      const files = this.db.all<{ asset_id: string }>('SELECT asset_id FROM overlay_package_files WHERE package_id = ?', [id]);
      const ok = this.db.run('DELETE FROM overlay_packages WHERE id = ?', [id]).changes > 0;
      // Risorse non più usate da altri pacchetti né caricate a mano: eliminate.
      for (const f of files) {
        if (!this.db.get('SELECT 1 FROM overlay_package_files WHERE asset_id = ? LIMIT 1', [f.asset_id])) this.db.run("DELETE FROM assets WHERE id = ? AND source = 'package'", [f.asset_id]);
      }
      return ok;
    });
  }

  // --- Libreria ------------------------------------------------------------------
  favorites(): string[] {
    return this.db.all<{ ref: string }>('SELECT ref FROM library_favorites ORDER BY created_at DESC').map((r) => r.ref);
  }
  setFavorite(ref: string, on: boolean): void {
    if (on) this.db.run('INSERT INTO library_favorites (ref, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING', [ref, Date.now()]);
    else this.db.run('DELETE FROM library_favorites WHERE ref = ?', [ref]);
  }
  recent(limit = 20): string[] {
    return this.db.all<{ ref: string }>('SELECT ref FROM library_recent ORDER BY used_at DESC LIMIT ?', [limit]).map((r) => r.ref);
  }
  touchRecent(ref: string): void {
    this.db.run('INSERT INTO library_recent (ref, used_at) VALUES (?, ?) ON CONFLICT(ref) DO UPDATE SET used_at = excluded.used_at', [ref, Date.now()]);
    this.db.run('DELETE FROM library_recent WHERE ref NOT IN (SELECT ref FROM library_recent ORDER BY used_at DESC LIMIT 50)');
  }
  collections(): { id: string; name: string; items: string[] }[] {
    return this.db.all<{ id: string; name: string }>('SELECT id, name FROM library_collections ORDER BY name').map((c) => ({ ...c, items: this.db.all<{ ref: string }>('SELECT ref FROM library_collection_items WHERE collection_id = ? ORDER BY added_at', [c.id]).map((r) => r.ref) }));
  }
  saveCollection(id: string | null, name: string, items: string[]): string {
    const cid = id ?? ulid();
    this.db.transaction(() => {
      this.db.run('INSERT INTO library_collections (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name', [cid, name, new Date().toISOString()]);
      this.db.run('DELETE FROM library_collection_items WHERE collection_id = ?', [cid]);
      items.forEach((ref, i) => this.db.run('INSERT OR IGNORE INTO library_collection_items (collection_id, ref, added_at) VALUES (?, ?, ?)', [cid, ref, i]));
    });
    return cid;
  }
  deleteCollection(id: string): boolean {
    return this.db.run('DELETE FROM library_collections WHERE id = ?', [id]).changes > 0;
  }
}
