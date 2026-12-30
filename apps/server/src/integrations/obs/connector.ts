import { createHash } from 'node:crypto';
import type { Connector, ConnectorContext } from '../../core/integrations.ts';
import type { IntegrationConfigStore } from '../config-store.ts';
import { SentRegistry, currentOrigin, type StreamForgeOrigin } from '../../core/origin.ts';

/**
 * OBS Studio tramite il plugin obs-websocket 5.x (integrato in OBS 28+), dal server Umbrel al PC
 * con OBS nella stessa rete (porta 4455). Autenticazione challenge/salt del protocollo v5:
 * secret = b64(sha256(password + salt)), auth = b64(sha256(secret + challenge)).
 */

interface ObsConfig {
  host: string;
  port: number;
  enabled: boolean;
}

const DEFAULT: ObsConfig = { host: '', port: 4455, enabled: false };
const b64sha = (s: string) => createHash('sha256').update(s).digest('base64');

export function obsAuth(password: string, salt: string, challenge: string): string {
  return b64sha(b64sha(password + salt) + challenge);
}

// EventSubscription: General (1) | Scenes (4) | Outputs (64) | SceneItems (128) | MediaInputs (256)
const EVENT_SUBS = 1 | 4 | 64 | 128 | 256;

/** OBS ha rifiutato la richiesta, o non è partita. Un timeout o una connessione caduta non lo provano. */
class ObsRefused extends Error {}

/** Avvio o arresto di diretta o registrazione chiesto da un'automazione, finché OBS non ne annuncia l'esito. */
interface OutputRequest {
  output: string;
  stop: boolean;
  origin: StreamForgeOrigin;
  /** OBS a cui è stata chiesta: un altro computer non ne annuncia l'esito. */
  address: string;
  /** Oltre non si attende più: un minuto, o un'ora se OBS ha accettato (l'esito può seguire il ritardo dello stream, al massimo 30 minuti). */
  until: number;
}

export class ObsConnector implements Connector {
  manifest = { id: 'obs', name: 'OBS Studio', capabilities: ['events:scene_changed', 'events:streaming', 'events:recording', 'actions:obs.request'] };
  private readonly cfg: IntegrationConfigStore;
  private ctx: ConnectorContext | null = null;
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  /** Cambi di scena chiesti da un'automazione: l'evento scene_changed che ne deriva ne porta l'origine. */
  private readonly sceneRequests = new SentRegistry();
  private outputRequests: OutputRequest[] = [];
  private address = '';
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private reqSeq = 0;
  private identified = false;
  version: string | null = null;

  constructor(cfg: IntegrationConfigStore) {
    this.cfg = cfg;
  }

  config(): ObsConfig {
    return this.cfg.get('obs', DEFAULT);
  }

  info() {
    const c = this.config();
    return { account: c.host ? `${c.host}:${c.port}${this.version ? ` · obs-websocket ${this.version}` : ''}` : null, configured: !!c.host && c.enabled };
  }

  save(c: { host: string; port: number; enabled: boolean; password?: string | null }): void {
    this.cfg.set('obs', { host: c.host, port: c.port, enabled: c.enabled });
    if (c.password !== undefined) this.cfg.setSecret('obs', 'password', c.password || null);
  }

  async start(ctx: ConnectorContext): Promise<void> {
    this.ctx = ctx;
    this.stopped = false;
    const c = this.config();
    if (!c.enabled || !c.host) {
      ctx.setStatus('disabled', 'Non configurato');
      return;
    }
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close(1000);
    this.ws = null;
    this.failAll('OBS disconnesso');
  }

