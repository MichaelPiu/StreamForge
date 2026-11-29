# Importazione ed esportazione di overlay

Sezione **Import / Export** della dashboard (trascina i file o scegli; massimo 60 MB per file).

## Formati importabili

| Formato | Riconosciuto da | Diventa | Revisione |
|---|---|---|---|
| `.sf-overlay` | `manifest.json` con `format` | overlay con documenti, risorse e codice | sì |
| ZIP HTML/CSS/JS | `index.html` (anche in una cartella) | livello di codice a tutto schermo, file serviti dalla sandbox | sì |
| Widget StreamElements (ZIP) | `widget.html` + `widget.json`/`fields.json` (convenzione del repository pubblico StreamElements/widgets), più css/js | livello di codice con **shim di compatibilità** | sì |
| Widget StreamElements (JSON) | oggetto `{ html, css, js, fields }` | come sopra | sì |
| Documento overlay JSON | `format: "streamforge.overlay"` | overlay dello Studio | sì |
| `.html` singolo | estensione | livello di codice | sì |
| Immagini (PNG, JPEG, GIF, WebP, AVIF, APNG), SVG, video (MP4, WebM), audio (MP3, OGG/Opus, WAV, M4A), font (WOFF2, WOFF, TTF, OTF) | contenuto (magic bytes) coerente con l'estensione | risorsa della libreria | no (nessun codice; SVG sanificato) |

## Revisione prima dell'attivazione

Nessun codice importato viene eseguito durante l'importazione. Il pacchetto resta **in
revisione** e la schermata mostra:
- elenco dei file con tipo e dimensione;
- analisi statica: URL esterni, script esterni, API di rete (`fetch`, `XMLHttpRequest`,
  `WebSocket`, `EventSource`, `sendBeacon`, `import()`, WebRTC, AJAX jQuery), codice dinamico
  (`eval`, `new Function`), archiviazione, navigazione;
- licenza e autore dichiarati (avviso se la licenza manca);
- avvisi di compatibilità (per i widget StreamElements);
- anteprima in sandbox con **rete sempre bloccata**;
- domini di rete richiesti: si concedono uno per uno; si possono concedere solo domini trovati
  nel pacchetto.

Poi: **Approva** → **Installa come overlay**, oppure **Rifiuta**/**Elimina**.

## Compatibilità StreamElements: cosa funziona e cosa no

StreamElements non offre un formato documentato di esportazione degli overlay. StreamForge
importa i **widget personalizzati** nella forma in cui si possono copiare a mano (schede HTML,
CSS, JS, FIELDS) o come pubblicati nel repository pubblico StreamElements/widgets. Lo shim è
un'implementazione originale delle interfacce documentate; nessun codice di StreamElements.

| Funzione del widget | Stato in StreamForge |
|---|---|
| `{{campo}}` / `{campo}` in HTML/CSS/JS | sostituiti con i valori dei FIELDS (neutralizzati per contesto) |
| `onWidgetLoad` (`fieldData`, `session.data`, `recents`, `currency`) | sì, con i totali calcolati da StreamForge; `channel.apiToken` vuoto |
| `onEventReceived`: `follower-latest`, `subscriber-latest` (anche regali), `tip-latest`, `cheer-latest`, `raid-latest`, `superchat-latest`, `sponsor-latest`, `message`, `kvstore:update` | sì |
| `onEventReceived`: `delete-message(s)`, `bot:counter`, `event:skip`, `alertService:toggleSound`, `widget-button` | no |
| `onSessionUpdate` | sì (totali StreamForge) |
| `SE_API.store.get/set` | sì, salvato nella Browser Source (non condiviso tra installazioni) |
| `SE_API.counters.get` | sì, legge i contatori di StreamForge |
| `SE_API.sanitize` | restituisce il messaggio senza filtri di moderazione |
| `SE_API.cheerFilter`, `setField`, `getOverlayStatus`, `resumeQueue` | sì / sì / sì / senza effetto |
| jQuery incluso di default | **no**: va aggiunto al pacchetto (rispettandone la licenza) |
| Chiamate alle API o al CDN di StreamElements | solo se concedi il dominio; senza account e token StreamElements non funzionano |
| Risorse dei campi su CDN esterni (immagini, suoni) | sostituibili nella revisione caricando il file |
| Alert box, overlay interi e editor di StreamElements | **non importabili** (nessuna esportazione ufficiale) |

## Esportazione

| Cosa | Dove | Formato |
|---|---|---|
| Un overlay o una selezione | Import/Export → Esporta overlay | `.sf-overlay` con autore, licenza, versione |
| Collezione completa | “Seleziona tutti” | `.sf-overlay` multi-overlay |
| Solo HTML/CSS/JS di un livello di codice | API `POST /api/v1/studio/overlays/:id/export-code/:layer` | ZIP con `index.html` (o `widget.html`), file del pacchetto e `fields.json` |
| Automazioni | Import/Export → Automazioni | `.sf-automation.json` (copia o unione) |
| Tutto (backup) | Sicurezza dati → Scarica backup | `.sfbak` cifrato: include overlay, risorse, pacchetti, automazioni, effetti |

Gli overlay dello Studio non si esportano come pagina HTML autonoma: richiedono il runtime di
StreamForge e i dati in tempo reale del server.

## Overlay acquistati

Si importano come sopra se la licenza lo consente. Nessun DRM e nessun aggiramento di
protezioni: StreamForge conserva e mostra autore, licenza, fonte, versione e attribuzione.
