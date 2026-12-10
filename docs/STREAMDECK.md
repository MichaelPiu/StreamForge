# Plugin Elgato Stream Deck

Introdotto con la Platform Completion (fase 3, in sviluppo per la 0.4.0, decisione **D-3**).
Il plugin è scritto con l'SDK ufficiale Elgato (`@elgato/streamdeck` 3.0.7, licenza MIT) e gira
**sul PC dello streamer**, dentro l'app Stream Deck. Si collega al server StreamForge (per esempio su
Umbrel) tramite l'[API esterna](EXTERNAL_API.md) con una chiave dedicata e revocabile.

Il plugin non entra nell'immagine Docker: è un workspace separato (`apps/streamdeck-plugin`) che
produce un file `.streamDeckPlugin`.

## Architettura

```
PC dello streamer (app Stream Deck 7.1+)                  Server StreamForge (apps/server/src/modules/extapi)
┌──────────────────────────────────────────────────┐      ┌──────────────────────────────────────────────┐
│ bin/plugin.js (Node 24, ESM, bundle esbuild)     │      │ REST /api/ext/v1/*  (Bearer sfk_…, scope)    │
│  - PluginRuntime: un solo ConnectionManager       │ HTTPS│ WS   /ws/ext        (welcome, subscribe,     │
│  - CredentialStore nativo (Keychain / Credential │ WSS  │                      request, eventi live)   │
│    Manager), mai segreti nei settings            │ ───▶ │ Revoca immediata (4401), sessione duplicata  │
│  - 5 azioni (SingletonAction) + rendering SVG     │ ◀─── │ (4409), rate limit (429/4429), audit         │
│  - PropertyInspectorBridge (sendToPlugin)         │      └──────────────────────────────────────────────┘
│ ui/inspector.html (Property Inspector, Chromium)  │
│  - nessuna rete propria: parla solo con il plugin │
└──────────────────────────────────────────────────┘
```

- **Una sola connessione condivisa** per tutti i tasti: snapshot REST all'avvio, poi eventi live su
  `/ws/ext`. Nessun polling periodico.
- **Riconnessione automatica** con backoff esponenziale con jitter (1, 2, 4, 8, 15, 30 s), anche dopo
  il riavvio del server; pausa di almeno 30 s dopo un `429`.
- **Sessione unica:** una seconda istanza con lo stesso identificativo di sessione sostituisce la prima
  (`4409`) senza riconnessioni a ping-pong.

## Installazione e configurazione

### Requisiti

