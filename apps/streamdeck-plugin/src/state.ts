import type {
  ExtActionSummary,
  ExtObsScenesResponse,
  ExtObsStatusResponse,
  ExtStatusResponse,
} from './api-client.ts';
import type { WsWelcomePayload } from './ws-client.ts';

export const MAX_EVENT_HISTORY = 256;

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'unauthorized'
  | 'rate_limited'
  | 'error';

export interface SanitizedConnectionError {
  readonly code: string;
  readonly message: string;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly occurredAtMs: number;
}

export interface StreamForgeEventRecord {
  readonly dedupKey: string;
  readonly kind: 'event' | 'custom';
  readonly id?: string;
  readonly platform?: string;
  readonly type: string;
  readonly timestampMs: number;
  readonly receivedAtMs: number;
  readonly payload: unknown;
}

export interface StreamDeckStateSnapshot {
  readonly connectionStatus: ConnectionStatus;
  readonly isSyncing: boolean;
  readonly keyId: string | null;
  readonly connectedKeyName: string | null;
  readonly serverVersion: string | null;
  readonly scopes: readonly string[];
  readonly nextRetryAtMs: number | null;
  readonly serverStatus: ExtStatusResponse | null;
  readonly obsStatus: ExtObsStatusResponse | null;
  readonly obsScenes: ExtObsScenesResponse | null;
  readonly actions: readonly ExtActionSummary[];
  readonly recentEvents: readonly StreamForgeEventRecord[];
  readonly lastSnapshotAtMs: number | null;
  readonly lastUpdatedAtMs: number | null;
  readonly lastError: SanitizedConnectionError | null;
}

/** Rimuove eventuali pattern riconducibili a API key o header Bearer da messaggi diagnostici. */
export function sanitizeDiagnosticMessage(raw: string): string {
  return raw
    .replace(/Bearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]')
    .replace(/sfk_[^\s,;'"`]+/g, '[REDACTED_KEY]');
}

function cloneAndFreezePayload(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') {
    return value;
  }
  if (t === 'function' || t === 'symbol') {
    return '[NonCloneable]';
  }
  const obj = value as object;
  if (ancestors.has(obj)) {
    return '[Circular]';
  }
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? null : obj.toISOString();
  }
  if (ArrayBuffer.isView(obj)) {
    if (obj instanceof Uint8Array) {
      return Object.freeze(Array.from(obj));
    }
    return '[BinaryView]';
  }
  if (Array.isArray(obj)) {
    ancestors.add(obj);
    try {
      const copy: unknown[] = [];
      for (let i = 0; i < obj.length; i++) {
        copy.push(cloneAndFreezePayload(obj[i], ancestors));
      }
      return Object.freeze(copy);
    } finally {
      ancestors.delete(obj);
    }
  }
  if (obj instanceof Set) {
    ancestors.add(obj);
    try {
      const copy: unknown[] = [];
      for (const item of obj) {
        copy.push(cloneAndFreezePayload(item, ancestors));
      }
      return Object.freeze(copy);
    } finally {
      ancestors.delete(obj);
    }
  }
  if (obj instanceof Map) {
    ancestors.add(obj);
    try {
      const copy: Record<string, unknown> = {};
      for (const [k, v] of obj.entries()) {
        copy[String(k)] = cloneAndFreezePayload(v, ancestors);
      }
      return Object.freeze(copy);
    } finally {
      ancestors.delete(obj);
    }
  }
  ancestors.add(obj);
  try {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      copy[key] = cloneAndFreezePayload((obj as Record<string, unknown>)[key], ancestors);
    }
    return Object.freeze(copy);
  } catch {
    return '[NonCloneable]';
  } finally {
    ancestors.delete(obj);
  }
}

function freezeEventRecord(rec: StreamForgeEventRecord): StreamForgeEventRecord {
  return Object.freeze({
    ...rec,
    payload: cloneAndFreezePayload(rec.payload),
  });
}

function cloneAndFreezeStatus(s: ExtStatusResponse | null): ExtStatusResponse | null {
  if (!s) return null;
  return Object.freeze({
    ...s,
    modules: Object.freeze({ enabled: Object.freeze([...s.modules.enabled]) as string[] }),
    integrations: Object.freeze(s.integrations.map((i) => Object.freeze({ ...i }))) as ExtStatusResponse['integrations'],
    obs: Object.freeze({ ...s.obs }),
  });
}

function cloneAndFreezeObsStatus(s: ExtObsStatusResponse | null): ExtObsStatusResponse | null {
  return s ? Object.freeze({ ...s }) : null;
}

