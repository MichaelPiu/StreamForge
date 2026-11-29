# Report della milestone 0.2.0 — Overlay Studio, import/export, parità con Streamer.bot, Interactive GIF & Sound

> Data: 2026-11-29. Una sola release (0.2.0), senza versioni intermedie. La 0.1.0 resta pubblicata e invariata (tag `0.1.0`, indice `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`).
>
> **Cosa vuol dire "verificato" in questo report:** provato da test automatici, in CI o nel browser durante lo sviluppo. Twitch, OBS, GIPHY e Tenor sono provati **solo contro server simulati** (mock documentati nei test). Umbrel è provato in **umbrelOS containerizzato** su runner GitHub, non su un Umbrel reale; OBS Studio non è stato provato. Queste prove sono del responsabile del progetto (Mac Pro 6,1).

## 1. Funzionalità implementate

Dettaglio riga per riga, con test e limiti: [STREAMERBOT_FEATURE_PARITY.md](STREAMERBOT_FEATURE_PARITY.md) (99 righe: **73 implementate**, **9 parziali**).

- **Motore di automazione** sull'Event Bus esistente: registri di trigger (circa 40) e sub-action (101), azioni con sub-action annidate, contesto delle variabili (argomenti, globali persistenti e temporanee, variabili utente), motore delle condizioni (confronti, regex con limiti, espressioni matematiche con un parser proprio), code con concorrenza e blocco, nuovi tentativi, cronologia delle esecuzioni con log per passo, ripresa dopo il riavvio (le esecuzioni interrotte sono segnate e ripetute solo se prevedono nuovi tentativi), import/export.
- **Comandi di chat**, **timer**, **pianificazioni cron**, gruppi di utenti, citazioni, contatori.
- **Overlay Studio** ([OVERLAY_STUDIO.md](OVERLAY_STUDIO.md)): editor visuale, editor HTML/CSS/JS in sandbox, animazioni d'ingresso, ciclo e uscita con durata, intensità e velocità, rispetto di `prefers-reduced-motion`, anteprima dal vivo, URL per OBS da copiare.
- **Import/export** ([OVERLAY_IMPORT_EXPORT.md](OVERLAY_IMPORT_EXPORT.md), [OVERLAY_FORMAT_SPEC.md](OVERLAY_FORMAT_SPEC.md), [OVERLAY_SECURITY.md](OVERLAY_SECURITY.md)) con schermata di revisione.
- **Libreria** ([OVERLAY_LIBRARY.md](OVERLAY_LIBRARY.md)): template ufficiali, importati, collezioni, preferiti, recenti, pacchetti, filtri, ricerca. Nessun marketplace e nessun acquisto.
- **Interactive GIF & Sound** ([INTERACTIVE_EFFECTS.md](INTERACTIVE_EFFECTS.md), [GIF_PROVIDER_INTEGRATION.md](GIF_PROVIDER_INTEGRATION.md), [SOUND_ENGINE.md](SOUND_ENGINE.md), [CHANNEL_POINTS_INTEGRATION.md](CHANNEL_POINTS_INTEGRATION.md), [GIF_QUEUE_MANAGER.md](GIF_QUEUE_MANAGER.md)):
  - provider GIPHY e Tenor, con ricerca dal browser e attribuzione, più una libreria locale;
  - un overlay dedicato, mixer audio, 16 suoni sintetizzati originali e 12 effetti visivi;
  - coda in 5 modalità;
  - comandi, Channel Points e modalità richieste con filtri e blocklist;
  - pagina di moderazione e 13 sub-action.
- **Integrazioni:** Twitch (Device Code Flow, EventSub WebSocket con 16 sottoscrizioni, chat, Helix), OBS WebSocket 5, API esterne con chiavi a permessi, webhook in entrata, Desktop Bridge nel browser (MIDI, voce, tasti, gamepad).
- **Interfaccia** riorganizzata per sezioni. Nuove pagine: Automazioni, Comandi, Variabili, Chat, Studio, Libreria, Effetti, Import/Export, Integrazioni, Plugin, Bridge.

## 2. Funzionalità mancanti

Le 9 righe MANCANTE della matrice:
1. YouTube;
2. donazioni StreamElements/Streamlabs;
3. trigger Twitch rari (pyramid, watch streak, modiversary);
4. azioni Twitch su sondaggi, pronostici, raid in uscita, Guest Star, tag e pin;
5. shared chat ed emote di terze parti;
6. Streamlabs Desktop;
7. Meld Studio;
8. client WebSocket generico;
9. File Watcher.

C'è poi **1 BLOCCATA DA API ESTERNA**: Kick, i cui eventi arrivano solo via webhook verso un URL HTTPS pubblico, che un Umbrel in LAN non ha.

