import type { Connector, ConnectorContext } from '../../core/integrations.ts';
import { OutboundError, type OutboundHttp } from '../../core/net/outbound.ts';
import { SentRegistry, currentOrigin, freshOrigin } from '../../core/origin.ts';
import { RestoreHoldError } from '../../core/restore-holds.ts';
import type { IntegrationConfigStore } from '../config-store.ts';
import { type Exchange, type HeldReason, type HttpReply, TwitchRedemptions, twitchErrorMessage } from './redemptions.ts';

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

/** Twitch non ha eseguito la richiesta. Un errore di rete, un timeout o un 5xx non lo provano. */
const refused = (e: unknown): boolean => e instanceof TwitchError && e.status < 500;

/** Il riscatto ha una sospensione attiva dopo un ripristino (D-93)? Sincrona; un errore di lettura si propaga e impedisce l'invio. */
export type RedemptionHeld = (broadcasterId: string, redemptionId: string) => boolean;

/** Perché non si è potuto sapere a chi appartiene il token: la richiesta che lo avrebbe usato non è partita. */
function verificationFailure(e: unknown): HeldReason {
  if (e instanceof OutboundError) return e.code === 'timeout' ? 'verification_timeout' : e.code === 'rate_limited' ? 'local_rate_limit' : 'verification_failed';
  return e instanceof TwitchError && e.status === 403 ? 'verification_refused' : 'verification_failed';
}

/**
 * Autorizzazione OAuth attiva. L'identità dell'oggetto fa da generazione: collegamento, disconnessione e cambio di Client ID lo
 * sostituiscono, e chi ha in mano quello vecchio non può più leggere né scrivere credenziali. Un rinnovo non lo cambia.
 */
interface OAuthSession {
  /** Rinnovo in corso, condiviso da tutte le richieste della sessione. */
  refresh: Promise<boolean> | null;
}

/** Tentativo di autorizzazione (Device Code), indipendente dalla sessione attiva finché non riesce. */
interface LinkAttempt {
  clientId: string;
  deviceCode: string | null;
  expiresAt: number;
  polling: boolean;
}

/** Ciclo di vita EventSub: da `start` ad arresto o cambio di sessione. Le riconnessioni tecniche restano nello stesso ciclo. */
interface EventSubRun {
  ctx: ConnectorContext;
  session: OAuthSession;
  /** Connessione corrente; durante un `session_reconnect` in `sockets` c'è anche la precedente. */
  ws: WebSocket | null;
  sockets: Set<WebSocket>;
  /** Sessione EventSub a cui appartengono le sottoscrizioni in creazione; `null` se la connessione è caduta. */
  subscribing: object | null;
  keepaliveTimer: NodeJS.Timeout | null;
  retryTimer: NodeJS.Timeout | null;
  validateTimer: NodeJS.Timeout | null;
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
  private session: OAuthSession = { refresh: null };
  private link: LinkAttempt | null = null;
  private run: EventSubRun | null = null;
  private attempt = 0;
  private stopped = true;
  private keepaliveMs = 15_000;
  private seen = new Set<string>();
  /**
   * Messaggi inviati da StreamForge (per id e, finché Twitch non risponde, per impronta): la loro
   * eco in chat riceve `isBot` e l'origine (`__origin`) per la protezione dai cicli.
   */
  private readonly sent = new SentRegistry();
  /** Ban e timeout chiesti da un'automazione, per tipo, account collegato e id dell'utente: l'evento channel.ban che ne deriva ne porta l'origine. */
  private readonly bans = new SentRegistry({ pendingMs: 60_000, maxPending: 1000 });

  private readonly outbound: OutboundHttp;
  private readonly redemptionHeld: RedemptionHeld;

  /**
   * Richieste HTTP verso Twitch tramite il client in uscita comune (timeout, limite di
   * dimensione, statistiche). Politica `trusted`: gli endpoint sono fissi nel codice (o il server
   * simulato dei test), non arrivano dall'utente.
   */
  private async fx(url: string, init: { method?: string; headers?: Record<string, string>; body?: string | URLSearchParams; signal?: AbortSignal }) {
    const r = await this.outbound.request({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body === undefined ? null : String(init.body), policy: 'trusted', timeoutMs: 15_000, maxResponseBytes: 2 * 1024 * 1024, signal: init.signal });
    return { ok: r.ok, status: r.status, json: async () => r.json(), text: async () => r.text() };
  }

