import type { Connector, ConnectorContext } from '../../core/integrations.ts';
import { OutboundHttp } from '../../core/net/outbound.ts';
import { SentRegistry, currentOrigin, freshOrigin } from '../../core/origin.ts';
import type { IntegrationConfigStore } from '../config-store.ts';

/**
 * YouTube Live chat (M3, docs/M3_ARCHITECTURE.md §4.2). Official APIs only:
 * - OAuth 2.0 for limited-input devices with the user's own Google Cloud client (type "TVs and
 *   Limited Input devices"); scope `youtube` (the device flow does not allow `youtube.force-ssl`).
 *   Client secret and tokens are encrypted secrets, never returned to the dashboard or logged.
 * - Reading: `liveChatMessages.list`, at the interval the server asks for or slower, so a day of
 *   live fits the daily budget the user sets. No polling until a live chat is found, and the
 *   chat id is looked up on request (button, or a stream going online), never on a timer.
 * - Actions: send, delete, temporary/permanent ban, unban (needs the ban id StreamForge got).
 * Every call's quota cost is counted per Pacific day; nothing is sent past the budget.
 */

export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube';

export interface YouTubeEndpoints {
  oauth: string;
  api: string;
}

export const YOUTUBE_ENDPOINTS: YouTubeEndpoints = { oauth: 'https://oauth2.googleapis.com', api: 'https://www.googleapis.com/youtube/v3' };

/**
 * Quota units per call. list (5), insert (20) and messages.delete (20) come from the official
 * method pages. Bans are counted at 200, the value given by Google's quota calculator (the ban
 * pages do not state one); channels and liveBroadcasts lists at 1 (to verify on a real project).
 */
export const QUOTA = { list: 5, insert: 20, delete: 20, ban: 200, unban: 200, channels: 1, broadcasts: 1 } as const;

interface YouTubeConfig {
  clientId: string;
  channelId: string;
  channelTitle: string;
  dailyBudget: number;
  liveHours: number;
  liveChatId: string;
  broadcastTitle: string;
  quotaDay: string;
  quotaUsed: number;
}

const DEFAULT_CONFIG: YouTubeConfig = { clientId: '', channelId: '', channelTitle: '', dailyBudget: 6000, liveHours: 8, liveChatId: '', broadcastTitle: '', quotaDay: '', quotaUsed: 0 };