  private failAll(msg: string) {
    // OBS può annunciare l'esito dopo il ricollegamento, o averlo fatto mentre non eravamo collegati: si attende ancora, ma non per sempre.
    const until = Date.now() + 60_000;
    for (const r of this.outputRequests) r.until = Math.min(r.until, until);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(msg));
      this.pending.delete(id);
    }
  }

  private connect() {
    if (this.stopped) return;
    const c = this.config();
    this.identified = false;
    this.address = `${c.host}:${c.port}`;
    this.ctx?.setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://${c.host}:${c.port}`, ['obswebsocket.json']);
    } catch (e) {
      this.ctx?.setStatus('error', e instanceof Error ? e.message : String(e));
      return;
    }
    this.ws = ws;
    ws.onmessage = (m) => {
      let msg: { op: number; d: Record<string, unknown> };
      try {
        msg = JSON.parse(String(m.data));
      } catch {
        return;
      }
      if (msg.op === 0) {
        this.version = String(msg.d.obsWebSocketVersion ?? '');
        const auth = msg.d.authentication as { challenge: string; salt: string } | undefined;
        const password = this.cfg.secret('obs', 'password');
        if (auth && !password) {
          this.ctx?.setStatus('needs_auth', 'OBS richiede una password: impostala nelle integrazioni');
          ws.close(1000);
          return;
        }
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: EVENT_SUBS, ...(auth ? { authentication: obsAuth(password!, auth.salt, auth.challenge) } : {}) } }));
      } else if (msg.op === 2) {
        this.identified = true;
        this.attempt = 0;
        this.ctx?.setStatus('connected');
        this.ctx?.emit({ type: 'connection', data: { state: 'connected' } });
      } else if (msg.op === 5) this.onEvent(String(msg.d.eventType), (msg.d.eventData ?? {}) as Record<string, unknown>);
      else if (msg.op === 7) {
        const id = String(msg.d.requestId);
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        clearTimeout(p.timer);
        const st = msg.d.requestStatus as { result: boolean; code: number; comment?: string };
        if (st.result) p.resolve(msg.d.responseData ?? {});
        else p.reject(new ObsRefused(`OBS: ${st.comment ?? `errore ${st.code}`}`));
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const was = this.identified;
      this.identified = false;
      this.failAll('Connessione a OBS chiusa');
      if (was) this.ctx?.emit({ type: 'connection', data: { state: 'disconnected' } });
      if (this.stopped) return;
      // 4009 = autenticazione fallita: inutile riprovare a raffica.
      if (ev.code === 4009) {
        this.ctx?.setStatus('needs_auth', 'Password di OBS errata');
        return;
      }
      const delay = Math.min(30_000, 1000 * 2 ** this.attempt++);
      this.ctx?.setStatus('connecting', `OBS non raggiungibile, nuovo tentativo tra ${Math.round(delay / 1000)} s`);
      this.retryTimer = setTimeout(() => this.connect(), delay);
      this.retryTimer.unref();
    };
    ws.onerror = () => undefined;
  }

  /**
   * Origine di un avvio o arresto annunciato da OBS: la richiesta ancora aperta per quell'uscita. Un avvio può finire anche in un arresto
   * (connessione non riuscita); un arresto non spiega un avvio.
   */
  private outputOrigin(output: string, active: boolean): { __origin?: StreamForgeOrigin } {
    const now = Date.now();
    this.outputRequests = this.outputRequests.filter((r) => now <= r.until);
    const i = this.outputRequests.findIndex((r) => r.output === output && r.address === this.address && !(r.stop && active));
    return i < 0 ? {} : { __origin: this.outputRequests.splice(i, 1)[0]!.origin };
  }

  private onEvent(type: string, d: Record<string, unknown>) {
    const at = Date.now();
    switch (type) {
      case 'CurrentProgramSceneChanged': {
        const scene = String(d.sceneName ?? '');
        const own = this.sceneRequests.match(null, scene, true);
        this.ctx?.emit({ type: 'scene_changed', sourceId: `scene:${at}:${String(d.sceneName)}`, data: own ? { scene, __origin: own } : { scene } });
        break;
      }
      case 'StreamStateChanged':
        if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' || d.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') this.ctx?.emit({ type: 'streaming', data: { state: d.outputActive ? 'started' : 'stopped', ...this.outputOrigin('Stream', d.outputActive === true) } });
        break;
      case 'RecordStateChanged':
        if (d.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' || d.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') this.ctx?.emit({ type: 'recording', data: { state: d.outputActive ? 'started' : 'stopped', path: String(d.outputPath ?? ''), ...this.outputOrigin('Record', d.outputActive === true) } });
        break;
    }
  }

  request<T = Record<string, unknown>>(requestType: string, requestData: Record<string, unknown> = {}, timeoutMs = 8000): Promise<T> {
    const ws = this.ws;
    if (!ws || !this.identified) return Promise.reject(new ObsRefused('OBS non collegato'));
    const requestId = `sf${++this.reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`OBS non ha risposto a ${requestType}`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject, timer });
      ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  async invoke(action: string, p: Record<string, unknown>): Promise<unknown> {
    if (action !== 'obs.request') throw new Error(`Azione non supportata: ${action}`);
    const type = String(p.requestType ?? '');
    if (!/^[A-Za-z]{2,60}$/.test(type)) throw new Error('requestType non valido');
    const data = (p.requestData as Record<string, unknown>) ?? {};
    const origin = currentOrigin();
    const out = /^(Start|Stop|Toggle)(Stream|Record)$/.exec(type);
    if (origin && out) {
      const r: OutputRequest = { output: out[2]!, stop: out[1] === 'Stop', origin, address: this.address, until: Date.now() + 60_000 };
      this.outputRequests = [...this.outputRequests.filter((x) => Date.now() <= x.until), r];
      try {
        const res = await this.request(type, data);
        r.until = Date.now() + 3600_000;
        return res;
      } catch (e) {
        if (e instanceof ObsRefused) this.outputRequests = this.outputRequests.filter((x) => x !== r);
        throw e;
      }
    }
    if (!origin || type !== 'SetCurrentProgramScene') return this.request(type, data);
    const ref = this.sceneRequests.begin(String(data.sceneName ?? ''), origin);
    try {
      return await this.request(type, data);
    } catch (e) {
      if (e instanceof ObsRefused) this.sceneRequests.cancel(ref);
      throw e;
    }
  }

  async test(): Promise<{ ok: boolean; detail: string }> {
    try {
      const v = await this.request<{ obsVersion: string; obsWebSocketVersion: string }>('GetVersion');
      return { ok: true, detail: `OBS ${v.obsVersion}, obs-websocket ${v.obsWebSocketVersion}` };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}
