import type { Connector, ConnectorContext } from '../../core/integrations.ts';
import { OutboundHttp } from '../../core/net/outbound.ts';
import { SentRegistry, currentOrigin, freshOrigin } from '../../core/origin.ts';
import type { IntegrationConfigStore } from '../config-store.ts';

/**
 * Integrazione Twitch (API ufficiali):
 * - Accesso: OAuth Device Code Flow con il Client ID di un'applicazione "Public" registrata
 *   dall'utente su dev.twitch.tv. Nessun redirect né URL pubblico: adatto a Umbrel in LAN.
 * - Eventi: EventSub via WebSocket (nessun callback pubblico necessario).
 * - Azioni: Helix (chat, annunci, shoutout, moderazione, titolo/categoria, marker, clip,
 *   ricompense dei punti canale e stato dei riscatti).
 * Twitch consente di modificare/completare solo i riscatti delle ricompense create con lo
 * stesso Client ID: per le altre la richiesta fallisce e l'errore viene riportato.
 */

export const TWITCH_SCOPES = [
  'user:read:chat',
  'user:write:chat',
  'moderator:read:followers',
  'channel:read:subscriptions',
  'bits:read',
  'channel:read:redemptions',
  'channel:manage:redemptions',
  'moderator:manage:announcements',
  'moderator:manage:shoutouts',
  'moderator:manage:banned_users',
  'moderator:manage:chat_messages',
  // M3: avvisi formali. I token autorizzati prima non l'hanno: solo chat.warn fallisce, con un messaggio chiaro.
  'moderator:manage:warnings',
  'channel:manage:broadcast',
  'clips:edit',
  'channel:read:hype_train',
  'channel:read:polls',
  'channel:read:predictions',
  'channel:read:ads',
  'moderator:read:shoutouts',
];

export interface TwitchEndpoints {
  id: string;
  api: string;
  eventsub: string;
}

export const TWITCH_ENDPOINTS: TwitchEndpoints = { id: 'https://id.twitch.tv', api: 'https://api.twitch.tv/helix', eventsub: 'wss://eventsub.wss.twitch.tv/ws' };

interface TwitchConfig {
  clientId: string;
  userId: string;
  login: string;
  displayName: string;
  scopes: string[];
}

const DEFAULT_CONFIG: TwitchConfig = { clientId: '', userId: '', login: '', displayName: '', scopes: [] };

/** Tipi EventSub sottoscritti: versione e condizione. */
function subscriptions(uid: string): { type: string; version: string; condition: Record<string, string> }[] {
  const b = { broadcaster_user_id: uid };
  return [
    { type: 'channel.follow', version: '2', condition: { ...b, moderator_user_id: uid } },
    { type: 'channel.subscribe', version: '1', condition: b },
    { type: 'channel.subscription.message', version: '1', condition: b },
    { type: 'channel.subscription.gift', version: '1', condition: b },
    { type: 'channel.cheer', version: '1', condition: b },
    { type: 'channel.raid', version: '1', condition: { to_broadcaster_user_id: uid } },
    { type: 'channel.channel_points_custom_reward_redemption.add', version: '1', condition: b },
    { type: 'channel.chat.message', version: '1', condition: { ...b, user_id: uid } },
    { type: 'stream.online', version: '1', condition: b },
    { type: 'stream.offline', version: '1', condition: b },
    { type: 'channel.ban', version: '1', condition: b },
    { type: 'channel.hype_train.begin', version: '1', condition: b },
    { type: 'channel.poll.begin', version: '1', condition: b },
    { type: 'channel.prediction.begin', version: '1', condition: b },
    { type: 'channel.shoutout.receive', version: '1', condition: { ...b, moderator_user_id: uid } },
    { type: 'channel.ad_break.begin', version: '1', condition: b },
  ];
}

type Ev = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/**
 * Canale su cui è avvenuto il riscatto, come lo dichiara la notifica (id utente Twitch: solo cifre). Se manca o non è valido si omette:
 * l'account collegato in questo momento non prova a quale canale appartiene una notifica e non lo sostituisce mai.
 */
