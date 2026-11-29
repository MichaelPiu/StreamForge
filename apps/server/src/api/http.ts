import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { KeysLockedError } from '../core/security/keys.ts';
import { roleCan, type Capability } from '@streamforge/shared';
import { FALLBACK_CAPABILITY, capabilityFor } from '../core/permissions.ts';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Config } from '../core/config.ts';
import type { Logger } from '../core/logger.ts';
import type { AuthService, SessionInfo } from '../modules/auth/service.ts';

export const SESSION_COOKIE = 'sf_session';

declare module 'fastify' {
  interface FastifyRequest {
    session: SessionInfo | null;
  }
}

export type App = FastifyInstance<Server, IncomingMessage, ServerResponse, Logger, TypeBoxTypeProvider>;

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * Origine della richiesta ammessa? Stesso host della richiesta, oppure presente nell'elenco esplicito.
 * `req.host` tiene conto di X-Forwarded-Host solo se TRUST_PROXY è impostato (proxy fidato,
 * es. app_proxy di Umbrel): così il controllo resta corretto anche se il proxy riscrive Host.
 */
export function originAllowed(req: FastifyRequest, extra: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // richieste non-browser o same-origin GET: il cookie SameSite=Strict e il token CSRF restano obbligatori
  if (extra.includes(origin)) return true;
  try {
    const host = new URL(origin).host;
    return host === req.host || host === req.headers.host;
  } catch {
    return false;
  }
}

const ROUTES = new WeakMap<object, { method: string; url: string }[]>();
export function registeredRoutes(app: object): { method: string; url: string }[] {
  return ROUTES.get(app) ?? [];
}

export interface Guards {
  /** Richiede una sessione valida. */
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Richiede sessione + token CSRF + origine ammessa: per tutte le richieste che modificano stato. */
  mutate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Richiede esplicitamente una capability (oltre alla regola per prefisso applicata da auth/mutate). */
  can: (cap: Capability) => (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

/** Ruolo della sessione → capability richiesta dalla rotta (core/permissions.ts). Rotte non descritte: solo il proprietario. */
function authorize(req: FastifyRequest): void {
  const url = req.routeOptions?.url ?? req.url.split('?')[0] ?? '';
  const cap = capabilityFor(req.method, url) ?? FALLBACK_CAPABILITY;
  if (!roleCan(req.session!.user.role, cap)) throw new HttpError(403, 'forbidden', `Il tuo ruolo non ha il permesso ${cap}`);
}

export async function createHttp(opts: { config: Config; log: Logger; auth: AuthService }): Promise<{ app: App; guards: Guards }> {
  const { config, log, auth } = opts;
  const app = Fastify({
    loggerInstance: log,
    // Solo indirizzi espliciti: Fastify ignora per sicurezza la fiducia "a numero di hop".
    trustProxy: config.trustProxy.length ? config.trustProxy.join(',') : false,
    bodyLimit: 256 * 1024,
    // Proprietà sconosciute rifiutate (400) invece di essere eliminate in silenzio.
    ajv: { customOptions: { removeAdditional: false, coerceTypes: 'array', useDefaults: true, allErrors: false } },
    // Log delle richieste gestito dal nostro hook onResponse (URL mascherati, livello debug).
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: { maxParamLength: 200 },
  }).withTypeProvider<TypeBoxTypeProvider>() as unknown as App;

  app.decorateRequest('session', null);
  // Elenco delle rotte registrate: un test verifica che ogni rotta /api/v1 abbia una capability esplicita.
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) routes.push({ method: String(m), url: r.url });
  });
  ROUTES.set(app, routes);

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        // GIPHY e Tenor: ricerche e media caricati direttamente dal client (requisito di GIPHY: niente proxy).
        imgSrc: ["'self'", 'data:', 'blob:', 'https://*.giphy.com', 'https://*.tenor.com'],
        mediaSrc: ["'self'", 'blob:', 'https://*.giphy.com', 'https://*.tenor.com'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", 'https://api.giphy.com', 'https://tenor.googleapis.com'],
        // Livelli di codice personalizzato: iframe sandbox serviti dallo stesso server.
        frameSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'self'"],
      },
    },
    // Su Umbrel la dashboard è servita in HTTP in LAN: HSTS va gestito dal proxy HTTPS, non qui.
    hsts: false,
    crossOriginEmbedderPolicy: false,
  });
  await app.register(rateLimit, {
    global: true,
    max: config.apiRateLimitPerMinute,
    timeWindow: '1 minute',
    allowList: (req) => req.url === '/healthz',
    errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, error: 'rate_limited', message: `Troppe richieste: riprova tra ${Math.ceil(ctx.ttl / 1000)} s` }),
  });
  await app.register(websocket, { options: { maxPayload: 16 * 1024 } });

  // Sessione dal cookie su ogni richiesta (risolta una volta sola).
  app.addHook('onRequest', async (req) => {
    req.session = auth.validate(req.cookies[SESSION_COOKIE]);
  });

  // Log sintetico delle richieste API con URL mascherato (il logger maschera già i token overlay).
  app.addHook('onResponse', async (req, reply) => {
    if (req.url.startsWith('/api/')) req.log.debug({ req, res: reply, ms: Math.round(reply.elapsedTime) }, 'richiesta');
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string; validation?: unknown }, req, reply) => {
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ statusCode: err.statusCode, error: err.code, message: err.message });
    if (err instanceof KeysLockedError) return reply.code(423).send({ statusCode: 423, error: 'keys_locked', message: err.message });
    if (err.validation) return reply.code(400).send({ statusCode: 400, error: 'invalid_input', message: err.message });
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err }, 'Errore non gestito');
    // Mai dettagli interni al client in caso di errore 500.
    const code = (err as { error?: unknown }).error;
    return reply.code(status).send({ statusCode: status, error: status === 500 ? 'internal_error' : (typeof code === 'string' ? code : (err.code ?? 'error')), message: status === 500 ? 'Errore interno' : err.message });
  });

  const guards: Guards = {
    auth: async (req) => {
      if (!req.session) throw new HttpError(401, 'unauthenticated', 'Accesso richiesto');
      authorize(req);
    },
    mutate: async (req) => {
      if (!req.session) throw new HttpError(401, 'unauthenticated', 'Accesso richiesto');
      if (!originAllowed(req, config.extraOrigins)) throw new HttpError(403, 'bad_origin', 'Origine della richiesta non ammessa');
      const header = req.headers['x-csrf-token'];
      if (!auth.checkCsrf(req.session, typeof header === 'string' ? header : undefined)) throw new HttpError(403, 'csrf', 'Token CSRF mancante o non valido');
      authorize(req);
    },
    can: (cap) => async (req) => {
      if (!req.session) throw new HttpError(401, 'unauthenticated', 'Accesso richiesto');
      if (!roleCan(req.session.user.role, cap)) throw new HttpError(403, 'forbidden', `Il tuo ruolo non ha il permesso ${cap}`);
    },
  };

  app.get('/healthz', async () => ({ status: 'ok' }));

  return { app, guards };
}

export function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string, maxAgeSec: number): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: req.protocol === 'https',
    maxAge: maxAgeSec,
  });
}

export function clearSessionCookie(req: FastifyRequest, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'strict', secure: req.protocol === 'https' });
}
