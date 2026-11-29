# Report: StreamForge 0.1.0 nel Community App Store Umbrel

- **Data:** 2026-11-29
- **Autorizzazione:** del responsabile, per il solo repository `umbrel-store-michaelpiu`
- **Stato:** **PUBBLICATO** e verificato su umbrelOS 2.0.2 containerizzato, amd64 e arm64. **Non ancora verificato** su un Umbrel reale né con OBS: in attesa dell'installazione del responsabile.

## Dati per installare

| | Valore |
|---|---|
| URL da aggiungere in Umbrel | **`https://github.com/MichaelPiu/umbrel-store-michaelpiu`** |
| ID dello store | `michaelpiu` (nome mostrato: "MichaelPiu") |
| ID dell'app | **`michaelpiu-streamforge`**; nello store compare come **StreamForge**, categoria Media, icona Scintilla |
| Commit pubblicato | `fed39fe7688808789d0d35063a29c83e7333c694` ("Add StreamForge 0.1.0") su `main` |
| Repository dello store | pubblico, verificato con un clone anonimo |
| Altre app dello store | Twitch First Chat (porta 3977): non toccata, nessun conflitto di porta |

## Immagine e digest

| | Digest |
|---|---|
| Nel compose dello store: `ghcr.io/michaelpiu/streamforge:0.1.0@…` | indice multi-arch `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` |
| Risolto su amd64 (Mac Pro 6,1) | `sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939` |
| Risolto su arm64 | `sha256:e4ca6d1c905e528dc8f7c9aa4f1a0e819d015cd7e4360fdb84779370cf0778f8` |

**Perché il compose usa il digest dell'indice e non quello amd64.** La richiesta chiedeva di fissare l'immagine al digest amd64 e insieme di mantenere arm64. Un singolo `image:` fissato al digest amd64 non funzionerebbe su arm64, e il linter ufficiale lo segnalerebbe.

Il digest dell'indice è immutabile quanto quello amd64. L'indice elenca, in modo fisso, `linux/amd64 → 2f205957…7939` e `linux/arm64 → e4ca6d1c…78f8`. Docker verifica ogni digest durante il download, quindi sul Mac Pro viene installata esattamente l'immagine amd64 verificata.

La prova lo conferma:
- runner amd64: container `linux/amd64`, versione 0.1.0;
- runner arm64: container `linux/arm64`, versione 0.1.0.

Nessuna immagine nuova, nessun tag o digest sovrascritto, `latest` non usato.

## Controlli statici

| Controllo | Esito |
|---|---|
| Linter ufficiale `npm run lint:apps -- michaelpiu-streamforge --check-images` (umbrel-apps `44be2b0`), sui file **scaricati dallo store pubblicato** | **No issues found.** |
| `git diff --check` | pulito |
| Pacchetto dello store identico a `deploy/umbrel/michaelpiu-streamforge/` (`diff -r`) | sì |
| `umbrel-app-store.yml`: id `michaelpiu`, prefisso dell'id dell'app (regola di umbreld: `app.id.startsWith(store.id)`) | conforme |
| YAML validi, nessun segreto né dato personale nello store | sì |
| Linee guida lette: `AGENTS.md` e skill `umbrel-package-app`, `umbrel-test-app`, `umbrel-update-app` (umbrel-apps `44be2b0`); sorgente di umbreld 2.0.1 (app gateway, LAN ingress, CLI) | fatto |

## Verifiche anonime

- **Immagine:**
  - token anonimo di GHCR: 200;
  - indice e immagini amd64 e arm64: HTTP 200;
  - `0.1.0` corrisponde al digest `65ebdae9…6170`.
- **Icona:** `raw.githubusercontent.com/…/assets/icon.svg` risponde 200 con tipo `image/svg+xml`.

## Prova su umbrelOS (procedura della skill ufficiale `umbrel-test-app`)