- App **Stream Deck 7.1 o successiva** (il manifest dichiara `Software.MinimumVersion` `7.1`, SDK v2,
  runtime Node 24 fornito dall'app).
- **macOS 13+** o **Windows 10+**. Linux non è supportato: l'app Stream Deck non esiste per Linux.
- Un server StreamForge 0.4.0 raggiungibile dal PC, con il modulo **API esterna** attivo.

### 1. Crea la chiave API

Nella dashboard, pagina **Plugin e API**, crea una chiave dedicata al Stream Deck. La chiave completa
(`sfk_<id>_<segreto>`) compare **una sola volta**: copiala subito. Concedi solo gli scope che userai:

| Scope | A cosa serve nel plugin |
|---|---|
| `status:read` | Azione **StreamForge Status** e stato del server |
| `events:read` | Aggiornamento live dei tasti. **Senza questo scope i tasti si aggiornano solo alla connessione e dopo i propri comandi** |
| `obs:read` | Stato OBS, elenco scene, stato di stream, registrazione e replay |
| `obs:control` | Cambio scena, mute audio, avvio/arresto di stream e registrazione, salvataggio replay |
| `actions:read` | Elenco delle azioni nel Property Inspector; il tasto **Run** mostra se l'azione esiste ed è attiva |
| `actions:run` | Esecuzione delle azioni StreamForge |

Un tasto senza lo scope necessario mostra **NO SCOPE** / **SOLO LETT.** e l'indicazione «Serve …»,
senza tentare la chiamata.

### 2. Installa il plugin

Fai doppio clic sul file `com.michaelpiu.streamforge.streamDeckPlugin`: l'app Stream Deck lo installa e
mostra la categoria **StreamForge** con le cinque azioni.

Il file si genera con `npm run pack:streamdeck` (in `apps/streamdeck-plugin/dist/`). **Non è ancora
pubblicato:** la distribuzione tra gli asset della release e l'eventuale Elgato Marketplace richiedono
un'autorizzazione separata (D-3).

### 3. Configura il server

Trascina un'azione StreamForge su un tasto e apri il **Property Inspector** (pannello sotto la griglia).
Nella sezione **Server StreamForge** inserisci:

- **URL del server:**
  - verso host remoti (Internet, tunnel, reverse proxy) **solo `https://`**: il plugin rifiuta `http://`
    e `ws://` verso host pubblici;
  - in LAN, **`http://` solo con opt-in esplicito**: spunta «Consenti HTTP su rete locale (non cifrato)» (indirizzi privati
    RFC 1918, link-local, IPv6 ULA e nomi `.local`, `.lan`, `.home.arpa`). Esempio Umbrel:
    `http://umbrel.local:3990`. In LAN il traffico HTTP non è cifrato: usalo solo su reti fidate;
  - `http://localhost` / `127.0.0.1` è sempre ammesso (server sullo stesso PC);
  - URL con credenziali incorporate (`https://utente:password@…`) vengono rifiutati.
- **Chiave API** completa, poi **Salva configurazione**.

La configurazione è **condivisa da tutti i tasti** (GlobalSettings del plugin). Su Umbrel, `/api/ext/*`
e `/ws/ext` sono già nella `PROXY_AUTH_WHITELIST` dell'app: la chiave API sostituisce il login di Umbrel.

## Le cinque azioni

| Azione | Scope | Cosa mostra | Cosa fa la pressione |
|---|---|---|---|
| **StreamForge Status** | `status:read` | Stato della connessione: ONLINE, SYNC durante la sincronizzazione, LIVE se OBS trasmette; OFFLINE, RETRY, AUTH ERR in caso di problemi | Solo un aggiornamento dello stato (`GET /api/ext/v1/status`), nessuna modifica |
| **OBS Switch Scene** | `obs:read` + `obs:control` | **ATTIVA** se la scena configurata è in onda; **ASSENTE** se non esiste più in OBS; **OBS OFF** | Passa alla scena configurata |
| **OBS Stream / Record / Replay** | `obs:read` + `obs:control` | Stream: **LIVE**/STREAM; registrazione: **REC**/PAUSA/RECORD; replay: REPLAY | Stream: `start`, `stop`, `toggle`. Registrazione: `start`, `stop`, `toggle`, `pause`, `resume`. Replay: **solo `save`** |
| **OBS Audio Mute** | `obs:control` | MUTED / AUDIO ON dopo una risposta del server; **MUTE ?** finché lo stato non è noto | `toggle`, `mute` o `unmute` sull'ingresso audio configurato |
| **Run StreamForge Action** | `actions:run` (+ `actions:read` facoltativo) | Nome dell'azione; ASSENTE o DISATTIVA se `actions:read` lo rileva | Esegue l'azione con gli argomenti configurati (`POST /api/ext/v1/actions/:id/run`) |

Dettagli e limiti delle azioni:

- **Replay buffer:** l'API esterna espone solo il salvataggio (`SaveReplayBuffer`); avvio, arresto e
  toggle del replay buffer non sono disponibili e il Property Inspector non li propone.
- **Mute:** l'API esterna non ha una lettura dello stato mute, quindi il tasto mostra «MUTE ?» finché
  un comando della sessione corrente non restituisce lo stato effettivo.
- **Argomenti di Run:** al massimo 50; nomi `[A-Za-z_]` seguiti da lettere, cifre o `_` (max 40
  caratteri, `__proto__`, `constructor` e `prototype` vietati); valori stringa, numero o booleano.
  Come per tutta l'API esterna, il server può ricevere i numeri come stringhe.
- **Nessuna chiamata arbitraria:** il plugin non espone `obs.request` generico né richieste OBS
  libere; usa solo l'allowlist del server.
- Durante un comando il tasto ignora nuove pressioni dello stesso tasto; l'esito arriva con il segno
  di conferma o di avviso dell'app Stream Deck.

## Property Inspector

Il Property Inspector (`ui/inspector.html`) è una pagina statica: CSP restrittiva
(`default-src 'none'`, script e stili solo locali, connessioni solo a `ws://127.0.0.1:*` dell'app
Stream Deck), nessun `innerHTML`, `eval` o codice dinamico, nessuna richiesta di rete propria. Parla
solo con il plugin tramite `sendToPlugin`; è il plugin che contatta il server.

- **Configurazione condivisa:** URL, opt-in HTTP in LAN e chiave valgono per tutti i tasti.
  - **Salva configurazione** invia la chiave al plugin, che la mette nell'archivio sicuro del sistema
    e salva nei GlobalSettings solo URL, opt-in e identificativo pubblico della chiave. Il campo della
    chiave si svuota subito dopo l'invio.
  - **Rimuovi credenziali** cancella la chiave dall'archivio sicuro e disconnette il plugin.
  - **Aggiorna stato** chiede di nuovo lo stato al plugin.
- **Impostazioni del tasto** (ActionSettings, per singolo tasto): scena, uscita e operazione, ingresso
  audio e modalità, azione e argomenti, etichetta. Validate prima del salvataggio con le stesse regole
  del plugin; le impostazioni non valide non vengono salvate.
- **Operazioni serializzate:** si esegue una sola operazione sensibile alla volta. Durante un
  salvataggio o una rimozione, URL, opt-in, Salva e Rimuovi restano bloccati fino all'esito e allo
  stato aggiornato del plugin (o, se lo stato non arriva, fino alla lettura di riserva dopo 3 s).
- **Disconnessione:** se la connessione tra Property Inspector e app Stream Deck si chiude, i
  comandi restano disattivati e la pagina lo segnala. Se il plugin non risponde entro 60 s, il
  Property Inspector lo dichiara, legge di nuovo lo stato una volta e **blocca nuove modifiche** finché
  non arriva l'esito tardivo dell'operazione (che viene mostrato come «Esito tardivo» e non è
  considerato autorevole).

### Limiti noti

- **L1 — esiti tra sessioni diverse.** Il protocollo Property Inspector ↔ plugin non ha un
  identificativo di richiesta. Se chiudi il Property Inspector mentre un salvataggio è in corso e
  ne apri un altro (anche sullo stesso tasto) avviando un'operazione dello stesso tipo, l'esito
  tardivo della prima può essere attribuito alla seconda. Lo stato finale torna corretto con la
  lettura successiva. La protezione completa richiede una futura modifica del protocollo (ID di
  correlazione negli esiti); il comportamento attuale è fissato da un test esplicito.
- **L2 — plugin che non risponde mai.** Il Property Inspector resta bloccato sulle modifiche finché
  non lo chiudi e riapri.
- **Eventi di scena ravvicinati.** Il connettore OBS del server identifica un cambio scena con
  millisecondo e nome della scena: due cambi verso la **stessa** scena nello stesso millisecondo
  vengono fusi in uno. Con OBS reale (transizioni di scena) non è un caso pratico; il test di
  latenza usa nomi distinti per non dipendere da questo comportamento.
- Il metodo `getGlobalSettings` dell'SDK non ha un timeout proprio.

### Gestione sicura della chiave

- La chiave completa esiste nel Property Inspector solo nel campo di inserimento, fino all'invio.
- Non viene mai scritta in `localStorage`, `sessionStorage`, GlobalSettings, ActionSettings, log,
  messaggi di errore o stato inviato al Property Inspector (che vede solo l'identificativo pubblico).
- Nel plugin viaggia solo verso l'archivio sicuro e nell'header `Authorization` delle richieste.

## Sicurezza e compatibilità

- **macOS:** Keychain tramite `/usr/bin/security` (servizio `com.michaelpiu.streamforge.streamdeck`,
  account = id della chiave). Il segreto passa via stdin in formato esadecimale, mai in argomenti o
  variabili d'ambiente; nessuna shell (`shell: false`), timeout esplicito.
- **Windows:** Windows Credential Manager (`CredWriteW`/`CredReadW`/`CredDeleteW`, credenziale generica,
  persistenza sul computer locale), protetto dal sistema con DPAPI e legato all'account utente.
  PowerShell con script statico incorporato; il segreto passa via stdin.
- **Linux e altre piattaforme:** archivio esplicitamente non supportato; nessun fallback in chiaro su
  disco.
- **Trasporto:** `https://`/`wss://` verso host remoti; `http://`/`ws://` solo verso loopback, oppure
  verso LAN privata con opt-in esplicito. Gli host non classificabili come loopback, LAN privata o
  remoti pubblici (per esempio nomi senza dominio come `streamforge` o `0.0.0.0`) sono rifiutati subito
  con `http://`/`ws://`. Con `https://`/`wss://` l'URL supera la validazione, ma ogni connessione viene
  poi rifiutata dal controllo degli indirizzi risolti (protezione da DNS rebinding), che per questi host
  non ammette alcun indirizzo: usa un nome di dominio completo, un nome `.local` o un IP di loopback,
  LAN privata o pubblico.
- **Nessuna credenziale nei settings persistenti:** GlobalSettings contengono solo URL, opt-in e id
  pubblico della chiave; ActionSettings solo la configurazione dei tasti.
- **Revoca:** revocando la chiave in dashboard il server chiude subito la WebSocket (`4401`); il plugin
  mostra AUTH ERR «Chiave non valida» e non riprova finché non salvi una nuova chiave.
- **Umbrel e 0.3.0:** il plugin non cambia l'immagine né lo schema; usa solo l'API esterna già esposta
  dalla whitelist del proxy di Umbrel.

## Funzionalità non implementate

- **Profili Stream Deck** (profili precompilati distribuiti con il plugin, cambio profilo): rinviati
  dal proprietario, fuori dalla chiusura della Fase 3.
- **Pubblicazione di eventi personalizzati dal tasto:** nessuna azione del plugin usa
  `POST /api/ext/v1/events`.
- **Lettura dello stato mute** (l'API esterna non la espone).
- **Avvio/arresto del replay buffer** (solo salvataggio).
- **Dial e Stream Deck+:** le azioni dichiarano solo il controller `Keypad`.
- **Pagina Stream Deck nella dashboard:** prevista con la fase 8; oggi le chiavi si gestiscono in
  **Plugin e API**.
- **Elgato Marketplace:** non sottoposto (D-3).

## Stato delle verifiche

- **Verificato con test automatici** (`apps/streamdeck-plugin/test`, server StreamForge reale di test e
  OBS simulato; nessun dispositivo e nessuna app Stream Deck):
  - abbinamento con chiave dedicata, snapshot, comandi OBS ed eventi live (`p3-client-integration`);
  - riavvio del server e riconnessione automatica, sessione duplicata, scope parziali, revoca live,
    rate limit reale;
  - archivi credenziali macOS e Windows contro un esecutore simulato (nessun Keychain o Credential
    Manager reale);
  - le cinque azioni, il cablaggio del plugin e il Property Inspector (core, controller e vista DOM
    simulata);
  - **latenza evento OBS → tasto** (`p3-latency`): dal frame dell'evento OBS al `setImage` del tasto,
    attraverso server, API esterna, client WebSocket e stato del plugin; limite 1000 ms, tre cicli per
    scena e per stream. Il tratto SDK → app Stream Deck → dispositivo non è misurato;
  - `npm run validate:streamdeck` (validatore ufficiale `@elgato/cli`), eseguito localmente e aggiunto al
    workflow CI (non ancora eseguito su GitHub Actions). Il validatore prova a scaricare schemi aggiornati
    da `schemas.elgato.com`; senza rete mostra un avviso e usa gli schemi inclusi.
- **Pacchetto:** `npm run pack:streamdeck` genera il `.streamDeckPlugin` (23 file: `manifest.json`,
  `package.json`, `bin/plugin.js`, `THIRD_PARTY_NOTICES.txt`, `imgs/`, `ui/`), ispezionato localmente;
  non pubblicato. `THIRD_PARTY_NOTICES.txt` è generato dalla build a partire dai moduli effettivamente
  inclusi nel bundle (`@elgato/schemas`, `@elgato/streamdeck`, `@elgato/utils`, `@streamdeck/core`, `ws`,
  `zod`, tutti MIT) e riporta nome, versione e testo integrale della licenza; la build fallisce se un
  pacchetto incluso non ha un file di licenza (`p3-packaging`).
- **Non verificato nell'app reale né su hardware:** tutte le voci del piano seguente.

## Piano di prova manuale

Da eseguire dal proprietario dopo lo Step 3.4 e **prima dell'avvio della Fase 4**. Ogni voce resta
**NON VERIFICATA** finché non è eseguita; annotare data, versione dell'app Stream Deck, sistema operativo
e modello del dispositivo.

| # | Prova | Passi | Atteso | Stato |
|---|---|---|---|---|
| 1 | Installazione e caricamento su macOS | Doppio clic sul `.streamDeckPlugin` su macOS 13+, app Stream Deck 7.1+ | Categoria StreamForge con 5 azioni; nessun errore nei log del plugin | NON VERIFICATA |
| 2 | Installazione e caricamento su Windows | Come la 1 su Windows 10/11 | Come la 1 | NON VERIFICATA |
| 3 | Configurazione e abbinamento | Chiave con gli scope della tabella; URL e chiave nel Property Inspector; Salva | Stato «connesso»; chiave nel Keychain (macOS, «Accesso Portachiavi») o in Gestione credenziali (Windows); i file dei settings dell'app non contengono la chiave | NON VERIFICATA |
| 4 | Le cinque azioni | Un tasto per azione; premere ciascuno con OBS reale | Status aggiorna; cambio scena; stream/registrazione start/stop/toggle/pausa; salvataggio replay; mute toggle/mute/unmute; esecuzione di un'azione con argomenti | NON VERIFICATA |
| 5 | Connessione e riconnessione | Staccare la rete del PC per 1 minuto, poi ripristinarla | Tasti in «Riconnessione», poi di nuovo operativi senza intervento | NON VERIFICATA |
| 6 | Riavvio del server | Riavviare StreamForge (o l'app su Umbrel) | Ritorno automatico allo stato connesso entro il backoff (max 30 s) | NON VERIFICATA |
| 7 | Revoca della chiave | Revocare la chiave in dashboard | Tasti in «Chiave non valida» subito; nessun nuovo tentativo; nuova chiave salvata → operativo | NON VERIFICATA |
| 8 | Property Inspector | Aprire il PI (nessun errore CSP nella console di debug del PI); salvare e rimuovere la chiave; chiudere e riaprire il PI durante un salvataggio; cambiare tasto | Campi bloccati durante le operazioni; esito corretto dopo la riapertura (o limite L1 se riprodotto); campo chiave sempre vuoto dopo l'invio | NON VERIFICATA |
| 9 | Umbrel in LAN via HTTP | URL `http://umbrel.local:3990` senza opt-in, poi con opt-in | Senza opt-in: rifiuto chiaro; con opt-in: connesso, senza login di Umbrel | NON VERIFICATA |
| 10 | Aggiornamento entro 1 s | Cambiare scena e avviare lo stream da OBS (non dal tasto); cronometrare con un video a 60 fps | Tasto aggiornato entro 1 s dall'evento in OBS | NON VERIFICATA |
