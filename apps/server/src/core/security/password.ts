import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Hash delle password con argon2id, implementazione integrata di Node (nessun
 * modulo nativo). Parametri: minimo OWASP 2024 per argon2id (19 MiB, t=2, p=1),
 * adatti a un Raspberry Pi. Formato PHC standard, così i parametri possono
 * essere aumentati in futuro e gli hash vecchi restano verificabili.
 */

export const ARGON2_PARAMS = { memory: 19456, passes: 2, parallelism: 1, tagLength: 32 } as const;

function derive(message: string, nonce: Buffer, p: { memory: number; passes: number; parallelism: number; tagLength: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message, nonce, ...p }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, ARGON2_PARAMS);
  const { memory: m, passes: t, parallelism: p } = ARGON2_PARAMS;
  return `$argon2id$v=19$m=${m},t=${t},p=${p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

const PHC_RE = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const m = PHC_RE.exec(phc);
  if (!m) return false;
  const expected = Buffer.from(m[5]!, 'base64url');
  const key = await derive(password, Buffer.from(m[4]!, 'base64url'), {
    memory: Number(m[1]),
    passes: Number(m[2]),
    parallelism: Number(m[3]),
    tagLength: expected.length,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** True se l'hash usa parametri più deboli di quelli correnti (va rigenerato al prossimo login). */
export function needsRehash(phc: string): boolean {
  const m = PHC_RE.exec(phc);
  if (!m) return true;
  return Number(m[1]) < ARGON2_PARAMS.memory || Number(m[2]) < ARGON2_PARAMS.passes;
}

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;

export function passwordProblem(pw: string): string | null {
  if (pw.length < PASSWORD_MIN) return `La password deve avere almeno ${PASSWORD_MIN} caratteri`;
  if (pw.length > PASSWORD_MAX) return `La password può avere al massimo ${PASSWORD_MAX} caratteri`;
  return null;
}
