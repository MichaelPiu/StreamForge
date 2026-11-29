import type { WebSocket } from 'ws';
import {
  OVERLAY_CLOSE,
  OVERLAY_PROTOCOL_VERSION,
  type OverlayClientMessage,
  type OverlayPayload,
  type OverlayServerMessage,
} from '@streamforge/shared';
import type { Scheduler } from '../../core/scheduler.ts';
import type { Logger } from '../../core/logger.ts';
import type { OverlayService, StoredMessage } from './service.ts';

const HELLO_TIMEOUT_MS = 5000;
const PING_INTERVAL_MS = 15_000;
const MAX_CLIENTS_PER_OVERLAY = 10;
const CONNECT_LIMIT_PER_MIN = 30;
const REPLAY_PAGE = 500;
/** Limite di sicurezza: oltre, l'overlay riparte dagli eventi nuovi (a 5 minuti di finestra non succede in pratica). */
const MAX_REPLAY = 20_000;

interface Client {
  ws: WebSocket;
  overlayId: string;
  alive: boolean;
}

/**
 * Gateway WebSocket degli overlay (Browser Source di OBS).
 *
 * Protocollo v1 (packages/shared): il client invia `hello` con il token e
 * l'ultimo `seq` visto; il server risponde `welcome`, rimanda i messaggi persi
 * (entro la finestra di replay) e poi quelli nuovi. Il client conferma ogni
 * messaggio mostrato con `ack`. Il token non viaggia nella query string, così
 * non compare negli access log di eventuali proxy.
 */
export class OverlayGateway {
  private readonly clients = new Map<string, Set<Client>>();
  private readonly connectsByIp = new Map<string, number[]>();
  private pingTask: { cancel(): void } | null = null;
  private readonly scheduler: Scheduler | null;
  private readonly log: Logger;
  onClientsChange: ((overlayId: string, clients: number) => void) | null = null;
  /** Dopo il welcome e il replay: messaggi di configurazione/stato per il nuovo client. */
  onWelcome: ((overlayId: string) => OverlayServerMessage[]) | null = null;
  /** Un client ha confermato un messaggio (fine della visualizzazione). */
  onAck: ((overlayId: string, seq: number) => void) | null = null;

  private readonly overlays: OverlayService;

  constructor(overlays: OverlayService, log: Logger, scheduler?: Scheduler) {
    this.overlays = overlays;
    this.log = log.child({ module: 'overlay-gateway' });
    this.scheduler = scheduler ?? null;
  }

  /** Ping periodico solo con almeno una sorgente collegata: senza overlay aperti nessun timer. */
  private syncPing(): void {
    const any = this.clients.size > 0;
    if (any && !this.pingTask) {
      if (this.scheduler) this.pingTask = this.scheduler.every('overlay-gateway', 'ping', PING_INTERVAL_MS, () => this.ping());
      else {
        const t = setInterval(() => this.ping(), PING_INTERVAL_MS);
        t.unref();
        this.pingTask = { cancel: () => clearInterval(t) };
      }
    } else if (!any && this.pingTask) {
      this.pingTask.cancel();
      this.pingTask = null;
    }
  }

  private send(ws: WebSocket, msg: OverlayServerMessage) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private rateLimited(ip: string): boolean {
    const now = Date.now();
    const list = (this.connectsByIp.get(ip) ?? []).filter((t) => now - t < 60_000);
    list.push(now);
    this.connectsByIp.set(ip, list);
    if (this.connectsByIp.size > 1000) this.connectsByIp.clear();
    return list.length > CONNECT_LIMIT_PER_MIN;
  }

  handle(ws: WebSocket, ip: string): void {
    if (this.rateLimited(ip)) {
      this.send(ws, { type: 'error', code: 'rate_limited', message: 'Troppe connessioni' });
      ws.close(OVERLAY_CLOSE.rateLimited, 'rate_limited');
      return;
    }
    let client: Client | null = null;
    const helloTimer = setTimeout(() => ws.close(OVERLAY_CLOSE.protocol, 'hello_timeout'), HELLO_TIMEOUT_MS);

    ws.on('pong', () => {
      if (client) client.alive = true;
    });

    ws.on('message', (raw, isBinary) => {
      let msg: OverlayClientMessage;
      try {
        if (isBinary) throw new Error('binary');
        msg = JSON.parse(String(raw)) as OverlayClientMessage;
      } catch {
        ws.close(OVERLAY_CLOSE.protocol, 'bad_message');
        return;
      }
      if (!client) {
        if (msg.type !== 'hello' || typeof msg.token !== 'string') {
          ws.close(OVERLAY_CLOSE.protocol, 'hello_expected');
          return;
        }
        clearTimeout(helloTimer);
        client = this.hello(ws, msg);
        return;
      }
      if (msg.type === 'ack' && Number.isInteger(msg.seq)) {
        if (this.overlays.ack(client.overlayId, msg.seq)) this.onAck?.(client.overlayId, msg.seq);
      }
      else if (msg.type === 'pong') client.alive = true;
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (client) this.remove(client);
    });
    ws.on('error', (e) => this.log.debug({ err: e }, 'Errore socket overlay'));
  }

