/**
 * Validazione HTTP e mappatura degli errori delle rotte dell'inventario (Step 4.5.6, D-66, D-69, D-73).
 * Qui non c'è logica di business: i limiti sono quelli di `INVENTORY_LIMITS`, la normalizzazione dei nomi
 * resta di `inventory-names.ts` e le regole sul catalogo e sui saldi restano dello store e del servizio.
 *
 * I corpi si leggono a mano, non con lo schema: Fastify è configurato con `coerceTypes`, che trasformerebbe
 * `"5"` in 5 o `1` in `true`. Qui un tipo sbagliato è un errore, e ogni proprietà non prevista è rifiutata.
 *
 * Unità di lunghezza dei testi: cluster di grafemi estesi (UAX #29, `Intl.Segmenter`). Una sequenza emoji
 * (famiglia con ZWJ, bandiera, tono della pelle) conta 1 e non si spezza mai. In più, per non lasciare
 * che un solo grafema contenga migliaia di segni combinanti, ogni grafema ha un tetto tecnico di
 * `GRAPHEME_CODEPOINTS` punti di codice (le sequenze emoji reali ne hanno al massimo una decina).
 */
import { INVENTORY_LIMITS, type InventoryAdjustOp, type InventoryItemDef, type InventoryOpKind } from '@streamforge/shared';
import { HttpError } from '../../api/http.ts';
import { MAX_TIME_MS } from '../automation/ledger.ts';
import type { InventoryErrorCode } from './inventory-service.ts';
import type { InventoryStoreError } from './inventory-store.ts';
import { checkItemName } from './inventory-names.ts';

export const NAME_MAX = 60;
export const DESCRIPTION_MAX = 300;
export const ICON_MAX = 8;
/** Punti di codice ammessi in un solo grafema (vedi sopra). */
export const GRAPHEME_CODEPOINTS = 16;

const invalid = (message: string) => new HttpError(400, 'invalid_input', message);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const graphemes = (s: string): string[] => Array.from(segmenter.segment(s), (x) => x.segment);

// Caratteri sempre esclusi: controllo (compresi tabulazione e a capo), separatori di riga e di paragrafo,
// controlli della direzione del testo (Bidi_Control: LRM, RLM, ALM, LRE…RLO, LRI…PDI).
const FORBIDDEN = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
// Caratteri ignorati nel rendering (spazi invisibili, filler, soft hyphen, word joiner…). Ammessi solo ZWJ,
// ZWNJ, i selettori di variante e le sequenze di tag delle bandiere di suddivisione (🏴 + tag + cancel).
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const JOINER_OR_VARIATION = /[\u200C\u200D\p{Variation_Selector}]/gu;
const TAG_SEQUENCE = /^\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}$/u;
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/u;
// Un carattere che si vede e significa qualcosa: lettera, cifra, simbolo o emoji (non solo punteggiatura, segni o spazi).
const MEANINGFUL = /[\p{L}\p{N}\p{S}\p{Extended_Pictographic}]/u;
// Modificatori invisibili senza una base visibile (all'inizio, dopo uno spazio o da soli).
const ORPHAN_MODIFIER = /^[\s\u200C\u200D\p{Variation_Selector}]*[\u200C\u200D\p{Variation_Selector}]/u;

interface TextRules {
  /** Lunghezza massima in grafemi. */
  max: number;
  /** Il testo deve contenere almeno un carattere visibile e significativo. */
  meaningful: boolean;
  label: string;
}

/**
 * Controlla un testo del catalogo e restituisce la forma salvata (spazi compattati e rimossi ai bordi).
 * Non altera i caratteri: ciò che non è ammesso si rifiuta, non si pulisce in silenzio.
 */
