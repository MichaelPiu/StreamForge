import type { GifProviderId, GifResult } from '@streamforge/shared';

/**
 * Provider di GIF, chiamati DAL CLIENT (browser della dashboard o Browser Source di OBS):
 * - GIPHY richiede che Search e Trending siano chiamate dal client, vieta di fare da proxy
 *   alle API o ai media e di salvare in cache risposte, URL o file. Qui: chiamate dirette,
 *   URL usati così come arrivano, nessuna cache; nei preferiti si salva solo l'id.
 * - Tenor (Google) permette la cache con aggiornamento entro 24 h; non serve: stesso schema.
 * Architettura a provider indipendenti: nuovi servizi implementano GifProvider.
 */

export class ProviderError extends Error {
  readonly status: number;
  readonly provider: GifProviderId;
  constructor(provider: GifProviderId, status: number, message: string) {
    super(message);
    this.provider = provider;
    this.status = status;
  }
}

export interface SearchOptions {
  limit?: number;
  offset?: string | number;
  rating?: 'g' | 'pg' | 'pg-13' | 'r';
  lang?: string;
}

export interface SearchPage {
  results: GifResult[];
  next: string | null;
}

export interface GifProvider {
  id: GifProviderId;
  /** Attribuzione da mostrare dove i contenuti sono visibili. */
  attribution: string;
  search(q: string, o?: SearchOptions): Promise<SearchPage>;
  trending(o?: SearchOptions): Promise<SearchPage>;
  byIds(ids: string[], o?: SearchOptions): Promise<GifResult[]>;
  categories(): Promise<{ name: string; query: string; preview: string | null }[]>;
}

type Fetch = typeof fetch;
const TIMEOUT_MS = 6000;

async function getJson(provider: GifProviderId, f: Fetch, url: string): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { signal: AbortSignal.timeout(TIMEOUT_MS), referrerPolicy: 'no-referrer', credentials: 'omit' });
  } catch (e) {
    throw new ProviderError(provider, 0, e instanceof Error && e.name === 'TimeoutError' ? 'Il provider non risponde (timeout)' : 'Provider non raggiungibile (offline?)');
  }
  if (res.status === 429) throw new ProviderError(provider, 429, 'Limite di richieste del provider raggiunto: riprova più tardi');
  if (res.status === 401 || res.status === 403) throw new ProviderError(provider, res.status, 'Chiave API non valida o non autorizzata');
  if (!res.ok) throw new ProviderError(provider, res.status, `Errore del provider (HTTP ${res.status})`);
  return res.json();
}

const httpsOnly = (u: unknown): string => (typeof u === 'string' && u.startsWith('https://') ? u : '');

// --- GIPHY ----------------------------------------------------------------------

interface GiphyImage {
  url?: string;
  mp4?: string;
  webp?: string;
  width?: string;
  height?: string;
}
interface GiphyGif {
  id: string;
  title?: string;
  rating?: string;
  images?: Record<string, GiphyImage | undefined>;
}

function giphyResult(g: GiphyGif): GifResult | null {
  const im = g.images ?? {};
  const play = im.fixed_height ?? im.downsized ?? im.original;
  const prev = im.fixed_width_small ?? im.fixed_height_small ?? im.preview_gif ?? play;
  const url = httpsOnly(play?.webp) || httpsOnly(play?.url);
  if (!url) return null;
  return {
    provider: 'giphy',
    id: String(g.id),
    title: String(g.title ?? '').slice(0, 140),
    preview: httpsOnly(prev?.webp) || httpsOnly(prev?.url) || url,
    url,
    video: httpsOnly(play?.mp4) || null,
    width: Number(play?.width ?? 200) || 200,
    height: Number(play?.height ?? 200) || 200,
    rating: g.rating ?? null,
  };
}

export function giphyProvider(apiKey: string, f: Fetch = fetch): GifProvider {
  const base = 'https://api.giphy.com/v1/gifs';
  const q = (o: SearchOptions = {}, extra: Record<string, string> = {}) =>
    new URLSearchParams({ api_key: apiKey, limit: String(Math.min(Math.max(o.limit ?? 24, 1), 50)), offset: String(o.offset ?? 0), rating: o.rating ?? 'pg', lang: o.lang ?? 'it', bundle: 'messaging_non_clips', ...extra }).toString();
  const page = (raw: unknown, o: SearchOptions): SearchPage => {
    const r = raw as { data?: GiphyGif[]; pagination?: { offset?: number; count?: number; total_count?: number } };
    const results = (r.data ?? []).map(giphyResult).filter((x): x is GifResult => !!x);
    const off = Number(o.offset ?? 0) + (r.pagination?.count ?? results.length);
    return { results, next: r.pagination?.total_count && off < r.pagination.total_count && off < 4999 ? String(off) : null };
  };
  return {
    id: 'giphy',
    attribution: 'Powered By GIPHY',
    async search(text, o = {}) {
      return page(await getJson('giphy', f, `${base}/search?${q(o, { q: text.slice(0, 50) })}`), o);
    },
    async trending(o = {}) {
      return page(await getJson('giphy', f, `${base}/trending?${q(o)}`), o);
    },
    async byIds(ids, o = {}) {
      if (!ids.length) return [];
      const raw = (await getJson('giphy', f, `${base}?${new URLSearchParams({ api_key: apiKey, ids: ids.slice(0, 100).join(','), rating: o.rating ?? 'pg-13' })}`)) as { data?: GiphyGif[] };
      return (raw.data ?? []).map(giphyResult).filter((x): x is GifResult => !!x);
    },
    async categories() {
      const raw = (await getJson('giphy', f, `${base}/categories?api_key=${encodeURIComponent(apiKey)}`)) as { data?: { name: string; name_encoded?: string; gif?: GiphyGif }[] };
      return (raw.data ?? []).slice(0, 40).map((c) => ({ name: c.name, query: c.name, preview: c.gif ? (giphyResult(c.gif)?.preview ?? null) : null }));
    },
  };
}

