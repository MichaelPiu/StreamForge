import { createHash, timingSafeEqual } from 'node:crypto';
import type { Database } from '../../core/db/database.ts';
import type { Migration } from '../../core/db/migrate.ts';
import type { Logger } from '../../core/logger.ts';
import type { AuditLog } from '../../core/audit.ts';
import { randomToken, ulid } from '../../core/ids.ts';
import { hashPassword, needsRehash, passwordProblem, verifyPassword } from '../../core/security/password.ts';

export const AUTH_MIGRATIONS: Migration[] = [
  {
    id: 'auth/0001_users_sessions',
    sql: `
      CREATE TABLE users (
        id            TEXT PRIMARY KEY,
        username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL CHECK (role IN ('owner','admin','moderator')),
        password_from_env INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL,
        last_login_at TEXT
      );

      CREATE TABLE sessions (
        id           TEXT PRIMARY KEY,
        token_hash   TEXT NOT NULL UNIQUE,
        user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        csrf_token   TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        ip           TEXT,
        user_agent   TEXT
      );
      CREATE INDEX sessions_user ON sessions(user_id);
    `,
  },
];

export const SESSION_IDLE_MS = 7 * 86_400_000;
export const SESSION_ABSOLUTE_MS = 30 * 86_400_000;
const LOCK_AFTER = 5;
const LOCK_MS = 5 * 60_000;
/**
 * SR-06: una voce dei tentativi falliti si elimina dopo un'ora senza nuovi errori, mai mentre il
 * blocco è attivo. Un'ora (e non la durata del blocco) perché il conteggio non si azzeri prima:
 * chi insiste riceve un nuovo blocco a ogni errore, come prima.
 */
const FAILURE_TTL_MS = 60 * 60_000;
/** Numero massimo di voci: oltre, si eliminano le più vecchie non bloccate (mai un blocco attivo). */
const FAILURE_MAX = 10_000;
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface AuthUser {
  id: string;
  username: string;
  role: string;
  passwordFromEnv: boolean;
}

export interface SessionInfo {
  id: string;
  user: AuthUser;
  csrfToken: string;
}

export type AuthErrorCode = 'invalid_credentials' | 'locked' | 'setup_closed' | 'setup_token' | 'invalid_input' | 'not_found';

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  password_from_env: number;
}

export class AuthService {
  /** Ordine di inserimento = ordine dell'ultimo errore (ogni aggiornamento reinserisce la voce). */
  private readonly failures = new Map<string, { n: number; until: number; last: number }>();
  // Hash fittizio: anche con username inesistente si calcola un argon2, così i tempi di risposta non rivelano quali utenti esistono.
  private dummyHash: Promise<string> | null = null;

  private readonly db: Database;
  private readonly audit: AuditLog;
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(db: Database, audit: AuditLog, log: Logger, now: () => number = Date.now) {
    this.db = db;
    this.audit = audit;
    this.log = log;
    this.now = now;
  }

  userCount(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')?.n ?? 0;
  }

  /** Su Umbrel: crea l'owner con la password mostrata da Umbrel (${APP_PASSWORD}) se non esiste ancora nessun utente. */
  async bootstrapFromEnv(username: string, password: string | null): Promise<boolean> {
    if (!password || this.userCount() > 0) return false;
    await this.createUser(username, password, 'owner', true);
    this.audit.record({ actorType: 'system', action: 'user.bootstrap', target: username });
    this.log.info({ username }, 'Account owner creato dalla password di ambiente');
    return true;
  }

  async setup(username: string, password: string, setupToken: string | null, expectedToken: string | null): Promise<AuthUser> {
    if (this.userCount() > 0) throw new AuthError('setup_closed', 'La configurazione iniziale è già stata completata');
    if (expectedToken) {
      const a = Buffer.from(sha256(setupToken ?? ''));
      const b = Buffer.from(sha256(expectedToken));
      if (!timingSafeEqual(a, b)) throw new AuthError('setup_token', 'Codice di configurazione non valido');
    }
    const user = await this.createUser(username, password, 'owner', false);
    this.audit.record({ actorType: 'user', actorId: user.id, action: 'user.setup', target: username });
    return user;
  }

