import {
  OVERLAY_CLOSE,
  OVERLAY_PROTOCOL_VERSION,
  type OverlayClientMessage,
  type OverlayPayload,
  type OverlayServerMessage,
} from '@streamforge/shared';

/**
 * Connessione resiliente dell'overlay al server.
 *
 * - Riconnessione automatica con backoff esponenziale e jitter (0,5 s → 30 s).
 * - Watchdog: se il server tace oltre `silenceMs` (niente ping applicativi),
 *   la connessione è considerata morta e viene riaperta. Serve per i casi in cui
 *   il TCP resta "aperto" ma la rete è caduta (Wi-Fi, riavvio del server).
 * - Resume: l'ultimo `seq` mostrato è salvato (localStorage della Browser
 *   Source) e inviato nell'`hello`; il server rimanda ciò che è stato perso.
 * - Nessun doppione: i messaggi con seq già ricevuto vengono ignorati.
 * - Token revocato/non valido: niente tentativi a raffica, un tentativo al minuto.
 *
 * Indipendente dal DOM: usata dall'overlay e dai test automatici in Node.
 */

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'fatal' | 'stopped';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface OverlayConnectionOptions {
  url: string;
  token: string;
  /** Chiamata per ogni nuovo evento; l'ack viene inviato quando la Promise si risolve (evento mostrato). */
  onEvent: (payload: OverlayPayload, seq: number) => Promise<void> | void;
  /** Documento, stato e configurazione dell'overlay (dopo il welcome e a ogni modifica). */
  onConfig?: (msg: Extract<OverlayServerMessage, { type: 'config' | 'state' }>) => void;
  onState?: (state: ConnectionState, detail?: string) => void;
  storage?: KeyValueStorage | null;
  WebSocketImpl?: typeof WebSocket;
  minDelayMs?: number;
  maxDelayMs?: number;
  silenceMs?: number;
  fatalRetryMs?: number;
}

const FATAL_CODES = new Set<number>([OVERLAY_CLOSE.invalidToken, OVERLAY_CLOSE.revoked, 4404, OVERLAY_CLOSE.protocol]);

export function reconnectDelay(attempt: number, min: number, max: number, random = Math.random()): number {
  const base = Math.min(max, min * 2 ** attempt);
  return Math.round(base * (0.7 + 0.6 * random));
}

export class OverlayConnection {
  private readonly o: Required<Omit<OverlayConnectionOptions, 'storage' | 'onState' | 'onConfig'>> & Pick<OverlayConnectionOptions, 'storage' | 'onState' | 'onConfig'>;
  private ws: WebSocket | null = null;
  private attempt = 0;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private lastSeq: number | null;
  /** Seq ricevuti ma non ancora confermati (in coda di visualizzazione). */
  private readonly inFlight = new Set<number>();
  private readonly storageKey: string;
  state: ConnectionState = 'connecting';
  overlayName: string | null = null;
  /** Statistiche utili per diagnostica e test. */
  readonly stats = { connects: 0, reconnects: 0, received: 0, duplicates: 0, replayed: 0 };

  constructor(opts: OverlayConnectionOptions) {
    this.o = {
      minDelayMs: 500,
      maxDelayMs: 30_000,
      silenceMs: 40_000,
      fatalRetryMs: 60_000,
      WebSocketImpl: globalThis.WebSocket,
      ...opts,
    };
    this.storageKey = `streamforge:lastSeq:${opts.token.slice(-10)}`;
    const saved = opts.storage?.getItem(this.storageKey);
    this.lastSeq = saved && /^\d+$/.test(saved) ? Number(saved) : null;
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.ws?.close(1000, 'stop');
    this.ws = null;
    this.setState('stopped');
  }

  get lastShownSeq(): number | null {
    return this.lastSeq;
  }

  private setState(s: ConnectionState, detail?: string) {
    this.state = s;
    this.o.onState?.(s, detail);
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.retryTimer = this.watchdog = null;
  }

  private armWatchdog() {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      // Connessione silenziosa: probabilmente morta senza che il browser se ne accorga.
      this.ws?.close(4000, 'silence');
    }, this.o.silenceMs);
  }

  private send(msg: OverlayClientMessage) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  private open() {
    if (this.stopped) return;
    this.setState(this.stats.connects === 0 ? 'connecting' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new this.o.WebSocketImpl(this.o.url);
    } catch (e) {
      this.scheduleRetry(String(e));
      return;
    }
    this.ws = ws;
    let fatal: string | null = null;

    ws.onopen = () => {
      this.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token: this.o.token, lastSeq: this.lastSeq });
      this.armWatchdog();
    };

    ws.onmessage = (ev) => {
      this.armWatchdog();
      let msg: OverlayServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as OverlayServerMessage;
      } catch {
        return;
      }
      switch (msg.type) {
        case 'welcome':
          if (this.stats.connects > 0) this.stats.reconnects++;
          this.stats.connects++;
          this.stats.replayed += msg.replayed;
          this.attempt = 0;
          this.overlayName = msg.overlayName;
          // Database del server ripristinato o azzerato: il seq salvato non ha più senso.
          if (this.lastSeq !== null && this.lastSeq > msg.currentSeq) this.saveSeq(msg.currentSeq);
          if (this.lastSeq === null) this.saveSeq(msg.currentSeq);
          this.setState('open');
          break;
        case 'event':
          this.handleEvent(msg.seq, msg.payload);
          break;
        case 'ping':
          this.send({ type: 'pong', t: msg.t });
          break;
        case 'config':
        case 'state':
          try {
            this.o.onConfig?.(msg);
          } catch {
            /* errore di rendering: la connessione resta valida */
          }
          break;
        case 'error':
          if (msg.code !== 'rate_limited') fatal = msg.message;
          break;
      }
    };

    ws.onclose = (ev) => {
      if (this.ws === ws) this.ws = null;
      if (this.watchdog) clearTimeout(this.watchdog);
      if (this.stopped) return;
      if (FATAL_CODES.has(ev.code)) {
        this.setState('fatal', fatal ?? 'URL overlay non valido');
        this.retryTimer = setTimeout(() => this.open(), this.o.fatalRetryMs);
        return;
      }
      this.scheduleRetry(ev.reason || `chiusura ${ev.code}`);
    };

    ws.onerror = () => {
      /* onclose segue sempre onerror */
    };
  }

  private scheduleRetry(detail: string) {
    if (this.stopped) return;
    const delay = reconnectDelay(this.attempt++, this.o.minDelayMs, this.o.maxDelayMs);
    this.setState('reconnecting', detail);
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  private handleEvent(seq: number, payload: OverlayPayload) {
    if ((this.lastSeq !== null && seq <= this.lastSeq) || this.inFlight.has(seq)) {
      this.stats.duplicates++;
      return;
    }
    this.inFlight.add(seq);
    this.stats.received++;
    Promise.resolve()
      .then(() => this.o.onEvent(payload, seq))
      .catch(() => {
        /* un errore di visualizzazione non deve bloccare la coda */
      })
      .then(() => {
        this.inFlight.delete(seq);
        if (this.lastSeq === null || seq > this.lastSeq) this.saveSeq(seq);
        this.send({ type: 'ack', seq });
      });
  }

  private saveSeq(seq: number) {
    this.lastSeq = seq;
    try {
      this.o.storage?.setItem(this.storageKey, String(seq));
    } catch {
      /* storage non disponibile */
    }
  }
}
