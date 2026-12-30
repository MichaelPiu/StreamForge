import { randomBytes } from 'node:crypto';
import { Type } from 'typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { COMMUNITY_WIDGETS, v020Losses, type Layer, type OverlayDoc, type OverlayMode, type OverlayServerMessage, type OverlayState, type SupporterPeriod } from '@streamforge/shared';
import { buildTemplate, templateList } from '@streamforge/overlay-runtime/templates';
import { buildFrameHtml, frameCsp } from '@streamforge/overlay-runtime/custom-frame';
import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';
import { randomToken } from '../../core/ids.ts';
import { ContentError, classify, sanitizeSvg } from '../../core/content.ts';
import { AssetQuotaError, type StudioStore } from './studio-store.ts';
import type { OverlayService } from './service.ts';
import type { OverlayGateway } from './gateway.ts';
import { DocError, cleanDoc } from './doc-validate.ts';
import { ImportError, MAX_UPLOAD_BYTES, PKG_PLACEHOLDER, exportCode, exportSf, importFile } from './packages.ts';

/** Accesso alle risorse dell'overlay: token dell'URL Browser Source oppure token di anteprima (dashboard). */
interface Access {
  overlayId: string | null;
  packageId: string | null;
  review: boolean;
}

const PREVIEW_TTL_MS = 30 * 60_000;

/** CSP di ogni file servito (risorse, file dei pacchetti, media): nessuno script, origine opaca. */
export const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";
/** Tipi che il browser aprirebbe come documento con script. */
export function isDocumentMime(mime: string): boolean {
  const m = mime.toLowerCase().split(';')[0]!.trim();
  return m === 'text/html' || m === 'application/xhtml+xml' || m === 'text/xml' || m === 'application/xml';
}

export interface StudioDeps {
  store: StudioStore;
  service: OverlayService;
  gateway: OverlayGateway;
  effectsConfig: () => OverlayServerMessage | null;
  mixer: () => OverlayState['mixer'];
  /** Stato del modulo Creator (M5), se attivo. */
  creator?: (need: SupporterPeriod[]) => OverlayState['creator'] | null;
  community?: (users: string[]) => OverlayState['community'] | null;
}

function walk(ls: Layer[], fn: (l: Layer) => void) {
  for (const l of ls) {
    fn(l);
    if (l.children) walk(l.children, fn);
  }
}