const broadcasterOf = (e: Ev): { broadcasterId?: string } => (typeof e.broadcaster_user_id === 'string' && /^[1-9]\d{0,19}$/.test(e.broadcaster_user_id) ? { broadcasterId: e.broadcaster_user_id } : {});

/**
 * Istante del riscatto dichiarato dalla notifica (RFC 3339 in UTC), conservato com'è. Se manca o non ha questa forma si omette: l'ora di
 * ricezione non lo sostituisce mai. Chi lo usa verifica anche che la data esista.
 */
const redeemedAtOf = (e: Ev): { redeemedAt?: string } => (typeof e.redeemed_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/.test(e.redeemed_at) && !Number.isNaN(Date.parse(e.redeemed_at)) ? { redeemedAt: e.redeemed_at } : {});

/** Traduce una notifica EventSub nell'evento normalizzato dell'Event Bus (null = ignorata). */
export function mapNotification(type: string, e: Ev, messageId: string, selfId: string): Parameters<ConnectorContext['emit']>[0] | null {
  const user = (p: string) => (e[`${p}_id`] ? { id: str(e[`${p}_id`]), login: str(e[`${p}_login`]), displayName: str(e[`${p}_name`]) || str(e[`${p}_login`]) } : null);
  const base = { sourceId: messageId };
  switch (type) {
    case 'channel.follow':
      return { ...base, type: 'follow', user: user('user'), occurredAt: str(e.followed_at) || undefined };
    case 'channel.subscribe':
      // I sub regalati arrivano anche come channel.subscription.gift: qui restano marcati isGift.
      return { ...base, type: 'sub', user: user('user'), data: { tier: str(e.tier), isGift: e.is_gift === true, months: 1 } };
    case 'channel.subscription.message': {
      const msg = (e.message as { text?: string } | undefined)?.text ?? null;
      return { ...base, type: 'resub', user: user('user'), message: msg, data: { tier: str(e.tier), months: Number(e.cumulative_months ?? 0), streak: Number(e.streak_months ?? 0) } };
    }
    case 'channel.subscription.gift':
      return { ...base, type: 'gift_sub', user: e.is_anonymous ? { id: 'anonymous', login: 'anonymous', displayName: 'Anonimo' } : user('user'), data: { tier: str(e.tier), count: Number(e.total ?? 1), cumulative: Number(e.cumulative_total ?? 0) } };
    case 'channel.cheer':
      return { ...base, type: 'bits', user: e.is_anonymous ? { id: 'anonymous', login: 'anonymous', displayName: 'Anonimo' } : user('user'), amount: { value: Number(e.bits ?? 0), currency: 'BIT' }, message: str(e.message) || null };
    case 'channel.raid':
      return { ...base, type: 'raid', user: user('from_broadcaster_user'), data: { viewers: Number(e.viewers ?? 0) } };
    case 'channel.channel_points_custom_reward_redemption.add': {
      const r = (e.reward ?? {}) as { id?: string; title?: string; cost?: number };
      return { ...base, type: 'channel_points', user: user('user'), message: str(e.user_input) || null, data: { rewardId: str(r.id), rewardTitle: str(r.title), rewardCost: Number(r.cost ?? 0), redemptionId: str(e.id), redemptionStatus: str(e.status), ...broadcasterOf(e), ...redeemedAtOf(e) } };
    }
    case 'channel.chat.message': {
      const badges = (Array.isArray(e.badges) ? e.badges : []) as { set_id: string }[];
      const roles = new Set<string>();
      for (const b of badges) {
        if (b.set_id === 'broadcaster') roles.add('broadcaster');
        if (b.set_id === 'moderator') roles.add('moderator');
        if (b.set_id === 'vip') roles.add('vip');
        if (b.set_id === 'subscriber' || b.set_id === 'founder') roles.add('subscriber');
      }
      if (str(e.chatter_user_id) === selfId) roles.add('broadcaster');
      const m = (e.message ?? {}) as { text?: string; fragments?: { type?: string }[] };
      const text = m.text ?? '';
      const emotes = Array.isArray(m.fragments) ? m.fragments.filter((f) => f?.type === 'emote').length : 0;
      return { ...base, type: 'chat_message', user: user('chatter_user'), message: text.slice(0, 2000), data: { messageId: str(e.message_id), roles: [...roles], color: str(e.color), emotes, replyTo: (e.reply as { parent_message_id?: string } | null)?.parent_message_id ?? null } };
    }
    case 'stream.online':
      return { ...base, type: 'stream_online', user: user('broadcaster_user'), occurredAt: str(e.started_at) || undefined, data: { streamType: str(e.type) } };
    case 'stream.offline':
      return { ...base, type: 'stream_offline', user: user('broadcaster_user') };
    case 'channel.ban':
      return { ...base, type: e.is_permanent ? 'ban' : 'timeout', user: user('user'), message: str(e.reason) || null, data: { moderator: str(e.moderator_user_login), endsAt: str(e.ends_at) } };
    case 'channel.hype_train.begin':
      return { ...base, type: 'hype_train', user: null, data: { level: Number(e.level ?? 1), total: Number(e.total ?? 0), goal: Number(e.goal ?? 0) } };
    case 'channel.poll.begin':
      return { ...base, type: 'poll', user: null, message: str(e.title), data: { pollId: str(e.id) } };
    case 'channel.prediction.begin':
      return { ...base, type: 'prediction', user: null, message: str(e.title), data: { predictionId: str(e.id) } };
    case 'channel.shoutout.receive':
      return { ...base, type: 'shoutout', user: user('from_broadcaster_user'), data: { viewers: Number(e.viewer_count ?? 0) } };
    case 'channel.ad_break.begin':
      return { ...base, type: 'ad_break', user: null, data: { durationSec: Number(e.duration_seconds ?? 0), automatic: e.is_automatic === true } };
  }
  return null;
}

