// Tipi condivisi tra server, dashboard e overlay.
// Solo tipi e costanti: nessuna dipendenza, così il bundle dell'overlay resta minimo.

export const APP_NAME = 'StreamForge';

/** Piattaforme note. Le integrazioni aggiunte dai plugin usano il prefisso `plugin:`. */
export type Platform =
  | 'system'
  | 'twitch'
  | 'youtube'
  | 'kick'
  | 'streamelements'
  | 'streamlabs'
  | 'obs'
  | 'meld'
  | 'custom'
  | `plugin:${string}`;

/** Tipi di evento noti. Le integrazioni possono emetterne altri (stringa libera, validata). */
export const KNOWN_EVENT_TYPES = [
  'follow',
  'sub',
  'resub',
  'gift_sub',
  'raid',
  'bits',
  'donation',
  'channel_points',
  'chat_message',
  'stream_online',
  'stream_offline',
  'superchat',
  'supersticker',
  'membership',
  'custom',
] as const;
export type KnownEventType = (typeof KNOWN_EVENT_TYPES)[number];

export interface EventUser {
  id: string;
  login: string;
  displayName: string;
}

export interface EventAmount {
  value: number;
  currency: string;
}

/** Evento normalizzato: l'unico formato che circola sull'Event Bus. */
export interface StreamEvent {
  id: string;
  platform: Platform;
  type: string;
  /** Id assegnato dalla fonte (provider o chiave di idempotenza): base della deduplicazione. */
  sourceId: string;
  occurredAt: string;
  receivedAt: string;
  user: EventUser | null;
  amount: EventAmount | null;
  message: string | null;
  data: Record<string, unknown>;
  /** Eventi di prova generati dall'utente: mai conteggiati nelle statistiche. */
  test: boolean;
}

// ---------------------------------------------------------------------------
// Protocollo WebSocket overlay (versione 1)
// ---------------------------------------------------------------------------

export const OVERLAY_PROTOCOL_VERSION = 1;

/** Payload di un messaggio overlay di tipo "event": solo dati già pronti per la visualizzazione. */
export interface OverlayEventPayload {
  eventId: string;
  platform: Platform;
  type: string;
  displayName: string | null;
  amount: EventAmount | null;
  message: string | null;
  test: boolean;
  occurredAt: string;
}

export type OverlayClientMessage =
  | { type: 'hello'; protocol: number; token: string; lastSeq: number | null }
  | { type: 'ack'; seq: number }
  | { type: 'pong'; t: number };

export type OverlayServerMessage =
  | { type: 'welcome'; protocol: number; overlayId: string; overlayName: string; kind: string; currentSeq: number; replayed: number }
  | { type: 'event'; seq: number; payload: OverlayEventPayload }
  | { type: 'ping'; t: number }
  | { type: 'error'; code: OverlayErrorCode; message: string };

/** Codici con cui il server chiude la connessione overlay. 4401/4403 = non riprovare con lo stesso token. */
export const OVERLAY_CLOSE = {
  invalidToken: 4401,
  revoked: 4403,
  protocol: 4400,
  rateLimited: 4429,
  shutdown: 1001,
} as const;
export type OverlayErrorCode = 'invalid_token' | 'revoked' | 'protocol' | 'rate_limited';

// ---------------------------------------------------------------------------
// WebSocket admin (dashboard)
// ---------------------------------------------------------------------------

export type AdminServerMessage =
  | { type: 'event'; event: StreamEvent }
  | { type: 'overlay_clients'; overlayId: string; clients: number }
  | { type: 'delivery_stats'; stats: DeliveryStats }
  | { type: 'ping'; t: number };

export interface DeliveryStats {
  pending: number;
  processing: number;
  dead: number;
  done24h: number;
}

// ---------------------------------------------------------------------------
// DTO REST condivisi
// ---------------------------------------------------------------------------

export interface AuthStatus {
  setupRequired: boolean;
  authenticated: boolean;
  user: { id: string; username: string; role: string } | null;
  csrfToken: string | null;
  passwordFromEnvironment: boolean;
}

export interface OverlayDto {
  id: string;
  name: string;
  kind: string;
  createdAt: string;
  url: string | null;
  tokenHint: string | null;
  clients: number;
}

export interface IntegrationDto {
  id: string;
  name: string;
  status: ConnectorStatus;
  statusDetail: string | null;
  capabilities: string[];
}

export type ConnectorStatus = 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'degraded' | 'error' | 'needs_auth';

export interface Diagnostics {
  version: string;
  node: string;
  platform: string;
  arch: string;
  uptimeSec: number;
  memory: { rssMb: number; heapUsedMb: number; heapTotalMb: number; externalMb: number };
  cpuPercent: number;
  eventLoopLagMs: { p50: number; p99: number; max: number };
  db: { sizeMb: number; walMb: number; schemaVersion: number };
  deliveries: DeliveryStats;
  overlays: { clients: number };
}

export interface LogEntry {
  time: number;
  level: string;
  msg: string;
  module?: string;
}

// --- Chiavi di cifratura, recovery key, backup (Sprint 1b, ADR-028) ---

export type RecoveryStatus = 'none' | 'pending' | 'confirmed';

export interface SecurityStatusDto {
  state: 'ready' | 'locked';
  lockReason: 'missing' | 'mismatch' | null;
  /** Identificativo pubblico (HMAC), non la chiave. */
  masterKeyId: string | null;
  masterKeyCreatedAt: string | null;
  lastRotationAt: string | null;
  lastBackupAt: string | null;
  recovery: { status: RecoveryStatus; id: string | null; createdAt: string | null; confirmedAt: string | null; fileMatches: boolean };
  canUnlockWithRecoveryKey: boolean;
  pendingRestore: { backupCreatedAt: string; stagedAt: string } | null;
  uploadedBackup: boolean;
}

export interface BackupInfoDto {
  createdAt: string;
  appVersion: string;
  masterKeyId: string;
  recoveryId: string | null;
  sameInstallation: boolean;
  needsRecoveryKey: boolean;
  restorable: boolean;
  problem: string | null;
}
