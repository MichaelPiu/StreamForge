/**
 * Offerte di acquisto dalla chat (Step 4.5.7b, modello A, D-67): codici casuali in memoria.
 *
 * - Il codice viene dal CSPRNG di Node (12 byte = 96 bit, base64url, 16 caratteri): non dipende da dati pubblici o
 *   prevedibili, né dal numero di acquisti precedenti.
 * - Le offerte pendenti vivono SOLO in memoria: si perdono al riavvio (limite accettato) e non sono prenotazioni di
 *   punti, scorte o oggetti. Gli acquisti completati sono persistenti (riscatto con chiave idempotente `invc:<codice>`).
 * - Validità 120 s, al massimo 1000 offerte globali, una sola offerta per coppia spettatore/premio (la nuova invalida la
 *   precedente). Nessun timer (D-39): la scadenza si valuta alla lettura; la pulizia delle scadute avviene solo quando serve
 *   spazio, poi si espelle in modo deterministico l'offerta più vecchia.
 * - Ogni offerta tiene un'istantanea canonica (nessun riferimento mutabile alla configurazione attuale).
 */
import { randomBytes } from 'node:crypto';

export const OFFER_TTL_MS = 120_000;
export const OFFER_MAX = 1000;
/** Byte di entropia del codice (96 bit). */
export const OFFER_CODE_BYTES = 12;
/** Forma del codice: base64url di 12 byte, sempre 16 caratteri. */
export const OFFER_CODE_PATTERN = '[A-Za-z0-9_-]{16}';
const CODE_RE = new RegExp(`^${OFFER_CODE_PATTERN}$`);

export const isOfferCode = (v: unknown): v is string => typeof v === 'string' && CODE_RE.test(v);
export const newOfferCode = (): string => randomBytes(OFFER_CODE_BYTES).toString('base64url');

/** Istantanea canonica di ciò che è stato mostrato allo spettatore. */
export interface OfferSnapshot {
  code: string;
  /** Identità completa `piattaforma:login`. */
  user: string;
  itemId: string;
  name: string;
  cost: number;
  currency: string;
  /** Oggetti ordinati per id con nome di allora. */
  grants: { itemId: string; name: string; quantity: number }[];
  /** Condizioni semantiche canoniche (prezzo, oggetti, livello, limiti, ruoli) in forma di testo confrontabile. */
  conditions: string;
  createdAt: number;
  expiresAt: number;
}

export type OfferLookup = { state: 'ok'; offer: OfferSnapshot } | { state: 'expired' } | { state: 'unknown' };

export class OfferStore {
  /** Ordine d'inserimento = ordine di creazione (la più vecchia per prima). */
  private readonly byCode = new Map<string, OfferSnapshot>();
  private readonly byPair = new Map<string, string>();

  private readonly now: () => number;
  private readonly mint: () => string;

  constructor(now: () => number = Date.now, mint: () => string = newOfferCode) {
    this.now = now;
    this.mint = mint;
  }

  get size(): number {
    return this.byCode.size;
  }

  private static pair(user: string, itemId: string): string {
    return JSON.stringify([user, itemId]);
  }

  /** Nuovo codice (non ancora registrato): serve a verificare che l'offerta stia in chat prima di crearla. */
  draft(o: Omit<OfferSnapshot, 'code' | 'createdAt' | 'expiresAt'>): OfferSnapshot {
    const createdAt = this.now();
    return { ...o, grants: o.grants.map((g) => ({ ...g })), code: this.mint(), createdAt, expiresAt: createdAt + OFFER_TTL_MS };
  }

  /** Registra l'offerta: invalida quella precedente della stessa coppia e rispetta il tetto globale. */
  add(offer: OfferSnapshot): OfferSnapshot {
    const key = OfferStore.pair(offer.user, offer.itemId);
    const prev = this.byPair.get(key);
    if (prev !== undefined) this.drop(prev);
    if (this.byCode.size >= OFFER_MAX) {
      const t = this.now();
      for (const [code, o] of this.byCode) if (o.expiresAt <= t) this.drop(code);
      while (this.byCode.size >= OFFER_MAX) {
        const oldest = this.byCode.keys().next().value;
        if (oldest === undefined) break;
        this.drop(oldest);
      }
    }
    // Un codice già in uso (probabilità trascurabile) non sostituisce mai l'offerta di un altro.
    while (this.byCode.has(offer.code)) offer = { ...offer, code: this.mint() };
    this.byCode.set(offer.code, offer);
    this.byPair.set(key, offer.code);
    return offer;
  }

  /** Cerca un codice: una scaduta ancora in memoria viene rimossa e riportata come tale. */
  lookup(code: string): OfferLookup {
    const o = this.byCode.get(code);
    if (!o) return { state: 'unknown' };
    if (o.expiresAt <= this.now()) {
      this.drop(code);
      return { state: 'expired' };
    }
    return { state: 'ok', offer: o };
  }

  /** Rimuove l'offerta (acquisto concluso, condizioni cambiate, premio non più disponibile). */
  remove(code: string): void {
    this.drop(code);
  }

  private drop(code: string): void {
    const o = this.byCode.get(code);
    if (!o) return;
    this.byCode.delete(code);
    const key = OfferStore.pair(o.user, o.itemId);
    if (this.byPair.get(key) === code) this.byPair.delete(key);
  }
}
