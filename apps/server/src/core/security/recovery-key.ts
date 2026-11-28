import { createHash, randomBytes } from 'node:crypto';

/**
 * Recovery key: 256 bit casuali (CSPRNG del sistema), mostrati all'utente una sola volta.
 *
 * Formato leggibile: 32 byte di chiave + 2 byte di controllo (primi 16 bit di SHA-256
 * della chiave), codificati in base32 Crockford (niente I, L, O, U: non si confondono
 * con 1 e 0) e divisi in 11 gruppi da 5 caratteri:
 *
 *   XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
 *
 * Il controllo serve solo a distinguere un errore di battitura da una chiave sbagliata,
 * per dare un messaggio utile: la verifica vera è la decifratura autenticata.
 */
export const RECOVERY_KEY_BYTES = 32;
const CHECK_BYTES = 2;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const GROUP = 5;
const TEXT_LENGTH = Math.ceil(((RECOVERY_KEY_BYTES + CHECK_BYTES) * 8) / 5); // 55

export class RecoveryKeyFormatError extends Error {}

const checksum = (key: Buffer) => createHash('sha256').update(key).digest().subarray(0, CHECK_BYTES);

function base32(bytes: Buffer): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string, byteLength: number): Buffer {
  const out = Buffer.alloc(byteLength);
  let bits = 0;
  let value = 0;
  let i = 0;
  for (const ch of text) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new RecoveryKeyFormatError(`Carattere non valido nella recovery key: "${ch}"`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      if (i < byteLength) out[i++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  if (i !== byteLength || value !== 0) throw new RecoveryKeyFormatError('Recovery key incompleta o con caratteri in più');
  return out;
}

export function formatRecoveryKey(key: Buffer): string {
  if (key.length !== RECOVERY_KEY_BYTES) throw new Error('Lunghezza della recovery key errata');
  const text = base32(Buffer.concat([key, checksum(key)]));
  return text.match(new RegExp(`.{1,${GROUP}}`, 'g'))!.join('-');
}

export function generateRecoveryKey(): { key: Buffer; text: string } {
  const key = randomBytes(RECOVERY_KEY_BYTES);
  return { key, text: formatRecoveryKey(key) };
}

/** Accetta spazi, trattini, minuscole e le sostituzioni Crockford (O→0, I/L→1). */
export function parseRecoveryKey(input: string): Buffer {
  const text = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (text.length !== TEXT_LENGTH) throw new RecoveryKeyFormatError(`La recovery key deve avere ${TEXT_LENGTH} caratteri (ne sono stati inseriti ${text.length})`);
  const raw = unbase32(text, RECOVERY_KEY_BYTES + CHECK_BYTES);
  const key = raw.subarray(0, RECOVERY_KEY_BYTES);
  if (!checksum(key).equals(raw.subarray(RECOVERY_KEY_BYTES))) throw new RecoveryKeyFormatError('La recovery key contiene un errore di battitura: controlla i caratteri');
  return Buffer.from(key);
}