export function createStudio(ctx: AppContext, d: StudioDeps) {
  const { store, service, gateway } = d;
  const previews = new Map<string, Access & { exp: number }>();
  let sessionStart = 0;

  const issuePreview = (a: Access): string => {
    const now = Date.now();
    for (const [k, v] of previews) if (v.exp < now) previews.delete(k);
    if (previews.size > 500) previews.clear();
    const t = `pv_${randomToken(24)}`;
    previews.set(t, { ...a, exp: now + PREVIEW_TTL_MS });
    return t;
  };

  const access = (token: string): Access | null => {
    if (token.startsWith('pv_')) {
      const p = previews.get(token);
      return p && p.exp > Date.now() ? p : null;
    }
    const r = service.lookupToken(token);
    return r.status === 'ok' ? { overlayId: r.overlay.id, packageId: null, review: false } : null;
  };

  // --- Stato per i widget --------------------------------------------------------
  /** D-57: periodi della classifica supporter mostrati da ciascun overlay, per revisione del documento. */
  const periodsCache = new Map<string, { revision: number; periods: SupporterPeriod[]; community: boolean; users: string[] }>();
  /** Che cosa mostrano gli overlay: periodi della classifica supporter e, dalla 0.4.0, widget della Community. */
  const widgetNeeds = (overlayIds: string[]): { periods: SupporterPeriod[]; community: boolean; users: string[] } => {
    const out = new Set<SupporterPeriod>();
    const users = new Set<string>();
    let community = false;
    if (periodsCache.size > 256) periodsCache.clear(); // overlay eliminati: la cache non cresce senza limite
    for (const id of overlayIds) {
      const rev = store.revisionOf(id);
      let c = periodsCache.get(id);
      if (!c || c.revision !== rev) {
        const found = new Set<SupporterPeriod>();
        const who = new Set<string>();
        let uses = false;
        const walk = (ls: Layer[]) => {
          for (const l of ls) {
            if (l.widget?.type === 'top-supporters') found.add(l.widget.period ?? 'stream');
            if (l.widget && COMMUNITY_WIDGETS.includes(l.widget.type)) uses = true;
            if (l.widget?.type === 'points-balance' && l.widget.user) who.add(l.widget.user);
            if (l.children?.length) walk(l.children);
          }
        };
        walk(store.docInfo(id)?.doc?.layers ?? []);
        c = { revision: rev, periods: [...found], community: uses, users: [...who] };
        periodsCache.set(id, c);
      }
      for (const p of c.periods) out.add(p);
      if (c.community) community = true;
      for (const u of c.users) users.add(u);
    }
    return { periods: [...out], community, users: [...users] };
  };
  /** `overlayIds`: overlay che riceveranno questo stato (i loro widget decidono quali classifiche servono). */
  const computeState = (overlayIds: string[]): OverlayState => {
    const db = ctx.db;
    const lastOnline = db.get<{ t: string | null }>("SELECT MAX(occurred_at) AS t FROM events WHERE type = 'stream_online' AND is_test = 0")?.t;
    const since = lastOnline ?? new Date(Date.now() - 24 * 3600_000).toISOString();
    sessionStart = Date.parse(since);
    const agg = (where: string, p: string[] = []) =>
      db.get<{ follows: number; subs: number; donations: number; bits: number }>(
        `SELECT
           COALESCE(SUM(type = 'follow'), 0) AS follows,
           COALESCE(SUM(CASE WHEN type IN ('sub','resub') THEN 1 WHEN type = 'gift_sub' THEN COALESCE(json_extract(data, '$.count'), 1) ELSE 0 END), 0) AS subs,
           COALESCE(SUM(CASE WHEN type IN ('donation','superchat') THEN amount_value ELSE 0 END), 0) AS donations,
           COALESCE(SUM(CASE WHEN type = 'bits' THEN amount_value ELSE 0 END), 0) AS bits
         FROM events WHERE is_test = 0 ${where}`,
        p,
      ) ?? { follows: 0, subs: 0, donations: 0, bits: 0 };
    const recent = db
      .all<{ type: string; user_display_name: string | null; amount_value: number | null; amount_currency: string | null; message: string | null; received_at: string }>(
        "SELECT type, user_display_name, amount_value, amount_currency, message, received_at FROM events WHERE type IN ('follow','sub','resub','gift_sub','donation','bits','raid','superchat','membership','channel_points','host') ORDER BY id DESC LIMIT 25",
      )
      .map((r) => ({ type: r.type, displayName: r.user_display_name, amount: r.amount_value !== null && r.amount_currency ? { value: r.amount_value, currency: r.amount_currency } : null, message: r.message?.slice(0, 200) ?? null, at: r.received_at }));
    const top = db.get<{ name: string; total: number; cur: string }>(
      "SELECT user_display_name AS name, SUM(amount_value) AS total, MAX(amount_currency) AS cur FROM events WHERE is_test = 0 AND type IN ('donation','superchat') AND received_at >= ? AND user_display_name IS NOT NULL GROUP BY user_id ORDER BY total DESC LIMIT 1",
      [since],
    );
    let leaderboard: OverlayState['leaderboard'];
    let vars: Record<string, string> = {};
    try {
      leaderboard = db.all<{ display_name: string; points: number }>('SELECT display_name, points FROM automation_points ORDER BY points DESC LIMIT 10').map((r) => ({ displayName: r.display_name, points: r.points }));
      for (const g of db.all<{ name: string; value: string }>("SELECT name, value FROM automation_globals WHERE name NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY updated_at DESC LIMIT 100")) {
        const v = JSON.parse(g.value) as unknown;
        vars[g.name] = typeof v === 'string' ? v.slice(0, 300) : JSON.stringify(v).slice(0, 300);
      }
      for (const c of db.all<{ name: string; value: number }>('SELECT name, value FROM automation_counters LIMIT 100')) vars[`counter.${c.name}`] = String(c.value);
    } catch {
      leaderboard = [];
      vars = {};
    }
    const need = widgetNeeds(overlayIds);
    const creator = d.creator?.(need.periods) ?? null;
    const community = need.community ? (d.community?.(need.users) ?? null) : null;
    if (creator) {
      // Le variabili rendono i dati Creator disponibili anche ai widget e ai testi esistenti ({{var.creator.name}}).
      const np = creator.nowPlaying;
      if (np) vars.nowPlaying = np.artist ? `${np.artist} — ${np.title}` : np.title;
      const p = creator.profile;
      if (p.displayName) vars['creator.name'] = p.displayName;
      if (p.bio) vars['creator.bio'] = p.bio;
      p.links.forEach((l, i) => (vars[`creator.link${i + 1}`] = `${l.label}: ${l.url.replace(/^https:\/\//, '')}`));
    }
    return {
      ...(creator ? { creator } : {}),
      ...(community ? { community } : {}),
      counts: agg(''),
      session: agg('AND received_at >= ?', [since]),
      recent,
      topDonor: top ? { displayName: top.name, total: Math.round(top.total * 100) / 100, currency: top.cur } : null,
      leaderboard,
      vars,
      mixer: d.mixer(),
    };
  };

  const configFor = (overlayId: string): OverlayServerMessage[] => {
    const info = store.docInfo(overlayId);
    const mode: OverlayMode = info?.mode ?? 'events';
    if (mode === 'events') return [];
    // Le classifiche richieste da tutti gli overlay connessi: lo stato resta lo stesso per tutti (cache condivisa).
    const state = computeState([...new Set([overlayId, ...gateway.connectedOverlayIds()])]);
    const eff = mode === 'effects' ? d.effectsConfig() : null;
    const msg: OverlayServerMessage = { type: 'config', mode, doc: info?.doc ?? null, state, ...(eff && eff.type === 'config' && eff.effects ? { effects: eff.effects } : {}) };
    return [msg];
  };

  let stateTimer: NodeJS.Timeout | null = null;
  /** Dopo un evento: nuovo stato a tutti gli overlay connessi (con un breve raggruppamento). */
  const scheduleState = () => {
    if (stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      const ids = gateway.connectedOverlayIds().filter((id) => store.modeOf(id) !== 'events');
      if (!ids.length) return;
      const state = computeState(ids);
      for (const id of ids) gateway.sendTo(id, { type: 'state', state });
    }, 400);
    stateTimer.unref();
  };

  const pushDoc = (overlayId: string) => {
    // Nessun Browser Source collegato: niente da inviare e nessuno stato da calcolare (D-57).
    if (!gateway.connectedOverlayIds().includes(overlayId)) return;
    for (const m of configFor(overlayId)) gateway.sendTo(overlayId, m);
  };

  const createOverlay = (name: string, mode: OverlayMode, doc: OverlayDoc | null, templateId: string | null, packageId: string | null = null) => {
    return ctx.db.transaction(() => {
      const o = service.create(name, 'events');
      store.setDoc(o.id, { mode, doc, templateId, packageId });
      return o;
    });
  };

  // --- Risposte binarie -----------------------------------------------------------
  const sendAsset = (req: FastifyRequest, reply: FastifyReply, a: { mime: string; data: Buffer; sha256: string }, cors = false) => {
    const etag = `"${a.sha256.slice(0, 32)}"`;
    reply.header('ETag', etag).header('Cache-Control', 'private, max-age=86400').header('X-Content-Type-Options', 'nosniff').header('Cross-Origin-Resource-Policy', 'cross-origin');
    // Stessa politica per ogni file servito, di qualunque tipo: aperto direttamente non esegue nulla
    // nel contesto del server (origine opaca). Come risorsa di un frame la CSP non si applica.
    reply.header('Content-Security-Policy', FILE_CSP);
    if (cors) reply.header('Access-Control-Allow-Origin', '*');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    return reply.type(a.mime).send(a.data);
  };

  const frame = (req: FastifyRequest, reply: FastifyReply, layer: Layer, a: Access, token: string) => {
    const c = layer.custom!;
    const self = `${req.protocol}://${req.host}`;
    const pkgId = c.packageId && c.packageId !== PKG_PLACEHOLDER ? c.packageId : null;
    const pkg = pkgId ? store.pkg(pkgId) : null;
    if (pkgId && (!pkg || (pkg.status !== 'approved' && !a.review))) throw new HttpError(403, 'not_approved', 'Pacchetto non approvato');
    const granted = a.review ? [] : [...new Set([...(c.allowNetwork ?? []), ...(pkg?.grantedHosts ?? [])])];
    const entryDir = c.entry && c.entry.includes('/') ? c.entry.slice(0, c.entry.lastIndexOf('/') + 1) : '';
    // Segmenti codificati (come gli URL dei file del pacchetto): il valore va anche in `base-uri` (F-01).
    const packageBase = pkgId ? `${self}/overlay/pkg/${encodeURIComponent(token)}/${encodeURIComponent(pkgId)}/${entryDir.split('/').map(encodeURIComponent).join('/')}` : null;
    // Valori dei campi che puntano a risorse caricate: diventano URL serviti con lo stesso token.
    const fields = Object.fromEntries(Object.entries(c.fields ?? {}).map(([k, f]) => [k, typeof f.value === 'string' && /^asset:[0-9A-Z]{26}$/.test(f.value) ? { ...f, value: `${self}/overlay/media/${token}/${f.value.slice(6)}` } : f]));
    let code = { ...c, fields };
    if (pkgId && c.entry && !c.html && !c.js) {
      const entry = store.packageFile(pkgId, c.entry);
      if (!entry) throw new HttpError(404, 'not_found', 'File iniziale del pacchetto mancante');
      const html = entry.data.toString('utf8');
      code = { ...code, html: html.replace(/<!doctype[^>]*>/i, '').replace(/<\/?(html|head|body)[^>]*>/gi, '') };
    }
    const opts = { code, packageBase, allowHosts: granted, nonce: randomBytes(16).toString('base64') };
    return reply
      .header('Content-Security-Policy', frameCsp(opts, self))
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .type('text/html; charset=utf-8')
      .send(buildFrameHtml(opts));
  };

  const findLayer = (doc: OverlayDoc | null, layerId: string): Layer | null => {
    let f: Layer | null = null;
    if (doc) walk(doc.layers, (l) => (f = f ?? (l.id === layerId ? l : null)));
    return f;
  };

  const audit = (req: FastifyRequest, action: string, target?: string | null, details?: Record<string, unknown>) =>
    ctx.audit.record({ actorType: 'user', actorId: req.session?.user.id ?? null, action, target: target ?? null, details, ip: req.ip });

  function routes(): void {
    const { app, guards } = ctx;
    const Id = Type.Object({ id: Type.String({ maxLength: 40 }) });
    const toHttp = (e: unknown): never => {
      if (e instanceof DocError) throw new HttpError(400, 'invalid_doc', e.message);
      if (e instanceof ImportError) throw new HttpError(e.code === 'too_large' ? 413 : 400, `import_${e.code}`, e.message);
      if (e instanceof AssetQuotaError) throw new HttpError(507, 'quota', e.message);
      if (e instanceof ContentError) throw new HttpError(400, 'invalid_file', e.message);
      throw e;
    };

    // --- Pubbliche per OBS (protette dal token dell'URL) ---------------------------
    app.get('/overlay/media/:token/:asset', { config: { rateLimit: { max: 3000, timeWindow: '1 minute' } }, schema: { params: Type.Object({ token: Type.String({ maxLength: 120 }), asset: Type.String({ maxLength: 40 }) }) } }, async (req, reply) => {
      const { token, asset } = req.params as { token: string; asset: string };
      if (!access(token)) throw new HttpError(404, 'not_found', 'Risorsa non trovata');
      const a = store.assetData(asset);
      if (!a) throw new HttpError(404, 'not_found', 'Risorsa non trovata');
      return sendAsset(req, reply, a, true);
    });
    app.get('/overlay/pkg/:token/:pkg/*', { config: { rateLimit: { max: 3000, timeWindow: '1 minute' } } }, async (req, reply) => {
      const { token, pkg } = req.params as { token: string; pkg: string; '*': string };
      const path = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
      const a = access(token);
      const p = a ? store.pkg(pkg) : null;
      if (!a || !p || path.includes('..') || (p.status !== 'approved' && !(a.review && a.packageId === pkg))) throw new HttpError(404, 'not_found', 'File non trovato');
      const f = store.packageFile(pkg, path);
      // Le pagine HTML dei pacchetti si mostrano solo dentro il frame isolato (/overlay/custom, /overlay/review):
      // il frame ne incorpora il file iniziale e non può aprire altri documenti (frame-src 'none').
      if (!f || isDocumentMime(f.mime)) throw new HttpError(404, 'not_found', 'File non trovato');
      return sendAsset(req, reply, f, true);
    });
    app.get('/overlay/custom/:token/:layer', { schema: { params: Type.Object({ token: Type.String({ maxLength: 120 }), layer: Type.String({ maxLength: 40 }) }) } }, async (req, reply) => {
      const { token, layer } = req.params as { token: string; layer: string };
      const a = access(token);
      if (!a?.overlayId) throw new HttpError(404, 'not_found', 'Overlay non trovato');
      const l = findLayer(store.docInfo(a.overlayId)?.doc ?? null, layer);
      if (!l?.custom) throw new HttpError(404, 'not_found', 'Livello non trovato');
      return frame(req, reply, l, a, token);
    });
    // Anteprima di un pacchetto in revisione: rete sempre bloccata, nessun permesso concesso.
    app.get('/overlay/review/:token', { schema: { params: Type.Object({ token: Type.String({ maxLength: 120 }) }) } }, async (req, reply) => {
      const { token } = req.params as { token: string };
      const a = access(token);
      if (!a?.packageId || !a.review) throw new HttpError(404, 'not_found', 'Anteprima scaduta');
      const p = store.pkg(a.packageId);
      const ov = (p?.manifest.overlays as { custom?: Layer['custom']; doc?: OverlayDoc }[] | undefined)?.[0];
      const custom = ov?.custom ?? (ov?.doc ? (() => {
        let f: Layer | null = null;
        walk(ov.doc!.layers, (l) => (f = f ?? (l.custom ? l : null)));
        return (f as Layer | null)?.custom;
      })() : undefined);
      if (!p || !custom) throw new HttpError(404, 'not_found', 'Nessun codice da mostrare');
      const layer = { id: 'review', name: p.name, kind: 'custom', custom: { ...custom, packageId: custom.packageId === PKG_PLACEHOLDER || !custom.packageId ? p.id : custom.packageId, entry: custom.entry ?? (p.manifest.entry as string | undefined) } } as Layer;
      return frame(req, reply, layer, a, token);
    });

    // --- Template e libreria ------------------------------------------------------
    app.get('/api/v1/studio/templates', { preHandler: guards.auth }, async () => templateList());
    app.get('/api/v1/studio/templates/:id', { preHandler: guards.auth, schema: { params: Id } }, async (req) => {
      const doc = buildTemplate((req.params as { id: string }).id);
      if (!doc) throw new HttpError(404, 'not_found', 'Template non trovato');
      return doc;
    });
    app.get('/api/v1/studio/library', { preHandler: guards.auth }, async () => ({
      templates: templateList(),
      favorites: store.favorites(),
      recent: store.recent(),
      collections: store.collections(),
      packages: store.packages().map(({ manifest: _m, findings, ...p }) => ({ ...p, findingCount: findings.length })),
    }));
    app.put('/api/v1/studio/library/favorites/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 120 }) }), body: Type.Object({ on: Type.Boolean() }, { additionalProperties: false }) } }, async (req) => {
      store.setFavorite((req.params as { id: string }).id, (req.body as { on: boolean }).on);
      return { favorites: store.favorites() };
    });
    app.put('/api/v1/studio/library/collections/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }), body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 60 }), items: Type.Array(Type.String({ maxLength: 120 }), { maxItems: 500 }) }, { additionalProperties: false }) } }, async (req) => {
      const { id } = req.params as { id: string };
      const b = req.body as { name: string; items: string[] };
      return { id: store.saveCollection(id === 'new' ? null : id, b.name, b.items) };
    });
    app.delete('/api/v1/studio/library/collections/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => ({ ok: store.deleteCollection((req.params as { id: string }).id) }));

    // --- Documenti degli overlay ----------------------------------------------------
    app.post('/api/v1/studio/overlays', { preHandler: guards.mutate, schema: { body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 80 }), mode: Type.Union([Type.Literal('studio'), Type.Literal('effects'), Type.Literal('events')]), templateId: Type.Optional(Type.String({ maxLength: 80 })), doc: Type.Optional(Type.Unknown()) }, { additionalProperties: false }) } }, async (req, reply) => {
      const b = req.body as { name: string; mode: OverlayMode; templateId?: string; doc?: unknown };
      let doc: OverlayDoc | null = null;
      try {
        if (b.doc) doc = cleanDoc(b.doc);
        else if (b.templateId) {
          const t = buildTemplate(b.templateId);
          if (!t) throw new HttpError(404, 'not_found', 'Template non trovato');
          doc = cleanDoc(t);
        } else if (b.mode === 'studio') doc = cleanDoc({ layers: [] });
      } catch (e) {
        toHttp(e);
      }
      const o = createOverlay(b.name.trim(), b.mode, doc, b.templateId ?? null);
      if (b.templateId) store.touchRecent(`template:${b.templateId}`);
      audit(req, 'overlay.create', o.id, { mode: b.mode, templateId: b.templateId ?? null });
      return reply.code(201).send({ id: o.id });
    });
    app.get('/api/v1/studio/overlays/:id', { preHandler: guards.auth, schema: { params: Id } }, async (req) => {
      const { id } = req.params as { id: string };
      const o = service.get(id);
      if (!o) throw new HttpError(404, 'not_found', 'Overlay non trovato');
      const info = store.docInfo(id);
      store.touchRecent(`overlay:${id}`);
      return { id, name: o.name, mode: info?.mode ?? 'events', templateId: info?.templateId ?? null, packageId: info?.packageId ?? null, revision: info?.revision ?? 0, doc: info?.doc ?? null, previewToken: issuePreview({ overlayId: id, packageId: null, review: false }) };
    });
    app.put('/api/v1/studio/overlays/:id/doc', { preHandler: guards.mutate, bodyLimit: 4 * 1024 * 1024, schema: { params: Id, body: Type.Object({ doc: Type.Unknown(), revision: Type.Optional(Type.Integer()) }, { additionalProperties: false }) } }, async (req) => {
      const { id } = req.params as { id: string };
      const b = req.body as { doc: unknown; revision?: number };
      if (!service.get(id)) throw new HttpError(404, 'not_found', 'Overlay non trovato');
      const info = store.docInfo(id);
      if (b.revision !== undefined && info && info.revision !== b.revision) throw new HttpError(409, 'conflict', 'Il documento è stato modificato altrove: ricarica l’editor');
      let doc: OverlayDoc;
      try {
        doc = cleanDoc(b.doc);
      } catch (e) {
        return toHttp(e);
      }
      const revision = store.setDoc(id, { mode: info?.mode === 'effects' ? 'effects' : 'studio', doc });
      pushDoc(id);
      return { revision };
    });
    app.post('/api/v1/studio/overlays/:id/duplicate', { preHandler: guards.mutate, schema: { params: Id } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const o = service.get(id);
      const info = store.docInfo(id);
      if (!o) throw new HttpError(404, 'not_found', 'Overlay non trovato');
      const copy = createOverlay(`${o.name} (copia)`.slice(0, 80), info?.mode ?? 'events', info?.doc ?? null, info?.templateId ?? null, info?.packageId ?? null);
      return reply.code(201).send({ id: copy.id });
    });
    /** M5: controlli dal vivo di un overlay (salta l'alert in corso; pulsanti dei widget StreamElements). */
    app.post('/api/v1/studio/overlays/:id/control', { preHandler: guards.mutate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { params: Id, body: Type.Object({ op: Type.Union([Type.Literal('skip'), Type.Literal('widget-button')]), layerId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]{1,40}$' })), field: Type.Optional(Type.String({ pattern: '^[A-Za-z_][\\w-]{0,63}$' })) }, { additionalProperties: false }) } }, async (req) => {
      const { id } = req.params as { id: string };
      if (!service.get(id)) throw new HttpError(404, 'not_found', 'Overlay non trovato');
      const b = req.body as { op: 'skip' | 'widget-button'; layerId?: string; field?: string };
      let control: { op: 'skip' } | { op: 'widget-button'; layerId: string; field: string } = { op: 'skip' };
      if (b.op === 'widget-button') {
        const l = findLayer(store.docInfo(id)?.doc ?? null, b.layerId ?? '');
        const f = l?.custom?.fields?.[b.field ?? ''];
        // Solo i campi "button" dichiarati dal widget: nessun messaggio arbitrario verso il codice importato.
        if (!l || !f || f.type !== 'button') throw new HttpError(404, 'not_found', 'Pulsante del widget non trovato');
        control = { op: 'widget-button', layerId: l.id, field: b.field! };
      }
      const eventId = `ctl-${randomToken(9)}`;
      const payload = { eventId, type: 'sf.control' as const, control };
      const { seq } = service.enqueue(id, payload);
      return { delivered: gateway.push(id, seq, payload) };
    });
    /** Test di un singolo overlay: l'alert arriva solo a questo overlay, senza scrivere nell'event log. */
    app.post('/api/v1/studio/overlays/:id/test', { preHandler: guards.mutate, config: { rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { params: Id, body: Type.Object({ type: Type.String({ pattern: '^[a-z_]{1,30}$' }), displayName: Type.Optional(Type.String({ maxLength: 64 })), amount: Type.Optional(Type.Number({ minimum: 0, maximum: 1_000_000 })), currency: Type.Optional(Type.String({ pattern: '^[A-Z]{3}$' })), message: Type.Optional(Type.String({ maxLength: 500 })), extra: Type.Optional(Type.Record(Type.String({ maxLength: 30 }), Type.Union([Type.String({ maxLength: 120 }), Type.Number(), Type.Boolean()]))) }, { additionalProperties: false }) } }, async (req) => {
      const { id } = req.params as { id: string };
      if (!service.get(id)) throw new HttpError(404, 'not_found', 'Overlay non trovato');
      const b = req.body as { type: string; displayName?: string; amount?: number; currency?: string; message?: string; extra?: Record<string, string | number | boolean> };
      const eventId = `test-${randomToken(9)}`;
      const alert = { eventId, platform: 'system' as const, type: b.type, displayName: b.displayName ?? 'Tester', amount: b.amount !== undefined ? { value: b.amount, currency: b.currency ?? 'EUR' } : null, message: b.message ?? null, test: true, occurredAt: new Date().toISOString(), ...(b.extra ? { extra: b.extra } : {}) };
      const payload = { eventId, type: 'sf.alert' as const, alert, test: true };
      const { seq } = service.enqueue(id, payload);
      return { delivered: gateway.push(id, seq, payload) };
    });

    // --- Risorse --------------------------------------------------------------------
    app.get('/api/v1/studio/assets', { preHandler: guards.auth, schema: { querystring: Type.Object({ cls: Type.Optional(Type.String({ maxLength: 10 })), source: Type.Optional(Type.String({ maxLength: 10 })) }) } }, async (req) => ({ assets: store.assets(req.query as { cls?: string; source?: string }), usedBytes: store.totalAssetBytes() }));
    app.get('/api/v1/studio/assets/:id/raw', { preHandler: guards.auth, schema: { params: Id } }, async (req, reply) => {
      const a = store.assetData((req.params as { id: string }).id);
      if (!a) throw new HttpError(404, 'not_found', 'Risorsa non trovata');
      return sendAsset(req, reply, a);
    });
    app.patch('/api/v1/studio/assets/:id', { preHandler: guards.mutate, schema: { params: Id, body: Type.Object({ name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), tags: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 20 })), license: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])), author: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])) }, { additionalProperties: false }) } }, async (req) => {
      if (!store.updateAssetMeta((req.params as { id: string }).id, req.body as object)) throw new HttpError(404, 'not_found', 'Risorsa non trovata');
      return { ok: true };
    });
    app.delete('/api/v1/studio/assets/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
      const r = store.deleteAsset((req.params as { id: string }).id);
      if (r === 'in_use') throw new HttpError(409, 'in_use', 'La risorsa fa parte di un pacchetto importato: elimina il pacchetto');
      if (r === 'not_found') throw new HttpError(404, 'not_found', 'Risorsa non trovata');
      return { ok: true };
    });

    // Caricamenti binari: contesto separato (parser e limite solo qui), sessione e CSRF verificati prima di leggere il corpo.
    app.register(async (sub) => {
      sub.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body));
      const Q = { querystring: Type.Object({ name: Type.String({ minLength: 1, maxLength: 200 }) }) };
      sub.post('/api/v1/studio/assets', { onRequest: guards.mutate, bodyLimit: MAX_UPLOAD_BYTES, schema: Q }, async (req, reply) => {
        const buf = req.body;
        if (!Buffer.isBuffer(buf)) throw new HttpError(415, 'content_type', 'Invia il file come application/octet-stream');
        const name = (req.query as { name: string }).name;
        try {
          const kind = classify(name, buf);
          if (!['image', 'video', 'audio', 'font', 'svg'].includes(kind.cls)) throw new HttpError(400, 'invalid_file', 'Sono ammesse solo immagini, SVG, video, audio e font');
          const data = kind.cls === 'svg' ? Buffer.from(sanitizeSvg(buf.toString('utf8')).svg) : buf;
          const r = store.putAsset({ name, mime: kind.mime, cls: kind.cls, data });
          audit(req, 'asset.upload', r.asset.id, { mime: kind.mime, size: data.length });
          return reply.code(r.duplicate ? 200 : 201).send(r);
        } catch (e) {
          return toHttp(e);
        }
      });
      sub.post('/api/v1/studio/import', { onRequest: guards.mutate, bodyLimit: MAX_UPLOAD_BYTES, schema: Q }, async (req) => {
        const buf = req.body;
        if (!Buffer.isBuffer(buf)) throw new HttpError(415, 'content_type', 'Invia il file come application/octet-stream');
        try {
          const r = importFile(store, (req.query as { name: string }).name, buf);
          audit(req, 'overlay.import', r.packageId ?? null, { kind: r.kind, format: r.summary?.format ?? null });
          return r;
        } catch (e) {
          return toHttp(e);
        }
      });
    });

    // --- Pacchetti importati ------------------------------------------------------
    app.get('/api/v1/studio/packages', { preHandler: guards.auth }, async () => store.packages().map(({ manifest: _m, ...p }) => p));
    app.get('/api/v1/studio/packages/:id', { preHandler: guards.auth, schema: { params: Id } }, async (req) => {
      const { id } = req.params as { id: string };
      const p = store.pkg(id, true);
      if (!p) throw new HttpError(404, 'not_found', 'Pacchetto non trovato');
      const overlays = (p.manifest.overlays as { name: string; mode?: string; custom?: Layer['custom']; doc?: OverlayDoc }[] | undefined) ?? [];
      return {
        ...p,
        overlays: overlays.map((o) => ({ name: o.name, mode: o.mode ?? 'studio', layers: o.doc ? o.doc.layers.length : 1, compat: o.custom?.compat ?? 'none', fields: o.custom?.fields ?? null })),
        warnings: (p.manifest.warnings as string[] | undefined) ?? [],
        reviewToken: issuePreview({ overlayId: null, packageId: id, review: true }),
      };
    });
    app.post('/api/v1/studio/packages/:id/review', { preHandler: guards.mutate, schema: { params: Id, body: Type.Object({ status: Type.Union([Type.Literal('approved'), Type.Literal('rejected')]), grantedHosts: Type.Array(Type.String({ maxLength: 120 }), { maxItems: 20 }), fieldValues: Type.Optional(Type.Record(Type.String({ maxLength: 40 }), Type.Union([Type.String({ maxLength: 2000 }), Type.Number(), Type.Boolean()]))) }, { additionalProperties: false }) } }, async (req) => {
      const { id } = req.params as { id: string };
      const b = req.body as { status: 'approved' | 'rejected'; grantedHosts: string[]; fieldValues?: Record<string, string | number | boolean> };
      const p = store.pkg(id);
      if (!p) throw new HttpError(404, 'not_found', 'Pacchetto non trovato');
      // Si possono concedere solo domini effettivamente richiesti dal pacchetto.
      const hosts = b.grantedHosts.filter((h) => p.hosts.includes(h));
      if (b.fieldValues && b.status === 'approved') {
        const overlays = (p.manifest.overlays as { custom?: Layer['custom'] }[] | undefined) ?? [];
        for (const o of overlays) for (const [k, v] of Object.entries(b.fieldValues)) if (o.custom?.fields?.[k]) o.custom.fields[k]!.value = v;
        ctx.db.run('UPDATE overlay_packages SET manifest = ? WHERE id = ?', [JSON.stringify({ ...p.manifest, overlays }), id]);
      }
      store.reviewPackage(id, b.status, b.status === 'approved' ? hosts : []);
      audit(req, `overlay.package_${b.status}`, id, { grantedHosts: hosts });
      return { ok: true, grantedHosts: hosts };
    });
    app.post('/api/v1/studio/packages/:id/install', { preHandler: guards.mutate, schema: { params: Id } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const p = store.pkg(id);
      if (!p) throw new HttpError(404, 'not_found', 'Pacchetto non trovato');
      if (p.status !== 'approved') throw new HttpError(409, 'not_approved', 'Approva il pacchetto nella schermata di revisione prima di installarlo');
      const created: string[] = [];
      for (const o of (p.manifest.overlays as { name: string; mode?: OverlayMode; templateId?: string | null; custom?: Layer['custom']; doc?: OverlayDoc }[] | undefined) ?? []) {
        let doc: OverlayDoc;
        if (o.doc) {
          doc = JSON.parse(JSON.stringify(o.doc).replaceAll(PKG_PLACEHOLDER, id)) as OverlayDoc;
        } else {
          const custom = { ...(o.custom ?? { html: '', css: '', js: '' }), packageId: p.files?.length !== 0 ? id : undefined, entry: o.custom?.entry ?? (p.manifest.entry as string | undefined) } as Layer['custom'];
          doc = cleanDoc({ layers: [{ id: 'custom', name: p.name, kind: 'custom', x: 0, y: 0, w: 1920, h: 1080, custom }] });
          const hasFiles = ctx.db.get('SELECT 1 FROM overlay_package_files WHERE package_id = ? LIMIT 1', [id]);
          walk(doc.layers, (l) => {
            if (l.custom && hasFiles) l.custom.packageId = id;
          });
        }
        const ov = createOverlay(o.name.slice(0, 80), o.mode ?? 'studio', cleanDoc(doc), o.templateId ?? null, id);
        created.push(ov.id);
      }
      audit(req, 'overlay.package_installed', id, { overlays: created.length });
      return reply.code(201).send({ overlays: created });
    });
    app.delete('/api/v1/studio/packages/:id', { preHandler: guards.mutate, schema: { params: Id } }, async (req) => {
      const { id } = req.params as { id: string };
      const used = ctx.db.get('SELECT 1 FROM overlay_docs WHERE package_id = ? LIMIT 1', [id]);
      if (used) throw new HttpError(409, 'in_use', 'Il pacchetto è usato da un overlay: elimina prima l’overlay');
      if (!store.deletePackage(id)) throw new HttpError(404, 'not_found', 'Pacchetto non trovato');
      audit(req, 'overlay.package_deleted', id);
      return { ok: true };
    });

    // --- Esportazione ---------------------------------------------------------------
    const exportItems = (ids: string[]) =>
      ids.map((id) => {
        const o = service.get(id);
        const info = store.docInfo(id);
        if (!o || !info?.doc) throw new HttpError(400, 'invalid_input', `Overlay senza documento esportabile: ${id}`);
        return { name: o.name, mode: info.mode, templateId: info.templateId, doc: info.doc };
      });
    // M5 (C2): cosa perderebbe la 0.2.0 importando questi overlay. Nessuna perdita silenziosa.
    app.post('/api/v1/studio/export/check', { preHandler: guards.mutate, schema: { body: Type.Object({ overlayIds: Type.Array(Type.String({ maxLength: 40 }), { minItems: 1, maxItems: 200 }) }, { additionalProperties: false }) } }, async (req) => {
      const items = exportItems((req.body as { overlayIds: string[] }).overlayIds);
      return { losses: v020Losses(items.map((i) => i.doc)) };
    });
    app.post('/api/v1/studio/export', { preHandler: guards.mutate, schema: { body: Type.Object({ overlayIds: Type.Array(Type.String({ maxLength: 40 }), { minItems: 1, maxItems: 200 }), name: Type.String({ minLength: 1, maxLength: 100 }), author: Type.String({ maxLength: 100 }), license: Type.String({ minLength: 1, maxLength: 100 }), version: Type.String({ pattern: '^\\d+\\.\\d+\\.\\d+$' }), description: Type.Optional(Type.String({ maxLength: 2000 })), acknowledgeLosses: Type.Optional(Type.Boolean()) }, { additionalProperties: false }) } }, async (req, reply) => {
      const b = req.body as { overlayIds: string[]; name: string; author: string; license: string; version: string; description?: string; acknowledgeLosses?: boolean };
      const items = exportItems(b.overlayIds);
      const losses = v020Losses(items.map((i) => i.doc));
      // Bloccante: con funzioni che la 0.2.0 perderebbe serve la conferma esplicita (elenco nella risposta).
      if (losses.length && !b.acknowledgeLosses) return reply.code(409).send({ statusCode: 409, error: 'compat_losses', message: 'Questi overlay usano funzioni che la 0.2.0 non conosce: conferma per esportare', losses });
      const zip = exportSf(store, items, { ...b, description: b.description ?? '', appVersion: ctx.config.version, losses });
      const file = `${b.name.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) || 'overlay'}.sf-overlay`;
      audit(req, 'overlay.export', null, { overlays: items.length, bytes: zip.length, v020Losses: losses.map((l) => l.feature) });
      return reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="${file}"`).header('Cache-Control', 'no-store').send(zip);
    });
    app.post('/api/v1/studio/overlays/:id/export-code/:layer', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }), layer: Type.String({ maxLength: 40 }) }) } }, async (req, reply) => {
      const { id, layer } = req.params as { id: string; layer: string };
      const l = findLayer(store.docInfo(id)?.doc ?? null, layer);
      if (!l?.custom) throw new HttpError(404, 'not_found', 'Livello di codice non trovato');
      return reply.header('Content-Type', 'application/zip').header('Content-Disposition', 'attachment; filename="widget.zip"').header('Cache-Control', 'no-store').send(exportCode(store, l));
    });
  }

  return { routes, configFor, scheduleState, computeState, createOverlay, pushDoc, issuePreview, sessionStart: () => sessionStart };
}