  private hello(ws: WebSocket, msg: Extract<OverlayClientMessage, { type: 'hello' }>): Client | null {
    if (msg.protocol !== OVERLAY_PROTOCOL_VERSION) {
      this.send(ws, { type: 'error', code: 'protocol', message: `Versione protocollo non supportata: ricarica la Browser Source` });
      ws.close(OVERLAY_CLOSE.protocol, 'protocol_version');
      return null;
    }
    const found = this.overlays.lookupToken(msg.token);
    if (found.status !== 'ok') {
      const revoked = found.status === 'revoked';
      this.send(ws, { type: 'error', code: revoked ? 'revoked' : 'invalid_token', message: revoked ? 'URL revocato: copia il nuovo URL dalla dashboard' : 'URL overlay non valido' });
      ws.close(revoked ? OVERLAY_CLOSE.revoked : OVERLAY_CLOSE.invalidToken, found.status);
      return null;
    }
    const { overlay } = found;
    const set = this.clients.get(overlay.id) ?? new Set<Client>();
    if (set.size >= MAX_CLIENTS_PER_OVERLAY) {
      this.send(ws, { type: 'error', code: 'rate_limited', message: 'Troppe sorgenti aperte con questo URL' });
      ws.close(OVERLAY_CLOSE.rateLimited, 'too_many_clients');
      return null;
    }
    const client: Client = { ws, overlayId: overlay.id, alive: true };
    set.add(client);
    this.clients.set(overlay.id, set);
    this.syncPing();

    const current = this.overlays.currentSeq(overlay.id);
    const lastSeq = typeof msg.lastSeq === 'number' && msg.lastSeq >= 0 && msg.lastSeq <= current ? msg.lastSeq : null;
    // Tutti gli eventi persi entro la finestra di replay, letti a pagine (prima dello Sprint 1b
    // solo i primi 100: con disconnessioni lunghe durante un picco il resto andava perso).
    const missed: StoredMessage[] = [];
    if (lastSeq !== null) {
      for (let from = lastSeq; ; ) {
        const page = this.overlays.missedSince(overlay.id, from, REPLAY_PAGE);
        missed.push(...page);
        if (page.length < REPLAY_PAGE || missed.length >= MAX_REPLAY) break;
        from = page[page.length - 1]!.seq;
      }
    }
    this.send(ws, { type: 'welcome', protocol: OVERLAY_PROTOCOL_VERSION, overlayId: overlay.id, overlayName: overlay.name, kind: overlay.kind, currentSeq: current, replayed: missed.length });
    for (const m of this.onWelcome?.(overlay.id) ?? []) this.send(ws, m);
    for (const m of missed) this.send(ws, { type: 'event', seq: m.seq, payload: m.payload });
    if (missed.length) this.log.info({ overlayId: overlay.id, replayed: missed.length }, 'Overlay riconnesso: eventi persi rimandati');
    this.onClientsChange?.(overlay.id, set.size);
    return client;
  }

  private remove(c: Client) {
    const set = this.clients.get(c.overlayId);
    if (!set) return;
    set.delete(c);
    if (!set.size) this.clients.delete(c.overlayId);
    this.syncPing();
    this.onClientsChange?.(c.overlayId, set.size);
  }

  /** Invia un messaggio già persistito a tutte le sorgenti connesse di un overlay. */
  /** Messaggio non numerato (configurazione, stato) a tutte le sorgenti di un overlay. */
  sendTo(overlayId: string, msg: OverlayServerMessage): number {
    const set = this.clients.get(overlayId);
    if (!set) return 0;
    for (const c of set) this.send(c.ws, msg);
    return set.size;
  }

  connectedOverlayIds(): string[] {
    return [...this.clients.keys()];
  }

  push(overlayId: string, seq: number, payload: OverlayPayload): number {
    const set = this.clients.get(overlayId);
    if (!set) return 0;
    for (const c of set) this.send(c.ws, { type: 'event', seq, payload });
    return set.size;
  }

  /** Chiude tutte le connessioni di un overlay (token rigenerato o revocato, overlay eliminato). */
  disconnect(overlayId: string, code: number = OVERLAY_CLOSE.revoked, reason = 'revoked'): void {
    for (const c of this.clients.get(overlayId) ?? []) {
      this.send(c.ws, { type: 'error', code: 'revoked', message: 'URL revocato: copia il nuovo URL dalla dashboard' });
      c.ws.close(code, reason);
    }
  }

  count(overlayId?: string): number {
    if (overlayId) return this.clients.get(overlayId)?.size ?? 0;
    let n = 0;
    for (const s of this.clients.values()) n += s.size;
    return n;
  }

  private ping() {
    const t = Date.now();
    for (const set of this.clients.values()) {
      for (const c of set) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        try {
          c.ws.ping();
        } catch {
          /* */
        }
        // Ping applicativo: il browser non vede i ping WebSocket, ma deve accorgersi di una connessione morta.
        this.send(c.ws, { type: 'ping', t });
      }
    }
  }

  close(): void {
    this.pingTask?.cancel();
    this.pingTask = null;
    for (const set of this.clients.values()) for (const c of set) c.ws.close(OVERLAY_CLOSE.shutdown, 'shutdown');
    this.clients.clear();
  }
}
