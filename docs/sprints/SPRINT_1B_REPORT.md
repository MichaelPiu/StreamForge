# Report Sprint 1b — Hardware Validation, GitHub & Release Infrastructure

> Aggiornamento dopo la revisione: vedi [SPRINT_1B_FINALIZATION_REPORT.md](SPRINT_1B_FINALIZATION_REPORT.md).

Data: 2026-11-28 · Repository: https://github.com/MichaelPiu/StreamForge (**privato**) · Ultimo commit verificato in CI: run 46180846079, verde in due tentativi consecutivi.

## Sintesi

| Requisito (§10) | Stato |
|---|---|
| Repository pronto | **VERIFIED** |
| Licenza e dipendenze documentate | **VERIFIED** |
| Node.js 26 verificato | **VERIFIED** |
| Recovery key implementata e testata | **VERIFIED** |
| CI funzionante | **VERIFIED** |
| Docker AMD64 verificato | **VERIFIED** |
| Docker ARM64 verificato | **VERIFIED** (runner GitHub Arm nativo; non su Raspberry Pi) |
| Installazione Umbrel verificata | **NOT VERIFIED**: nessun accesso a un server Umbrel |
| OBS verificato | **NOT VERIFIED**: OBS Studio non installato sulla macchina di sviluppo |
| Recupero eventi verificato | **VERIFIED** (test, container con `docker restart` e SIGKILL, misure); in OBS **NOT VERIFIED** |
| Test automatici superati | **VERIFIED** (81/81) |
| Performance documentate | **PARTIALLY VERIFIED**: misurate su macOS e Linux amd64/arm64, non su hardware Umbrel; obiettivo p95 non rispettato con raffiche ≥ 1.000 eventi |
| Nessun segreto nel repository | **VERIFIED** |

**Lo Sprint 1b non è completato**: secondo i criteri del §10 mancano l'installazione su Umbrel e la prova in OBS. Restano aperti, con procedure pronte ([UMBREL_TEST.md](../UMBREL_TEST.md), [OBS_TEST.md](../OBS_TEST.md)). Non ho iniziato lo Sprint 2, nessuna integrazione e nessun lavoro sull'Alert Studio.

---

## 1. Attività svolte

1. Registrate le sei decisioni ufficiali (D-01…D-06) in `DECISIONS.md`, più ADR-028…031.
2. Licenza MIT, avvisi di terze parti, inventario e verifica automatica delle licenze di tutte le 306 dipendenze.
3. Repository: `.gitignore` e `.dockerignore` rafforzati, controllo automatico dei segreti (file e cronologia), file di progetto (CONTRIBUTING, SECURITY, CHANGELOG), repository privato creato e pubblicato.
4. Node 26: versione bloccata (`.node-version`, `engines`, `engine-strict`, immagine Docker per digest), test anche sulla minima 26.0.0.
5. Sistema definitivo di cifratura: master key, recovery key, rotazione, sblocco, scarto controllato, backup cifrati, ripristino, interfaccia nella dashboard, 27 test nuovi.
6. CI completa con build e prova reale dell'immagine su runner nativi amd64 e arm64, senza pubblicazione.
7. Pacchetto Umbrel confrontato con l'app già in produzione sullo stesso store (correzione dei permessi del volume) e procedura di verifica.
8. Checklist manuale per OBS.
9. Misure ripetute: riposo, latenza p50/p95/p99, raffiche da 100 a 5.000 eventi, riavvio, riconnessione, recupero, controllo di nessuna perdita. Su tre ambienti.
10. Due bug reali trovati e corretti (recupero limitato a 100 eventi; permessi del volume su Umbrel), più tre difetti negli strumenti di prova.

## 2. File creati e modificati

