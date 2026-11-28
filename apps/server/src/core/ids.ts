import { randomBytes } from 'node:crypto';

// ULID (https://github.com/ulid/spec): 48 bit di tempo + 80 bit casuali, in Crockford base32.
// Ordinabile per data di creazione, utile come chiave primaria e per la paginazione.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastTime = -1;
let lastRandom: number[] = [];

export function ulid(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  if (now === lastTime) {
    // Monotonia nello stesso millisecondo: incrementa la parte casuale.
    for (let i = lastRandom.length - 1; i >= 0; i--) {
      if (lastRandom[i]! < 31) {
        lastRandom[i]!++;
        break;
      }
      lastRandom[i] = 0;
    }
  } else {
    const bytes = randomBytes(16);
    lastRandom = Array.from({ length: 16 }, (_, i) => bytes[i]! % 32);
    lastTime = now;
  }
  return time + lastRandom.map((n) => ALPHABET[n]).join('');
}

/** Token casuale url-safe (256 bit di default). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