function cloneAndFreezeObsScenes(s: ExtObsScenesResponse | null): ExtObsScenesResponse | null {
  if (!s) return null;
  return Object.freeze({
    currentScene: s.currentScene,
    scenes: Object.freeze(s.scenes.map((item) => Object.freeze({ ...item }))) as ExtObsScenesResponse['scenes'],
  });
}

/**
 * Store in memoria dello stato del plugin Stream Deck (Fase 3, Step 3.3b.3).
 *
 * - Espone snapshot immutabili e sottoscrizioni reattive.
 * - Mantiene un ring buffer FIFO di al massimo 256 eventi con deduplicazione
 *   basata esclusivamente su identificatori stabili.
 * - Non contiene mai segreti né header di autenticazione.
 */
export class StreamDeckState {
  private connectionStatus: ConnectionStatus = 'disconnected';
  private isSyncing = false;
  private keyId: string | null = null;
  private connectedKeyName: string | null = null;
  private serverVersion: string | null = null;
  private scopes: string[] = [];
  private nextRetryAtMs: number | null = null;
  private serverStatus: ExtStatusResponse | null = null;
  private obsStatus: ExtObsStatusResponse | null = null;
  private obsScenes: ExtObsScenesResponse | null = null;
  private actions: ExtActionSummary[] = [];
  private recentEvents: StreamForgeEventRecord[] = [];
  private readonly stableEventKeys = new Set<string>();
  private lastSnapshotAtMs: number | null = null;
  private lastUpdatedAtMs: number | null = null;
  private lastError: SanitizedConnectionError | null = null;
  private eventSeq = 0;

  private readonly listeners = new Set<(snapshot: StreamDeckStateSnapshot) => void>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  getSnapshot(): StreamDeckStateSnapshot {
    return Object.freeze({
      connectionStatus: this.connectionStatus,
      isSyncing: this.isSyncing,
      keyId: this.keyId,
      connectedKeyName: this.connectedKeyName,
      serverVersion: this.serverVersion,
      scopes: Object.freeze([...this.scopes]),
      nextRetryAtMs: this.nextRetryAtMs,
      serverStatus: cloneAndFreezeStatus(this.serverStatus),
      obsStatus: cloneAndFreezeObsStatus(this.obsStatus),
      obsScenes: cloneAndFreezeObsScenes(this.obsScenes),
      actions: Object.freeze(this.actions.map((a) => Object.freeze({ ...a }))),
      recentEvents: Object.freeze([...this.recentEvents]),
      lastSnapshotAtMs: this.lastSnapshotAtMs,
      lastUpdatedAtMs: this.lastUpdatedAtMs,
      lastError: this.lastError ? Object.freeze({ ...this.lastError }) : null,
    });
  }