**Creati**
- Radice: `LICENSE`, `THIRD_PARTY_NOTICES.md` (generato), `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `.node-version`, `.npmrc`
- Server: `apps/server/src/core/security/keys.ts`, `apps/server/src/core/security/recovery-key.ts`, `apps/server/src/core/backup.ts`, `apps/server/src/modules/security/module.ts`
- Test: `apps/server/test/keys.test.ts` (16 test), `apps/server/test/backup.test.ts` (11 test)
- Dashboard: `apps/dashboard/src/pages/SecurityPage.tsx`
- Script: `scripts/licenses.mjs`, `scripts/check-secrets.mjs`, `scripts/persistence-check.mjs`, `scripts/container-test.sh`
- Umbrel: `deploy/umbrel/streamforge/data/.gitkeep`
- Documentazione: `docs/DEPENDENCIES.md` (generato), `docs/UMBREL_TEST.md`, `docs/OBS_TEST.md`, `docs/measurements/sprint1b.md`, `docs/measurements/sprint1b-{darwin-arm64,linux-amd64,linux-arm64}.json`, questo report

**Modificati**
- Server: `app.ts` (gestione chiavi, ripristino all'avvio, riavvio), `app-context.ts`, `main.ts` (riavvio nello stesso processo, svuotamento di stdout prima dell'uscita), `api/http.ts` (errore 423), `core/logger.ts` (oscuramento di `recoveryKey`, `masterKey`, `key`), `modules/auth/service.ts` (conferma della password, revoca di tutte le sessioni), `modules/overlays/{service,module,gateway}.ts` (campo cifrato registrato, revoca che svuota la copia cifrata, **recupero completo degli eventi persi**)
- Test: `core.test.ts` (test di SecretBox sostituiti da `keys.test.ts`), `overlay.test.ts` (+1 test di regressione)
- Dashboard: `App.tsx` (pagina e avviso globale), `lib/api.ts` (download e upload binari), `components/ui.tsx` (Modal, Notice)
- Condivisi: `packages/shared/src/index.ts` (`SecurityStatusDto`, `BackupInfoDto`)
- Build e deploy: `package.json` (licenza, script, `packageManager`), i `package.json` dei 4 workspace (licenza), `package-lock.json`, `.gitignore`, `.dockerignore`, `deploy/docker/Dockerfile`, `deploy/umbrel/streamforge/{umbrel-app.yml,docker-compose.yml}`, `.github/workflows/ci.yml`, `scripts/measure.mjs`
- Documentazione: `README.md`, `docs/DECISIONS.md`, `docs/SECURITY_PLAN.md` §4, `docs/DATABASE_SCHEMA.md`, `docs/DEVELOPMENT.md`

**Eliminati**: `apps/server/src/core/security/secretbox.ts` (sostituito da `keys.ts`, con migrazione automatica dei dati).

## 3. Repository GitHub — VERIFIED

- Creato con l'account GitHub già autenticato su questa macchina: **https://github.com/MichaelPiu/StreamForge**, visibilità **PRIVATE** (verificata con `gh repo view`), ramo `main`, 6 commit.
- Prima della pubblicazione: `scripts/check-secrets.mjs --history` superato su 114 file e cronologia. Esclusi e verificati assenti: `node_modules`, `.data/` (database di sviluppo, chiavi), `.env*`, `*.key`, `*.db`, `*.sfbak`, `keys/`, file di recovery key, file temporanei.
- In CI il controllo dei segreti gira sulla cronologia completa a ogni push.
- **Identità git**: sulla macchina non era configurata. Ho impostato, **solo per questo repository** (config locale), autore `MichaelPiu` con l'indirizzo noreply di GitHub, per non mettere l'email personale nei commit. Da confermare (§15).

## 4. Licenze — VERIFIED

- `LICENSE`: MIT, "Copyright (c) 2026 MichaelPiu and the StreamForge contributors". Tutti i `package.json` dichiarano `MIT`.
- `scripts/licenses.mjs` legge `package-lock.json` e genera `docs/DEPENDENCIES.md` (inventario) e `THIRD_PARTY_NOTICES.md` (testo completo delle licenze delle dipendenze distribuite, perché i bundle web non contengono i file LICENSE). Con `--check`, eseguito in CI, fallisce se i file non sono aggiornati o se compare una licenza non ammessa.
- Esito: **97 dipendenze distribuite** (immagine e bundle): MIT 78, ISC 8, BlueOak-1.0.0 6, BSD-3-Clause 4, OFL-1.1 1 (font Inter), nessuna copyleft. **209 di sviluppo**: incluse 12 MPL-2.0 (`lightningcss` e i suoi binari, usati da Tailwind solo in compilazione, non distribuiti).
- Un solo pacchetto distribuito senza file di licenza (`abstract-logging@2.0.1`, MIT dichiarato): il testo MIT è ricostruito con l'autore del `package.json` e marcato come ricostruito.
- L'immagine Docker include `LICENSE` e `THIRD_PARTY_NOTICES.md`. Node.js e Alpine provengono dall'immagine ufficiale non modificata, con le proprie licenze.
- `twitch-first-chat`: nessun file copiato finora; licenza MIT conservata in `third_party/`.

## 5. Build Docker — VERIFIED

- Multi-stage: build sull'architettura della macchina, runtime `node:26.13.1-alpine3.24` **bloccata per digest** (`sha256:6bd9ab43…10bffb5`, indice multi-arch).
- Dimensione dell'immagine: **193 MiB** (amd64), **194 MiB** (arm64). Gran parte è l'immagine base di Node.
- Verificato dentro il container reale, in CI, su entrambe le architetture:
  - utente `uid=1000(node)`, non root;
  - nessun file `*.key`, `*.db`, `*.sfbak`, `.env`, `*.pem` (esclusi i certificati pubblici delle CA di Alpine) e nessun modulo nativo `*.node`; nessuna variabile d'ambiente sensibile;
  - volume `/data` persistente; `keys/` 700 e `master.key` 600, di proprietà di `node`;
  - health check `healthy`; restart policy `unless-stopped`;
  - arresto pulito con SIGTERM in **111–149 ms**, exit code 0, ultima riga di log "Arresto completato".
- Nessuna credenziale nell'immagine: la password arriva da variabile d'ambiente all'avvio, la master key nasce nel volume al primo avvio.

## 6. Risultati CI — VERIFIED

Workflow `.github/workflows/ci.yml`. Pipeline: checkout → Node 26 (`.node-version`) → `npm ci` → segreti (con cronologia) → licenze → lint → typecheck → test → build dashboard → build overlay → build server → avvio del server compilato con smoke test e arresto pulito. In parallelo: test su **Node 26.0.0**, immagine Docker **amd64** e **arm64** su runner nativi con `scripts/container-test.sh`, misure di prestazioni su entrambe. Cache delle dipendenze npm e dei layer Docker (`type=gha`). **Nessuna pubblicazione di immagini** (il job `publish` dello Sprint 1 è stato rimosso, ADR-029). Ogni controllo che fallisce fa fallire la pipeline.

| Run | Commit | Esito | Causa |
|---|---|---|---|
| 46179253196 | 6427666 | ❌ Docker | Falso positivo: il bundle pubblico delle CA di Alpine (`/etc/ssl1.1/cert.pem`) segnalato come chiave |
| 46179542642 | f4bc989 | ✅ tutti | — |
| 46179871821 | 6ad6fb4 | ❌ Docker arm64 | Difetto dello script di prova (vedi §13, punto 4) |
| 46180231043 | 6194d50 | ✅, poi ❌ al 2° tentativo | Stesso difetto, intermittente |
| **46180846079** | **5bf5663** | **✅ tentativo 1 e ✅ tentativo 2** | Difetto corretto |

Il runner arm64 (`ubuntu-24.04-arm`) è disponibile anche per questo repository privato: verificato.

## 7. Test ARM64 — VERIFIED (runner GitHub, non Raspberry Pi)

Runner `ubuntu-24.04-arm`, 2 vCPU, 8 GB. In CI, su ogni push:
- l'immagine `linux/arm64` viene costruita ed eseguita nativamente, `process.arch` = `arm64`, Node v26.13.1;
- smoke test: login, overlay, WebSocket, evento in 8–9 ms, deduplicazione;
- persistenza e recupero dopo `docker restart` e dopo **SIGKILL**: eventi presenti, l'overlay recupera solo l'evento perso, deduplicazione persistente;
- RAM del container a riposo **53–54 MiB**, CPU 0,06–0,08 %.

Non verificato: hardware Raspberry Pi 4/5 e dischi lenti (scheda SD, USB).

## 8. Test AMD64 — VERIFIED

Runner `ubuntu-24.04`, 2 vCPU, 8 GB: stessi controlli del §7, tutti superati. `process.arch` = `x64`, evento in 11 ms, RAM del container a riposo **54,7 MiB**, CPU 0,22 %, arresto in 138 ms.

## 9. Test Umbrel — NOT VERIFIED

Nessun accesso a un server Umbrel. La compatibilità **non** è data per scontata perché Docker funziona.

Fatto:
- **Confronto statico** del pacchetto con `michaelpiu-twitch-first-chat`, che funziona sullo stesso store. Ha trovato un difetto: mancavano `storage.dataRoot: data` e la cartella `data/` nel pacchetto. Senza, Docker probabilmente creerebbe `${APP_DATA_DIR}/data` con proprietario root e il container (uid 1000) non potrebbe scriverci. Corretto, **non verificato** su Umbrel.
- Procedura completa in [UMBREL_TEST.md](../UMBREL_TEST.md): manifest, installazione, app_proxy e whitelist, porta interna 3990, variabili d'ambiente, volume e permessi, persistenza, host forwarding (`X-Forwarded-Host`), WebSocket della dashboard e dell'overlay, health check, accesso alla dashboard, backup e ripristino dietro il proxy, riavvio del container, arresto, `docker stats`.

Bloccanti per eseguirla: serve un'immagine scaricabile da Umbrel, e la pubblicazione non è approvata (§15). Manca anche l'icona dell'app, richiesta per lo store.

## 10. Test OBS — NOT VERIFIED

OBS Studio non è installato su questa macchina. Chromium da solo non vale come verifica. Checklist di 13 punti in [OBS_TEST.md](../OBS_TEST.md): trasparenza, visualizzazione, testo non interpretato come HTML, ordine, riavvio del server con riconnessione automatica, recupero degli eventi persi, nessun duplicato dopo il ricaricamento della sorgente (localStorage di CEF), URL revocato, chiusura e riapertura di OBS, stabilità per 30 minuti, CPU.

## 11. Sistema recovery key — VERIFIED

Progetto in ADR-028 e `SECURITY_PLAN.md` §4. Solo primitive standard di `node:crypto`: AES-256-GCM, HKDF-SHA256, HMAC-SHA256, CSPRNG.

| Requisito | Come | Verifica |
|---|---|---|
| Chiave casuale sicura | Master key da 32 byte (`randomBytes`) in `keys/master.key`, 0600 | Test; container (permessi 600) |
| Recovery key robusta | 256 bit casuali; base32 Crockford con 16 bit di controllo, 11 gruppi da 5 caratteri | Test: formato, unicità, rilevamento di ogni singolo carattere sbagliato (55/55) |
| Cifratura autenticata dei segreti | AES-256-GCM, sottochiave HKDF, associated data = id della chiave + riga | Test: contesto diverso o testo alterato → errore |
| Separazione dati / recovery key | La RK non è salvata da nessuna parte; cifra solo la busta di recupero | Test: la RK non compare in nessun file della cartella dati, né in chiaro, né in base64 o hex |
| Nessuna chiave nei log | Oscuramento pino + nessun log di valori | Test su log di server e moduli |
| Nessuna chiave nel database | Solo l'identificativo (HMAC) in `key_state` | Test: byte della MK assenti dal file del DB |
| Nessuna chiave nel repository | `.gitignore`, `check-secrets`, ispezione dell'immagine | CI |
| Nessuna chiave esposta alla dashboard | La MK non esce mai; la RK solo nella risposta che la genera (`no-store`) | Test su tutte le API GET, sull'audit, sui log |
| Prima configurazione | Pagina "Sicurezza dati" + avviso globale finché non è confermata | **Browser**: generazione e conferma eseguite sul server di sviluppo |
| Visualizzazione una tantum | Finestra con copia e download `.txt` e casella "l'ho salvata" | Browser + test (lo stato non la contiene) |
| Conferma del salvataggio | Reinserimento; minuscole, spazi e trattini accettati | Browser (inserita in minuscolo con spazi) + test |
| Backup | `.sfbak` cifrato e autenticato, con busta di recupero | Test: niente dati, hash o chiavi leggibili nel file |
| Ripristino | Verifica completa prima di toccare qualsiasi cosa, applicazione al riavvio, sessioni invalidate, copia dei dati sostituiti | Test (altra installazione con RK; stessa installazione senza RK) + **server compilato reale**: riavvio nello stesso processo in 334 ms |
| Rotazione delle chiavi | MK: ricifratura in una transazione, recupero da crash a metà. RK: sostituzione | Test: 20 segreti ricifrati, crash prima e dopo il commit, vecchia RK invalidata |
| Recovery key errata | Errori distinti: battitura (`malformed`), chiave sbagliata (`wrong`), mancante (`required`) | Test API |
| Backup senza chiave disponibile | Spiegazione chiara, nulla viene modificato; con la sola MK funziona sulla stessa installazione | Test |
| Master key persa | Nessuna nuova chiave generata in silenzio: stato "bloccato", overlay funzionanti, sblocco con RK o scarto esplicito | Test |

> ⚠️ **Avvertenza (richiesta dal §4)**: se l'utente perde la recovery key **e** la cartella dati originale, i backup `.sfbak` non sono decifrabili da nessuno, sviluppatori compresi: il loro contenuto è perso. È scritto nella finestra che mostra la recovery key, nell'avviso della dashboard, in `SECURITY.md` e in `SECURITY_PLAN.md`. Il backup di sistema di Umbrel include la cartella dati e resta utilizzabile.

Dati di sviluppo dello Sprint 1: la vecchia `secret.key` è stata migrata automaticamente in `keys/master.key` al primo avvio (verificato sulla cartella `.data/dev` reale).

## 12. Performance — PARTIALLY VERIFIED

Dettagli e tabelle complete in [measurements/sprint1b.md](../measurements/sprint1b.md). Sintesi (macOS M2 Pro / Linux amd64 / Linux arm64; runner da 2 vCPU):

| Metrica | macOS | Linux amd64 | Linux arm64 |
|---|---|---|---|
| RAM a riposo: processo / **container** | 131 MB / — | 125 MB / **54,7 MiB** | 121 MB / **53,7 MiB** |
| CPU a riposo | 0,2 % | 0,1 % | 0,2 % |
| RAM sotto carico (picco, 5.000 eventi) | 183 MB | 192 MB | 185 MB |
| Latenza a 20 ev/s p50 / p95 / p99 | 4,2 / 7,0 / 7,7 ms | 1,8 / 3,1 / 50 ms | 1,7 / 3,3 / 27 ms |
| Raffica 100 eventi: p95 / ev/s | 52 ms / 1.773 | 196 ms / 396 | 154 ms / 539 |
| Raffica 300 eventi: p95 / ev/s | 74 ms / 2.574 | 341 ms / 570 | 319 ms / 608 |
| Raffica 1.000 eventi: p95 / ev/s | 153 ms / 3.486 | 861 ms / 700 | 763 ms / 730 |
| Raffica 5.000 eventi: p95 / ev/s | 652 ms / 3.881 | 3,66 s / 746 | 3,44 s / 765 |
| Riavvio: arresto / avvio | 26 / 347 ms | 51 / 385 ms | 37 / 451 ms |
| Riconnessione dell'overlay (dal server pronto) | 173 ms | 1.156 ms | 91 ms |
| Recupero di 1.000 eventi persi | 17 ms | 40 ms | 48 ms |
| Eventi persi / duplicati (7.600 per esecuzione) | 0 / 0 | 0 / 0 | 0 / 0 |

- **Database e coda**: dopo ogni raffica il conteggio letto dal database corrisponde agli eventi inviati, zero duplicati, la coda di consegna torna a zero.
- **Obiettivo 180 MB a riposo**: rispettato nel container. **Obiettivo p95 500 ms**: rispettato a ritmo costante e fino a 300 eventi; **non rispettato** con 1.000 e 5.000 eventi su Linux a 2 vCPU. Nessuna perdita, solo ritardo.
- **Aperto**: su Linux il throughput è circa 5 volte inferiore a macOS con la CPU del server sotto il 70 %, quindi il collo di bottiglia non è il calcolo. Causa non ancora identificata.
- **Non misurato**: hardware Umbrel (Raspberry Pi, N100…), rete LAN reale, rendering in OBS.

## 13. Problemi riscontrati

1. **Bug: recupero limitato a 100 eventi** (corretto). Dopo una riconnessione il gateway rimandava solo i primi 100 eventi persi, e il resto andava perso per quell'overlay. Ora li rimanda tutti, a pagine da 500 (limite di sicurezza 20.000). C'è un test di regressione, verificato: fallisce sul codice vecchio e passa con la correzione.
2. **Bug: permessi del volume su Umbrel** (corretto, non verificato). Mancavano `storage.dataRoot` e `data/` nel pacchetto (§9).
3. **Falso positivo nel controllo dell'immagine**: il bundle pubblico delle CA di Alpine veniva segnalato come chiave (corretto).
4. **Fallimento intermittente della CI** (corretto). Con `set -o pipefail`, `docker logs | grep -q` falliva per SIGPIPE: `grep -q` esce alla prima corrispondenza e `docker logs` non riesce a finire di scrivere. Nel commit 6194d50 avevo attribuito la causa a un ritardo del log driver di Docker: **diagnosi sbagliata**, smentita dai log del run successivo, che contenevano la riga. Lo svuotamento di stdout aggiunto in `main.ts` in quel commit resta: è corretto su macOS, dove le scritture su pipe sono asincrone, ma non era la causa.
5. **Misura della CPU su Linux** (corretta): `ps -o time` arrotonda al secondo, quindi le raffiche brevi risultavano allo 0 %. Ora la CPU si legge da `/proc/<pid>/stat`, con risoluzione di 10 ms.
6. **Throughput su Linux** più basso del previsto (aperto, §12).
7. **Coda lunga nell'overlay dopo un recupero grande** (aperto, ADR-031): tutti gli eventi persi vengono mostrati in fila, 5 s ciascuno. È una decisione di politica di visualizzazione, che spetta all'Alert Engine.
8. **Memoria dopo una raffica**: l'RSS resta vicino al picco (≈ 190 MB) finché il server non si riavvia (comportamento dell'heap di V8). Da osservare su Umbrel.
9. Pacchetto `abstract-logging` senza file di licenza (gestito, §4).
10. Identità git non configurata sulla macchina (§3).

## 14. Test non eseguiti

- Installazione, app_proxy, whitelist, host forwarding, WebSocket e backup/ripristino **su Umbrel reale**: tutto [UMBREL_TEST.md](../UMBREL_TEST.md).
- Tutta la checklist **OBS Studio**.
- Hardware **Raspberry Pi** e dischi lenti; misure su hardware Umbrel.
- **Pubblicazione** dell'immagine multi-arch e installazione dal registro (non approvata).
- Nella dashboard, provati con il browser solo generazione e conferma della recovery key. Download del backup, caricamento e ripristino, rotazione, sblocco e scarto dei segreti sono stati provati **via API**: test automatici e server compilato reale. Non sono stati eseguiti con clic nell'interfaccia. Le schermate compilano e si caricano.
- `deploy/docker-compose.yml` (installazione standalone) non eseguito: manca Docker su questa macchina.
- Ripristino di backup grandi (> 10 MB) e limiti di dimensione del proxy di Umbrel.
- Versioni di Node 26 intermedie tra 26.0.0 e 26.13.1.

## 15. Decisioni ancora necessarie

1. **Pubblicazione dell'immagine** (bloccante per Umbrel): GHCR pubblico, GHCR privato con login sul server Umbrel, oppure build locale sul server solo per il test ([UMBREL_TEST.md](../UMBREL_TEST.md) §0). Proposta: GHCR, attivando la pubblicazione **solo su tag** e con approvazione manuale (ADR-029).
2. **Chi esegue le prove su Umbrel e OBS**, e quando. Servono il tuo server Umbrel e un PC con OBS. Le procedure sono pronte e posso guidarle passo passo.
3. **Ambito dell'approvazione** "le decisioni architetturali sono state approvate": ho considerato approvate in blocco anche ADR-021, 022, 024 e 026. Se l'approvazione valeva solo per D-01…D-06, vanno riconfermate.
4. **ADR-028** (gerarchia delle chiavi), **ADR-029** (CI senza pubblicazione), **ADR-030** (riavvio nello stesso processo): da approvare.
5. **Icona dell'app** per lo store di Umbrel (manca).
6. **Politica di visualizzazione** per i recuperi grandi (ADR-031): da decidere con l'Alert Engine.
7. **Priorità dell'indagine sul throughput su Linux** (§12): adesso o nello sprint delle prestazioni.
8. **Identità git** locale `MichaelPiu` con email noreply: confermare o indicare quella da usare.
9. **Posizione del repository locale**: è dentro iCloud Drive, compresi `node_modules` e il database di sviluppo. Ora che il codice è su GitHub conviene un clone fuori da iCloud.
10. Ancora aperta dalla Fase 0: **ADR-011** (Meld Studio).