export function checkText(raw: unknown, r: TextRules): string {
  if (typeof raw !== 'string') throw invalid(`${r.label}: deve essere un testo`);
  if (!raw.isWellFormed()) throw invalid(`${r.label}: contiene caratteri non validi`);
  // Tetto grezzo prima di segmentare: non si analizza un testo enorme.
  if (raw.length > r.max * GRAPHEME_CODEPOINTS * 2) throw invalid(`${r.label}: troppo lungo (massimo ${r.max})`);
  if (FORBIDDEN.test(raw)) throw invalid(`${r.label}: caratteri di controllo o di direzione del testo non ammessi`);
  // Solo gli spazi veri (categoria Zs) si compattano: `\s` includerebbe U+FEFF e lo trasformerebbe in silenzio in uno spazio.
  const text = raw.replace(/\p{Zs}+/gu, ' ').replace(/^ | $/gu, '');
  const parts = graphemes(text);
  if (parts.length > r.max) throw invalid(`${r.label}: troppo lungo (massimo ${r.max} caratteri)`);
  for (const g of parts) {
    if (Array.from(g).length > GRAPHEME_CODEPOINTS) throw invalid(`${r.label}: sequenza di segni combinanti troppo lunga`);
    if (TAG_CHARS.test(g)) {
      // I tag compaiono solo nella forma standard della bandiera di suddivisione.
      if (!TAG_SEQUENCE.test(g.replace(JOINER_OR_VARIATION, ''))) throw invalid(`${r.label}: caratteri invisibili non ammessi`);
      continue;
    }
    if (DEFAULT_IGNORABLE.test(g.replace(JOINER_OR_VARIATION, ''))) throw invalid(`${r.label}: caratteri invisibili non ammessi`);
    if (ORPHAN_MODIFIER.test(g)) throw invalid(`${r.label}: caratteri invisibili non ammessi`);
  }
  if (r.meaningful && !MEANINGFUL.test(text)) throw invalid(`${r.label}: serve almeno un carattere visibile`);
  return text;
}

/**
 * Corpo di `PUT /inventory-items/:id`: sostituzione completa dell'oggetto. `name` è obbligatorio; gli altri
 * campi, se assenti, prendono il valore predefinito (D-66: `transferable` falso, scadenza assente).
 */
export function cleanItemBody(body: unknown): InventoryItemDef {
  if (!isObj(body)) throw invalid('Corpo della richiesta non valido');
  const allowed = new Set(['name', 'description', 'icon', 'enabled', 'transferable', 'maxPerUser', 'ttlSec']);
  for (const k of Object.keys(body)) if (!allowed.has(k)) throw invalid(`Proprietà non ammessa: ${k.slice(0, 40)}`);
  if (body.name === undefined) throw invalid('Nome obbligatorio');
  const text = checkText(body.name, { max: NAME_MAX, meaningful: true, label: 'Nome' });
  // La chiave di unicità, il suffisso numerico (`!use <nome> [n]`, D-70) e i controlli di base restano dello store.
  const n = checkItemName(text);
  if (!n.ok) throw invalid(n.problem === 'numeric_suffix' ? 'Nome non ammesso: non può terminare con uno spazio e un numero intero' : `Nome non valido (${n.problem})`);
  const description = body.description === undefined ? '' : checkText(body.description, { max: DESCRIPTION_MAX, meaningful: false, label: 'Descrizione' });
  const icon = body.icon === undefined ? '' : checkText(body.icon, { max: ICON_MAX, meaningful: false, label: 'Icona' });
  const bool = (v: unknown, d: boolean, label: string) => {
    if (v === undefined) return d;
    if (typeof v !== 'boolean') throw invalid(`${label}: deve essere vero o falso`);
    return v;
  };
  let maxPerUser = 0;
  if (body.maxPerUser !== undefined) {
    const v = body.maxPerUser;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > INVENTORY_LIMITS.maxBalance) throw invalid(`maxPerUser: intero da 0 a ${INVENTORY_LIMITS.maxBalance}`);
    maxPerUser = v;
  }
  let ttlSec: number | null = null;
  if (body.ttlSec !== undefined && body.ttlSec !== null) {
    const v = body.ttlSec;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > MAX_TIME_MS / 1000) throw invalid('ttlSec: intero positivo, oppure assente per non far scadere');
    ttlSec = v;
  }
  return { name: n.name, description, icon, enabled: bool(body.enabled, true, 'enabled'), transferable: bool(body.transferable, false, 'transferable'), maxPerUser, ttlSec };
}

export interface AdjustBody {
  op: InventoryAdjustOp;
  item: string;
  quantity: number;
  expiresAt?: number;
  reason: string;
  requestId: string;
  ref?: string;
}

/** `invadm:` + requestId deve restare entro i 200 caratteri della chiave (D-73): 7 + 128 = 135. */
export const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;

