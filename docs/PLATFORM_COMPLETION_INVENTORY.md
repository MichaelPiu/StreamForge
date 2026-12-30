# Platform Completion: inventario iniziale (fase 0)

> **Data:** 2026-12-04.
> **Base:** `003608c` su `milestone/platform-expansion` (= `main` pubblico, release 0.3.0).
> **Metodo:** ho letto roadmap, FEATURE_MATRIX, ADR e documenti di architettura e li ho confrontati con il codice (`apps/server`, `apps/dashboard`, `packages/shared`).
> Una voce conta come implementata solo se il codice esiste e un test la esercita.
> **Legenda:** ✅ operativo e testato · 🟡 parziale · ❌ assente · ⛔ bloccato da un vincolo esterno.

## 1. Documentazione che non corrisponde al codice

Questi punti vanno corretti in ogni caso, indipendentemente dalle nuove funzioni.

| Documento | Cosa dichiara | Realtà nel codice |
|---|---|---|
| FEATURE_MATRIX § 1 | «Codice inline ✅ JS in sandbox QuickJS» | Assente: nessuna sub-action di script, nessuna dipendenza QuickJS. ADR-024 ne ha solo definito il progetto. |
| FEATURE_MATRIX § 5 | StreamElements «✅ Astro WS + REST», Streamlabs «✅ Socket API» | Assenti. La pagina Integrazioni stessa scrive «in programma». |
| FEATURE_MATRIX § 6 | «Plugin di terze parti ✅ sandbox + permessi» | Assenti. Esistono solo le chiavi dell'API esterna e i webhook in entrata (pagina «Plugin»). |
| FEATURE_MATRIX § 1 | «MIDI, controller, voice control ❌» | In realtà sono 🟡: il Bridge nel browser ha MIDI in/out, voce, tasti e gamepad. |
| FEATURE_MATRIX § 4 | «Sistema punti/loyalty 🟡 via variabili» | In realtà è quasi completo: il modulo Community (M4) ha ledger, XP, livelli, badge, quest, shop con approvazione, cooldown, limiti giornalieri e giochi. |
| FEATURE_MATRIX § 6 | «Multi-utente con ruoli 🟡 Fase 5+» | ✅ dalla 0.3.0: ruoli owner, admin e moderator con permessi per capacità. |
| PROJECT_ARCHITECTURE § 2 | «script utente e plugin in QuickJS dentro worker thread» | Superato da ADR-024 (processo separato), ma il testo non è stato aggiornato. |
| BridgePage | «Voce — Web Speech, italiano» | **Privacy.** In Chrome ed Edge, Web Speech invia l'audio ai server del browser (Google, Microsoft). L'interfaccia non lo dice e non c'è consenso esplicito. Va corretto (fase 6). |

## 2. Inventario per area

### 2.1 Fase 1 — Automation scripting: ❌

- **Cosa c'è:**
  - il motore delle automazioni, con circa 90 sub-action registrate, editor a nodi, debugger, versioni e import/export;
  - il progetto della sandbox: ADR-024 e SECURITY_PLAN § L1–L5 (processo figlio, permission model di Node, limiti di risorse).
- **Cosa manca:**
  - la sub-action `core.script`;
  - il processo sandbox;
  - API e limiti;
  - editor con evidenziazione della sintassi;
  - log e debugger dello script;
  - versioni e import/export, ereditati dalle azioni.
- **Componenti coinvolti:**
  - automation (engine, validate, core-subactions);
  - `packages/shared/automation.ts`;
  - FlowEditor;
  - nuovo `apps/server/src/core/sandbox/`.
- **Dipendenze:** decisione **D-1** (QuickJS in WASM oppure nessuna dipendenza).
- **Fatto quando:**
  - uno script non può leggere file, aprire processi o connessioni, né raggiungere segreti e database: lo dimostrano test di attacco;
  - un ciclo infinito o un'allocazione enorme viene interrotta entro i limiti senza che il server rallenti in modo misurabile;
  - lo script entra nel round-trip di export e import e nella cronologia delle versioni.

