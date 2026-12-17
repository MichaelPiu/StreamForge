/**
 * Nomi degli oggetti (D-66). Il nome mostrato resta quello scritto (spazi compattati); l'unicità
 * si applica a `key`, normalizzata. Le regole si controllano sulla chiave, così valgono anche per
 * ciò che NFKC trasforma (cifre a larghezza piena, apici numerici, spazi speciali).
 */
const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Chiave di unicità: NFKC, spazi compattati, minuscole indipendenti dalla lingua del sistema. */
export function itemNameKey(raw: string): string {
  // Il secondo NFKC rende la funzione idempotente (le minuscole possono scomporre un carattere).
  return collapse(raw.normalize('NFKC').toLowerCase().normalize('NFKC'));
}

export type ItemNameProblem = 'empty' | 'control' | 'malformed' | 'numeric_suffix';

export function checkItemName(raw: string): { ok: true; name: string; key: string } | { ok: false; problem: ItemNameProblem } {
  // Prima di compattare gli spazi: tabulazioni e a capo sono caratteri di controllo.
  if (/\p{Cc}/u.test(raw)) return { ok: false, problem: 'control' };
  if (!raw.isWellFormed()) return { ok: false, problem: 'malformed' };
  const key = itemNameKey(raw);
  if (!key) return { ok: false, problem: 'empty' };
  // `!use <nome> [n]` (D-70): un nome di più parole non può finire con un intero; "2024" sì.
  if (/ [0-9]+$/.test(key)) return { ok: false, problem: 'numeric_suffix' };
  return { ok: true, name: collapse(raw), key };
}