  /** `redemptionHeld` non ha un predefinito: chi costruisce il connettore non può dimenticare le sospensioni. */
  constructor(cfg: IntegrationConfigStore, endpoints: TwitchEndpoints, outbound: OutboundHttp, redemptionHeld: RedemptionHeld) {
    this.outbound = outbound;
    this.redemptionHeld = redemptionHeld;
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
  /** Un Client ID diverso rende inutilizzabile l'autorizzazione precedente: si toglie nella stessa transazione. */
  setClientId(clientId: string): void {
    if (this.config().clientId === clientId) return;
    this.saveUnlinked(clientId);
    this.ctx?.setStatus('needs_auth', 'Autorizza StreamForge su Twitch');
  }

  /** Un nuovo codice supera subito il tentativo precedente; la sessione attiva non cambia. */
  async startDeviceFlow(): Promise<{ userCode: string; verificationUri: string; expiresIn: number }> {
    const { clientId } = this.config();
    if (!clientId) throw new TwitchError(400, 'Imposta prima il Client ID dell’applicazione Twitch');
    const link: LinkAttempt = { clientId, deviceCode: null, expiresAt: 0, polling: false };
    this.link = link;
    try {
      const res = await this.fx(`${this.ep.id}/oauth2/device`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, scopes: TWITCH_SCOPES.join(' ') }), signal: AbortSignal.timeout(10_000) });
      const j = (await res.json().catch(() => ({}))) as { device_code?: string; user_code?: string; verification_uri?: string; expires_in?: number; message?: string };
      if (!res.ok || !j.device_code) throw new TwitchError(res.status, `Twitch ha rifiutato la richiesta: ${j.message ?? res.status}. Il Client ID deve essere di un'app di tipo "Public".`);
      if (this.link !== link) throw new TwitchError(409, 'Richiesta di collegamento superata: riprova');
      link.deviceCode = j.device_code;
      link.expiresAt = Date.now() + (j.expires_in ?? 1800) * 1000;
      return { userCode: j.user_code ?? '', verificationUri: j.verification_uri ?? 'https://www.twitch.tv/activate', expiresIn: j.expires_in ?? 1800 };
    } catch (e) {
      this.endLink(link);
      throw e;
    }
  }

  private endLink(link: LinkAttempt): void {
    if (this.link === link) this.link = null;
  }

  /** Controlla se l'utente ha completato l'autorizzazione. */
  async pollDeviceFlow(): Promise<{ status: 'pending' | 'authorized' | 'expired' | 'denied' | 'none'; account?: string }> {
    const link = this.link;
    if (!link?.deviceCode) return { status: 'none' };
    if (link.polling) return { status: 'pending' }; // un controllo è già in corso: il codice vale una volta sola
    if (Date.now() > link.expiresAt) {
      this.endLink(link);
      return { status: 'expired' };
    }
    link.polling = true;
    try {
      const res = await this.fx(`${this.ep.id}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: link.clientId, scopes: TWITCH_SCOPES.join(' '), device_code: link.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }), signal: AbortSignal.timeout(10_000) });
      const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string[]; message?: string };
      if (this.link !== link) return this.superseded();
      if (!res.ok) {
        if (/pending/i.test(j.message ?? '')) return { status: 'pending' };
        this.endLink(link);
        return { status: /denied/i.test(j.message ?? '') ? 'denied' : 'expired' };
      }
      return await this.completeLink(link, j);
    } finally {
      link.polling = false;
    }
  }

  /** Tentativo sostituito o annullato mentre Twitch rispondeva: il risultato si scarta, senza salvarlo né revocarlo. */
  private superseded(): { status: 'pending' | 'none' } {
    return { status: this.link ? 'pending' : 'none' };
  }

  /** Prima il profilo, letto con il token nuovo; poi account e token insieme. Fino al salvataggio vale la sessione precedente. */
  private async completeLink(link: LinkAttempt, j: { access_token?: string; refresh_token?: string; scope?: string[] }): Promise<{ status: 'pending' | 'authorized' | 'none'; account?: string }> {
    try {
      const access = j.access_token;
      if (!access) throw new TwitchError(502, 'Risposta di Twitch senza autorizzazione: riprova il collegamento');
      const me = await this.result<{ data?: { id: string; login: string; display_name: string }[] }>(await this.send(access, link.clientId, 'GET', '/users'));
      const u = me.data?.[0];
      if (!u?.id) throw new TwitchError(500, 'Utente Twitch non trovato');
      if (this.link !== link) return this.superseded();
      this.cfg.transaction(() => {
        this.cfg.setSecret('twitch', 'access', access);
        this.cfg.setSecret('twitch', 'refresh', j.refresh_token ?? null);
        this.cfg.set('twitch', { ...this.config(), userId: u.id, login: u.login, displayName: u.display_name, scopes: j.scope ?? TWITCH_SCOPES });
      });
      this.replaceSession();
      return { status: 'authorized', account: u.display_name };
    } finally {
      this.endLink(link); // il codice è stato consumato: dopo un errore serve un nuovo collegamento
    }
  }

  /** Se il salvataggio fallisce l'errore arriva a chi ha chiesto di scollegare, e la sessione resta quella di prima. */
  disconnect(): void {
    const { clientId } = this.config();
    let token: string | null = null;
    try {
      token = this.cfg.secret('twitch', 'access');
    } catch {
      /* token illeggibile: non si può revocare, ma si deve poter scollegare */
    }
    this.saveUnlinked(clientId);
    this.ctx?.setStatus(clientId ? 'needs_auth' : 'disabled', clientId ? 'Autorizza StreamForge su Twitch' : 'Non configurato');
    if (token && clientId) void this.revoke(token, clientId);
  }

  /** Toglie account e token in un'unica transazione; solo dopo supera sessione e tentativi in corso. */
  private saveUnlinked(clientId: string): void {
    this.cfg.transaction(() => {
      this.cfg.setSecret('twitch', 'access', null);
      this.cfg.setSecret('twitch', 'refresh', null);
      this.cfg.set('twitch', { ...DEFAULT_CONFIG, clientId });
    });
    this.link = null;
    this.replaceSession();
  }

  private replaceSession(): void {
    this.session = { refresh: null };
    this.closeRun();
  }

  private async revoke(token: string, clientId: string): Promise<void> {
    await this.fx(`${this.ep.id}/oauth2/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, token }), signal: AbortSignal.timeout(5000) }).catch(() => undefined);
  }

  /**
   * Dopo un 401 ricevuto con `used`: `true` se la stessa sessione ha ora un token diverso. Un solo rinnovo alla volta, condiviso;
   * se il token è già cambiato non se ne chiede un altro. Dopo l'arresto non se ne avviano: il token di rinnovo vale una volta sola.
   */
  private async renew(session: OAuthSession, used: string): Promise<boolean> {
    if (session !== this.session) return false;
    const token = this.cfg.secret('twitch', 'access');
    if (!token) return false;
    if (token !== used) return true;
    if (!session.refresh) {
      if (this.stopped) return false;
      session.refresh = this.refresh(session).finally(() => {
        session.refresh = null;
      });
    }
    return session.refresh;
  }

  private async refresh(session: OAuthSession): Promise<boolean> {
    const { clientId } = this.config();
    const rt = this.cfg.secret('twitch', 'refresh');
    if (!rt || !clientId) return false;
    // Client "Public": il refresh non usa il client secret.
    const res = await this.fx(`${this.ep.id}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, grant_type: 'refresh_token', refresh_token: rt }), signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res?.ok) return false;
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string };
    const access = j.access_token;
    if (!access) return false;
    // Sessione superata, o segreti cambiati altrove (es. azzeramento delle chiavi): il risultato si scarta.
    if (session !== this.session || this.cfg.secret('twitch', 'refresh') !== rt) return false;
    try {
      this.cfg.transaction(() => {
        this.cfg.setSecret('twitch', 'access', access);
        if (j.refresh_token) this.cfg.setSecret('twitch', 'refresh', j.refresh_token);
      });
    } catch (e) {
      // Twitch ha già sostituito il token di rinnovo: annullare il salvataggio locale non lo riporta indietro.
      throw new TwitchError(500, `Autorizzazione Twitch rinnovata ma non salvata (${e instanceof Error ? e.message : String(e)}): se gli errori continuano, ricollega Twitch in Integrazioni`);
    }
    return true;
  }

  private send(token: string, clientId: string, method: string, path: string, body?: unknown) {
    return this.fx(`${this.ep.api}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'client-id': clientId, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  }

  private async result<T>(res: Awaited<ReturnType<TwitchConnector['fx']>>): Promise<T> {
    if (res.status === 429) throw new TwitchError(429, 'Limite di richieste Twitch raggiunto');
    const text = await res.text();
    const j = text ? (JSON.parse(text) as T & { message?: string }) : ({} as T & { message?: string });
    if (!res.ok) throw new TwitchError(res.status, `Twitch: ${j.message ?? `HTTP ${res.status}`}`);
    return j;
  }

  /** Token della sessione indicata; mai quello di una sessione che l'ha sostituita. */
  private tokenOf(session: OAuthSession): string {
    if (session !== this.session) throw new TwitchError(409, 'Il collegamento Twitch è cambiato durante l’operazione: richiesta non inviata');
    const token = this.cfg.secret('twitch', 'access');
    if (!token) throw new TwitchError(401, 'Twitch non autorizzato');
    return token;
  }

  /** Richiesta Helix legata alla sessione di chi la chiede: dopo un 401 un solo secondo invio, con un token della stessa sessione. */
  private async helix<T>(session: OAuthSession, method: string, path: string, body?: unknown): Promise<T> {
    const token = this.tokenOf(session);
    let res = await this.send(token, this.config().clientId, method, path, body);
    if (res.status === 401) {
      const renewed = await this.renew(session, token);
      if (renewed || session !== this.session) res = await this.send(this.tokenOf(session), this.config().clientId, method, path, body);
    }
    return this.result<T>(res);
  }

  /** Token della sessione, solo se l'account collegato in questo momento è `userId`. */
  private tokenFor(session: OAuthSession, userId: string): string {
    const linked = this.config().userId;
    if (!linked || !this.cfg.secret('twitch', 'access')) throw new TwitchError(401, 'Twitch non autorizzato: nessun account collegato');
    if (linked !== userId) throw new TwitchError(403, 'L’account Twitch collegato non è quello del canale richiesto');
    return this.tokenOf(session);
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
   * Richiesta Helix inviata solo con un token che Twitch attribuisce a `userId` (D-89). Le installazioni precedenti possono avere
   * account e token incoerenti già salvati: confrontare la sola configurazione non basta. Parte esattamente il token appena
   * verificato, senza attese dopo l'ultimo controllo. Come in `helix`, dopo un 401 (richiesta non eseguita) un solo rinnovo e mai
   * un token di un'altra sessione; ogni altro errore, timeout compreso, non si ripete.
   * `check`, sincrono, si ripete subito prima di ogni invio, compreso il secondo: se lancia, quell'invio non parte.
   */
  private async helixAs<T>(session: OAuthSession, userId: string, method: string, path: string, body: unknown, check: () => void): Promise<T> {
    let renewed = false;
    for (let i = 0; i < 4; i++) {
      const token = this.tokenFor(session, userId);
      const owner = await this.tokenOwner(token);
      if (this.tokenFor(session, userId) !== token) continue; // rinnovato nel frattempo: si verifica quello nuovo
      if (owner !== null && owner !== userId) throw new TwitchError(403, 'L’autorizzazione Twitch appartiene a un altro account: nessuna richiesta inviata');
      if (owner !== null) {
        check();
        try {
          return await this.result<T>(await this.send(token, this.config().clientId, method, path, body));
        } catch (e) {
          if (!(e instanceof TwitchError && e.status === 401) || renewed) throw e;
        }
      }
      if (renewed) break;
      renewed = true;
      if (!(await this.renew(session, token)) && this.tokenFor(session, userId) === token) break;
    }
    throw new TwitchError(401, 'Autorizzazione Twitch non valida: ricollega Twitch in Integrazioni');
  }

  /** Una sospensione attiva (`restore_hold`) e una lettura non riuscita impediscono entrambe l'aggiornamento, con errori diversi. */
  private refuseHeld(broadcasterId: string, redemptionId: string): void {
    let held: boolean;
    try {
      held = this.redemptionHeld(broadcasterId, redemptionId);
    } catch (e) {
      throw new Error(`Riscatto non aggiornato su Twitch: impossibile verificare le sospensioni dopo un ripristino (${e instanceof Error ? e.message : String(e)})`, { cause: e });
    }
    if (held) throw new RestoreHoldError('Riscatto non aggiornato su Twitch: sospeso dopo il ripristino di un backup (restore_hold)');
  }

  /**
   * Operazioni tipizzate sui riscatti di un canale, legate alla sessione attuale (Step 4.6.2c.2b). Solo per il codice del server:
   * non sono azioni di `invoke` né capacità del connettore.
   */
  redemptions(broadcasterId: string): TwitchRedemptions {
    const session = this.session;
    return new TwitchRedemptions(broadcasterId, (method, path, body, beforeSend) => this.exchange(session, broadcasterId, method, path, body, beforeSend));
  }

  /** Come `tokenFor`, ma dice perché il token non si può usare; vale anche a connettore fermo. */
  private credential(session: OAuthSession, userId: string): { token: string; clientId: string } | { reason: HeldReason } {
    if (session !== this.session) return { reason: 'session_changed' };
    if (this.stopped) return { reason: 'connector_stopped' };
    try {
      const { userId: linked, clientId } = this.config();
      const token = this.cfg.secret('twitch', 'access');
      if (!linked || !token) return { reason: 'no_account' };
      return linked === userId ? { token, clientId } : { reason: 'account_mismatch' };
    } catch {
      return { reason: 'credentials_unreadable' };
    }
  }

  /**
   * Stesse garanzie di `helixAs` (token verificato, un solo rinnovo, mai un'altra sessione), ma il risultato distingue ciò che è
   * successo prima dell'invio da ciò che è successo dopo. Il secondo invio segue solo un 401 scritto da Twitch.
   */
  private async exchange(session: OAuthSession, userId: string, method: string, path: string, body: unknown, beforeSend: () => boolean): Promise<Exchange> {
    let refused: HttpReply | null = null;
    let renewed = false;
    let requests = 0;
    const sent = () => ({ requests, sessionChanged: session !== this.session });
    // Dopo un primo invio rifiutato l'esito resta quello: trattenere il secondo non significa che nulla sia partito.
    const held = (reason: HeldReason): Exchange => (refused ? { kind: 'reply', reply: refused, heldBack: reason, ...sent() } : { kind: 'held', reason });
    for (let i = 0; i < 4; i++) {
      const c = this.credential(session, userId);
      if ('reason' in c) return held(c.reason);
      let owner: string | null = null;
      let failure: HeldReason | null = null;
      try {
        owner = await this.tokenOwner(c.token);
      } catch (e) {
        failure = verificationFailure(e);
      }
      const now = this.credential(session, userId);
      if ('reason' in now) return held(now.reason);
      if (now.token !== c.token) continue; // rinnovato nel frattempo: si verifica quello nuovo
      if (failure) return held(failure);
      if (owner !== null) {
        if (owner !== userId) return held('token_owner_mismatch');
        let allowed: boolean;
        try {
          allowed = beforeSend() === true;
        } catch {
          return held('check_failed');
        }
        if (!allowed) return held('withheld');
        // Il controllo di chi chiama è codice esterno: account, sessione e token si ricontrollano dopo, e da qui all'invio non ci sono attese.
        const last = this.credential(session, userId);
        if ('reason' in last) return held(last.reason);
        if (last.token !== c.token) continue;
        requests++;
        let reply: HttpReply;
        try {
          const res = await this.send(c.token, last.clientId, method, path, body);
          reply = { status: res.status, body: await res.text() };
        } catch (e) {
          const code = e instanceof OutboundError ? e.code : 'network';
          if (code === 'rate_limited') {
            requests--; // fermata dal limite locale: non è mai partita
            return held('local_rate_limit');
          }
          return { kind: 'lost', why: code === 'timeout' ? 'timeout' : code === 'too_large' ? 'unreadable' : 'network', ...sent() };
        }
        if (reply.status !== 401 || renewed || twitchErrorMessage(reply) === null) return { kind: 'reply', reply, heldBack: null, ...sent() };
        refused = reply;
      }
      if (renewed) return held('token_invalid');
      renewed = true;
      try {
        if (await this.renew(session, c.token)) continue;
      } catch {
        return held('renewal_failed');
      }
      const after = this.credential(session, userId);
      if ('reason' in after) return held(after.reason);
      if (after.token === c.token) return held('token_invalid');
    }
    return held('token_unstable');
  }

  // --- Connettore ---------------------------------------------------------------------
  async start(ctx: ConnectorContext): Promise<void> {
    this.closeRun();
    this.ctx = ctx;
    this.stopped = false;
    const c = this.config();
    if (!c.clientId || !this.cfg.secret('twitch', 'access') || !c.userId) {
      ctx.setStatus(c.clientId ? 'needs_auth' : 'disabled', c.clientId ? 'Autorizza StreamForge su Twitch' : 'Non configurato');
      return;
    }
    const run: EventSubRun = { ctx, session: this.session, ws: null, sockets: new Set(), subscribing: null, keepaliveTimer: null, retryTimer: null, validateTimer: null };
    this.run = run;
    this.connect(run, this.ep.eventsub);
    run.validateTimer = setInterval(() => void this.validate(run), 3600_000);
    run.validateTimer.unref();
  }

  /** Ferma EventSub e annulla il tentativo di collegamento in corso; l'autorizzazione resta valida per il prossimo avvio. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.link = null;
    this.ctx = null;
    this.closeRun();
  }

  /** Da qui in poi nessuna callback del ciclo chiuso ha effetto: timer, messaggi, sottoscrizioni, controllo orario. */
  private closeRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    if (run.keepaliveTimer) clearTimeout(run.keepaliveTimer);
    if (run.retryTimer) clearTimeout(run.retryTimer);
    if (run.validateTimer) clearInterval(run.validateTimer);
    for (const ws of run.sockets) ws.close();
  }

  private async validate(run: EventSubRun): Promise<void> {
    try {
      const t = this.tokenOf(run.session);
      const res = await this.fx(`${this.ep.id}/oauth2/validate`, { headers: { authorization: `OAuth ${t}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
      if (res?.status !== 401 || this.run !== run) return;
      if ((await this.renew(run.session, t)) || this.run !== run) return;
      run.ctx.setStatus('needs_auth', 'Autorizzazione scaduta o revocata: ricollega Twitch');
    } catch (e) {
      if (this.run === run) run.ctx.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'Controllo dell’autorizzazione Twitch non riuscito');
    }
  }

  private armKeepalive(run: EventSubRun, ws: WebSocket) {
    if (run.keepaliveTimer) clearTimeout(run.keepaliveTimer);
    run.keepaliveTimer = setTimeout(() => ws.close(4000, 'keepalive'), this.keepaliveMs + 5000);
    run.keepaliveTimer.unref();
  }

  private connect(run: EventSubRun, url: string, reconnecting = false) {
    if (this.run !== run) return;
    run.ctx.setStatus('connecting');
    const ws = new WebSocket(url);
    run.ws = ws;
    run.sockets.add(ws);
    // Il controllo di vita segue la connessione corrente; quello di una precedente non deve chiudere la nuova.
    if (reconnecting) this.armKeepalive(run, ws);
    else if (run.keepaliveTimer) clearTimeout(run.keepaliveTimer);
    ws.onmessage = (m) => {
      if (this.run !== run) return; // connettore fermato o sessione sostituita
      const current = run.ws === ws;
      if (current) this.armKeepalive(run, ws);
      let msg: { metadata?: { message_id?: string; message_type?: string; subscription_type?: string }; payload?: { session?: { id: string; keepalive_timeout_seconds?: number; reconnect_url?: string }; event?: Ev; subscription?: { type: string; status?: string } } };
      try {
        msg = JSON.parse(String(m.data));
      } catch {
        return;
      }
      const t = msg.metadata?.message_type;
      if (t === 'session_welcome') {
        if (!current) return;
        const s = msg.payload!.session!;
        this.keepaliveMs = (s.keepalive_timeout_seconds ?? 10) * 1000;
        this.attempt = 0;
        for (const old of run.sockets) if (old !== ws) old.close(1000, 'reconnected');
        // Dopo un session_reconnect le sottoscrizioni restano valide: non si ricreano.
        if (!reconnecting) void this.subscribeAll(run, s.id);
        else run.ctx.setStatus('connected');
      } else if (t === 'session_reconnect') {
        const u = msg.payload?.session?.reconnect_url;
        if (current && u && /^wss:\/\/|^ws:\/\//.test(u)) this.connect(run, u, true);
      } else if (t === 'notification') {
        // Durante un session_reconnect gli eventi arrivano ancora dalla connessione precedente: si accettano da entrambe.
        const id = msg.metadata!.message_id!;
        // Twitch può consegnare due volte lo stesso messaggio: deduplica qui e sull'Event Bus.
        if (this.seen.has(id)) return;
        this.seen.add(id);
        if (this.seen.size > 5000) this.seen = new Set([...this.seen].slice(-1000));
        const ev = mapNotification(msg.metadata!.subscription_type!, msg.payload!.event!, `ev:${id}`, this.config().userId);
        if (ev && ev.type === 'chat_message') {
          const own = this.sent.match(typeof ev.data?.messageId === 'string' ? ev.data.messageId : null, ev.message, !!ev.user?.id && ev.user.id === this.config().userId);
          if (own) ev.data = { ...ev.data, isBot: true, __origin: own };
        } else if (ev && (ev.type === 'ban' || ev.type === 'timeout')) {
          const own = this.bans.match(null, `${ev.type} ${this.config().userId} ${ev.user?.id}`, msg.payload!.event!.moderator_user_id === this.config().userId);
          if (own) ev.data = { ...ev.data, __origin: own };
        }
        if (ev) run.ctx.emit(ev);
      } else if (t === 'revocation') {
        run.ctx.log.warn({ type: msg.payload?.subscription?.type, status: msg.payload?.subscription?.status }, 'Sottoscrizione EventSub revocata');
        if (msg.payload?.subscription?.status === 'authorization_revoked') run.ctx.setStatus('needs_auth', 'Autorizzazione revocata su Twitch');
      }
    };
    ws.onclose = (ev) => {
      run.sockets.delete(ws);
      if (this.run !== run || run.ws !== ws) return;
      run.ws = null;
      run.subscribing = null;
      if (ev.code === 4003 || ev.code === 4004) run.ctx.log.warn({ code: ev.code }, 'EventSub: sessione chiusa');
      const delay = Math.min(60_000, 1000 * 2 ** this.attempt++) * (0.8 + Math.random() * 0.4);
      run.ctx.setStatus('connecting', `Riconnessione tra ${Math.round(delay / 1000)} s`);
      run.retryTimer = setTimeout(() => this.connect(run, this.ep.eventsub), delay);
      run.retryTimer.unref();
    };
    ws.onerror = () => undefined;
  }

  /** Si interrompe se la connessione per cui crea le sottoscrizioni cade o il ciclo finisce; un session_reconnect non la ferma. */
  private async subscribeAll(run: EventSubRun, sessionId: string) {
    const mine = {};
    run.subscribing = mine;
    const current = () => this.run === run && run.subscribing === mine;
    const uid = this.config().userId;
    const failed: string[] = [];
    for (const s of subscriptions(uid)) {
      try {
        await this.helix(run.session, 'POST', '/eventsub/subscriptions', { type: s.type, version: s.version, condition: s.condition, transport: { method: 'websocket', session_id: sessionId } });
        if (!current()) return;
      } catch (e) {
        if (!current()) return;
        if (e instanceof TwitchError && e.status === 409) continue;
        failed.push(s.type);
        run.ctx.log.warn({ type: s.type, err: e instanceof Error ? e.message : String(e) }, 'Sottoscrizione EventSub non riuscita');
        if (e instanceof TwitchError && e.status === 401) {
          run.ctx.setStatus('needs_auth', 'Autorizzazione Twitch non valida');
          return;
        }
      }
    }
    run.ctx.setStatus(failed.length ? 'degraded' : 'connected', failed.length ? `Eventi non disponibili: ${failed.join(', ')}` : null);
  }

  // --- Azioni (Helix) ----------------------------------------------------------------
  async invoke(action: string, p: Record<string, unknown>): Promise<unknown> {
    // Account e sessione si leggono insieme: ogni richiesta dell'azione resta legata a entrambi, anche dopo un'attesa.
    const uid = this.config().userId;
    const session = this.session;
    const q = (o: Record<string, string>) => new URLSearchParams(o).toString();
    const userId = async (login: string) => {
      const l = login.replace(/^@/, '').toLowerCase();
      if (!/^\w{1,25}$/.test(l)) throw new TwitchError(400, `Utente non valido: ${login}`);
      const r = await this.helix<{ data: { id: string }[] }>(session, 'GET', `/users?${q({ login: l })}`);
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
          r = await this.helix(session, 'POST', '/chat/messages', { broadcaster_id: uid, sender_id: uid, message, ...(p.replyTo ? { reply_parent_message_id: String(p.replyTo) } : {}) });
        } catch (e) {
          if (refused(e)) this.sent.cancel(ref);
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
        return this.helix(session, 'POST', `/chat/announcements?${q({ broadcaster_id: uid, moderator_id: uid })}`, { message: String(p.message ?? '').slice(0, 500), color: String(p.color ?? 'primary') });
      case 'chat.shoutout':
        return this.helix(session, 'POST', `/chat/shoutouts?${q({ from_broadcaster_id: uid, to_broadcaster_id: await userId(String(p.user)), moderator_id: uid })}`);
      case 'chat.timeout':
      case 'chat.ban': {
        const target = await userId(String(p.user));
        const origin = currentOrigin();
        const ref = origin && this.bans.begin(`${action === 'chat.ban' ? 'ban' : 'timeout'} ${uid} ${target}`, origin);
        try {
          return await this.helix(session, 'POST', `/moderation/bans?${q({ broadcaster_id: uid, moderator_id: uid })}`, { data: { user_id: target, ...(action === 'chat.timeout' ? { duration: Math.min(Math.max(Number(p.seconds ?? 60), 1), 1_209_600) } : {}), ...(p.reason ? { reason: String(p.reason).slice(0, 500) } : {}) } });
        } catch (e) {
          if (ref !== undefined && refused(e)) this.bans.cancel(ref);
          throw e;
        }
      }
      case 'chat.unban':
        return this.helix(session, 'DELETE', `/moderation/bans?${q({ broadcaster_id: uid, moderator_id: uid, user_id: await userId(String(p.user)) })}`);
      case 'chat.warn': {
        const reason = String(p.reason ?? '').trim().slice(0, 500);
        if (!reason) throw new TwitchError(400, 'L’avviso richiede un motivo');
        if (!this.config().scopes.includes('moderator:manage:warnings')) throw new TwitchError(403, 'Per gli avvisi serve una nuova autorizzazione: ricollega Twitch in Integrazioni');
        return this.helix(session, 'POST', `/moderation/warnings?${q({ broadcaster_id: uid, moderator_id: uid })}`, { data: { user_id: await userId(String(p.user)), reason } });
      }
      case 'chat.delete_message':
        return this.helix(session, 'DELETE', `/moderation/chat?${q({ broadcaster_id: uid, moderator_id: uid, message_id: String(p.messageId) })}`);
      case 'twitch.set_title':
        return this.helix(session, 'PATCH', `/channels?${q({ broadcaster_id: uid })}`, { title: String(p.title).slice(0, 140) });
      case 'twitch.set_game': {
        const g = await this.helix<{ data: { id: string }[] }>(session, 'GET', `/games?${q({ name: String(p.game) })}`);
        if (!g.data[0]) throw new TwitchError(404, `Categoria non trovata: ${String(p.game)}`);
        return this.helix(session, 'PATCH', `/channels?${q({ broadcaster_id: uid })}`, { game_id: g.data[0].id });
      }
      case 'twitch.marker':
        return this.helix(session, 'POST', '/streams/markers', { user_id: uid, ...(p.description ? { description: String(p.description).slice(0, 140) } : {}) });
      case 'twitch.clip':
        return this.helix(session, 'POST', `/clips?${q({ broadcaster_id: uid })}`);
      case 'twitch.redemption_status': {
        // Nessun predefinito: quello per il parametro omesso appartiene alla sotto-azione. Un valore errato non deve completare il riscatto.
        const { status } = p;
        if (status !== 'FULFILLED' && status !== 'CANCELED') throw new TwitchError(400, 'Stato del riscatto non valido: valori ammessi FULFILLED e CANCELED');
        if (!p.rewardId || !p.redemptionId) throw new TwitchError(400, 'Riscatto non identificato (l’azione deve partire da un riscatto di punti canale)');
        // Il canale lo decide sempre chi chiama: `null` = account collegato, assente = errore (mai un ripiego silenzioso).
        if (p.broadcasterId !== null && (typeof p.broadcasterId !== 'string' || !p.broadcasterId)) throw new TwitchError(400, 'Canale del riscatto non indicato');
        const channel = p.broadcasterId ?? uid;
        const id = String(p.redemptionId);
        return this.helixAs(session, channel, 'PATCH', `/channel_points/custom_rewards/redemptions?${q({ broadcaster_id: channel, reward_id: String(p.rewardId), id })}`, { status }, () => this.refuseHeld(channel, id));
      }
      case 'twitch.reward_state':
        return this.helix(session, 'PATCH', `/channel_points/custom_rewards?${q({ broadcaster_id: uid, id: String(p.rewardId) })}`, { is_enabled: p.enabled !== false, is_paused: p.paused === true });
      case 'twitch.rewards': {
        const all = await this.helix<{ data: { id: string; title: string; cost: number; is_enabled: boolean; is_paused: boolean; is_user_input_required: boolean }[] }>(session, 'GET', `/channel_points/custom_rewards?${q({ broadcaster_id: uid })}`);
        // Le ricompense modificabili da StreamForge sono solo quelle create con il suo Client ID.
        const own = await this.helix<{ data: { id: string }[] }>(session, 'GET', `/channel_points/custom_rewards?${q({ broadcaster_id: uid, only_manageable_rewards: 'true' })}`).catch((e: unknown) => {
          if (session !== this.session) throw e;
          return { data: [] };
        });
        const manageable = new Set(own.data.map((r) => r.id));
        return all.data.map((r) => ({ id: r.id, title: r.title, cost: r.cost, enabled: r.is_enabled, paused: r.is_paused, userInput: r.is_user_input_required, manageable: manageable.has(r.id) }));
      }
      case 'twitch.create_reward':
        return this.helix(session, 'POST', `/channel_points/custom_rewards?${q({ broadcaster_id: uid })}`, { title: String(p.title).slice(0, 45), cost: Math.max(1, Math.trunc(Number(p.cost ?? 100))), prompt: String(p.prompt ?? '').slice(0, 200), is_user_input_required: p.userInput === true, is_global_cooldown_enabled: Number(p.cooldownSec ?? 0) > 0, global_cooldown_seconds: Math.trunc(Number(p.cooldownSec ?? 0)), should_redemptions_skip_request_queue: false });
    }
    throw new TwitchError(400, `Azione non supportata: ${action}`);
  }
}