### 2.2 Fase 2 — Desktop Bridge: 🟡 solo nel browser

- **Cosa c'è:**
  - la pagina `/bridge` della dashboard, con Web MIDI, Web Speech, tasti (solo con la finestra in primo piano) e Gamepad API;
  - le azioni `bridge.notify`, `bridge.speak` e `bridge.midi_out`;
  - la rotta `POST /api/v1/bridge/event`.
- **Cosa manca:** il servizio locale separato, con:
  - avvio e chiusura di applicazioni da allowlist;
  - volume e dispositivi audio;
  - informazioni sulle finestre;
  - controllo dei media;
  - eventi del sistema operativo;
  - abbinamento autenticato;
  - permessi granulari;
  - revoca immediata;
  - audit.
- **Componenti coinvolti:**
  - nuovo `apps/desktop-bridge` (Node 26, eseguibile SEA, nessuna dipendenza);
  - lato server: modulo `bridge` (canale WebSocket autenticato, gestione dei dispositivi abbinati);
  - dashboard.
- **Vincolo:** il server Umbrel non vede il PC dello streamer. Il Bridge gira sul PC e si collega al server, non il contrario, e non apre porte in ascolto sulla rete.
- **Fatto quando:**
  - con un dispositivo revocato, il comando successivo viene rifiutato;
  - un'app fuori allowlist non parte;
  - nessun comando arbitrario viene eseguito;
  - gli adattatori per macOS, Windows e Linux hanno test con un simulatore dell'OS;
  - la prova reale su ogni OS è dichiarata a parte.

### 2.3 Fase 3 — Stream Deck: ✅ implementato con simulatori, 🟡 prova nell'app reale da fare

**Stato al 2026-12-10 (Step 3.4, chiusura della fase; dettaglio in [STREAMDECK.md](STREAMDECK.md)):**

| Criterio d'uscita | Stato | Evidenza |
|---|---|---|
| Si abbina con una chiave dedicata | ✅ test | chiave a scope, archivio Keychain/Credential Manager (`p3-credentials`, `p3-client-integration` Scenario A) |
| Esegue azioni e cambia la scena | ✅ test | cinque azioni: Status, Switch Scene, Stream/Record/Replay, Audio Mute, Run Action (`p3-actions`, Scenario A) |
| Pulsanti aggiornati entro 1 s da un evento | ✅ test | `p3-latency`: evento OBS simulato → server → `/ws/ext` → stato → `setImage` del tasto ≤ 1000 ms, tre cicli per scena e per stream; il tratto SDK → app → dispositivo non è misurato |
| Torna operativo da solo dopo il riavvio del server | ✅ test | Scenario B (riavvio sulla stessa porta e dati), backoff 1–30 s |
| Testato contro un simulatore del protocollo Stream Deck | 🟡 parziale | ✅ test superati sulle parti simulate: il plugin è testato attraverso un'interfaccia SDK simulata (`StreamDeckSdk` finto, `p3-plugin-wiring`); il Property Inspector esercita il protocollo `registerPropertyInspector` contro un socket simulato (`p3-inspector-ui`). ❌ Il protocollo WebSocket reale tra app Stream Deck e plugin (gestito da `@elgato/streamdeck`) non è verificato: resta nelle prove manuali nell'app reale (`STREAMDECK.md`, voci 1–4 e 8) |
| Prova su un dispositivo reale, dichiarata a parte | ❌ non eseguita | piano di prova manuale in `STREAMDECK.md`, da eseguire dal proprietario prima della Fase 4 |

