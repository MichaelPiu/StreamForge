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
| `onEventReceived`: `widget-button` (M5) | sì: i campi di tipo `button` diventano pulsanti nel pannello del livello dello Studio; il clic arriva alle Browser Source aperte di quell'overlay. Solo i campi dichiarati `button`, solo a quel livello |
| `onEventReceived`: `event:skip` (M5) | sì: arriva quando premi «Salta alert in OBS» per l'overlay (l'alert in corso si chiude) |
| `onEventReceived`: `bot:counter` (M5) | sì, in sola lettura: arriva quando cambia un contatore di StreamForge (`counter.<nome>`), non un contatore del bot di StreamElements |
| `onEventReceived`: `delete-message(s)`, `alertService:toggleSound` | no (la revisione lo segnala se il widget li usa) |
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

## Compatibilità con la 0.2.0 (M5, decisione C2)

Il formato resta `formatVersion: 1`: la 0.2.0 importa i pacchetti della 0.3.0. I campi che non conosce
però li scarta (il suo validatore ricostruisce ogni campo) e i preset sconosciuti diventano `none`.
Per non perdere nulla in silenzio, prima di esportare StreamForge controlla gli overlay scelti:

| Funzione della 0.3.0 | Nella 0.2.0 |
|---|---|
| Fotogrammi chiave (timeline) | il livello resta fermo |
| Effetto «Riflesso vetro» (`glass-reflection`) | nessun effetto di permanenza |
| Widget «Top supporter», «Link social» | il livello resta vuoto |
| Widget «Ultimi riscatti», «Saldo punti», «Oggetti ricevuti» (0.4.0) | il livello resta vuoto |
| Obiettivo del Goal Studio (`goalId`) | il widget conta dall'inizio della live, come nella 0.2.0 |
| Numero senza animazione (`animate: none`) | il numero torna a contare |

Se un overlay usa una di queste funzioni, l'esportazione mostra l'elenco (funzione e livelli) e
scarica il pacchetto solo dopo la conferma (`409 compat_losses` dall'API senza `acknowledgeLosses`).
Il manifest riporta `compatibility.fullFidelityFrom: "0.3.0"` e l'elenco delle perdite (la 0.2.0
ignora questo campo). Verificato con il validatore reale della 0.2.0 (test) e importando un pacchetto
della M5 in una build 0.2.0 dopo un rollback (`upgrade-check.mjs`).

