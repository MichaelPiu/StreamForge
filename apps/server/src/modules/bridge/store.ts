import { createHash, timingSafeEqual } from 'node:crypto';
import {
  BRIDGE_DEFAULT_PERMISSIONS,
  BRIDGE_PERMISSIONS,
  validateBridgeAppEntry,
  type BridgeAppEntry,
  type BridgeDeviceDto,
  type BridgePairingDto,
  type BridgePermission,
} from '@streamforge/shared';
import type { Database } from '../../core/db/database.ts';
import { HttpError } from '../../api/http.ts';
import { randomToken, ulid } from '../../core/ids.ts';

const PERM_SET = new Set<string>(BRIDGE_PERMISSIONS);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const PAIRING_CODE_RE = /^sfp_([0-9A-Z]{26})_([A-Za-z0-9_-]{40,64})$/;
const DEVICE_TOKEN_RE = /^sfb_([0-9A-Z]{26})_([A-Za-z0-9_-]{40,64})$/;

const MAX_ALLOWLIST_ITEMS = 50;

export interface DeviceRecord {
  id: string;
  name: string;
  tokenHash: string;
  tokenHint: string;
  platform: 'darwin' | 'win32' | 'linux' | null;
  hostname: string | null;
  version: string | null;
  permissions: BridgePermission[];
  allowlist: BridgeAppEntry[];
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string | null;
}

type RawDeviceRow = {
  id: string;
  name: string;
  token_hash: string;
  token_hint: string;
  platform: string | null;
  hostname: string | null;
  version: string | null;
  permissions: string;
  allowlist: string;
  revoked_at: string | null;
  created_at: string;
  last_seen_at: string | null;
};

type RawPairingRow = {
  id: string;
  name: string;
  code_hash: string;
  permissions: string;
  allowlist: string;
  expires_at: string;
  used_at: string | null;
  device_id: string | null;
  created_by: string | null;
  created_at: string;
};

function safeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export function cleanPermissions(raw: unknown, fallback: readonly BridgePermission[] = BRIDGE_DEFAULT_PERMISSIONS): BridgePermission[] {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw)) throw new HttpError(400, 'invalid_input', 'Elenco permessi non valido');
  const out: BridgePermission[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !PERM_SET.has(item)) throw new HttpError(400, 'invalid_input', `Permesso sconosciuto: ${String(item)}`);
    if (!out.includes(item as BridgePermission)) out.push(item as BridgePermission);
  }
  return out;
}

export function cleanAllowlist(raw: unknown): BridgeAppEntry[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'invalid_input', 'Allowlist non valida');
  if (raw.length > MAX_ALLOWLIST_ITEMS) throw new HttpError(400, 'invalid_input', `Massimo ${MAX_ALLOWLIST_ITEMS} applicazioni nella allowlist`);
  const out: BridgeAppEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const res = validateBridgeAppEntry(item);
    if (!res.ok) throw new HttpError(400, 'invalid_input', res.error);
    if (seen.has(res.entry.id)) throw new HttpError(400, 'invalid_input', `Id app duplicato nella allowlist: "${res.entry.id}"`);
    seen.add(res.entry.id);
    out.push(res.entry);
  }
  return out;
}

function parseDevice(r: RawDeviceRow): DeviceRecord {
  const platform = r.platform === 'darwin' || r.platform === 'win32' || r.platform === 'linux' ? r.platform : null;
  return {
    id: r.id,
    name: r.name,
    tokenHash: r.token_hash,
    tokenHint: r.token_hint,
    platform,
    hostname: r.hostname,
    version: r.version,
    permissions: JSON.parse(r.permissions) as BridgePermission[],
    allowlist: JSON.parse(r.allowlist) as BridgeAppEntry[],
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
  };
}

function parsePairing(r: RawPairingRow): BridgePairingDto {
  return {
    id: r.id,
    name: r.name,
    permissions: JSON.parse(r.permissions) as BridgePermission[],
    allowlist: JSON.parse(r.allowlist) as BridgeAppEntry[],
    expiresAt: r.expires_at,
    usedAt: r.used_at,
    deviceId: r.device_id,
    createdAt: r.created_at,
  };
}