export class TwitchError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class TwitchConnector implements Connector {
  manifest = {
    id: 'twitch',
    name: 'Twitch',
    capabilities: [
      'events:follow',
      'events:sub',
      'events:resub',
      'events:gift_sub',
      'events:bits',
      'events:raid',
      'events:channel_points',
      'events:chat_message',
      ...['chat.send', 'chat.announce', 'chat.shoutout', 'chat.timeout', 'chat.ban', 'chat.unban', 'chat.warn', 'chat.delete_message', 'twitch.set_title', 'twitch.set_game', 'twitch.marker', 'twitch.clip', 'twitch.redemption_status', 'twitch.reward_state', 'twitch.rewards', 'twitch.create_reward'].map((a) => `actions:${a}`),
    ],
  };
  private readonly cfg: IntegrationConfigStore;
  private readonly ep: TwitchEndpoints;
  private ctx: ConnectorContext | null = null;
  private ws: WebSocket | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private validateTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = true;
  private keepaliveMs = 15_000;
  private seen = new Set<string>();
  /**
   * Messaggi inviati da StreamForge (per id e, finché Twitch non risponde, per impronta): la loro
   * eco in chat riceve `isBot` e l'origine (`__origin`) per la protezione dai cicli.
   */
  private readonly sent = new SentRegistry();
  private device: { deviceCode: string; userCode: string; uri: string; expiresAt: number; interval: number } | null = null;

  private readonly outbound: OutboundHttp;

  /**
   * Richieste HTTP verso Twitch tramite il client in uscita comune (timeout, limite di
   * dimensione, statistiche). Politica `trusted`: gli endpoint sono fissi nel codice (o il server
   * simulato dei test), non arrivano dall'utente.
   */
  private async fx(url: string, init: { method?: string; headers?: Record<string, string>; body?: string | URLSearchParams; signal?: AbortSignal }) {
    const r = await this.outbound.request({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body === undefined ? null : String(init.body), policy: 'trusted', timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024, signal: init.signal });
    return { ok: r.ok, status: r.status, json: async () => r.json(), text: async () => r.text() };
  }

  constructor(cfg: IntegrationConfigStore, endpoints: TwitchEndpoints = TWITCH_ENDPOINTS, outbound: OutboundHttp = new OutboundHttp()) {
    this.outbound = outbound;
    this.cfg = cfg;
    this.ep = endpoints;
  }

