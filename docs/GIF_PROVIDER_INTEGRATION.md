# Provider di GIF

Architettura a provider indipendenti (`packages/overlay-runtime/src/providers.ts`,
interfaccia `GifProvider`: search, trending, byIds, categories, attribuzione). Oggi: **GIPHY**,
**Tenor**, **libreria locale**.

## GIPHY

- Chiave gratuita da developers.giphy.com. Le chiavi *beta* hanno **100 richieste all'ora**
  (limite di GIPHY); per un uso intenso serve una chiave di produzione da richiedere a GIPHY.
- **Requisiti rispettati:**
  - Search e Trending chiamati **dal client** (browser della dashboard, Browser Source per le
    richieste degli spettatori), come richiesto dalla documentazione GIPHY; nessun proxy di API
    o media;
  - nessuna cache di risposte, URL o file: nei preferiti e negli effetti si salva solo l'id, e
    gli URL si richiedono al momento (`/v1/gifs?ids=`);
  - URL usati così come arrivano;
  - attribuzione **“Powered By GIPHY”** nell'explorer e nell'overlay mentre una GIF GIPHY è
    visibile; nessun mescolamento con risultati di altri provider nella stessa griglia.
- Parametri: `rating` (g, pg, pg-13), `lang`, `bundle=messaging_non_clips`, `limit` ≤ 50.
- Non usato: le pingback analitiche (consigliate, non obbligatorie): scelta di riservatezza.

## Tenor (Google)

- Da gennaio 2026 Google **non accetta nuovi client** per l'API Tenor (banner della
  documentazione ufficiale): funziona solo con una chiave già esistente.
- Limite predefinito: 1 richiesta al secondo. `contentfilter` derivato dalla classificazione
  (g → high, pg → medium, pg-13 → low); `client_key = streamforge`.
- Attribuzione **“Via Tenor”** / segnaposto “Search Tenor”.

## Chiavi

Salvate cifrate con la master key (AES-256-GCM, come i token degli overlay), incluse nei backup,
revocabili. Poiché GIPHY richiede le chiamate dal client, la chiave viene consegnata alla
dashboard autenticata e alla Browser Source dell'overlay effetti (token di 256 bit): è il modello
previsto da GIPHY per le chiavi client, ed è il motivo per cui conviene una chiave dedicata.

## Errori e ripiego

Timeout di 6 s; errori chiari per limite di richieste (429), chiave non valida (401/403),
provider offline. Se la GIF non è disponibile, l'effetto suona comunque i suoni; la libreria
locale funziona sempre, anche senza Internet.

## Verificato e non verificato

- Verificato con test automatici: costruzione delle richieste, parsing delle risposte, scarto di
  URL non https, attribuzione, errori 429/403/offline (**risposte simulate**).
- **Non verificato:** ricerche reali su GIPHY e Tenor (nessuna chiave usata durante lo sviluppo).
