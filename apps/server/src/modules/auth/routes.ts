import { Type } from 'typebox';
import { roleCapabilities, type AuthStatus } from '@streamforge/shared';
import type { Config } from '../../core/config.ts';
import type { AuditLog } from '../../core/audit.ts';
import { type App, type Guards, HttpError, clearSessionCookie, originAllowed, setSessionCookie } from '../../api/http.ts';
import { AuthError, type AuthService, SESSION_ABSOLUTE_MS } from './service.ts';

const Credentials = Type.Object(
  {
    username: Type.String({ minLength: 1, maxLength: 64 }),
    password: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

function toHttp(e: unknown): never {
  if (e instanceof AuthError) {
    const status = { invalid_credentials: 401, locked: 429, setup_closed: 409, setup_token: 403, invalid_input: 400, not_found: 404 }[e.code];
    throw new HttpError(status, e.code, e.message);
  }
  throw e;
}

/** Rate limit dedicato alle rotte di accesso, oltre al blocco per utente/IP del servizio. */
const loginLimit = { rateLimit: { max: 10, timeWindow: '1 minute' } };

export function registerAuthRoutes(app: App, deps: { auth: AuthService; guards: Guards; config: Config; audit: AuditLog; onSessionEnded: (id: string) => void; onRoleChanged?: () => void; enabledModules?: () => string[] }): void {
  const { auth, guards, config, audit, onSessionEnded, onRoleChanged } = deps;
  const maxAge = Math.floor(SESSION_ABSOLUTE_MS / 1000);

  app.get('/api/v1/auth/status', async (req): Promise<AuthStatus> => {
    const s = req.session;
    return {
      setupRequired: auth.userCount() === 0,
      authenticated: Boolean(s),
      user: s ? { id: s.user.id, username: s.user.username, role: s.user.role } : null,
      capabilities: s ? [...roleCapabilities(s.user.role)] : [],
      enabledModules: s ? (deps.enabledModules?.() ?? []) : [],
      csrfToken: s?.csrfToken ?? null,
      passwordFromEnvironment: s?.user.passwordFromEnv ?? false,
    };
  });

  app.post(
    '/api/v1/auth/setup',
    {
      config: loginLimit,
      schema: {
        body: Type.Object(
          {
            username: Type.String({ minLength: 3, maxLength: 32 }),
            password: Type.String({ minLength: 1, maxLength: 256 }),
            setupToken: Type.Optional(Type.String({ maxLength: 200 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (req, reply) => {
      if (!originAllowed(req, config.extraOrigins)) throw new HttpError(403, 'bad_origin', 'Origine della richiesta non ammessa');
      const body = req.body as { username: string; password: string; setupToken?: string };
      const user = await auth.setup(body.username, body.password, body.setupToken ?? null, config.setupToken).catch(toHttp);
      const { token, session } = auth.createSession(user.id, req.ip, req.headers['user-agent'] ?? null);
      setSessionCookie(req, reply, token, maxAge);
      return { ok: true, csrfToken: session.csrfToken };
    },
  );

  app.post('/api/v1/auth/login', { config: loginLimit, schema: { body: Credentials } }, async (req, reply) => {
    // Protezione da login CSRF: il browser invia sempre Origin sulle POST cross-site.
    if (!originAllowed(req, config.extraOrigins)) throw new HttpError(403, 'bad_origin', 'Origine della richiesta non ammessa');
    const { username, password } = req.body as { username: string; password: string };
    const { token, session } = await auth.login(username, password, req.ip, req.headers['user-agent'] ?? null).catch(toHttp);
    setSessionCookie(req, reply, token, maxAge);
    return { ok: true, csrfToken: session.csrfToken };
  });

  app.post('/api/v1/auth/logout', { preHandler: guards.mutate }, async (req, reply) => {
    auth.logout(req.session!.id);
    onSessionEnded(req.session!.id);
    audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'auth.logout', ip: req.ip });
    clearSessionCookie(req, reply);
    return { ok: true };
  });

  app.post(
    '/api/v1/auth/password',
    {
      preHandler: guards.mutate,
      config: loginLimit,
      schema: {
        body: Type.Object({ currentPassword: Type.String({ maxLength: 256 }), newPassword: Type.String({ maxLength: 256 }) }, { additionalProperties: false }),
      },
    },
    async (req) => {
      const { currentPassword, newPassword } = req.body as { currentPassword: string; newPassword: string };
      await auth.changePassword(req.session!, currentPassword, newPassword, req.ip).catch(toHttp);
      return { ok: true };
    },
  );

  app.get('/api/v1/auth/sessions', { preHandler: guards.auth }, async (req) => {
    return auth.listSessions(req.session!.user.id).map((s) => ({ ...s, current: s.id === req.session!.id }));
  });

  app.delete('/api/v1/auth/sessions/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } }, async (req) => {
    const { id } = req.params as { id: string };
    if (!auth.revokeSession(req.session!.user.id, id)) throw new HttpError(404, 'not_found', 'Sessione non trovata');
    onSessionEnded(id);
    audit.record({ actorType: 'user', actorId: req.session!.user.id, action: 'auth.session_revoked', target: id, ip: req.ip });
    return { ok: true };
  });

  // --- Utenti e ruoli (solo il proprietario: capability users:manage) ---------------
  const Role = Type.Union([Type.Literal('admin'), Type.Literal('moderator')]);
  app.get('/api/v1/auth/users', { preHandler: guards.auth }, async () => auth.listUsers());
  app.post('/api/v1/auth/users', { preHandler: guards.mutate, config: loginLimit, schema: { body: Type.Object({ username: Type.String({ minLength: 3, maxLength: 32 }), password: Type.String({ minLength: 1, maxLength: 256 }), role: Role }, { additionalProperties: false }) } }, async (req, reply) => {
    const b = req.body as { username: string; password: string; role: 'admin' | 'moderator' };
    const u = await auth.addUser(b.username, b.password, b.role, req.session!.user.id).catch(toHttp);
    return reply.code(201).send({ id: u.id, username: u.username, role: u.role });
  });
  app.patch('/api/v1/auth/users/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }), body: Type.Object({ role: Role }, { additionalProperties: false }) } }, async (req) => {
    const { id } = req.params as { id: string };
    let ok = false;
    try {
      ok = auth.setRole(id, (req.body as { role: 'admin' | 'moderator' }).role, req.session!.user.id);
    } catch (e) {
      toHttp(e);
    }
    if (!ok) throw new HttpError(404, 'not_found', 'Utente non trovato');
    // I canali live aperti seguono subito il nuovo ruolo (SR-03).
    onRoleChanged?.();
    return { ok: true };
  });
  app.delete('/api/v1/auth/users/:id', { preHandler: guards.mutate, schema: { params: Type.Object({ id: Type.String({ maxLength: 40 }) }) } }, async (req) => {
    const { id } = req.params as { id: string };
    const sessions = auth.sessionIdsOf(id);
    let ok = false;
    try {
      ok = auth.removeUser(id, req.session!.user.id);
    } catch (e) {
      toHttp(e);
    }
    if (!ok) throw new HttpError(404, 'not_found', 'Utente non trovato');
    for (const sid of sessions) onSessionEnded(sid);
    return { ok: true };
  });
}