- **Pacchetto:** `npm run pack:streamdeck` produce il `.streamDeckPlugin` (23 file, con `THIRD_PARTY_NOTICES.txt` generato dal bundle), ispezionato localmente e non pubblicato; `validate:streamdeck` è aggiunto al workflow CI (non ancora eseguito su GitHub Actions).
- **Rinviato o assente:** profili Stream Deck (rinviati dal proprietario, decisione A dello Step 3.4); pagina Stream Deck nella dashboard (fase 8); Elgato Marketplace (D-3); dial/Stream Deck+.
- **Limiti dichiarati:** L1 (esito tardivo attribuibile tra sessioni del Property Inspector, serve un ID di correlazione nel protocollo), L2 (plugin che non risponde: si riapre il Property Inspector), nessuna lettura dello stato mute nell'API esterna.

**Inventario iniziale (fase 0, 2026-12-04):**

- **Cosa c'era:** le chiavi API con scope (`actions:run`, `events:read`), REST e WebSocket.
- **Cosa mancava:**
  - il plugin dedicato (SDK ufficiale Elgato, `@elgato/streamdeck` con licenza MIT, pacchetto `.streamDeckPlugin` creato con `@elgato/cli pack`);
  - un endpoint di stato per i pulsanti dinamici;
  - le azioni OBS esposte all'API esterna;
  - lo stato live;
  - profili;
  - riconnessione.
- **Distribuzione:** due strade, entrambe documentate da Elgato:
  - un file `.streamDeckPlugin` installato con doppio clic (self-hosting);
  - oppure Elgato Marketplace, previa sottomissione a Elgato.
  - Le condizioni del Marketplace vanno lette prima della pubblicazione (decisione **D-3**).
- **Componenti coinvolti:**
  - nuovo `apps/streamdeck-plugin`, fuori dall'immagine Docker;
  - extapi (nuovi scope e rotte di stato).
- **Fatto quando:**
  - il plugin si abbina con una chiave dedicata;
  - esegue azioni e cambia la scena;
  - i pulsanti si aggiornano entro 1 s da un evento;
  - torna operativo da solo dopo il riavvio del server;
  - è testato contro un simulatore del protocollo Stream Deck;
  - la prova su un dispositivo reale è dichiarata a parte.

### 2.4 Fase 4 — Loyalty: 🟡 avanzato

- **Già operativo** (modulo `community`, M4):
  - ledger dei punti in sola aggiunta, idempotente per evento;
  - XP e livelli;
  - badge e quest;
  - classifiche;
  - shop con stock, cooldown e limiti giornalieri;
  - richieste in attesa con approvazione e rimborso;
  - giochi senza denaro con limite di perdita giornaliero;
  - giveaway e sondaggi;
  - le sub-action `community.*`.
- **Fatto in fase 4** (aggiornamento 2026-12-11, commit locali non pubblicati):
  - sotto-azioni `points.*` idempotenti anche tra i tentativi di un'automazione (`e46772c`);
  - storico delle transazioni nella dashboard, con filtri e paginazione (`e8484b1`);
  - moltiplicatori per ruolo (sub compreso) e per finestre temporali con sorgenti di evento: motore (`4579f8f`) e configurazione nella dashboard (`bdf8eae`);
  - **punti per permanenza**, solo motore e API (`b820b9f`, Step 4.4.2). Dettagli in M4_ARCHITECTURE § 3.4.
    - Cosa conta: la permanenza degli spettatori attivi in chat, cioè il tempo tra due loro messaggi validi.
    - Accredito lazy al messaggio successivo dello stesso utente, nella stessa transazione, con chiave `watch:<eventId>`.
    - Sessioni:
      - Twitch: da `stream_online` a `stream_offline`, al massimo 12 ore;
      - YouTube: per `liveChatId`, al massimo 12 ore per utente.
    - Soglia di inattività `idleMin`: predefinita 10 minuti, da 1 a 30.
    - Blocchi fissi di 5 minuti, da `pointsPerBlock` punti ciascuno; il resto passa al messaggio successivo.
    - Tetti separati per live e per giorno (`liveCap` 60 e `dailyCap` 120 predefiniti), indipendenti dal tetto giornaliero della chat. Il tempo oltre il tetto è perso.
    - **Disattivato per impostazione predefinita.**
    - Nel registro compare come tipo `watch`.