export class YouTubeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Google resets quotas at midnight Pacific time. */
export function pacificDay(now = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

type Item = {
  id?: string;
  snippet?: { type?: string; displayMessage?: string; publishedAt?: string; superChatDetails?: { amountMicros?: string; currency?: string; userComment?: string }; textMessageDetails?: { messageText?: string } };
  authorDetails?: { channelId?: string; displayName?: string; isChatOwner?: boolean; isChatModerator?: boolean; isChatSponsor?: boolean };
};

/**
 * Maps one liveChatMessages item to the bus event (null = ignored). `liveChatId` is the chat the
 * connector is actually reading: chat messages carry it as `data.liveChatId`, the session key of the
 * Community presence points (Step 4.4.2). No extra API call: the id is already in the config.
 */
export function mapChatItem(it: Item, liveChatId?: string): Parameters<ConnectorContext['emit']>[0] | null {
  const a = it.authorDetails ?? {};
  const s = it.snippet ?? {};
  if (!it.id || !a.channelId) return null;
  const user = { id: a.channelId, login: a.channelId.toLowerCase(), displayName: a.displayName ?? a.channelId };
  const roles: string[] = [];
  if (a.isChatOwner) roles.push('broadcaster');
  if (a.isChatModerator) roles.push('moderator');
  if (a.isChatSponsor) roles.push('subscriber');
  const base = { sourceId: `yt:${it.id}`, user, occurredAt: s.publishedAt || undefined };
  if (s.type === 'textMessageEvent') {
    const text = s.textMessageDetails?.messageText ?? s.displayMessage ?? '';
    return { ...base, type: 'chat_message', message: text.slice(0, 2000), data: { messageId: it.id, roles, channelId: a.channelId, ...(liveChatId ? { liveChatId } : {}) } };
  }
  if (s.type === 'superChatEvent' && s.superChatDetails) {
    return { ...base, type: 'superchat', amount: { value: Number(s.superChatDetails.amountMicros ?? 0) / 1_000_000, currency: s.superChatDetails.currency ?? 'USD' }, message: s.superChatDetails.userComment ?? null, data: { messageId: it.id, roles } };
  }
  if (s.type === 'newSponsorEvent') return { ...base, type: 'membership', data: { roles } };
  return null;
}

export interface YouTubeDeps {
  outbound?: OutboundHttp;
  /** One-shot task in the shared scheduler; returns a cancel function. */
  schedule: (delayMs: number, fn: () => void) => () => void;
  now?: () => number;
}

export class YouTubeConnector implements Connector {
  manifest = {
    id: 'youtube',
    name: 'YouTube',
    capabilities: ['events:chat_message', 'events:superchat', 'events:membership', ...['chat.send', 'chat.delete_message', 'chat.timeout', 'chat.ban', 'chat.unban'].map((a) => `actions:${a}`)],
  };
  private readonly cfg: IntegrationConfigStore;
  private readonly ep: YouTubeEndpoints;
  private readonly outbound: OutboundHttp;
  private readonly schedule: YouTubeDeps['schedule'];
  private readonly now: () => number;
  private ctx: ConnectorContext | null = null;
  private stopped = true;
  private cancelPoll: (() => void) | null = null;
  private pageToken: string | null = null;
  private primed = false;
  private device: { deviceCode: string; expiresAt: number; interval: number } | null = null;
  /** Lower-case login → channel id (YouTube ids are case-sensitive, logins in StreamForge are not). */
  private readonly ids = new Map<string, string>();
  /** Messaggi inviati da StreamForge: la loro eco riceve `isBot` e l'origine (protezione dai cicli). */
  private readonly sent = new SentRegistry();
  /** Last poll interval used (ms), for the dashboard. */
  intervalMs = 0;

  constructor(cfg: IntegrationConfigStore, endpoints: YouTubeEndpoints = YOUTUBE_ENDPOINTS, deps: YouTubeDeps) {
    this.cfg = cfg;
    this.ep = endpoints;
    this.outbound = deps.outbound ?? new OutboundHttp();
    this.schedule = deps.schedule;
    this.now = deps.now ?? Date.now;
  }

  config(): YouTubeConfig {
    return { ...DEFAULT_CONFIG, ...this.cfg.get('youtube', DEFAULT_CONFIG) };
  }

  private save(patch: Partial<YouTubeConfig>) {
    this.cfg.set('youtube', { ...this.config(), ...patch });
  }

  info() {
    const c = this.config();
    return { account: c.channelTitle || null, configured: !!c.clientId && !!this.cfg.secret('youtube', 'client_secret') };
  }

  /** Public view for the dashboard: never secrets. */
  view() {
    const c = this.config();
    const q = this.quota();
    return { clientId: c.clientId, hasClientSecret: !!this.cfg.secret('youtube', 'client_secret'), channel: c.channelTitle || null, liveChatId: c.liveChatId || null, broadcastTitle: c.broadcastTitle || null, dailyBudget: c.dailyBudget, liveHours: c.liveHours, quotaUsed: q.used, quotaDay: q.day, pollIntervalMs: this.intervalMs || null, scope: YOUTUBE_SCOPE };
  }

  setClient(clientId: string, clientSecret: string | null): void {
    this.save({ clientId });
    if (clientSecret !== null) this.cfg.setSecret('youtube', 'client_secret', clientSecret);
  }

  setBudget(dailyBudget: number, liveHours: number): void {
    this.save({ dailyBudget, liveHours });
  }

  // --- Quota -----------------------------------------------------------------------------
  quota(): { day: string; used: number; budget: number } {
    const c = this.config();
    const day = pacificDay(this.now());
    return { day, used: c.quotaDay === day ? c.quotaUsed : 0, budget: c.dailyBudget };
  }

  private spend(units: number): void {
    const q = this.quota();
    if (q.used + units > q.budget) throw new YouTubeError(429, `Budget giornaliero di quota YouTube esaurito (${q.used}/${q.budget} unità): riprende dopo la mezzanotte del Pacifico`);
    this.save({ quotaDay: q.day, quotaUsed: q.used + units });
  }

  /** Poll interval that keeps `liveHours` of polling inside the remaining budget (never below the server's). */
  budgetIntervalMs(serverMs: number): number {
    const c = this.config();
    const polls = Math.max(1, Math.floor(c.dailyBudget / QUOTA.list));
    return Math.max(serverMs, Math.ceil((c.liveHours * 3600_000) / polls), 2000);
  }

  // --- HTTP ------------------------------------------------------------------------------
  private async http(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) {
    const r = await this.outbound.request({ url, method: init.method ?? 'GET', headers: init.headers, body: init.body ?? null, policy: 'trusted', timeoutMs: 15_000, maxResponseBytes: 4 * 1024 * 1024 });
    return r;
  }

  private form(o: Record<string, string>) {
    return { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() };
  }

  async api<T>(method: string, path: string, units: number, body?: unknown, retried = false): Promise<T> {
    const token = this.cfg.secret('youtube', 'access');
    if (!token) throw new YouTubeError(401, 'YouTube non autorizzato');
    this.spend(units);
    const r = await this.http(`${this.ep.api}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 401 && !retried && (await this.refresh())) return this.api<T>(method, path, 0, body, true);
    const text = r.text();
    const j = (text ? JSON.parse(text) : {}) as T & { error?: { message?: string; errors?: { reason?: string }[] } };
    if (!r.ok) {
      const reason = j.error?.errors?.[0]?.reason ?? '';
      if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
        const q = this.quota();
        this.save({ quotaDay: q.day, quotaUsed: q.budget });
        this.ctx?.setStatus('degraded', 'Quota YouTube del progetto esaurita per oggi');
      }
      throw new YouTubeError(r.status, `YouTube: ${j.error?.message ?? `HTTP ${r.status}`}${reason ? ` (${reason})` : ''}`);
    }
    return j;
  }

  // --- Authorisation (device flow) ---------------------------------------------------------
  async startDeviceFlow(): Promise<{ userCode: string; verificationUri: string; expiresIn: number }> {
    const c = this.config();
    if (!c.clientId || !this.cfg.secret('youtube', 'client_secret')) throw new YouTubeError(400, 'Imposta prima Client ID e Client secret del tuo progetto Google Cloud');
    const r = await this.http(`${this.ep.oauth}/device/code`, { method: 'POST', ...this.form({ client_id: c.clientId, scope: YOUTUBE_SCOPE }) });
    const j = r.json<{ device_code?: string; user_code?: string; verification_url?: string; expires_in?: number; interval?: number; error_description?: string; error?: string }>();
    if (!r.ok || !j.device_code) throw new YouTubeError(r.status, `Google ha rifiutato la richiesta: ${j.error_description ?? j.error ?? r.status}. Il client OAuth deve essere di tipo "TV e dispositivi con input limitato".`);
    this.device = { deviceCode: j.device_code, expiresAt: this.now() + (j.expires_in ?? 1800) * 1000, interval: Math.max(1, j.interval ?? 5) };
    return { userCode: j.user_code ?? '', verificationUri: j.verification_url ?? 'https://www.google.com/device', expiresIn: j.expires_in ?? 1800 };
  }

  async pollDeviceFlow(): Promise<{ status: 'pending' | 'authorized' | 'expired' | 'denied' | 'none'; account?: string }> {
    if (!this.device) return { status: 'none' };
    if (this.now() > this.device.expiresAt) {
      this.device = null;
      return { status: 'expired' };
    }
    const c = this.config();
    const r = await this.http(`${this.ep.oauth}/token`, { method: 'POST', ...this.form({ client_id: c.clientId, client_secret: this.cfg.secret('youtube', 'client_secret') ?? '', device_code: this.device.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
    const j = r.json<{ access_token?: string; refresh_token?: string; error?: string }>();
    if (!r.ok) {
      if (j.error === 'authorization_pending' || j.error === 'slow_down') return { status: 'pending' };
      this.device = null;
      return { status: j.error === 'access_denied' ? 'denied' : 'expired' };
    }
    this.device = null;
    this.cfg.setSecret('youtube', 'access', j.access_token ?? null);
    if (j.refresh_token) this.cfg.setSecret('youtube', 'refresh', j.refresh_token);
    const me = await this.api<{ items?: { id: string; snippet?: { title?: string } }[] }>('GET', '/channels?part=snippet&mine=true', QUOTA.channels);
    const ch = me.items?.[0];
    if (!ch) throw new YouTubeError(404, 'Nessun canale YouTube su questo account');
    this.save({ channelId: ch.id, channelTitle: ch.snippet?.title ?? ch.id });
    return { status: 'authorized', account: ch.snippet?.title ?? ch.id };
  }

  private async refresh(): Promise<boolean> {
    const c = this.config();
    const rt = this.cfg.secret('youtube', 'refresh');
    const secret = this.cfg.secret('youtube', 'client_secret');
    if (!rt || !c.clientId || !secret) return false;
    const r = await this.http(`${this.ep.oauth}/token`, { method: 'POST', ...this.form({ client_id: c.clientId, client_secret: secret, grant_type: 'refresh_token', refresh_token: rt }) }).catch(() => null);
    if (!r?.ok) return false;
    const j = r.json<{ access_token?: string }>();
    if (!j.access_token) return false;
    this.cfg.setSecret('youtube', 'access', j.access_token);
    return true;
  }

  disconnect(): void {
    const t = this.cfg.secret('youtube', 'access');
    if (t) void this.http(`${this.ep.oauth}/revoke`, { method: 'POST', ...this.form({ token: t }) }).catch(() => undefined);
    this.cfg.setSecret('youtube', 'access', null);
    this.cfg.setSecret('youtube', 'refresh', null);
    this.save({ channelId: '', channelTitle: '', liveChatId: '', broadcastTitle: '' });
  }

  // --- Connector --------------------------------------------------------------------------
  private authorized(): boolean {
    return !!this.config().clientId && !!this.cfg.secret('youtube', 'refresh') && !!this.config().channelId;
  }

  async start(ctx: ConnectorContext): Promise<void> {
    this.ctx = ctx;
    this.stopped = false;
    if (!this.authorized()) {
      ctx.setStatus(this.config().clientId ? 'needs_auth' : 'disabled', this.config().clientId ? 'Autorizza StreamForge su YouTube' : 'Non configurato');
      return;
    }
    const c = this.config();
    if (c.liveChatId) this.startPolling();
    else ctx.setStatus('connected', 'Nessuna live attiva collegata: usa «Cerca live»');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopPolling();
  }

  private stopPolling() {
    this.cancelPoll?.();
    this.cancelPoll = null;
    this.pageToken = null;
    this.primed = false;
    this.intervalMs = 0;
  }

  /** Looks up the channel's active broadcast and its live chat (on request only). */
  async findLive(): Promise<{ found: boolean; title?: string }> {
    if (!this.authorized()) throw new YouTubeError(401, 'YouTube non autorizzato');
    const r = await this.api<{ items?: { snippet?: { title?: string; liveChatId?: string } }[] }>('GET', '/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=5', QUOTA.broadcasts);
    const b = (r.items ?? []).find((x) => x.snippet?.liveChatId);
    if (!b) {
      this.save({ liveChatId: '', broadcastTitle: '' });
      this.stopPolling();
      this.ctx?.setStatus('connected', 'Nessuna live attiva trovata');
      return { found: false };
    }
    const changed = b.snippet!.liveChatId !== this.config().liveChatId;
    this.save({ liveChatId: b.snippet!.liveChatId!, broadcastTitle: b.snippet!.title ?? '' });
    if (changed || !this.cancelPoll) {
      this.stopPolling();
      this.startPolling();
    }
    return { found: true, title: b.snippet!.title };
  }

  private startPolling() {
    if (this.stopped) return;
    this.ctx?.setStatus('connected', `Chat della live: ${this.config().broadcastTitle || 'in corso'}`);
    this.next(0);
  }

  private next(delayMs: number) {
    if (this.stopped) return;
    this.cancelPoll?.();
    this.cancelPoll = this.schedule(delayMs, () => void this.poll());
  }

  /** One page of chat. The first page after (re)starting is only used to skip history. */
  async poll(): Promise<void> {
    const c = this.config();
    if (this.stopped || !c.liveChatId) return;
    try {
      const q = new URLSearchParams({ liveChatId: c.liveChatId, part: 'snippet,authorDetails', maxResults: '2000', ...(this.pageToken ? { pageToken: this.pageToken } : {}) });
      const r = await this.api<{ items?: Item[]; nextPageToken?: string; pollingIntervalMillis?: number; offlineAt?: string }>('GET', `/liveChat/messages?${q}`, QUOTA.list);
      this.pageToken = r.nextPageToken ?? this.pageToken;
      if (this.primed) {
        for (const it of r.items ?? []) {
          const ev = mapChatItem(it, c.liveChatId);
          if (!ev) continue;
          if (ev.user) this.remember(ev.user.login, ev.user.id);
          if (ev.type === 'chat_message') {
            const own = this.sent.match(typeof ev.data?.messageId === 'string' ? ev.data.messageId : null, ev.message, !!c.channelId && ev.user?.id === c.channelId);
            if (own) ev.data = { ...ev.data, isBot: true, __origin: own };
          }
          this.ctx?.emit(ev);
        }
      } else this.primed = true;
      if (r.offlineAt) {
        this.save({ liveChatId: '', broadcastTitle: '' });
        this.stopPolling();
        this.ctx?.setStatus('connected', 'La live è terminata');
        return;
      }
      this.intervalMs = this.budgetIntervalMs(r.pollingIntervalMillis ?? 5000);
      this.next(this.intervalMs);
    } catch (e) {
      const err = e instanceof YouTubeError ? e : new YouTubeError(0, e instanceof Error ? e.message : String(e));
      this.ctx?.log.warn({ status: err.status, err: err.message }, 'YouTube: lettura della chat non riuscita');
      if (err.status === 429 || /quota/i.test(err.message)) {
        this.ctx?.setStatus('degraded', err.message);
        this.stopPolling();
        return;
      }
      if (err.status === 401) {
        this.ctx?.setStatus('needs_auth', 'Autorizzazione YouTube scaduta o revocata: ricollega YouTube');
        this.stopPolling();
        return;
      }
      if (err.status === 403 || err.status === 404) {
        // Chat closed, disabled or not found: stop until the next "find live".
        this.save({ liveChatId: '', broadcastTitle: '' });
        this.stopPolling();
        this.ctx?.setStatus('connected', err.message);
        return;
      }
      this.next(Math.max(this.intervalMs, 15_000));
    }
  }

  private remember(login: string, id: string) {
    if (this.ids.size > 20_000) this.ids.delete(this.ids.keys().next().value!);
    this.ids.set(login, id);
  }

  private channelIdOf(user: string): string {
    const u = user.replace(/^@/, '').trim();
    if (/^UC[A-Za-z0-9_-]{22}$/.test(u)) return u;
    const id = this.ids.get(u.toLowerCase());
    if (!id) throw new YouTubeError(404, `Utente YouTube non visto in questa chat: ${u}`);
    return id;
  }

  async invoke(action: string, p: Record<string, unknown>): Promise<unknown> {
    const c = this.config();
    if (action !== 'chat.unban' && !c.liveChatId) throw new YouTubeError(409, 'Nessuna live YouTube collegata: usa «Cerca live»');
    switch (action) {
      case 'chat.send': {
        const text = String(p.message ?? '').slice(0, 200);
        if (!text.trim()) return null;
        const ref = this.sent.begin(text, currentOrigin() ?? freshOrigin('other'));
        let r: { id?: string };
        try {
          r = await this.api<{ id?: string }>('POST', '/liveChat/messages?part=snippet', QUOTA.insert, { snippet: { liveChatId: c.liveChatId, type: 'textMessageEvent', textMessageDetails: { messageText: text } } });
        } catch (e) {
          // Senza una risposta certa il messaggio può essere arrivato: la sua eco va ancora riconosciuta.
          if (e instanceof YouTubeError && e.status < 500) this.sent.cancel(ref);
          throw e;
        }
        this.sent.confirm(ref, r.id);
        return r;
      }
      case 'chat.delete_message':
        return this.api('DELETE', `/liveChat/messages?${new URLSearchParams({ id: String(p.messageId ?? '') })}`, QUOTA.delete);
      case 'chat.timeout':
      case 'chat.ban': {
        const channelId = this.channelIdOf(String(p.user ?? ''));
        const snippet = { liveChatId: c.liveChatId, type: action === 'chat.ban' ? 'permanent' : 'temporary', bannedUserDetails: { channelId }, ...(action === 'chat.timeout' ? { banDurationSeconds: Math.min(Math.max(Math.trunc(Number(p.seconds ?? 300)), 1), 1_209_600) } : {}) };
        const r = await this.api<{ id?: string }>('POST', '/liveChat/bans?part=snippet', QUOTA.ban, { snippet });
        return { banId: r.id ?? null };
      }
      case 'chat.unban': {
        const ref = typeof p.ref === 'string' && p.ref ? p.ref : null;
        if (!ref) throw new YouTubeError(400, 'Su YouTube si può revocare solo un ban fatto da StreamForge (serve il suo id)');
        return this.api('DELETE', `/liveChat/bans?${new URLSearchParams({ id: ref })}`, QUOTA.unban);
      }
    }
    throw new YouTubeError(400, `Azione non supportata: ${action}`);
  }
}