Workflow `umbrel-e2e.yml`, run [46194281563](https://github.com/MichaelPiu/StreamForge/actions/runs/46194281563), **verde su amd64 e arm64**:
- ambiente: `ghcr.io/getumbrel/umbrelos:2.0.2` in container privilegiato con systemd, su runner nativi;
- lo store pubblico viene aggiunto come farebbe l'interfaccia;
- nessuna credenziale GitHub.

| Passo | amd64 | arm64 |
|---|---|---|
| umbreld legge lo store: StreamForge 0.1.0, Media, icona | ✅ | ✅ |
| Installazione dallo store → `ready` e `healthy`, **senza interventi manuali** | ✅ 12 s | ✅ 15 s |
| Credenziali mostrate da Umbrel: utente `admin` + password deterministica | ✅ | ✅ |
| Container: utente 1000, `restart: on-failure`, `init`, **nessuna porta pubblicata** | ✅ | ✅ |
| Dati in `app-data/michaelpiu-streamforge/data`: `streamforge.db` 600, `keys/` 700, `master.key` 600, proprietario 1000 | ✅ | ✅ |
| Senza login di Umbrel: `/`, `/api/v1/events`, `/healthz` → login di Umbrel | ✅ | ✅ |
| Con login di Umbrel: dashboard aperta dalla porta dell'app | ✅ | ✅ |
| Dietro Umbrel resta il login di StreamForge: 401 senza sessione e con password errata | ✅ | ✅ |
| Login StreamForge con le credenziali di Umbrel: nessuna configurazione dopo l'installazione | ✅ | ✅ |
| Overlay: pagina e asset raggiungibili **senza** login di Umbrel, come OBS | ✅ | ✅ |
| WebSocket dell'overlay attraverso il gateway, senza cookie: evento consegnato | ✅ 31 ms | ✅ 30 ms |
| Token overlay non valido rifiutato (`invalid_token`) | ✅ | ✅ |
| **Da un altro dispositivo della LAN** (container sul bridge → IP del server; regola nftables di umbrelOS), **HTTP e HTTPS sulla stessa porta**: tutti i punti sopra | ✅ | ✅ |
| Smoke test dentro il container (WebSocket, deduplicazione) | ✅ | ✅ |
| Riavvio dell'app da Umbrel: eventi persistiti, recuperato solo l'evento perso, deduplicazione persistente | ✅ | ✅ |
| Stop e start da Umbrel: "Arresto completato", poi persistenza come sopra | ✅ | ✅ |
| Riavvio di umbrelOS: l'app ripart da sola, persistenza e tutte le prove attraverso il gateway | ✅ | ✅ |
| Disinstallazione: container e cartella dati rimossi, come documentato | ✅ | ✅ |

**Autenticazione: comportamento verificato.** Il login di Umbrel e quello di StreamForge si sommano, e nessuna protezione è stata disattivata:
- il gateway di umbrelOS protegge tutto tranne `/overlay/*`, `/overlay-assets/*` e `/ws/overlay`;
- quei percorsi sono comunque protetti dal token a 256 bit dell'overlay;
- il gateway toglie i cookie di Umbrel prima di inoltrare le richieste all'app;
- dietro Umbrel, StreamForge chiede comunque la propria sessione;
- l'account `admin` viene creato al primo avvio con la password che Umbrel mostra.

## Non verificato

- **Umbrel reale** (Mac Pro 6,1): installazione dall'interfaccia, apertura dalla home, dialogo delle credenziali. Tocca al responsabile.
- **OBS Studio:** [OBS_TEST.md](OBS_TEST.md).
- **umbrelOS 1.x** (app_proxy come container separato): non provato. Il pacchetto usa le variabili standard di app_proxy, valide anche lì.
- **Percorso di aggiornamento:** esiste una sola versione, quindi non è provabile. Va provato alla prossima versione, come prescrive la skill.
- **Interfaccia web di Umbrel nel browser:** le prove usano le stesse API dell'interfaccia (CLI `umbreld client` e login HTTP), non clic reali.
- **Consumo di RAM:** non misurabile nel container annidato (`docker stats` mostra 0 B).
- **Galleria di schermate:** vuota (`gallery: []`), ammesso per un'app nuova.

**Osservazione, senza modifiche.** Il gateway di umbrelOS 2.0 non inoltra l'IP del client (`xfwd: false`). Per StreamForge quindi tutte le richieste arrivano dallo stesso indirizzo, e il limite di frequenza per IP vale per tutti i client insieme. In LAN l'impatto è basso; è annotato per lo Sprint 2.

## Installare dall'interfaccia di Umbrel

1. Umbrel → **App Store** → menu **⋯** in alto a destra → **Community App Stores**.
2. Incolla `https://github.com/MichaelPiu/umbrel-store-michaelpiu` → **Add**.
3. Apri lo store **MichaelPiu** → **StreamForge** → **Install**.
4. All'apertura Umbrel mostra utente `admin` e password: accedi con quelli.
5. **Sicurezza dati** → genera, salva e conferma la recovery key → **Scarica backup**.
6. Overlay per OBS: **Overlay** → crea → **Copia** → Browser Source in OBS. L'URL funziona senza login di Umbrel.

Verifiche consigliate: V2–V5 di [INSTALL_MACPRO.md](INSTALL_MACPRO.md), con il nome del container `michaelpiu-streamforge_web_1`.

## Aggiornamento e rollback

- **Aggiornare (versioni future):**
  1. nuova immagine con `release-image.yml`;
  2. nello store, `version` e `image:` (tag@digest dell'indice) nuovi;
  3. linter, poi `umbrel-e2e.yml`, poi commit sullo store;
  4. Umbrel propone l'aggiornamento. Prima conviene scaricare un backup.
- **Rollback:** [ROLLBACK.md](ROLLBACK.md), sezione A.
  - `git revert` del commit di aggiornamento nello store.
  - Se Umbrel non propone il passaggio a una versione più bassa: stessa immagine 0.1.0 (stesso digest) con un numero di versione più alto nel solo `umbrel-app.yml`.
  - Se il database è già stato migrato: sezione B (copia `pre-migration`) oppure ripristino del `.sfbak` fatto prima dell'aggiornamento.
- **Disinstallare:** dalla home di Umbrel → Uninstall. **Cancella i dati**: prima scarica il backup e verifica di avere la recovery key.

## Commit

| Repository | Commit | Contenuto |
|---|---|---|
| `umbrel-store-michaelpiu` | `fed39fe` | pacchetto `michaelpiu-streamforge` + riga nel README |
| `StreamForge` | `22f2a86`, `e59af6c`, `ace299b`, `e7b3fbd` | workflow `umbrel-e2e.yml` e `scripts/umbrel-e2e.mjs`, solo strumenti di prova |
| `StreamForge` | questo commit | report e documentazione |

Nessuna modifica al codice dell'applicazione, all'Event Bus, alla cifratura o alle immagini. Nessun altro store o repository è stato modificato.