- **Limiti dei punti per permanenza:**
  - chi guarda senza scrivere in chat non matura punti;
  - su Twitch dipende dagli eventi `stream_online` e `stream_offline`:
    - se `stream_online` si perde, nessun accredito fino alla live successiva;
    - se `stream_offline` si perde, la chat dopo la live può essere accreditata fino al limite di 12 ore;
  - su YouTube usa il `liveChatId` letto dal connettore. Gli eventi salvati prima dello Step 4.4.2 non lo hanno e non maturano punti;
  - nessun timer, scheduler o polling aggiuntivo (D-39);
  - nessun XP e nessun moltiplicatore sulla permanenza. I punti contano però come guadagnati per profilo, quest e badge.
- **Da completare** (verifica punto per punto in fase 4):
  - configurazione dei punti per permanenza nella dashboard. Oggi le impostazioni `presence` si leggono e si salvano solo tramite le API (`GET /api/v1/community`, `PUT /api/v1/community/settings`); la dashboard mostra già le righe `watch` nello storico, con il loro filtro;
  - inventario dell'utente, per gli oggetti posseduti e non consumati: **completato negli Step 4.5.2–4.5.8** (server, comandi di chat e dashboard), non ancora pubblicato; vedi [INVENTORY_GUIDE.md](INVENTORY_GUIDE.md);
  - collegamento esplicito tra Channel Points e ricompense (oggi Channel Points vive nel modulo effects);
  - widget per gli overlay (classifica, saldo, ultimo riscatto).
- **Fatto quando:**
  - un test di concorrenza (riscatti paralleli sullo stesso stock e saldo) non produce saldi negativi né doppie spese;
  - lo stesso evento consegnato due volte accredita una sola volta.

### 2.5 Fase 5 — MIDI: 🟡 di base

- **Cosa c'è:** Web MIDI in input, che inoltra un evento grezzo `bridge.midi`, e in output, che invia byte grezzi a tutte le uscite.
- **Cosa manca:**
  - elenco e scelta dei dispositivi;
  - mapping per dispositivo (nota, CC, program change, verso un trigger con nome);
  - profili e preset;
  - feedback LED legato allo stato (azione attiva, scena corrente);
  - gestione di connessione e disconnessione;
  - un registro dei driver, per aggiungere un controller con un file di profilo senza toccare il motore.
- **Dove gira:** nel Bridge (browser o servizio locale). Il server riceve solo eventi normalizzati.
- **Fatto quando:**
  - un profilo importato mappa i controlli;
  - lo scollegamento e il ricollegamento del dispositivo non perdono il mapping;
  - i test usano un dispositivo MIDI simulato.

### 2.6 Fase 6 — Voice Control: 🟡 minimo, con un problema di privacy

- **Cosa c'è:** Web Speech continua in italiano, che invia ogni frase come evento `bridge.voice`.
- **Cosa manca:**
  - parola di attivazione;
  - comandi configurabili con soglia di confidenza e conferma;
  - push-to-talk;
  - lingua configurabile;
  - feedback visivo;
  - interfaccia per un motore sostituibile;
  - motore locale;
  - consenso e indicatore del microfono;
  - nessun invio delle frasi non riconosciute come comandi.
- **Dipendenze:** decisione **D-4** sul motore locale.
- **Fatto quando:**
  - con il motore locale nessun audio lascia il PC (test di rete nel browser);
  - il motore del browser si attiva solo dopo un consenso esplicito che dice dove va l'audio.

### 2.7 Fase 7 — Integrazioni