  config(): TwitchConfig {
    return this.cfg.get('twitch', DEFAULT_CONFIG);
  }

  info() {
    const c = this.config();
    return { account: c.displayName || null, configured: !!c.clientId };
  }

  // --- Autorizzazione (Device Code Flow) ------------------------------------------
  setClientId(clientId: string): void {
    this.cfg.set('twitch', { ...this.config(), clientId });
  }

  async startDeviceFlow(): Promise<{ userCode: string; verificationUri: string; expiresIn: number }> {
    const c = this.config();
    if (!c.clientId) throw new TwitchError(400, 'Imposta prima il Client ID dell’applicazione Twitch');
    const res = await this.fx(`${this.ep.id}/oauth2/device`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.clientId, scopes: TWITCH_SCOPES.join(' ') }), signal: AbortSignal.timeout(10_000) });
    const j = (await res.json().catch(() => ({}))) as { device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; interval?: number; message?: string };
    if (!res.ok || !j.device_code) throw new TwitchError(res.status, `Twitch ha rifiutato la richiesta: ${j.message ?? res.status}. Il Client ID deve essere di un'app di tipo "Public".`);
    this.device = { deviceCode: j.device_code, userCode: j.user_code ?? '', uri: j.verification_uri ?? 'https://www.twitch.tv/activate', expiresAt: Date.now() + (j.expires_in ?? 1800) * 1000, interval: Math.max(1, j.interval ?? 5) };
    return { userCode: this.device.userCode, verificationUri: this.device.uri, expiresIn: j.expires_in ?? 1800 };
  }

  /** Controlla se l'utente ha completato l'autorizzazione. */
  async pollDeviceFlow(): Promise<{ status: 'pending' | 'authorized' | 'expired' | 'denied' | 'none'; account?: string }> {
    if (!this.device) return { status: 'none' };
    if (Date.now() > this.device.expiresAt) {
      this.device = null;
      return { status: 'expired' };
    }
    const c = this.config();
    const res = await this.fx(`${this.ep.id}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.clientId, scopes: TWITCH_SCOPES.join(' '), device_code: this.device.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }), signal: AbortSignal.timeout(10_000) });
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string[]; message?: string };
    if (!res.ok) {
      if (/pending/i.test(j.message ?? '')) return { status: 'pending' };
      this.device = null;
      return { status: /denied/i.test(j.message ?? '') ? 'denied' : 'expired' };
    }
    this.device = null;
    this.cfg.setSecret('twitch', 'access', j.access_token ?? null);
    this.cfg.setSecret('twitch', 'refresh', j.refresh_token ?? null);
    const me = await this.helix<{ data: { id: string; login: string; display_name: string }[] }>('GET', '/users');
    const u = me.data[0];
    if (!u) throw new TwitchError(500, 'Utente Twitch non trovato');
    this.cfg.set('twitch', { ...this.config(), userId: u.id, login: u.login, displayName: u.display_name, scopes: j.scope ?? TWITCH_SCOPES });
    return { status: 'authorized', account: u.display_name };
  }

  disconnect(): void {
    void this.revoke();
    this.cfg.setSecret('twitch', 'access', null);
    this.cfg.setSecret('twitch', 'refresh', null);
    this.cfg.set('twitch', { ...this.config(), userId: '', login: '', displayName: '', scopes: [] });
  }

  private async revoke(): Promise<void> {
    const t = this.cfg.secret('twitch', 'access');
    const c = this.config();
    if (!t || !c.clientId) return;
    await this.fx(`${this.ep.id}/oauth2/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.clientId, token: t }), signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  }

  private async refresh(): Promise<boolean> {
    const c = this.config();
    const rt = this.cfg.secret('twitch', 'refresh');
    if (!rt || !c.clientId) return false;
    // Client "Public": il refresh non usa il client secret.
    const res = await this.fx(`${this.ep.id}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: c.clientId, grant_type: 'refresh_token', refresh_token: rt }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res || !res.ok) return false;
    const j = (await res.json()) as { access_token?: string; refresh_token?: string };
    if (!j.access_token) return false;
    this.cfg.setSecret('twitch', 'access', j.access_token);
    if (j.refresh_token) this.cfg.setSecret('twitch', 'refresh', j.refresh_token);
    return true;
  }

  async helix<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const c = this.config();
    const token = this.cfg.secret('twitch', 'access');
    if (!token) throw new TwitchError(401, 'Twitch non autorizzato');
    const res = await this.fx(`${this.ep.api}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'client-id': c.clientId, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (res.status === 401 && !retried && (await this.refresh())) return this.helix<T>(method, path, body, true);
    if (res.status === 429) throw new TwitchError(429, 'Limite di richieste Twitch raggiunto');
    const text = await res.text();
    const j = text ? (JSON.parse(text) as T & { message?: string }) : ({} as T & { message?: string });
    if (!res.ok) throw new TwitchError(res.status, `Twitch: ${j.message ?? `HTTP ${res.status}`}`);
    return j;
  }

  /** Token salvato, solo se l'account collegato in questo momento è `userId`. */
  private tokenFor(userId: string): string {
    const linked = this.config().userId;
    const token = this.cfg.secret('twitch', 'access');
    if (!linked || !token) throw new TwitchError(401, 'Twitch non autorizzato: nessun account collegato');
    if (linked !== userId) throw new TwitchError(403, 'L’account Twitch collegato non è quello del canale richiesto');
    return token;
  }

  /** A chi appartiene un token secondo Twitch; `null` se non è più valido. */
  private async tokenOwner(token: string): Promise<string | null> {
    const res = await this.fx(`${this.ep.id}/oauth2/validate`, { headers: { authorization: `OAuth ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 401) return null;
    const j = (await res.json().catch(() => null)) as { user_id?: unknown; scopes?: unknown } | null;
    if (!res.ok || typeof j?.user_id !== 'string' || !j.user_id) throw new TwitchError(res.ok ? 502 : res.status, 'Twitch non ha confermato a quale account appartiene l’autorizzazione');
    if (Array.isArray(j.scopes) && !j.scopes.includes('channel:manage:redemptions')) throw new TwitchError(403, 'L’autorizzazione Twitch non comprende la gestione dei riscatti: ricollega Twitch in Integrazioni');
    return j.user_id;
  }

  /**
   * Richiesta Helix inviata solo con un token che Twitch attribuisce a `userId` (D-89). Account salvato e token si scrivono in momenti
   * diversi (durante un collegamento il token nuovo arriva prima del nome): confrontare la sola configurazione non basta.
   * Tra l'ultimo controllo e la partenza della richiesta non ci sono attese: `helix` legge lo stesso token appena verificato.
   * Come in `helix`, dopo un 401 (richiesta non eseguita) un solo rinnovo; ogni altro errore, timeout compreso, non si ripete.
   */
  private async helixAs<T>(userId: string, method: string, path: string, body?: unknown): Promise<T> {
    let renewed = false;
    for (let i = 0; i < 4; i++) {
      const token = this.tokenFor(userId);
      const owner = await this.tokenOwner(token);
      if (this.tokenFor(userId) !== token) continue; // sostituito nel frattempo: si verifica quello nuovo
      if (owner !== null && owner !== userId) throw new TwitchError(403, 'L’autorizzazione Twitch appartiene a un altro account: nessuna richiesta inviata');
      if (owner !== null) {
        try {
          return await this.helix<T>(method, path, body, true);
        } catch (e) {
          if (!(e instanceof TwitchError && e.status === 401) || renewed) throw e;
        }
      }
      if (renewed) break;
      renewed = true;
      // Se il token è già cambiato (rinnovo di un'altra richiesta) si verifica quello, senza rinnovare di nuovo.
      if (this.tokenFor(userId) === token && !(await this.refresh()) && this.tokenFor(userId) === token) break;
    }
    throw new TwitchError(401, 'Autorizzazione Twitch non valida: ricollega Twitch in Integrazioni');
  }

  // --- Connettore ---------------------------------------------------------------------
  async start(ctx: ConnectorContext): Promise<void> {
    this.ctx = ctx;
    this.stopped = false;
    const c = this.config();
    if (!c.clientId || !this.cfg.secret('twitch', 'access') || !c.userId) {
      ctx.setStatus(c.clientId ? 'needs_auth' : 'disabled', c.clientId ? 'Autorizza StreamForge su Twitch' : 'Non configurato');
      return;
    }
    this.connect(this.ep.eventsub);
    this.validateTimer = setInterval(() => void this.validate(), 3600_000);
    this.validateTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.validateTimer) clearInterval(this.validateTimer);
    this.ws?.close();
    this.ws = null;
  }

  private async validate(): Promise<void> {
    const t = this.cfg.secret('twitch', 'access');
    if (!t) return;
    const res = await this.fx(`${this.ep.id}/oauth2/validate`, { headers: { authorization: `OAuth ${t}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (res?.status === 401 && !(await this.refresh())) this.ctx?.setStatus('needs_auth', 'Autorizzazione scaduta o revocata: ricollega Twitch');
  }

  private armKeepalive() {
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
    this.keepaliveTimer = setTimeout(() => this.ws?.close(4000, 'keepalive'), this.keepaliveMs + 5000);
    this.keepaliveTimer.unref();
  }

  private connect(url: string, reconnecting = false) {
    if (this.stopped) return;
    this.ctx?.setStatus('connecting');
    const ws = new WebSocket(url);
    const old = reconnecting ? this.ws : null;
    this.ws = ws;
    ws.onmessage = (m) => {
      this.armKeepalive();
      let msg: { metadata?: { message_id?: string; message_type?: string; subscription_type?: string }; payload?: { session?: { id: string; keepalive_timeout_seconds?: number; reconnect_url?: string }; event?: Ev; subscription?: { type: string; status?: string } } };
      try {
        msg = JSON.parse(String(m.data));
      } catch {
        return;
      }
      const t = msg.metadata?.message_type;
      if (t === 'session_welcome') {
        const s = msg.payload!.session!;
        this.keepaliveMs = (s.keepalive_timeout_seconds ?? 10) * 1000;
        this.attempt = 0;
        if (old) old.close(1000, 'reconnected');
        // Dopo un session_reconnect le sottoscrizioni restano valide: non si ricreano.
        if (!reconnecting) void this.subscribeAll(s.id);
        else this.ctx?.setStatus('connected');
      } else if (t === 'session_reconnect') {
        const u = msg.payload?.session?.reconnect_url;
        if (u && /^wss:\/\/|^ws:\/\//.test(u)) this.connect(u, true);
      } else if (t === 'notification') {
        const id = msg.metadata!.message_id!;
        // Twitch può consegnare due volte lo stesso messaggio: deduplica qui e sull'Event Bus.
        if (this.seen.has(id)) return;
        this.seen.add(id);
        if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-1000));
        const ev = mapNotification(msg.metadata!.subscription_type!, msg.payload!.event!, `ev:${id}`, this.config().userId);
        if (ev && ev.type === 'chat_message') {
          const own = this.sent.match(typeof ev.data?.messageId === 'string' ? ev.data.messageId : null, ev.message, !!ev.user?.id && ev.user.id === this.config().userId);
          if (own) ev.data = { ...ev.data, isBot: true, __origin: own };
        }
        if (ev) this.ctx?.emit(ev);
      } else if (t === 'revocation') {
        this.ctx?.log.warn({ type: msg.payload?.subscription?.type, status: msg.payload?.subscription?.status }, 'Sottoscrizione EventSub revocata');
        if (msg.payload?.subscription?.status === 'authorization_revoked') this.ctx?.setStatus('needs_auth', 'Autorizzazione revocata su Twitch');
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (ev.code === 4003 || ev.code === 4004) this.ctx?.log.warn({ code: ev.code }, 'EventSub: sessione chiusa');
      const delay = Math.min(60_000, 1000 * 2 ** this.attempt++) * (0.8 + Math.random() * 0.4);
      this.ctx?.setStatus('connecting', `Riconnessione tra ${Math.round(delay / 1000)} s`);
      this.retryTimer = setTimeout(() => this.connect(this.ep.eventsub), delay);
      this.retryTimer.unref();
    };
    ws.onerror = () => undefined;
  }

  private async subscribeAll(sessionId: string) {
    const uid = this.config().userId;
    const failed: string[] = [];
    for (const s of subscriptions(uid)) {
      try {
        await this.helix('POST', '/eventsub/subscriptions', { type: s.type, version: s.version, condition: s.condition, transport: { method: 'websocket', session_id: sessionId } });
      } catch (e) {
        if (e instanceof TwitchError && e.status === 409) continue;
        failed.push(s.type);
        this.ctx?.log.warn({ type: s.type, err: e instanceof Error ? e.message : String(e) }, 'Sottoscrizione EventSub non riuscita');
        if (e instanceof TwitchError && e.status === 401) {
          this.ctx?.setStatus('needs_auth', 'Autorizzazione Twitch non valida');
          return;
        }
      }
    }
    this.ctx?.setStatus(failed.length ? 'degraded' : 'connected', failed.length ? `Eventi non disponibili: ${failed.join(', ')}` : null);
  }

  // --- Azioni (Helix) ----------------------------------------------------------------
  async invoke(action: string, p: Record<string, unknown>): Promise<unknown> {
    const uid = this.config().userId;
    const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
    const userId = async (login: string) => {
      const l = login.replace(/^@/, '').toLowerCase();
      if (!/^\w{1,25}$/.test(l)) throw new TwitchError(400, `Utente non valido: ${login}`);
      const r = await this.helix<{ data: { id: string }[] }>('GET', `/users?${q({ login: l })}`);
      if (!r.data[0]) throw new TwitchError(404, `Utente Twitch non trovato: ${l}`);
      return r.data[0].id;
    };
    switch (action) {
      case 'chat.send': {
        const message = String(p.message ?? '').slice(0, 500);
        if (!message.trim()) return null;
        // Registrato prima dell'invio: l'eco può arrivare via EventSub prima della risposta HTTP.
        const ref = this.sent.begin(message, currentOrigin() ?? freshOrigin('other'));
        let r: { data: { is_sent: boolean; message_id?: string; drop_reason?: { message: string } }[] };
        try {
          r = await this.helix('POST', '/chat/messages', { broadcaster_id: uid, sender_id: uid, message, ...(p.replyTo ? { reply_parent_message_id: String(p.replyTo) } : {}) });
        } catch (e) {
          this.sent.cancel(ref);
          throw e;
        }
        if (r.data[0] && !r.data[0].is_sent) {
          this.sent.cancel(ref);
          throw new TwitchError(400, `Messaggio non inviato: ${r.data[0].drop_reason?.message ?? 'rifiutato da Twitch'}`);
        }
        this.sent.confirm(ref, r.data[0]?.message_id);
        return r.data[0] ?? null;
      }
      case 'chat.announce':
        return this.helix('POST', `/chat/announcements?${q({ broadcaster_id: uid, moderator_id: uid })}`, { message: String(p.message ?? '').slice(0, 500), color: String(p.color ?? 'primary') });
      case 'chat.shoutout':
        return this.helix('POST', `/chat/shoutouts?${q({ from_broadcaster_id: uid, to_broadcaster_id: await userId(String(p.user)), moderator_id: uid })}`);
      case 'chat.timeout':
      case 'chat.ban':
        return this.helix('POST', `/moderation/bans?${q({ broadcaster_id: uid, moderator_id: uid })}`, { data: { user_id: await userId(String(p.user)), ...(action === 'chat.timeout' ? { duration: Math.min(Math.max(Number(p.seconds ?? 60), 1), 1_209_600) } : {}), ...(p.reason ? { reason: String(p.reason).slice(0, 500) } : {}) } });
      case 'chat.unban':
        return this.helix('DELETE', `/moderation/bans?${q({ broadcaster_id: uid, moderator_id: uid, user_id: await userId(String(p.user)) })}`);
      case 'chat.warn': {
        const reason = String(p.reason ?? '').trim().slice(0, 500);
        if (!reason) throw new TwitchError(400, 'L’avviso richiede un motivo');
        if (!this.config().scopes.includes('moderator:manage:warnings')) throw new TwitchError(403, 'Per gli avvisi serve una nuova autorizzazione: ricollega Twitch in Integrazioni');
        return this.helix('POST', `/moderation/warnings?${q({ broadcaster_id: uid, moderator_id: uid })}`, { data: { user_id: await userId(String(p.user)), reason } });
      }
      case 'chat.delete_message':
        return this.helix('DELETE', `/moderation/chat?${q({ broadcaster_id: uid, moderator_id: uid, message_id: String(p.messageId) })}`);
      case 'twitch.set_title':
        return this.helix('PATCH', `/channels?${q({ broadcaster_id: uid })}`, { title: String(p.title).slice(0, 140) });
      case 'twitch.set_game': {
        const g = await this.helix<{ data: { id: string }[] }>('GET', `/games?${q({ name: String(p.game) })}`);
        if (!g.data[0]) throw new TwitchError(404, `Categoria non trovata: ${String(p.game)}`);
        return this.helix('PATCH', `/channels?${q({ broadcaster_id: uid })}`, { game_id: g.data[0].id });
      }
      case 'twitch.marker':
        return this.helix('POST', '/streams/markers', { user_id: uid, ...(p.description ? { description: String(p.description).slice(0, 140) } : {}) });
      case 'twitch.clip':
        return this.helix('POST', `/clips?${q({ broadcaster_id: uid })}`);
      case 'twitch.redemption_status': {
        const status = p.status === 'CANCELED' ? 'CANCELED' : 'FULFILLED';
        if (!p.rewardId || !p.redemptionId) throw new TwitchError(400, 'Riscatto non identificato (l’azione deve partire da un riscatto di punti canale)');
        // Il canale lo decide sempre chi chiama: `null` = account collegato, assente = errore (mai un ripiego silenzioso).
        if (p.broadcasterId !== null && (typeof p.broadcasterId !== 'string' || !p.broadcasterId)) throw new TwitchError(400, 'Canale del riscatto non indicato');
        const channel = p.broadcasterId ?? uid;
        return this.helixAs(channel, 'PATCH', `/channel_points/custom_rewards/redemptions?${q({ broadcaster_id: channel, reward_id: String(p.rewardId), id: String(p.redemptionId) })}`, { status });
      }
      case 'twitch.reward_state':
        return this.helix('PATCH', `/channel_points/custom_rewards?${q({ broadcaster_id: uid, id: String(p.rewardId) })}`, { is_enabled: p.enabled !== false, is_paused: p.paused === true });
      case 'twitch.rewards': {
        const all = await this.helix<{ data: { id: string; title: string; cost: number; is_enabled: boolean; is_paused: boolean; is_user_input_required: boolean }[] }>('GET', `/channel_points/custom_rewards?${q({ broadcaster_id: uid })}`);
        // Le ricompense modificabili da StreamForge sono solo quelle create con il suo Client ID.
        const own = await this.helix<{ data: { id: string }[] }>('GET', `/channel_points/custom_rewards?${q({ broadcaster_id: uid, only_manageable_rewards: 'true' })}`).catch(() => ({ data: [] }));
        const manageable = new Set(own.data.map((r) => r.id));
        return all.data.map((r) => ({ id: r.id, title: r.title, cost: r.cost, enabled: r.is_enabled, paused: r.is_paused, userInput: r.is_user_input_required, manageable: manageable.has(r.id) }));
      }
      case 'twitch.create_reward':
        return this.helix('POST', `/channel_points/custom_rewards?${q({ broadcaster_id: uid })}`, { title: String(p.title).slice(0, 45), cost: Math.max(1, Math.trunc(Number(p.cost ?? 100))), prompt: String(p.prompt ?? '').slice(0, 200), is_user_input_required: p.userInput === true, is_global_cooldown_enabled: Number(p.cooldownSec ?? 0) > 0, global_cooldown_seconds: Math.trunc(Number(p.cooldownSec ?? 0)), should_redemptions_skip_request_queue: false });
    }
    throw new TwitchError(400, `Azione non supportata: ${action}`);
  }
}
