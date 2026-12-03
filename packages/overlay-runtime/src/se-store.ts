/**
 * Archivio chiave/valore dei widget compatibili StreamElements (`SE_API.store.set`).
 *
 * SR-09: la pagina dell'overlay accetta una scrittura solo se arriva da un iframe di un widget
 * personalizzato del documento corrente (`frameLayer(ev.source)`), non da altre finestre.
 * Ogni livello (il widget che scrive) ha un limite di chiavi e di byte: un widget non può
 * esaurire lo spazio di archiviazione della Browser Source. Le chiavi restano condivise tra i
 * widget come prima (`streamforge:se:<chiave>`); il conteggio è per livello mittente. I valori troppo grandi si rifiutano (prima venivano
 * troncati e restavano JSON non valido).
 *
 * Funzione pura rispetto al DOM: riceve lo storage e la mappa finestra → livello, così si prova
 * senza browser.
 */

export const SE_STORE_MAX_KEYS = 100;
export const SE_STORE_MAX_VALUE = 100_000;
export const SE_STORE_MAX_BYTES = 1_000_000;
const PREFIX = 'streamforge:se:';
const INDEX = 'streamforge:se-index:';

export type SeStoreResult = 'ok' | 'ignored' | 'too_many_keys' | 'too_large' | 'storage_error';

export interface SeStoreDeps {
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Livello del widget a cui appartiene la finestra mittente, `null` se non è un iframe registrato. */
  frameLayer: (source: unknown) => string | null;
  /** Notifica a tutti gli iframe dei widget (comportamento invariato: l'archivio è condiviso). */
  notify: (key: string, value: unknown) => void;
}

export function seStoreHandler(d: SeStoreDeps): (ev: { source: unknown; data: unknown }) => SeStoreResult {
  return (ev) => {
    const m = ev.data as { type?: string; key?: unknown; value?: unknown } | null;
    if (!m || typeof m !== 'object' || m.type !== 'streamforge:store:set' || typeof m.key !== 'string' || !/^\w{1,64}$/.test(m.key)) return 'ignored';
    const layer = d.frameLayer(ev.source);
    if (!layer) return 'ignored';
    let json: string;
    try {
      json = JSON.stringify(m.value ?? null);
    } catch {
      return 'ignored';
    }
    if (json.length > SE_STORE_MAX_VALUE) return 'too_large';
    if (d.storage) {
      try {
        const idx = JSON.parse(d.storage.getItem(INDEX + layer) ?? '{}') as Record<string, number>;
        const sizes: Record<string, number> = idx && typeof idx === 'object' && !Array.isArray(idx) ? idx : {};
        if (!(m.key in sizes) && Object.keys(sizes).length >= SE_STORE_MAX_KEYS) return 'too_many_keys';
        const total = Object.entries(sizes).reduce((a, [k, n]) => a + (k === m.key ? 0 : Number(n) || 0), 0) + json.length;
        if (total > SE_STORE_MAX_BYTES) return 'too_large';
        d.storage.setItem(PREFIX + m.key, json);
        sizes[m.key] = json.length;
        d.storage.setItem(INDEX + layer, JSON.stringify(sizes));
      } catch {
        return 'storage_error';
      }
    }
    d.notify(m.key, m.value);
    return 'ok';
  };
}