// --- Tenor ----------------------------------------------------------------------

interface TenorMedia {
  url?: string;
  dims?: number[];
}
interface TenorPost {
  id: string;
  title?: string;
  content_description?: string;
  media_formats?: Record<string, TenorMedia | undefined>;
  content_rating?: string;
}

const TENOR_FILTER: Record<string, string> = { g: 'high', pg: 'medium', 'pg-13': 'low', r: 'off' };

function tenorResult(p: TenorPost): GifResult | null {
  const m = p.media_formats ?? {};
  const play = m.gif ?? m.mediumgif ?? m.tinygif;
  const url = httpsOnly(play?.url);
  if (!url) return null;
  return {
    provider: 'tenor',
    id: String(p.id),
    title: String(p.title || p.content_description || '').slice(0, 140),
    preview: httpsOnly(m.tinygif?.url) || httpsOnly(m.nanogif?.url) || url,
    url,
    video: httpsOnly(m.mp4?.url) || httpsOnly(m.webm?.url) || null,
    width: play?.dims?.[0] ?? 200,
    height: play?.dims?.[1] ?? 200,
    rating: p.content_rating ?? null,
  };
}

export function tenorProvider(apiKey: string, f: Fetch = fetch, clientKey = 'streamforge'): GifProvider {
  const base = 'https://tenor.googleapis.com/v2';
  const q = (o: SearchOptions = {}, extra: Record<string, string> = {}) =>
    new URLSearchParams({ key: apiKey, client_key: clientKey, limit: String(Math.min(Math.max(o.limit ?? 24, 1), 50)), contentfilter: TENOR_FILTER[o.rating ?? 'pg'] ?? 'medium', media_filter: 'gif,tinygif,nanogif,mp4,webm', locale: (o.lang ?? 'it') + '_IT', ...(o.offset ? { pos: String(o.offset) } : {}), ...extra }).toString();
  const page = (raw: unknown): SearchPage => {
    const r = raw as { results?: TenorPost[]; next?: string };
    return { results: (r.results ?? []).map(tenorResult).filter((x): x is GifResult => !!x), next: r.next ? r.next : null };
  };
  return {
    id: 'tenor',
    attribution: 'Via Tenor',
    async search(text, o = {}) {
      return page(await getJson('tenor', f, `${base}/search?${q(o, { q: text.slice(0, 100) })}`));
    },
    async trending(o = {}) {
      return page(await getJson('tenor', f, `${base}/featured?${q(o)}`));
    },
    async byIds(ids) {
      if (!ids.length) return [];
      const raw = (await getJson('tenor', f, `${base}/posts?${new URLSearchParams({ key: apiKey, client_key: clientKey, ids: ids.slice(0, 50).join(','), media_filter: 'gif,tinygif,mp4,webm' })}`)) as { results?: TenorPost[] };
      return (raw.results ?? []).map(tenorResult).filter((x): x is GifResult => !!x);
    },
    async categories() {
      const raw = (await getJson('tenor', f, `${base}/categories?${new URLSearchParams({ key: apiKey, client_key: clientKey, contentfilter: 'medium' })}`)) as { tags?: { searchterm: string; name: string; image?: string }[] };
      return (raw.tags ?? []).slice(0, 40).map((t) => ({ name: t.name.replace(/^#/, ''), query: t.searchterm, preview: httpsOnly(t.image) || null }));
    },
  };
}

/** Filtro testuale delle richieste degli spettatori (prima di chiamare il provider). */
export function checkQuery(q: string, rules: { blocklist: string[]; allowlist: string[]; maxLength: number }): { ok: true; query: string } | { ok: false; reason: string } {
  // eslint-disable-next-line no-control-regex -- rimuove i caratteri di controllo dal testo degli spettatori
  const query = q.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
  if (!query) return { ok: false, reason: 'Ricerca vuota' };
  if (query.length > rules.maxLength) return { ok: false, reason: 'Ricerca troppo lunga' };
  const low = query.toLowerCase();
  const words = low.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const b of rules.blocklist.map((x) => x.toLowerCase().trim()).filter(Boolean)) {
    if (b.includes(' ') ? low.includes(b) : words.includes(b) || low.includes(b)) return { ok: false, reason: 'Termine non consentito' };
  }
  if (rules.allowlist.length && !rules.allowlist.map((x) => x.toLowerCase().trim()).some((a) => low === a || words.includes(a))) return { ok: false, reason: 'Ricerca non presente tra quelle consentite' };
  return { ok: true, query };
}