  private async createUser(username: string, password: string, role: string, fromEnv: boolean): Promise<AuthUser> {
    if (!USERNAME_RE.test(username)) throw new AuthError('invalid_input', 'Nome utente: 3-32 caratteri tra lettere, numeri, punto, trattino e underscore');
    // La password di ambiente è generata da Umbrel e non va vincolata alle regole di lunghezza.
    const problem = fromEnv ? null : passwordProblem(password);
    if (problem) throw new AuthError('invalid_input', problem);
    const hash = await hashPassword(password);
    const id = ulid();
    // Ricontrollo dentro la transazione: due setup concorrenti non possono creare due owner.
    this.db.transaction(() => {
      if (role === 'owner' && this.userCount() > 0) throw new AuthError('setup_closed', 'La configurazione iniziale è già stata completata');
      this.db.run('INSERT INTO users (id, username, password_hash, role, password_from_env, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
        id,
        username,
        hash,
        role,
        fromEnv ? 1 : 0,
        new Date(this.now()).toISOString(),
      ]);
    });
    return { id, username, role, passwordFromEnv: fromEnv };
  }

  // --- Utenti aggiuntivi con ruolo (permessi granulari) ---------------------------------
  listUsers(): { id: string; username: string; role: string; createdAt: string; sessions: number }[] {
    return this.db.all<{ id: string; username: string; role: string; created_at: string; n: number }>(
      'SELECT u.id, u.username, u.role, u.created_at, (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) AS n FROM users u ORDER BY u.created_at',
    ).map((r) => ({ id: r.id, username: r.username, role: r.role, createdAt: r.created_at, sessions: r.n }));
  }

  /** Crea un amministratore o un moderatore. Il proprietario resta uno solo. */
  async addUser(username: string, password: string, role: 'admin' | 'moderator', actorId: string): Promise<AuthUser> {
    if (role !== 'admin' && role !== 'moderator') throw new AuthError('invalid_input', 'Ruolo non valido');
    if (this.db.get('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE', [username])) throw new AuthError('invalid_input', 'Nome utente già in uso');
    const user = await this.createUser(username, password, role, false);
    this.audit.record({ actorType: 'user', actorId, action: 'user.created', target: username, details: { role } });
    return user;
  }

  setRole(id: string, role: 'admin' | 'moderator', actorId: string): boolean {
    if (role !== 'admin' && role !== 'moderator') throw new AuthError('invalid_input', 'Ruolo non valido');
    const r = this.db.get<{ username: string; role: string }>('SELECT username, role FROM users WHERE id = ?', [id]);
    if (!r) return false;
    if (r.role === 'owner') throw new AuthError('invalid_input', 'Il ruolo del proprietario non si può cambiare');
    this.db.run('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    this.audit.record({ actorType: 'user', actorId, action: 'user.role_changed', target: r.username, details: { from: r.role, to: role } });
    return true;
  }

  removeUser(id: string, actorId: string): boolean {
    const r = this.db.get<{ username: string; role: string }>('SELECT username, role FROM users WHERE id = ?', [id]);
    if (!r) return false;
    if (r.role === 'owner') throw new AuthError('invalid_input', 'Il proprietario non si può eliminare');
    this.db.transaction(() => {
      this.db.run('DELETE FROM sessions WHERE user_id = ?', [id]);
      this.db.run('DELETE FROM users WHERE id = ?', [id]);
    });
    this.audit.record({ actorType: 'user', actorId, action: 'user.deleted', target: r.username });
    return true;
  }

  /** Sessioni di un utente (per chiudere i canali live quando viene eliminato). */
  sessionIdsOf(userId: string): string[] {
    return this.db.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ?', [userId]).map((r) => r.id);
  }

  /** Elimina le voci scadute (dalle più vecchie) e, oltre il massimo, le più vecchie non bloccate. */
  private pruneFailures(): void {
    const t = this.now();
    for (const [k, v] of this.failures) {
      if (t - v.last < FAILURE_TTL_MS) break;
      if (v.until <= t) this.failures.delete(k);
    }
    if (this.failures.size <= FAILURE_MAX) return;
    for (const [k, v] of this.failures) {
      if (this.failures.size <= FAILURE_MAX) break;
      if (v.until <= t) this.failures.delete(k);
    }
  }

  /** Per test e diagnostica: voci dei tentativi falliti in memoria. */
  get failureEntries(): number {
    return this.failures.size;
  }

  private lockKey(username: string, ip: string) {
    return `${username.toLowerCase()}|${ip}`;
  }

  async login(username: string, password: string, ip: string, userAgent: string | null): Promise<{ token: string; session: SessionInfo }> {
    const key = this.lockKey(username, ip);
    const f = this.failures.get(key);
    if (f && f.until > this.now()) throw new AuthError('locked', 'Troppi tentativi falliti: riprova tra qualche minuto');

    const row = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', [username]);
    let ok = false;
    if (row) ok = await verifyPassword(password, row.password_hash);
    else {
      this.dummyHash ??= hashPassword('streamforge-dummy-password');
      await verifyPassword(password, await this.dummyHash);
    }

    if (!row || !ok) {
      const n = (f?.n ?? 0) + 1;
      this.failures.delete(key);
      this.failures.set(key, { n, until: n >= LOCK_AFTER ? this.now() + LOCK_MS : 0, last: this.now() });
      this.pruneFailures();
      this.audit.record({ actorType: 'anonymous', action: 'auth.login_failed', target: username.slice(0, 64), ip });
      throw new AuthError(n >= LOCK_AFTER ? 'locked' : 'invalid_credentials', n >= LOCK_AFTER ? 'Troppi tentativi falliti: riprova tra qualche minuto' : 'Nome utente o password non validi');
    }
    this.failures.delete(key);

    if (needsRehash(row.password_hash)) {
      this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(password), row.id]);
    }
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', [new Date(this.now()).toISOString(), row.id]);
    const created = this.createSession(row.id, ip, userAgent);
    this.audit.record({ actorType: 'user', actorId: row.id, action: 'auth.login', ip });
    return created;
  }

  createSession(userId: string, ip: string | null, userAgent: string | null): { token: string; session: SessionInfo } {
    const token = randomToken(32);
    const csrf = randomToken(24);
    const id = ulid();
    const t = this.now();
    this.db.run(
      'INSERT INTO sessions (id, token_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, sha256(token), userId, csrf, t, t, t + SESSION_ABSOLUTE_MS, ip, userAgent?.slice(0, 300) ?? null],
    );
    return { token, session: this.sessionById(id)! };
  }

  private sessionById(id: string): SessionInfo | null {
    const r = this.db.get<{ id: string; csrf_token: string; user_id: string; username: string; role: string; password_from_env: number }>(
      'SELECT s.id, s.csrf_token, s.user_id, u.username, u.role, u.password_from_env FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
      [id],
    );
    return r ? { id: r.id, csrfToken: r.csrf_token, user: { id: r.user_id, username: r.username, role: r.role, passwordFromEnv: r.password_from_env === 1 } } : null;
  }

  /** Valida il token del cookie: scadenza per inattività e assoluta; aggiorna last_seen al più una volta al minuto. */
  validate(token: string | undefined | null): SessionInfo | null {
    if (!token || token.length > 100) return null;
    const r = this.db.get<{ id: string; last_seen_at: number; expires_at: number }>('SELECT id, last_seen_at, expires_at FROM sessions WHERE token_hash = ?', [sha256(token)]);
    if (!r) return null;
    const t = this.now();
    if (r.expires_at <= t || r.last_seen_at + SESSION_IDLE_MS <= t) {
      this.db.run('DELETE FROM sessions WHERE id = ?', [r.id]);
      return null;
    }
    if (t - r.last_seen_at > 60_000) this.db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [t, r.id]);
    return this.sessionById(r.id);
  }

  checkCsrf(session: SessionInfo, header: string | undefined): boolean {
    if (!header) return false;
    const a = Buffer.from(sha256(header));
    const b = Buffer.from(sha256(session.csrfToken));
    return timingSafeEqual(a, b);
  }

  /** Ruolo dell'utente di una sessione valida; `null` se la sessione non esiste o è scaduta. */
  sessionRole(sessionId: string): string | null {
    return this.db.get<{ role: string }>('SELECT u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?', [sessionId, this.now()])?.role ?? null;
  }

  sessionExists(sessionId: string): boolean {
    return Boolean(this.db.get('SELECT 1 AS x FROM sessions WHERE id = ? AND expires_at > ?', [sessionId, this.now()]));
  }

  logout(sessionId: string): void {
    this.db.run('DELETE FROM sessions WHERE id = ?', [sessionId]);
  }

  async changePassword(session: SessionInfo, current: string, next: string, ip: string | null): Promise<void> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [session.user.id]);
    if (!row || !(await verifyPassword(current, row.password_hash))) throw new AuthError('invalid_credentials', 'La password attuale non è corretta');
    const problem = passwordProblem(next);
    if (problem) throw new AuthError('invalid_input', problem);
    const hash = await hashPassword(next);
    this.db.transaction(() => {
      this.db.run('UPDATE users SET password_hash = ?, password_from_env = 0 WHERE id = ?', [hash, row.id]);
      // Tutte le altre sessioni dell'utente vengono chiuse.
      this.db.run('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [row.id, session.id]);
    });
    this.audit.record({ actorType: 'user', actorId: row.id, action: 'auth.password_changed', ip });
  }

  /** Nuova verifica della password per le operazioni sensibili (recovery key, rotazione, ripristino). */
  async confirmPassword(session: SessionInfo, password: string): Promise<void> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', [session.user.id]);
    if (!row || !(await verifyPassword(password, row.password_hash))) throw new AuthError('invalid_credentials', 'Password non corretta');
  }

  /** Dopo il ripristino di un backup: tutte le sessioni (anche quelle contenute nel backup) vanno rifatte. */
  revokeAllSessions(): number {
    return this.db.run('DELETE FROM sessions').changes;
  }

  listSessions(userId: string) {
    return this.db
      .all<{ id: string; created_at: number; last_seen_at: number; ip: string | null; user_agent: string | null }>(
        'SELECT id, created_at, last_seen_at, ip, user_agent FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC',
        [userId],
      )
      .map((r) => ({ id: r.id, createdAt: r.created_at, lastSeenAt: r.last_seen_at, ip: r.ip, userAgent: r.user_agent }));
  }

  revokeSession(userId: string, sessionId: string): boolean {
    return this.db.run('DELETE FROM sessions WHERE id = ? AND user_id = ?', [sessionId, userId]).changes > 0;
  }

  pruneExpired(): number {
    const t = this.now();
    return this.db.run('DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at + ? <= ?', [t, SESSION_IDLE_MS, t]).changes;
  }
}
