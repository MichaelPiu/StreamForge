// Tipi condivisi tra server, dashboard e overlay.
// Solo tipi e costanti: nessuna dipendenza, così il bundle dell'overlay resta minimo.

export const APP_NAME = 'StreamForge';

export * from './automation.ts';
import type { TraceEntry } from './automation.ts';
export * from './automation-tools.ts';
export * from './automation-graph.ts';
export * from './automation-compat.ts';
export * from './overlay-doc.ts';
export * from './overlay-compat.ts';
export * from './effects.ts';
export * from './modules.ts';
export * from './moderation.ts';
export * from './community.ts';
export * from './channel-rewards.ts';
export * from './recovery.ts';
export * from './soundboard.ts';
export * from './creator.ts';
export * from './bridge.ts';
import type { OverlayDoc, OverlayState } from './overlay-doc.ts';
import type { EffectCommand, EffectJob } from './effects.ts';
import type { ActionRunDto } from './automation.ts';
import type { ModLogEntry, ModSettings } from './moderation.ts';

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
  | 'webhook'
  | 'bridge'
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
  'host',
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
  /** Dati aggiuntivi utili alla visualizzazione (mesi, livello, ricompensa, ruoli...). */
  extra?: Record<string, string | number | boolean | null>;
}

/**
 * Messaggi di controllo per gli overlay (Overlay Studio ed effetti interattivi), numerati e
 * riprodotti dopo una riconnessione come gli eventi. Si distinguono per `type` con prefisso "sf.".
 */
export interface OverlayCommandPayload {
  eventId: string;
  type: 'sf.effect' | 'sf.doc' | 'sf.layer' | 'sf.alert' | 'sf.control';
  effect?: EffectCommand;
  /** sf.doc: documento aggiornato dall'editor (l'overlay si ridisegna senza ricaricare). */
  doc?: OverlayDoc;
  /** sf.layer: mostra/nasconde o cambia il testo di un livello per nome. */
  layer?: { name: string; visible?: boolean; text?: string };
  /** sf.alert: alert generato da un'automazione. */
  alert?: OverlayEventPayload;
  /** sf.control (M5): salta l'alert in corso, o pulsante di un widget personalizzato (campo "button"). */
  control?: { op: 'skip' } | { op: 'widget-button'; layerId: string; field: string };
  test?: boolean;
}

export type OverlayPayload = OverlayEventPayload | OverlayCommandPayload;

export function isCommandPayload(p: OverlayPayload): p is OverlayCommandPayload {
  return p.type.startsWith('sf.');
}

export type OverlayClientMessage =
  | { type: 'hello'; protocol: number; token: string; lastSeq: number | null }
  | { type: 'ack'; seq: number }
  | { type: 'pong'; t: number };

export type OverlayServerMessage =
  | { type: 'welcome'; protocol: number; overlayId: string; overlayName: string; kind: string; currentSeq: number; replayed: number }
  | { type: 'event'; seq: number; payload: OverlayPayload }
  | { type: 'ping'; t: number }
  | { type: 'error'; code: OverlayErrorCode; message: string }
  /** Documento dell'overlay e stato calcolato, inviati dopo il welcome e a ogni aggiornamento (non numerati). */
  | { type: 'config'; mode: OverlayMode; doc: OverlayDoc | null; state: OverlayState; effects?: EffectCommand }
  | { type: 'state'; state: OverlayState };

/** Tipo di overlay: events = card degli eventi (0.1.0); studio = documento dell'Overlay Studio; effects = GIF & suoni interattivi. */
export type OverlayMode = 'events' | 'studio' | 'effects';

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

/** Stato di una sessione del debugger dell'Automation Center. */
export interface DebugSessionDto {
  runId: string;
  actionId: string;
  actionName: string;
  user: string;
  status: 'running' | 'paused' | 'done' | 'failed' | 'cancelled';
  /** Nodo su cui l'esecuzione è ferma (prima di eseguirlo). */
  pausedAt: { nodeId: string; type: string; depth: number } | null;
  breakpoints: string[];
  stepping: boolean;
  /** Argomenti al momento della pausa (valori lunghi accorciati). */
  args: Record<string, unknown>;
  trace: TraceEntry[];
  error: string | null;
  startedAt: number;
  /** Modalità simulata: i nodi con effetti (stato o esterni) non vengono eseguiti. */
  simulate: boolean;
}

export type AdminServerMessage =
  | { type: 'event'; event: StreamEvent }
  | { type: 'overlay_clients'; overlayId: string; clients: number }
  | { type: 'delivery_stats'; stats: DeliveryStats }
  | { type: 'action_run'; run: ActionRunDto }
  | { type: 'automation_debug'; session: DebugSessionDto }
  /** Protezione dai cicli: un'azione è stata sospesa (disattivata) perché si riattivava da sola. */
  | { type: 'automation_loop'; actionId: string; actionName: string }
  | { type: 'effect_job'; job: EffectJob }
  | { type: 'integration'; integration: IntegrationDto }
  /** Moderation (M3): a new or updated log entry, or changed settings (breaker, mode). */
  | { type: 'moderation'; entry?: ModLogEntry; settings?: ModSettings }
  /** Community (M4): qualcosa è cambiato (profili, riscatti, giveaway, sondaggi): la pagina ricarica la parte indicata. */
  | { type: 'community'; topic: 'profile' | 'redemption' | 'giveaway' | 'poll' | 'settings'; id?: string }
  /** Soundboard (M4): stato della coda e del kill switch. */
  | { type: 'soundboard'; topic: 'play' | 'state' | 'settings'; play?: unknown }
  /** Creator (M5): obiettivi, supporter, Now Playing o profilo cambiati. */
  | { type: 'creator'; topic: 'goal' | 'supporters' | 'now_playing' | 'profile' | 'settings'; id?: string }
  /** Comando per la pagina Desktop Bridge aperta su un PC (notifiche, MIDI in uscita, sintesi vocale). */
  | { type: 'bridge'; command: { op: 'notify' | 'midi_out' | 'speak'; params: Record<string, string | number> } }
  /** Stato dei dispositivi Desktop Bridge nativi (abbinamento, connessione, revoca, modifica policy). */
  | { type: 'bridge_device'; topic: 'connected' | 'disconnected' | 'updated' | 'revoked' | 'paired'; deviceId: string }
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
  /** Capability del ruolo dell'utente (vuoto se non autenticato). */
  capabilities?: string[];
  /** Moduli attivi (per mostrare solo le pagine disponibili). */
  enabledModules?: string[];
  csrfToken: string | null;
  passwordFromEnvironment: boolean;
}

export interface OverlayDto {
  id: string;
  name: string;
  kind: string;
  mode: OverlayMode;
  templateId: string | null;
  packageId: string | null;
  updatedAt: string | null;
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
  /** Account collegato (nome visualizzato), se l'integrazione lo prevede. */
  account?: string | null;
  configured?: boolean;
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
  /** Moduli attivi. */
  modules?: string[];
  /** Compiti periodici attivi nello Scheduler unico. */
  tasks?: { owner: string; name: string; everyMs: number | null; dueInMs: number; runs: number }[];
  /** Code del Queue Manager comune. */
  queues?: { name: string; queued: number; running: number; capacity: number; paused: boolean; started: number; completed: number; rejected: number; displaced: number; skipped?: number; maxQueued: number }[];
  /** Richieste HTTP in uscita. */
  outbound?: { requests: number; blocked: number; errors: number };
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
