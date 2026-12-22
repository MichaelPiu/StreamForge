/**
 * Comandi di chat dell'inventario e evento `community_item_used` (Step 4.5.7, D-70).
 *
 * Solo funzioni pure: nessun accesso al database, al servizio o al motore. L'identità, i permessi e le
 * scritture restano nel modulo (sotto-azioni) e in `InventoryService`; qui si decide soltanto
 *  - come si legge il testo di `!use` (tabella di D-70),
 *  - come si compone una risposta di chat entro il limite,
 *  - quale evento esce da un consumo riuscito, ricavato SOLO dal risultato persistito dell'operazione.
 */
import { INVENTORY_LIMITS } from '@streamforge/shared';
import type { EventInput } from '../../core/events/bus.ts';
import type { UseResult } from './inventory-service.ts';
import type { InventoryOffer } from './service.ts';

/** Lunghezza massima di una risposta di chat, in unità UTF-16 (conservativa: non supera mai il limite in punti di codice). */
export const CHAT_REPLY_MAX = 200;
/** Tipo dell'evento di consumo (catalogo dei trigger, D-70). */
export const ITEM_USED_EVENT = 'community_item_used';

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Tronca senza spezzare grafemi (né sequenze emoji): il risultato, con «…», non supera `max` unità UTF-16. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const { segment } of segmenter.segment(text)) {
    if (out.length + segment.length > max - 1) break;
    out += segment;
  }
  return `${out.trimEnd()}…`;
}

export type UseParse = { ok: true; item: string; quantity: number } | { ok: false; error: 'empty' | 'quantity' };

/**
 * Testo di `!use <nome> [n]` (tabella di D-70).
 * - un solo token è sempre il nome (`!use 2024` → nome `2024`);
 * - con più token, l'ultimo è la quantità solo se composto esclusivamente da cifre ASCII `0`–`9`;
 *   altrimenti fa parte del nome (`-1`, `2.5` non sono quantità);
 * - quantità 0 o oltre il massimo della chat (100): errore, senza consumo.
 * Il nome non si interpreta oltre: lo normalizza il servizio con la stessa funzione del catalogo.
 */
export function parseUseInput(raw: string): UseParse {
  const tokens = raw.trim().split(/\s+/u).filter((t) => t.length > 0);
  if (tokens.length === 0) return { ok: false, error: 'empty' };
  const last = tokens[tokens.length - 1]!;
  if (tokens.length > 1 && /^[0-9]+$/.test(last)) {
    const quantity = Number(last);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > INVENTORY_LIMITS.maxChatUse) return { ok: false, error: 'quantity' };
    return { ok: true, item: tokens.slice(0, -1).join(' '), quantity };
  }
  return { ok: true, item: tokens.join(' '), quantity: 1 };
}

/** Messaggi fissi: non ripetono mai il testo scritto dallo spettatore e non rivelano dettagli interni. */
export const CHAT_USE_ERRORS: Readonly<Record<string, string>> = Object.freeze({
  empty: 'uso: !use <oggetto> [quantità]',
  quantity: `la quantità deve essere da 1 a ${INVENTORY_LIMITS.maxChatUse}`,
  not_found: 'oggetto non trovato',
  disabled: 'oggetto non utilizzabile',
  insufficient: 'quantità insufficiente',
  blocked: 'comando non disponibile',
  forbidden: 'identità non verificata',
  invalid: 'richiesta non valida',
  conflict: 'operazione già registrata con dati diversi',
  busy: 'sistema occupato, riprova tra poco',
});
export const chatUseError = (code: string): string => CHAT_USE_ERRORS[code] ?? 'operazione non riuscita';

export const useReply = (login: string, itemName: string, quantity: number, remaining: number): string => {
  const head = `@${login}: usato «`;
  const tail = `» ×${quantity} (restano ${remaining})`;
  return head + clip(itemName, Math.max(1, CHAT_REPLY_MAX - head.length - tail.length)) + tail;
};
export const errorReply = (login: string, message: string): string => clip(`@${login}: ${message}`, CHAT_REPLY_MAX);

export interface ChatInventoryRow {
  name: string;
  usable: number;
}

/**
 * Risposta di `!inv`: solo oggetti utilizzabili, nell'ordine ricevuto (deterministico), al massimo
 * `CHAT_REPLY_MAX` unità; gli oggetti che non entrano si contano in «(+N altri)». Mai identificativi,
 * operazioni, movimenti o motivi: solo nome e quantità.
 */