export function toDeviceDto(d: DeviceRecord, live?: { connected: boolean; localAllowlistOnly: boolean }): BridgeDeviceDto {
  return {
    id: d.id,
    name: d.name,
    tokenHint: d.tokenHint,
    platform: d.platform,
    hostname: d.hostname,
    version: d.version,
    permissions: d.permissions,
    allowlist: d.allowlist,
    connected: live?.connected ?? false,
    localAllowlistOnly: live?.localAllowlistOnly ?? false,
    revokedAt: d.revokedAt,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
  };
}

export class BridgeStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /** Crea un codice di abbinamento monouso. Il codice completo viene restituito una sola volta. */
  createPairing(opts: { name: string; permissions?: unknown; allowlist?: unknown; ttlSec?: number; createdBy: string | null }): { pairing: BridgePairingDto; code: string } {
    const name = opts.name.trim();
    if (!name || name.length > 60) throw new HttpError(400, 'invalid_input', 'Nome dispositivo obbligatorio (max 60 caratteri)');
    const permissions = cleanPermissions(opts.permissions);
    const allowlist = cleanAllowlist(opts.allowlist);
    const ttl = Math.min(Math.max(Math.trunc(opts.ttlSec ?? 300), 30), 900);
    const id = ulid();
    const secret = randomToken(32);
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + ttl * 1000).toISOString();

    // Pulizia opportunistica di abbinamenti scaduti da oltre 24 ore.
    const cutoff = new Date(now - 86_400_000).toISOString();
    this.db.run('DELETE FROM bridge_pairings WHERE expires_at < ?', [cutoff]);

    this.db.run(
      'INSERT INTO bridge_pairings (id, name, code_hash, permissions, allowlist, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, name, sha(secret), JSON.stringify(permissions), JSON.stringify(allowlist), expiresAt, opts.createdBy, createdAt],
    );
    return {
      pairing: { id, name, permissions, allowlist, expiresAt, usedAt: null, deviceId: null, createdAt },
      code: `sfp_${id}_${secret}`,
    };
  }

  listPairings(): BridgePairingDto[] {
    return this.db
      .all<RawPairingRow>('SELECT * FROM bridge_pairings ORDER BY created_at DESC LIMIT 50')
      .map(parsePairing);
  }

  deletePairing(id: string): boolean {
    return this.db.run('DELETE FROM bridge_pairings WHERE id = ?', [id]).changes > 0;
  }

  /**
   * Scambia un codice di abbinamento monouso con un token dispositivo revocabile.
   * Atomico: un codice può essere usato una sola volta prima della scadenza.
   */
  consumePairing(rawCode: string, meta: { platform: 'darwin' | 'win32' | 'linux'; hostname: string; version: string }): { device: DeviceRecord; token: string } {
    const m = PAIRING_CODE_RE.exec(rawCode ?? '');
    if (!m) throw new HttpError(401, 'invalid_pairing', 'Codice di abbinamento non valido');
    const [, pairingId, secret] = m;
    const nowIso = new Date().toISOString();

    return this.db.transaction(() => {
      const row = this.db.get<RawPairingRow>('SELECT * FROM bridge_pairings WHERE id = ?', [pairingId!]);
      if (!row || !safeEqualHex(sha(secret!), row.code_hash)) {
        throw new HttpError(401, 'invalid_pairing', 'Codice di abbinamento non valido');
      }
      if (row.used_at) throw new HttpError(409, 'pairing_used', 'Codice di abbinamento già utilizzato');
      if (row.expires_at <= nowIso) throw new HttpError(410, 'pairing_expired', 'Codice di abbinamento scaduto');

      const deviceId = ulid();
      const tokenSecret = randomToken(32);
      const token = `sfb_${deviceId}_${tokenSecret}`;
      const hint = tokenSecret.slice(-4);
      const hostname = meta.hostname.trim().slice(0, 120) || null;
      const version = meta.version.trim().slice(0, 40) || null;

      this.db.run('UPDATE bridge_pairings SET used_at = ?, device_id = ? WHERE id = ?', [nowIso, deviceId, row.id]);
      this.db.run(
        'INSERT INTO bridge_devices (id, name, token_hash, token_hint, platform, hostname, version, permissions, allowlist, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [deviceId, row.name, sha(tokenSecret), hint, meta.platform, hostname, version, row.permissions, row.allowlist, nowIso, nowIso],
      );
      const created = this.db.get<RawDeviceRow>('SELECT * FROM bridge_devices WHERE id = ?', [deviceId])!;
      return { device: parseDevice(created), token };
    });
  }

  /** Verifica un token `sfb_<id>_<segreto>` (confronto a tempo costante, distingue revocato da invalido). */
  verifyDeviceToken(rawToken: string | undefined): { status: 'ok'; device: DeviceRecord } | { status: 'revoked'; device: DeviceRecord } | { status: 'invalid' } {
    const m = DEVICE_TOKEN_RE.exec(rawToken ?? '');
    if (!m) return { status: 'invalid' };
    const [, deviceId, secret] = m;
    const row = this.db.get<RawDeviceRow>('SELECT * FROM bridge_devices WHERE id = ?', [deviceId!]);
    if (!row || !safeEqualHex(sha(secret!), row.token_hash)) return { status: 'invalid' };
    const device = parseDevice(row);
    if (device.revokedAt) return { status: 'revoked', device };
    return { status: 'ok', device };
  }

  listDevices(): DeviceRecord[] {
    return this.db.all<RawDeviceRow>('SELECT * FROM bridge_devices ORDER BY created_at DESC').map(parseDevice);
  }

  getDevice(id: string): DeviceRecord | null {
    const row = this.db.get<RawDeviceRow>('SELECT * FROM bridge_devices WHERE id = ?', [id]);
    return row ? parseDevice(row) : null;
  }

  getDeviceByIdOrName(idOrName: string): DeviceRecord | null {
    const key = idOrName.trim();
    if (!key) return null;
    const byId = this.getDevice(key);
    if (byId) return byId;
    const row = this.db.get<RawDeviceRow>('SELECT * FROM bridge_devices WHERE lower(name) = lower(?) ORDER BY revoked_at IS NOT NULL, created_at DESC LIMIT 1', [key]);
    return row ? parseDevice(row) : null;
  }

  updateDevice(id: string, patch: { name?: string; permissions?: unknown; allowlist?: unknown }): DeviceRecord | null {
    const cur = this.getDevice(id);
    if (!cur) return null;
    if (cur.revokedAt) throw new HttpError(409, 'revoked', 'Impossibile modificare un dispositivo revocato');
    const name = patch.name !== undefined ? patch.name.trim() : cur.name;
    if (!name || name.length > 60) throw new HttpError(400, 'invalid_input', 'Nome dispositivo non valido (1–60 caratteri)');
    const permissions = patch.permissions !== undefined ? cleanPermissions(patch.permissions, cur.permissions) : cur.permissions;
    const allowlist = patch.allowlist !== undefined ? cleanAllowlist(patch.allowlist) : cur.allowlist;
    this.db.run('UPDATE bridge_devices SET name = ?, permissions = ?, allowlist = ? WHERE id = ?', [
      name,
      JSON.stringify(permissions),
      JSON.stringify(allowlist),
      id,
    ]);
    return this.getDevice(id);
  }

  touchDevice(id: string, meta?: { platform?: 'darwin' | 'win32' | 'linux'; hostname?: string; version?: string }): void {
    const now = new Date().toISOString();
    if (meta) {
      this.db.run('UPDATE bridge_devices SET last_seen_at = ?, platform = COALESCE(?, platform), hostname = COALESCE(?, hostname), version = COALESCE(?, version) WHERE id = ?', [
        now,
        meta.platform ?? null,
        meta.hostname ? meta.hostname.trim().slice(0, 120) : null,
        meta.version ? meta.version.trim().slice(0, 40) : null,
        id,
      ]);
    } else {
      this.db.run('UPDATE bridge_devices SET last_seen_at = ? WHERE id = ?', [now, id]);
    }
  }

  revokeDevice(id: string): DeviceRecord | null {
    const cur = this.getDevice(id);
    if (!cur) return null;
    if (!cur.revokedAt) {
      this.db.run('UPDATE bridge_devices SET revoked_at = ? WHERE id = ?', [new Date().toISOString(), id]);
    }
    return this.getDevice(id);
  }

  deleteDevice(id: string): boolean {
    return this.db.run('DELETE FROM bridge_devices WHERE id = ?', [id]).changes > 0;
  }
}