| Integrazione | Stato | Cosa c'è | Cosa manca |
|---|---|---|---|
| Twitch | ✅ | OAuth con refresh, EventSub su WebSocket con keepalive e riconnessione, Helix, Channel Points, moderazione | revisione di backoff e rate limit secondo l'header `Ratelimit-*`; deduplicazione già presente |
| YouTube Live | ✅ simulato | OAuth, budget di quota, chat, moderazione | refresh e backoff da riesaminare; nessuna prova reale |
| OBS | ✅ | obs-websocket v5, riconnessione con ritardo, 17 sub-action | — |
| StreamElements | ❌ | — | Astro WebSocket (tip, follow, sub) e REST, con il token JWT dell'utente |
| Streamlabs | ❌ | — | Socket API (protocollo Socket.IO): client Engine.IO scritto da noi oppure una dipendenza (**D-5**) |
| Kick | ⛔🟡 | piattaforma presente negli enum | eventi solo via webhook HTTPS pubblico, firmato. Serve l'URL pubblico (D1 della roadmap). Algoritmo di firma da verificare sulla documentazione ufficiale: le fonti terze sono discordanti |
| Discord | 🟡 | sub-action `net.discord` (webhook in uscita) | bot con token: invio verso i canali tramite REST; eventuali eventi via Gateway (**D-6**) |
| Webhook in entrata | ✅ | `/hooks/:id`, token in hash | — |
| API esterna | ✅ | REST, WebSocket, scope | scope nuovi per Stream Deck, Bridge e loyalty |

### 2.8 Fase 8 — Dashboard: 🟡

- **Esistono 23 pagine** (aggiornamento 2026-12-11, verificato su `App.tsx` e sulle pagine).
- **Già disponibili** dopo l'inventario iniziale:
  - Desktop Bridge: dispositivi, abbinamento, permessi granulari, allowlist delle applicazioni, revoca e audit, nella pagina «Desktop Bridge» (`1aef015`);
  - editor degli script per la sub-action di script, con controllo del codice, nei moduli delle azioni (`3296e29`);
  - loyalty, nella pagina «Community»:
    - configurazione dei moltiplicatori (`bdf8eae`);
    - storico delle transazioni con filtri e paginazione (`e8484b1`), compreso il tipo «permanenza».
- **Da implementare nella pagina Community:**
  - configurazione dei punti per permanenza: oggi esistono solo il motore e l'API (`b820b9f`), non il modulo nella dashboard;
  - inventario degli oggetti dell'utente: assente sia nel server sia nella dashboard. *(Aggiornamento 2026-12-22: realizzato in entrambi, Step 4.5.2–4.5.8.)*
- **Pagine o sezioni dedicate ancora mancanti:**
  - Stream Deck: le chiavi si creano nella pagina «Plugin e API»; non c'è una pagina dedicata;
  - MIDI (mapping): la pagina Desktop Bridge ha solo il Bridge nel browser con MIDI in ingresso e in uscita, senza mapping;
  - Voice (comandi): la pagina Desktop Bridge ha solo il riconoscimento e la sintesi vocale del browser, senza gestione dei comandi;
  - StreamElements, Streamlabs e Discord nella pagina Integrazioni: Streamlabs e StreamElements sono indicati come «in programma», Discord non compare.
- **Da sistemare:** la pagina «Plugin e API» contiene solo le chiavi API e i webhook in entrata, nessun plugin di terze parti. Il nome va corretto oppure la pagina va separata.

### 2.9 Debito tecnico e duplicazioni rilevati

1. **Duplicazione della logica degli eventi del Bridge:** `bridge.midi` e `bridge.voice` sono trigger grezzi. Con il servizio locale serve un solo protocollo di eventi, condiviso da browser e servizio.
2. **Channel Points nel modulo effects, punti nel modulo community:** due nozioni di «ricompensa» da collegare, senza fonderle (la compatibilità va mantenuta).
3. **Documenti di architettura con progetti superati**: QuickJS in un worker thread.
4. **La pagina «Plugin» non contiene plugin.**
5. **Nessuna dipendenza circolare nota.** Andrà verificata con uno strumento in fase 9, senza aggiungere dipendenze (script con `tsc --listFiles` o un grafo degli import scritto da noi).