  subscribe(listener: (snapshot: StreamDeckStateSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clearListeners(): void {
    this.listeners.clear();
  }

  setKeyId(keyId: string | null): void {
    if (this.keyId === keyId) return;
    this.keyId = keyId;
    this.touch();
    this.notify();
  }

  setConnectionState(status: ConnectionStatus, opts: { nextRetryAtMs?: number | null } = {}): void {
    this.connectionStatus = status;
    if (opts.nextRetryAtMs !== undefined) {
      this.nextRetryAtMs = opts.nextRetryAtMs;
    } else if (status === 'connected' || status === 'disconnected' || status === 'unauthorized' || status === 'error') {
      this.nextRetryAtMs = null;
    }
    this.touch();
    this.notify();
  }

  setSyncing(syncing: boolean, snapshotCompletedAtMs?: number): void {
    this.isSyncing = syncing;
    if (snapshotCompletedAtMs !== undefined) {
      this.lastSnapshotAtMs = snapshotCompletedAtMs;
    }
    this.touch();
    this.notify();
  }

  setWelcome(welcome: WsWelcomePayload): void {
    this.connectedKeyName = welcome.name;
    this.serverVersion = welcome.version;
    this.scopes = [...welcome.scopes];
    this.nextRetryAtMs = null;
    this.lastError = null;
    this.touch();
    this.notify();
  }

  setServerStatus(status: ExtStatusResponse, opts: { syncObs?: boolean } = {}): void {
    this.serverStatus = cloneAndFreezeStatus(status);
    if (status.obs && opts.syncObs !== false) {
      this.obsStatus = { ...status.obs };
    }
    this.touch();
    this.notify();
  }

  setObsStatus(obs: ExtObsStatusResponse): void {
    this.obsStatus = { ...obs };
    this.touch();
    this.notify();
  }

  setObsScenes(scenes: ExtObsScenesResponse): void {
    this.obsScenes = {
      currentScene: scenes.currentScene,
      scenes: scenes.scenes.map((s) => ({ ...s })),
    };
    if (this.obsStatus && scenes.currentScene !== undefined) {
      this.obsStatus = { ...this.obsStatus, currentScene: scenes.currentScene };
    }
    this.touch();
    this.notify();
  }

  setActions(actions: ExtActionSummary[]): void {
    this.actions = actions.map((a) => ({ ...a }));
    this.touch();
    this.notify();
  }

  setError(err: Omit<SanitizedConnectionError, 'occurredAtMs'> & { occurredAtMs?: number }): void {
    this.lastError = {
      code: err.code,
      message: sanitizeDiagnosticMessage(err.message),
      ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
      occurredAtMs: err.occurredAtMs ?? this.now(),
    };
    this.touch();
    this.notify();
  }

  clearError(): void {
    if (!this.lastError) return;
    this.lastError = null;
    this.touch();
    this.notify();
  }

  /**
   * Registra un evento normalizzato proveniente da `/ws/ext` nel ring buffer (max 256)
   * e aggiorna lo stato OBS locale se l'evento trasporta una mutazione OBS nota.
   *
   * Restituisce `true` se l'evento è stato inserito, `false` se scartato come duplicato.
   */
  pushServerEvent(rawEvent: Record<string, unknown>, applySideEffects = true): boolean {
    const receivedAtMs = this.now();
    const id = typeof rawEvent.id === 'string' && rawEvent.id.length > 0 ? rawEvent.id : undefined;
    const platform = typeof rawEvent.platform === 'string' ? rawEvent.platform : undefined;
    const type = typeof rawEvent.type === 'string' ? rawEvent.type : 'unknown';
    const rawTs = typeof rawEvent.ts === 'number' && Number.isFinite(rawEvent.ts)
      ? rawEvent.ts
      : typeof rawEvent.timestamp === 'number' && Number.isFinite(rawEvent.timestamp)
        ? rawEvent.timestamp
        : receivedAtMs;

    const stableKey = id ? `ev:${id}` : null;
    if (stableKey && this.stableEventKeys.has(stableKey)) {
      return false;
    }

    const dedupKey = stableKey ?? `ev-seq:${++this.eventSeq}`;
    const record = freezeEventRecord({
      dedupKey,
      kind: 'event',
      ...(id ? { id } : {}),
      ...(platform ? { platform } : {}),
      type,
      timestampMs: rawTs,
      receivedAtMs,
      payload: rawEvent,
    });

    this.appendToRing(record, stableKey !== null);
    if (applySideEffects) {
      this.applyObsSideEffects(platform, type, rawEvent);
    }
    this.touch();
    this.notify();
    return true;
  }

  /**
   * Registra un evento `custom` proveniente da `/ws/ext`.
   * Eventi `custom` ripetuti privi di ID stabile non vengono mai deduplicati.
   */
  pushCustomEvent(msg: { name: string; data: unknown }): boolean {
    const receivedAtMs = this.now();
    const dataObj = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
      ? (msg.data as Record<string, unknown>)
      : null;
    const stableId = dataObj && typeof dataObj.id === 'string' && dataObj.id.length > 0 ? dataObj.id : undefined;
    const stableKey = stableId ? `custom:${stableId}` : null;

    if (stableKey && this.stableEventKeys.has(stableKey)) {
      return false;
    }

    const dedupKey = stableKey ?? `custom-seq:${++this.eventSeq}`;
    const record = freezeEventRecord({
      dedupKey,
      kind: 'custom',
      ...(stableId ? { id: stableId } : {}),
      type: msg.name,
      timestampMs: receivedAtMs,
      receivedAtMs,
      payload: msg.data,
    });

    this.appendToRing(record, stableKey !== null);
    this.touch();
    this.notify();
    return true;
  }

  /** Applica gli aggiornamenti di stato derivati da eventi live OBS (usato anche al replay post-snapshot). */
  applyEventSideEffects(rawEvent: Record<string, unknown>): void {
    const platform = typeof rawEvent.platform === 'string' ? rawEvent.platform : undefined;
    const type = typeof rawEvent.type === 'string' ? rawEvent.type : '';
    const changed = this.applyObsSideEffects(platform, type, rawEvent);
    if (changed) {
      this.touch();
      this.notify();
    }
  }

  /** Resetta tutti i dati associati al server/chiave precedente (usato su cambio credenziali/configurazione). */
  resetData(opts: { keyId?: string | null } = {}): void {
    this.isSyncing = false;
    if (opts.keyId !== undefined) {
      this.keyId = opts.keyId;
    }
    this.connectedKeyName = null;
    this.serverVersion = null;
    this.scopes = [];
    this.nextRetryAtMs = null;
    this.serverStatus = null;
    this.obsStatus = null;
    this.obsScenes = null;
    this.actions = [];
    this.recentEvents = [];
    this.stableEventKeys.clear();
    this.lastSnapshotAtMs = null;
    this.lastError = null;
    this.touch();
    this.notify();
  }

  private appendToRing(record: StreamForgeEventRecord, hasStableKey: boolean): void {
    if (this.recentEvents.length >= MAX_EVENT_HISTORY) {
      const evicted = this.recentEvents.shift();
      if (evicted && !this.recentEvents.some((e) => e.dedupKey === evicted.dedupKey)) {
        this.stableEventKeys.delete(evicted.dedupKey);
      }
    }
    this.recentEvents.push(record);
    if (hasStableKey) {
      this.stableEventKeys.add(record.dedupKey);
    }
  }

  private applyObsSideEffects(
    platform: string | undefined,
    type: string,
    rawEvent: Record<string, unknown>,
  ): boolean {
    if (platform !== 'obs' && !type.startsWith('obs:')) {
      return false;
    }
    const data = rawEvent.data && typeof rawEvent.data === 'object' && !Array.isArray(rawEvent.data)
      ? (rawEvent.data as Record<string, unknown>)
      : rawEvent;

    const currentObs: ExtObsStatusResponse = this.obsStatus ?? {
      connected: true,
      status: 'connected',
      currentScene: this.obsScenes?.currentScene ?? null,
      streaming: false,
      recording: false,
      recordingPaused: false,
      replayBuffer: false,
    };

    let updatedObs = currentObs;
    let obsChanged = false;
    let scenesChanged = false;

    const sceneName = typeof data.scene === 'string'
      ? data.scene
      : typeof data.sceneName === 'string'
        ? data.sceneName
        : typeof data.currentScene === 'string'
          ? data.currentScene
          : undefined;

    if (sceneName !== undefined && (type === 'scene_changed' || type === 'obs:scene_changed' || type.includes('scene'))) {
      updatedObs = { ...updatedObs, currentScene: sceneName };
      obsChanged = true;
      if (this.obsScenes) {
        this.obsScenes = { ...this.obsScenes, currentScene: sceneName };
        scenesChanged = true;
      }
    }

    if (type === 'streaming' && (data.state === 'started' || data.state === 'stopped')) {
      updatedObs = { ...updatedObs, streaming: data.state === 'started' };
      obsChanged = true;
    } else if (typeof data.streaming === 'boolean') {
      updatedObs = { ...updatedObs, streaming: data.streaming };
      obsChanged = true;
    } else if (type === 'obs:stream_started') {
      updatedObs = { ...updatedObs, streaming: true };
      obsChanged = true;
    } else if (type === 'obs:stream_stopped') {
      updatedObs = { ...updatedObs, streaming: false };
      obsChanged = true;
    }

    if (type === 'recording' && (data.state === 'started' || data.state === 'stopped')) {
      updatedObs = { ...updatedObs, recording: data.state === 'started', recordingPaused: false };
      obsChanged = true;
    } else if (type === 'recording' && (data.state === 'paused' || data.state === 'resumed')) {
      updatedObs = { ...updatedObs, recordingPaused: data.state === 'paused' };
      obsChanged = true;
    } else if (typeof data.recording === 'boolean') {
      updatedObs = { ...updatedObs, recording: data.recording };
      obsChanged = true;
    } else if (type === 'obs:record_started') {
      updatedObs = { ...updatedObs, recording: true, recordingPaused: false };
      obsChanged = true;
    } else if (type === 'obs:record_stopped') {
      updatedObs = { ...updatedObs, recording: false, recordingPaused: false };
      obsChanged = true;
    }

    if (typeof data.recordingPaused === 'boolean') {
      updatedObs = { ...updatedObs, recordingPaused: data.recordingPaused };
      obsChanged = true;
    }
    if (typeof data.replayBuffer === 'boolean') {
      updatedObs = { ...updatedObs, replayBuffer: data.replayBuffer };
      obsChanged = true;
    }

    if (obsChanged) {
      this.obsStatus = updatedObs;
    }
    return obsChanged || scenesChanged;
  }

  private touch(): void {
    this.lastUpdatedAtMs = this.now();
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snap = this.getSnapshot();
    for (const fn of [...this.listeners]) {
      fn(snap);
    }
  }
}