export function inventoryReply(login: string, rows: readonly ChatInventoryRow[]): string {
  const head = `@${login} inventario: `;
  if (rows.length === 0) return clip(`@${login} inventario vuoto`, CHAT_REPLY_MAX);
  const fit = (shown: string[], rest: number) => head + shown.join(' · ') + (rest > 0 ? ` (+${rest} altri)` : '');
  const piece = (r: ChatInventoryRow) => `${r.name} ×${r.usable}`;
  const shown: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const next = [...shown, piece(rows[i]!)];
    if (fit(next, rows.length - i - 1).length > CHAT_REPLY_MAX) break;
    shown.push(piece(rows[i]!));
  }
  if (shown.length === 0) {
    // Nemmeno il primo oggetto entra intero: se ne mostra l'inizio, senza spezzare grafemi.
    const suffix = ` ×${rows[0]!.usable}${rows.length > 1 ? ` (+${rows.length - 1} altri)` : ''}`;
    return head + clip(rows[0]!.name, Math.max(1, CHAT_REPLY_MAX - head.length - suffix.length)) + suffix;
  }
  return fit(shown, rows.length - shown.length);
}

/**
 * Evento di un consumo riuscito. Costruito SOLO dal risultato persistito dell'operazione (nome di allora,
 * quantità, saldo residuo di allora): un nuovo tentativo produce lo stesso `sourceId` e lo stesso payload, quindi
 * il bus lo deduplica. Nessuna chiave idempotente, impronta, motivo, attore o dato di sessione.
 * `userKey` e `sourcePlatform` indicano il PROPRIETARIO dell'oggetto: non sono l'autorità della run.
 */
export function itemUsedEvent(r: Pick<UseResult, 'opId' | 'user' | 'platform' | 'login' | 'itemId' | 'itemName' | 'quantity' | 'remaining' | 'createdAt'>): EventInput {
  return {
    platform: 'system',
    type: ITEM_USED_EVENT,
    sourceId: `use:${r.opId}`,
    user: { id: r.user, login: r.login, displayName: r.login },
    data: { userKey: r.user, sourcePlatform: r.platform, itemId: r.itemId, usedItemName: r.itemName, usedQuantity: r.quantity, usedRemaining: r.remaining, usedOpId: r.opId, usedAt: r.createdAt },
  };
}

/** Alias letterale del comando per il suggerimento di conferma: solo testo sicuro e senza metacaratteri (un alias regex ricade su `!buy`). */
export function safeAlias(v: unknown): string {
  return typeof v === 'string' && v.length >= 1 && v.length <= 32 && /^[^\s\p{Cc}\\^$.|?*+()[\]{}]+$/u.test(v) ? v : '!buy';
}

/**
 * Offerta di acquisto (D-67): premio, prezzo in punti virtuali, oggetti e quantità, avviso di non rimborsabilità,
 * sintassi di conferma con l'alias realmente usato, codice e validità. NIENTE viene accorciato: se il testo completo non sta
 * in `CHAT_REPLY_MAX` (si prova anche con l'id del premio al posto del nome nella sintassi) ritorna `null` e il chiamante
 * non crea l'offerta (errore controllato, nessuna conferma possibile senza informazione completa).
 */
export function offerReply(login: string, o: InventoryOffer, changed: boolean, alias = '!buy'): string | null {
  const lead = changed ? `@${login} l'offerta è cambiata, nessun addebito. ` : `@${login} `;
  const list = o.grants.map((g) => `${g.name} ×${g.quantity}`).join(', ');
  const mins = Math.max(1, Math.round((o.expiresAt - o.createdAt) / 60_000));
  const build = (ref: string) => `${lead}«${o.name}» costa ${o.cost} ${o.currency}: ${list}. Non rimborsabile. Conferma entro ${mins} min: ${alias} ${ref} conferma ${o.code}`;
  for (const ref of [o.name, o.itemId]) {
    const text = build(ref);
    if (text.length <= CHAT_REPLY_MAX) return text;
  }
  return null;
}

/** Rifiuto di una conferma senza effetti (codice sconosciuto, scaduto, premio non più disponibile). */
export function confirmRejectReply(login: string, reason: 'invalid' | 'expired' | 'unavailable', alias = '!buy'): string {
  const why = reason === 'expired' ? 'offerta scaduta' : reason === 'unavailable' ? 'offerta non più disponibile' : 'codice di conferma non valido';
  return `@${login} ${why}, nessun addebito. Richiedi una nuova offerta con ${alias} <premio>`;
}