## 3. Decisioni richieste prima di scrivere codice

| # | Decisione | Proposta |
|---|---|---|
| **D-1** | Motore degli script | **QuickJS (WASM)** dentro un **processo figlio** avviato con `--permission` e senza `--allow-net`, `--allow-child-process`, `--allow-worker`, `--allow-addons`, `--allow-fs-*`; limite di memoria, timeout e terminazione forzata. Dipendenze: `quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-sync` (MIT, puro WASM, nessun binario nativo, amd64 e arm64). **Cambia il lockfile: serve approvazione.** Alternativa senza dipendenze: `node:vm` nel processo figlio; più debole, perché `vm` non è un confine di sicurezza. |
| **D-2** | Desktop Bridge | Nuovo `apps/desktop-bridge`, senza dipendenze, distribuito come eseguibile Node SEA per macOS, Windows e Linux; si collega in uscita al server con un token di abbinamento revocabile. Gli adattatori usano solo strumenti del sistema con argomenti fissi, mai una shell: `osascript` su macOS, PowerShell con script incorporati su Windows, `pactl`/`wmctrl`/`playerctl` su Linux. |
| **D-3** | Stream Deck | Plugin con l'SDK ufficiale (`@elgato/streamdeck`, `@elgato/cli`, MIT), in un workspace separato che non entra nell'immagine. Distribuzione come file `.streamDeckPlugin` tra gli asset della release; il Marketplace solo dopo aver letto le condizioni di Elgato. **Lockfile: serve approvazione.** |
| **D-4** | Voice | Interfaccia di motore sostituibile, con due motori: (a) **Web Speech** del browser, solo con consenso esplicito («l'audio va ai server di Google/Microsoft»); (b) **locale** nel Desktop Bridge, tramite un comando esterno configurato dall'utente, per esempio whisper.cpp o Vosk installati da lui, senza dipendenze nel progetto. In alternativa, un motore WASM nel browser (`vosk-browser`, Apache-2.0, modello di circa 50 MB scaricato dall'utente): **lockfile, serve approvazione.** |
| **D-5** | Streamlabs | Client Socket.IO/Engine.IO v3 minimo scritto da noi (circa 200 righe, solo ricezione), senza dipendenze. |
| **D-6** | Discord | Webhook (esistente) più bot con token per inviare messaggi tramite REST. Nessun Gateway (eventi Discord in entrata) in questa versione, salvo tua richiesta. |
| **D-7** | CI | Branch `milestone/platform-expansion` in locale. La CI gira sul repository privato `sf-private-ci` (solo tramite URL esplicito, come finora). Nessun push sul repository pubblico. |
| **D-8** | Versione | **0.4.0**. Schema solo additivo, rollback a 0.3.0 tramite copia `pre-migration` e `.sfbak`, come nella 0.3.0. |

## 4. Stima

- **Dimensione:** il lavoro è paragonabile alla Platform Expansion, che ha richiesto da M1 a M5 più l'hardening.
  - Le parti più pesanti sono scripting (sandbox e test di attacco), Desktop Bridge (tre adattatori di sistema operativo) e Stream Deck (un nuovo SDK).
  - Il lavoro si estende su **molte sessioni**.
- **Commit:** uno per sotto-fase, in locale, con la CI privata per ogni blocco.
- **Prove reali:** non posso eseguire prove su hardware reale (PC con Stream Deck, controller MIDI, microfono, macOS, Windows o Linux desktop). Ogni funzione avrà test automatici con simulatori; la prova reale resterà dichiarata come **non verificata** finché non la fai tu.

## 5. Decisioni approvate dal proprietario (2026-12-04)

- **D-1:** QuickJS (WASM) in un processo figlio con il permission model di Node. Approvata la modifica del lockfile per `quickjs-emscripten-core` e `@jitl/quickjs-wasmfile-release-sync`.
- **D-2:** Desktop Bridge senza dipendenze, distribuito come eseguibile Node SEA.
- **D-3:** plugin Stream Deck con l'SDK ufficiale Elgato (`@elgato/streamdeck`, `@elgato/cli`), in un workspace separato. Approvata la modifica del lockfile.
- **D-4:** motore vocale locale tramite un comando esterno nel Desktop Bridge, installato dall'utente. Web Speech solo con consenso esplicito.
- **D-5, D-6, D-7, D-8:** approvate come proposte.

## 6. Confronto finale con questo inventario (2026-12-30)

Stato del codice locale, non pubblicato. «Verificato» significa test automatici con servizi simulati, mai prove con account o dispositivi reali.

| Requisito | Stato |
|---|---|
| Fase 1: script in sandbox, editor, limiti, import/export | completato e verificato |
| Fase 2: Desktop Bridge, abbinamento, permessi, allowlist, revoca, audit | implementato; da provare su macOS, Windows e Linux reali |
| Fase 3: plugin Stream Deck | implementato con simulatori; da provare nell'app Elgato e su un dispositivo |
| Fase 4: punti, permanenza, moltiplicatori, storico, inventario | completato e verificato |
| Fase 4: Channel Points → inventario e azioni, registro, recupero dopo un ripristino | completato e verificato con Twitch simulato; da provare con un account reale |
| Fase 4: widget classifica, saldo, ultimo riscatto | implementato; resa nel browser da verificare in CI e in OBS |
| Fase 5: MIDI (scelta dei dispositivi, mapping, profili, LED, ricollegamento) | **rinviato alla 0.4.1**; resta l'inoltro grezzo della 0.3.0 |
| Fase 6: consenso esplicito per Web Speech | implementato |
| Fase 6: comandi vocali, parola di attivazione, push-to-talk, lingua, motore locale | **rinviato alla 0.4.1** |
| Fase 7: StreamElements, Streamlabs, bot Discord | **rinviato alla 0.4.1** (Discord ha solo il webhook in uscita) |
| Fase 7: Kick in ingresso | bloccato: richiede un URL pubblico |
| Fase 7: scope dell'API esterna per il Loyalty (L-6) | **rinviato alla 0.4.1** |
| Fase 8: pagine Stream Deck, MIDI e Voce; sezioni delle integrazioni mancanti; nome «Plugin e API» | **rinviato alla 0.4.1** |
| Profili Stream Deck, Marketplace, eventi Discord in entrata | rinviati dal proprietario (Step 3.4, D-3, D-6) |

**D-95 (2026-12-30):** il proprietario ha rinviato queste voci alla 0.4.1 e bloccato le funzioni della 0.4.0. Kick in entrata resta subordinato a un URL pubblico.

### Validazione finale prevista

Procedura operativa: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md). Il punto 2 è superato in locale con la 0.3.0 vera (processi, non immagini Docker).

1. CI privata: suite completa, prove nel browser, immagini Docker AMD64 e ARM64 con la suite sull'architettura reale.
2. Aggiornamento da una copia **sintetica** di un'installazione 0.3.0 e rollback tramite `pre-migration` e `.sfbak` ([ROLLBACK.md](ROLLBACK.md)).
3. UmbrelOS sul Mac Pro: installazione, aggiornamento, riavvio, backup e ripristino con rigenerazione di chiavi API e webhook.
4. Prove manuali: account Twitch reale con una ricompensa di prova, OBS, Desktop Bridge, Stream Deck.
5. Solo dopo, con autorizzazione: versione, note di rilascio, GHCR e Community App Store.
