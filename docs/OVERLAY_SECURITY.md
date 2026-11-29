# Sicurezza degli overlay importati

Un overlay importato può contenere codice malevolo. Le difese sono a più livelli; nessuna
richiede di fidarsi del contenuto.

## 1. Archivio (`apps/server/src/core/zip.ts`)
- Lettore ZIP proprio, senza dipendenze; metodi stored/deflate; niente cifratura, ZIP64,
  multi-volume.
- **ZIP Slip / path traversal:** rifiutati `..`, percorsi assoluti, lettere di unità, backslash,
  caratteri di controllo, profondità > 12, nomi > 240 caratteri.
- **Link simbolici** rifiutati; **duplicati** rifiutati anche se differiscono solo per maiuscole.
- **Zip bomb:** massimo 500 file, 25 MB per file, 100 MB in totale; rapporto di compressione
  massimo 200:1 sui file oltre 1 MB; decompressione limitata alla dimensione dichiarata e
  verificata; CRC32 verificato.
- Upload massimo 60 MB, letto solo dopo aver verificato sessione e CSRF.

## 2. Contenuti (`core/content.ts`)
- Il tipo del file è dedotto dai **magic bytes** e deve coincidere con l'estensione; estensioni
  sconosciute rifiutate; nessun file binario dove ci si aspetta testo.
- **SVG** sanificati con allowlist: via script, `foreignObject`, iframe, gestori `on*`,
  `javascript:`, riferimenti esterni, `@import`, `url()` esterni.
- **Documenti:** ricostruiti campo per campo (`doc-validate.ts`); valori CSS senza `url()`,
  `expression`, `;`, `{}`; sorgenti media solo `asset:`/`builtin:`/`synth:`/`pkg:`; limiti a
  numero di livelli, profondità dei gruppi, dimensione di codice e SVG.
- **Analisi del codice** (statica, solo lettura) per la schermata di revisione.

## 3. Esecuzione (sandbox)
- Il codice dei livelli “Codice” e dei pacchetti gira in un `iframe sandbox="allow-scripts"`
  **senza** `allow-same-origin`, servito con CSP `sandbox allow-scripts`: origine opaca, nessun
  accesso a cookie, storage, dashboard, pagina dell'overlay o API.
- CSP della pagina sandbox: `default-src 'none'`, `connect-src 'none'` salvo i domini concessi,
  `frame-src 'none'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`.
- Separazione editor/runtime: nella revisione l'anteprima ha **sempre** la rete bloccata e un
  token di anteprima temporaneo (30 minuti).
- Il codice riceve i dati solo via `postMessage` (eventi già pronti per la visualizzazione).

## 4. Accesso alle risorse
- Risorse e file dei pacchetti sono serviti solo con un token di overlay valido o un token di
  anteprima; i pacchetti solo se approvati.
- Intestazioni: `X-Content-Type-Options: nosniff`, CSP `sandbox` su ogni risorsa non HTML.
- Ogni importazione, approvazione, rifiuto, installazione ed eliminazione è nel registro di audit.

## 5. Permessi
- Domini di rete concessi uno per uno, solo tra quelli trovati nel pacchetto.
- I livelli scritti nell'editor avanzato hanno una propria lista di domini (vuota di default).

## Test
`apps/server/test/security-import.test.ts` e `studio.test.ts`: ZIP malevoli (slip, assoluti,
symlink, duplicati, CRC, bomb, limiti), tipi falsi, SVG malevoli, documenti con CSS pericoloso,
hash alterati, versioni future, path traversal sui file dei pacchetti, accessi senza token o
senza sessione, CSP delle pagine sandbox, domini non richiesti.