Le 9 **parziali** sono:
- priorità delle azioni;
- titoli di coda;
- eventi Twitch solo d'inizio;
- tasti solo con la pagina Bridge in primo piano;
- controllo vocale;
- Stream Deck tramite azioni HTTP;
- notifiche e TTS;
- backup senza cloud;
- servizi di donazione via webhook.

Priorità e ordine sono in [STREAMERBOT_FEATURE_PARITY.md § Roadmap delle mancanti](STREAMERBOT_FEATURE_PARITY.md#roadmap-delle-mancanti).

## 3. Funzionalità non applicabili

7 righe:
1. **Execute C# Code:** eseguire codice arbitrario sul server non è sicuro (D-14).
2. **PolyPop:** è un software desktop.
3. **Keypress in uscita:** simulare tasti servirebbe un programma nativo sul PC.
4. **UDP:** servirebbe una porta UDP pubblicata su Umbrel.
5. **Run a Program:** nel container non ci sono i programmi del PC, ed eseguirli sarebbe un rischio per la sicurezza del server.
6. **Streamer.bot Remote, Decks e Chat:** sono componenti propri di Streamer.bot.
7. **Integrazioni desktop di terze parti** (Crowd Control, VTube Studio, Voicemod, Elgato e simili): riga “mancante / non applicabile” della matrice.

## 4. Template creati

**37 template originali** (16 alert, 21 tra scene e widget), tutti disegnati per StreamForge con licenza MIT. I caratteri sono OFL 1.1 e i suoni sono sintetizzati. Un test automatico verifica che non esistano due template con la stessa struttura. Tabella completa in [OVERLAY_LIBRARY.md](OVERLAY_LIBRARY.md).

## 5. Stili e tipologie coperti

- **Stili (20/20):**
  - Liquid Glass, Glassmorphism, Cyberpunk, Glitch / Digital Distortion, Neon;
  - Minimal Premium, Futuristico, Holographic, Retro Arcade, Dark Luxury;
  - Organic / Fluid, Anime-inspired, Synthwave, Esports, Cinematic;
  - Abstract Motion, Sci-fi HUD, Minimal Monochrome, RGB Gaming, Clean Modern.
- **Tipologie:**
  - alert per follower, subscriber, gifted sub, donation, raid, host, channel points, super chat, membership, chat highlight e multi-evento;
  - scene Starting Soon, BRB, Ending e Just Chatting;
  - goal bar;
  - widget chat message, event feed, recent events, leaderboard, top donor e now playing;
  - webcam frame, social/sponsor banner, countdown e custom widget;
  - formati 16:9, 9:16 e 1:1.

## 6. Formati importabili

`.sf-overlay`, ZIP generico (HTML/CSS/JS e risorse), widget StreamElements (ZIP o JSON), documento overlay JSON, `.html` singolo, SVG (ripulito), immagini (PNG, JPEG, GIF, WebP, AVIF, APNG), video (MP4, WebM), audio (MP3, OGG/Opus, WAV, M4A) e font (WOFF2, WOFF, TTF, OTF).

Per ogni file si controlla che il tipo reale (dai magic byte) corrisponda all'estensione. I pacchetti con codice restano in revisione finché non vengono approvati.

## 7. Formati esportabili

- `.sf-overlay` (singolo overlay o collezione, con risorse, licenza e attribuzione);
- ZIP del codice di un livello personalizzato;
- JSON delle automazioni (azioni, comandi, timer, pianificazioni);
- backup completo cifrato `.sfbak` (già presente dalla 0.1.0), che ora include anche risorse, pacchetti e chiavi dei provider.

## 8. Limiti dei widget StreamElements

StreamElements non ha un formato di esportazione documentato: si importano i **widget personalizzati** copiati a mano, con uno shim originale delle interfacce documentate (nessun codice StreamElements).

- **Funzionano:**
  - campi `{{campo}}`;
  - `onWidgetLoad` (`channel.apiToken` vuoto);
  - eventi follower, sub, tip, cheer, raid, superchat, sponsor, message e kvstore;
  - `onSessionUpdate`;
  - `SE_API.store` (locale alla Browser Source) e `SE_API.counters`.
- **Non funzionano:**
  - eventi `delete-message`, `bot:counter`, `event:skip`, `toggleSound` e `widget-button`;
  - jQuery predefinito (va incluso nel pacchetto);
  - l'API REST di StreamElements;
  - i tip reali da StreamElements.
- **Gli overlay acquistati** non si importano: StreamForge non aggira licenze né DRM.

Tabella completa in [OVERLAY_IMPORT_EXPORT.md](OVERLAY_IMPORT_EXPORT.md#compatibilità-streamelements-cosa-funziona-e-cosa-no).

## 9. Test superati

| Prova | Risultato |
|---|---|
| `npm run check` (typecheck, lint, test, licenze, segreti) | **152/152 test**, 13 file. 102 dipendenze distribuite con licenza ammessa; nessun segreto in file e cronologia |
| Nuovi test | security-import 11, automation 17, studio 12, effects 15, integrations 6 (Twitch e OBS contro server simulati, API esterne) |
| CI su `main` (commit `b950d29`) | [run 46286387983](https://github.com/MichaelPiu/StreamForge/actions/runs/46286387983): lint, typecheck, test, build, test su Node 26.0.0, Docker amd64 e arm64 con prova del container, prestazioni amd64 e arm64: **tutto verde** |
| Linter ufficiale Umbrel (`getumbrel/umbrel-apps` `44be2b0`) | pacchetto 0.2.0: **No issues found** |
| Migrazione di un database 0.1.0 di sviluppo | riuscita, con copia automatica `pre-migration-…` |
| Browser (sviluppo) | libreria con anteprime reali; template → editor → salvataggio → Browser Source; alert di prova nella posizione modificata; effetto Bonk riprodotto nell'overlay effetti e confermato |
| Aggiornamento e rollback su umbrelOS containerizzato | vedi § 18 |

**Prestazioni** (`scripts/measure.mjs`, stesso carico della 0.1.0; dati in [measurements/](measurements/)):

| | 0.1.0 amd64 | **0.2.0 amd64** | 0.1.0 arm64 | **0.2.0 arm64** | 0.2.0 macOS M2 Pro |
|---|---|---|---|---|---|
| RSS a riposo | 124,5 MB | **140,0 MB** | 121,2 MB | **142,8 MB** | 155,0 MB |
| CPU a riposo | 0,1 % | 0,3 % | 0,2 % | 0,1 % | 0,2 % |
| Latenza evento → overlay p95 (20 ev/s) | 3,1 ms | **2,6 ms** | 3,3 ms | **3,5 ms** | 6,3 ms |
| p95 raffica 5.000 eventi | 3.661 ms | 1.351 ms | 3.445 ms | 3.476 ms | 911 ms |
| RSS di picco | — | 196,8 MB | — | 192,4 MB | 187,1 MB |
| Eventi persi / duplicati | 0 / 0 | **0 / 0** | 0 / 0 | **0 / 0** | 0 / 0 |

La RAM a riposo cresce di 16–22 MB (motore di automazione, Studio, effetti caricati), sotto l'obiettivo di 180 MB. Latenza e consegna restano come nella 0.1.0. I runner GitHub hanno CPU variabili: i confronti di throughput valgono come ordine di grandezza.

## 10. Test falliti

Nessuno nella versione finale.

Durante la milestone è fallita una volta la CI del branch ([run 46270638471](https://github.com/MichaelPiu/StreamForge/actions/runs/46270638471), job Prestazioni). La causa: dalla 0.2.0 il server registra un evento `system.started` a ogni avvio, e la misura, che riavvia il server una volta, contava 7.602 eventi invece di 7.600. Ho corretto il conteggio: ora la misura conta solo gli eventi che inietta. Nessun controllo è stato tolto.

## 11. Problemi residui

- **Twitch, OBS, GIPHY e Tenor non sono provati con servizi reali.** Serve un account Twitch con un Client ID registrato dall'utente, un OBS raggiungibile in LAN e una chiave GIPHY.
- **Tenor** non accetta nuovi client dal gennaio 2026: funziona solo con chiavi già esistenti.
- **GIPHY:** le chiavi beta sono limitate a 100 richieste l'ora.
- **Umbrel reale e OBS Studio non sono provati** (Mac Pro 6,1, a carico del responsabile).
- **Rollback 0.2.0 → 0.1.0:** riporta i dati a com'erano prima dell'aggiornamento. Le modifiche fatte con la 0.2.0 si perdono, e un `.sfbak` creato dalla 0.2.0 non si ripristina sulla 0.1.0.
- **Piccoli difetti grafici noti:** la larghezza di un menu nella barra dell'editor e il bordo del template a parallelogramma tagliato ai lati.
- **Database e media:** i media stanno nel database (D-12). Con molti video la dimensione dei backup cresce fino alla quota di 300 MB.

## 12. Commit finale

Da compilare dopo la pubblicazione.

## 13. Tag

Da compilare dopo la pubblicazione.

## 14. Digest AMD64

Da compilare dopo la pubblicazione.

## 15. Digest ARM64

Da compilare dopo la pubblicazione.

## 16. Stato GitHub

Da compilare dopo la pubblicazione.

## 17. Stato GHCR

Da compilare dopo la pubblicazione.

## 18. Stato Umbrel store

Da compilare dopo la pubblicazione.