export function cleanAdjustBody(body: unknown): AdjustBody {
  if (!isObj(body)) throw invalid('Corpo della richiesta non valido');
  const allowed = new Set(['op', 'item', 'quantity', 'expiresAt', 'reason', 'requestId', 'ref']);
  // Nessun campo `actor`, `ruoli`, `permessi`, `actionId`, `runId`…: l'identità è solo quella della sessione.
  for (const k of Object.keys(body)) if (!allowed.has(k)) throw invalid(`Proprietà non ammessa: ${k.slice(0, 40)}`);
  const op = body.op;
  if (op !== 'grant' && op !== 'consume' && op !== 'revoke') throw invalid('op: grant, consume o revoke');
  if (typeof body.item !== 'string' || body.item.trim().length < 1 || body.item.length > 200) throw invalid('item: id o nome dell’oggetto (1–200 caratteri)');
  const max = op === 'grant' ? INVENTORY_LIMITS.maxGrant : INVENTORY_LIMITS.maxBalance;
  const q = body.quantity;
  if (typeof q !== 'number' || !Number.isSafeInteger(q) || q < 1 || q > max) throw invalid(`quantity: intero da 1 a ${max}`);
  if (typeof body.reason !== 'string' || body.reason.trim().length < 3 || body.reason.length > 300) throw invalid('reason: obbligatorio, da 3 a 300 caratteri');
  if (typeof body.requestId !== 'string' || !REQUEST_ID.test(body.requestId)) throw invalid('requestId: obbligatorio, da 8 a 128 caratteri (A-Z a-z 0-9 . _ : -)');
  const out: AdjustBody = { op, item: body.item, quantity: q, reason: body.reason, requestId: body.requestId };
  if (body.expiresAt !== undefined) {
    if (op !== 'grant') throw invalid('expiresAt: ammessa solo per grant');
    const e = body.expiresAt;
    // Che sia nel futuro lo decide il servizio, dopo la ricerca del duplicato (D-73): un nuovo tentativo di una
    // richiesta già eseguita restituisce l'esito originale anche se quella scadenza è nel frattempo passata.
    if (typeof e !== 'number' || !Number.isSafeInteger(e) || e < 1 || e > MAX_TIME_MS) throw invalid('expiresAt: istante in millisecondi UTC');
    out.expiresAt = e;
  }
  if (body.ref !== undefined) {
    if (op === 'consume') throw invalid('ref: non ammesso per consume');
    if (typeof body.ref !== 'string' || body.ref.length > 200) throw invalid('ref: testo fino a 200 caratteri');
    out.ref = body.ref;
  }
  return out;
}

export const OP_KINDS: readonly InventoryOpKind[] = ['grant', 'purchase', 'use', 'transfer', 'expire', 'revoke'];

/**
 * Errore di dominio del servizio → risposta HTTP. `status` e `error` seguono le convenzioni dello Shop
 * (`busy` 503, `inventory_limit` 409, `blocked` 403, `conflict` 409). Nessun dettaglio interno.
 */
export function inventoryHttpError(code: InventoryErrorCode, item?: { archived: boolean } | null): HttpError {
  switch (code) {
    case 'invalid':
      return new HttpError(400, 'invalid_input', 'Richiesta non valida');
    case 'forbidden':
      return new HttpError(403, 'forbidden', 'Operazione non consentita');
    case 'not_found':
      return new HttpError(404, 'not_found', 'Oggetto non trovato');
    case 'disabled':
      return item?.archived ? new HttpError(409, 'item_archived', 'Oggetto archiviato') : new HttpError(409, 'item_disabled', 'Oggetto disattivato');
    case 'insufficient':
      return new HttpError(409, 'insufficient', 'Quantità disponibile insufficiente');
    case 'limit':
      return new HttpError(409, 'inventory_limit', 'Limite per utente dell’oggetto raggiunto');
    case 'blocked':
      return new HttpError(403, 'blocked', 'Utente bloccato');
    case 'conflict':
      return new HttpError(409, 'conflict', 'Conflitto di idempotenza: questo identificativo è già stato usato per una richiesta diversa');
    case 'busy':
      return new HttpError(503, 'busy', 'Inventario occupato: nessun effetto, ripresenta la stessa richiesta con lo stesso requestId');
    case 'referenced':
      return new HttpError(409, 'item_referenced', 'Oggetto citato da un premio dello Shop: modifica o elimina prima il premio');
    case 'not_transferable':
      return new HttpError(409, 'not_transferable', 'Oggetto non trasferibile');
  }
}

/** Errore dello store (catalogo) → risposta HTTP. */
export function storeHttpError(e: InventoryStoreError): HttpError {
  switch (e.code) {
    case 'invalid':
      return new HttpError(400, 'invalid_input', 'Richiesta non valida');
    case 'name_taken':
      return new HttpError(409, 'name_taken', 'Esiste già un oggetto con questo nome (anche archiviato: i nomi restano riservati)');
    case 'catalog_full':
      return new HttpError(409, 'catalog_full', `Catalogo pieno: massimo ${INVENTORY_LIMITS.maxItems} oggetti, archiviati compresi`);
    case 'archived':
      return new HttpError(409, 'item_archived', 'Oggetto archiviato: non si modifica');
    case 'not_found':
      return new HttpError(404, 'not_found', 'Oggetto non trovato');
    default:
      return new HttpError(409, e.code, 'Operazione non consentita');
  }
}
