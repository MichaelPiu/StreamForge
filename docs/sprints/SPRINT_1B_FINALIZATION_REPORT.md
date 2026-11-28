# Report Sprint 1b: finalizzazione

- **Data:** 2026-11-28
- **Repository:** https://github.com/MichaelPiu/StreamForge (**privato**)
- **Report precedente:** [SPRINT_1B_REPORT.md](SPRINT_1B_REPORT.md)

Risponde alla revisione "SPRINT 1B FINALIZATION". Lo Sprint 2 **non** è iniziato: niente integrazioni, niente Alert Studio, niente Alert Engine. Nessuna immagine pubblicata, nessuna operazione distruttiva.

## Sintesi

| # | Attività richiesta | Stato |
|---|---|---|
| — | ADR-028 approvato, con verifica finale della sicurezza | **VERIFIED**: 3 difetti di robustezza trovati e corretti, nessuno crittografico ([dettagli](../SECURITY_REVIEW_ADR028.md)) |
| — | ADR-029 approvato | registrato in DECISIONS |
| — | ADR-030 approvato, con test aggiuntivi | **VERIFIED**: 7 test nuovi sul processo reale e sui crash, più la correzione di un file residuo |
| — | Autore dei commit MichaelPiu | registrato (D-07) |
| 1 | Pubblicazione di un'immagine privata su GHCR, preparata | **PARTIALLY VERIFIED**: workflow pronto e provato senza pubblicare (run 46183162711, verde). La pubblicazione reale **non è stata eseguita**: serve l'autorizzazione |
| 2 | Credenziali GHCR e permessi minimi | **VERIFIED** per la CI: solo `GITHUB_TOKEN` per job, permessi minimi, nessun segreto. **NOT VERIFIED** su Umbrel: il pull privato non è provato |
| 3 | Istruzioni semplici per Umbrel | **NOT VERIFIED**: preparate ([UMBREL_INSTALL.md](../UMBREL_INSTALL.md)), da eseguire sull'hardware |
| 4 | Nessuna credenziale personale nei file | **VERIFIED**: controllo segreti su file e cronologia superato; le istruzioni non salvano mai il token in un file |
| 5 | Procedura di rollback | **PARTIALLY VERIFIED**: il comportamento dell'app è coperto da test (nuovo blocco sui database più recenti); i passi nell'interfaccia di Umbrel non sono provati ([ROLLBACK.md](../ROLLBACK.md)) |
| 6 | Analisi dei picchi di p95 su Linux | **VERIFIED** su runner amd64/arm64: causa individuata ([analisi](../measurements/load-analysis-sprint1b.md)). L'obiettivo p95 con raffiche ≥ 1.000 resta **FAILED**; correzioni proposte, non implementate |
| 7 | SQLite, Event Bus e WebSocket sotto carico | **VERIFIED**: misurati separatamente, nessuna perdita, nessuna coda in memoria |
| 8 | Ripristino con richieste e connessioni concorrenti | **VERIFIED**: test sul processo reale |
| 9 | Proposta per gli eventi arretrati nell'Alert Engine | proposta pronta ([ALERT_BACKLOG.md](../proposals/ALERT_BACKLOG.md)), non implementata |
| 10 | Proposta per l'icona Umbrel | tre proposte originali ([ICON.md](../proposals/ICON.md)), nessuna pubblicata |
| — | Umbrel e OBS fisici | **NOT VERIFIED**: da eseguire da parte del proprietario dell'hardware |

**Test automatici:** 91/91 (erano 81). CI completa verde (vedi §11).

---

## 1. Verifica di sicurezza di ADR-028

Ho riletto chiavi, recovery key, backup, ripristino, API e log ([SECURITY_REVIEW_ADR028.md](../SECURITY_REVIEW_ADR028.md), 16 controlli).

**Difetti trovati e corretti.** Per ciascuno c'è un test che fallisce sul codice precedente.

| Difetto | Prima | Ora |
|---|---|---|
| Intestazione di un backup costruita ad arte (tipi sbagliati, nonce corto, `cipher: null`) | **errore 500** (verificato riportando il vecchio codice) | `400 backup_format`; ogni campo dell'intestazione è validato prima dell'uso |
| Busta di recupero con tag di autenticazione di lunghezza sbagliata | `TypeError` interno | "busta danneggiata" |
| Permessi troppo larghi su `keys/`, `master.key`, `recovery.json` già esistenti (copia a mano, volume creato da un altro utente) | lasciati così | riportati a 0700/0600 all'avvio, con avviso nel log |

**Rafforzamenti:**
- tag GCM da 16 byte esplicito in ogni cifratura e decifratura;
- file temporaneo rimasto da un crash ricreato da zero;
- avviso nella schermata di ripristino: dopo un ripristino valgono gli account e le password **del backup**, e prima non era detto.

**Rischi residui accettati, da conoscere:**
- `master.key` è in chiaro sul server: protegge i backup, non un server compromesso;
- la memoria non viene azzerata del tutto (limite di JavaScript);
- i metadati nell'intestazione dei backup sono in chiaro;
- `backups/pre-restore-*` conserva la vecchia chiave finché non la si cancella.

## 2. Test aggiuntivi per ADR-030 (riavvio dopo un ripristino)

Nuovo file `apps/server/test/restore-concurrency.test.ts`, 7 test.

**Crash dopo ognuno dei 5 passi del ripristino** (`old_moved`, `db_installed`, `master_key`, `recovery`, `done`). Al riavvio il ripristino viene completato e risultano corretti:
- i dati del backup;
- la chiave giusta (gli URL degli overlay si decifrano);
- l'integrità del database;
- la copia dei dati sostituiti.

Per simularlo, `applyPendingRestore` ha un parametro `onStep`, usato solo dai test.

**Processo reale (`src/main.ts`) con:**
- 4 scrittori che inviano eventi senza sosta;
- un overlay e la dashboard collegati via WebSocket;
- **due conferme di ripristino simultanee**.

| Verifica | Risultato |
|---|---|
| Conferme | una sola accettata (l'altra: 404) |
| Riavvii | uno solo, stesso PID |
| Errori 500 e righe di log di errore | nessuno |
| Database | integro; contiene esattamente i dati del backup più gli eventi confermati dal server ripristinato |
| Ogni evento confermato dopo il riavvio | presente |
| Eventi persi | solo quelli confermati prima del ripristino (comportamento atteso: il ripristino riporta allo stato del backup) |
| WebSocket | chiusi con codice 1001 (arresto) |
| Vecchia sessione | 401 |
| Overlay | si ricollega |
| SIGTERM finale | arresto pulito |

Numeri di un'esecuzione: 5.367 richieste, finestra di riavvio 40 ms, 16 errori di connessione e un 503 durante la finestra, 3.912 eventi confermati dopo il riavvio e tutti presenti.

**SIGTERM subito dopo la conferma, e SIGKILL a 0, 15, 60 e 200 ms durante il riavvio**, con scrittori attivi. All'avvio successivo:
- ripristino completo;
- nessun ripristino rimasto in sospeso;
- database integro;
- chiavi pronte;
- nessun evento non confermato.

**Trovato durante la verifica nel browser e corretto:** preparare un ripristino lasciava in `restore/` due file SQLite vuoti (`pending.db.tmp-wal`, `pending.db.tmp-shm`), creati dalla verifica di integrità. Non contenevano dati, ma restavano anche dopo l'annullamento. Ora vengono rimossi; il test dei crash controlla che `restore/` resti vuota, e sul codice precedente falliva.

**Da sapere per lo Sprint 2:** gli eventi accettati fra il backup e il momento del ripristino vengono scartati, come previsto. Con integrazioni reali, gli eventi delle piattaforme che arrivano nei circa 40 ms del riavvio vengono rifiutati: le integrazioni dovranno riprovarli o riprenderli dalla piattaforma.

## 3. Immagine privata su GHCR (preparata; pubblicata poi, vedi §12)

**Workflow `release-image.yml`:**
- si avvia solo a mano, solo da `main`;
- di default **fa solo la prova**: build nativa amd64 e arm64 e `container-test.sh`, senza alcun accesso a GHCR;
- per pubblicare servono `publish = true` **e** il testo `PUBBLICA PRIVATA`.

**Quando pubblica:**
- push per digest e indice multi-arch, con controllo delle piattaforme;
- **rifiuta di sovrascrivere** un tag esistente;
- **verifica che la lettura anonima sia rifiutata**, altrimenti fallisce;
- riprova l'immagine pubblicata su entrambe le architetture.

**Credenziali:**
- solo il `GITHUB_TOKEN` del job, che scade a fine job;
- permessi vuoti a livello di workflow, `packages: write` solo nei job che pubblicano;
- `persist-credentials: false`;
- nessun PAT e nessun segreto del repository.

**Su Umbrel:** serve un token classico con **solo** `read:packages`, scadenza 7 giorni, digitato una volta via `--password-stdin` e rimosso con `docker logout` dopo il pull ([GHCR.md](../GHCR.md)).

**Etichetta OCI:** `org.opencontainers.image.source` collega il pacchetto al repository privato.

**Verificato:** la prova senza pubblicazione è verde (run 46183162711: validate, build amd64 e arm64 con container-test; i job di pubblicazione sono stati correttamente saltati).

**Non verificato:**
- la pubblicazione reale;
- la visibilità privata effettiva, che il workflow verificherà alla prima esecuzione;
- il pull privato da Umbrel;
- come umbreld autentica i pull: non è documentato pubblicamente. Le istruzioni scaricano l'immagine **prima** dell'installazione proprio per non dipenderne.

## 4. Rollback

[ROLLBACK.md](../ROLLBACK.md) copre:
- (A) tornare all'immagine precedente: revert nello store; digest sempre disponibile perché le versioni non si sovrascrivono;
- (B) tornare ai dati di prima: backup `.sfbak` oppure copia automatica `pre-migration`;
- (C) annullare un ripristino sbagliato, da `backups/pre-restore-*`;
- (D) disinstallare senza perdere nulla.

**Nuovo nel codice (ADR-033, proposto):** una versione vecchia **si rifiuta di avviarsi** su un database aggiornato da una più recente, invece di scrivere su uno schema che non conosce. Prima lo faceva in silenzio. Test in `core.test.ts`.

**Non verificato:** se Umbrel propone un "aggiornamento" verso una versione più bassa. Nel documento c'è l'alternativa sicura.

## 5. Picchi di p95 su Linux: analisi

Strumenti nuovi in `scripts/diag/` e workflow manuale "Diagnosi sotto carico" (run 46183165998), su amd64 e arm64 con tre varianti: disco, tmpfs, CPU separate. Dettagli e tabelle: [load-analysis-sprint1b.md](../measurements/load-analysis-sprint1b.md).

1. **La latenza delle raffiche è coda di consegna dell'Event Bus**, non HTTP né WebSocket.
   - La risposta HTTP resta a p95 23–55 ms anche con 5.000 eventi.
   - Il ritardo misurato nel database coincide con quello misurato dall'overlay.
   - Il dispatcher consegna un evento alla volta: 3 transazioni per consegna più la conferma dell'overlay.
2. **Il server è saturo** (event loop occupato al 97–100 %). La "CPU sotto il 70 %" del report precedente era tempo passato **fermo** dentro SQLite sincrono ad aspettare il disco.
3. **SQLite occupa il 54–62 % del tempo di lavoro** (profilo CPU), con 15–17 chiamate per evento.
4. **Sul disco dei runner molte scritture si bloccano per circa 20–25 ms**, fino a 668 ms. Su tmpfs, quasi mai.
   - Ogni blocco ferma tutto il processo.
   - Su arm64 porta il p95 a 80 ms anche a 50 eventi/s.
   - tmpfs dimezza circa la latenza delle raffiche.
5. **L'ipotesi "generatore di carico sulla stessa macchina" è respinta:** separare le CPU non migliora.
6. **WebSocket:** coda sempre a 0 byte. **Nessuna perdita e nessuna coda in memoria:** heap usato al massimo 57 MB.

**Capacità sostenuta:** circa 900–2.300 eventi/s su amd64 e 500–1.250 su arm64. Sotto i 400 eventi/s il p95 è ≤ 35 ms ovunque, tranne arm64 su disco (13–80 ms). L'uso reale (Twitch, YouTube, Kick) è di decine di eventi al secondo.

**Correzioni proposte, NON implementate (richiedono approvazione):**
- **P2:** conferme cumulative dell'overlay. Semplice, −1 transazione per evento.
- **P1:** consegna a lotti nel dispatcher. Stima 3–5×; richiede un ADR e un benchmark prima e dopo.
- **P4:** regolazione del checkpoint del WAL, da misurare su Umbrel.
- **P5:** SQLite in un worker, solo se Umbrel mostra blocchi di I/O frequenti.

## 6. Proposte (non implementate)

- **Eventi arretrati** ([ALERT_BACKLOG.md](../proposals/ALERT_BACKLOG.md)):
  - priorità per tipo, con le donazioni mai scartate in automatico;
  - età massima di visualizzazione;
  - limiti della coda con riepiloghi e durata ridotta;
  - raggruppamento delle gift bomb;
  - coda decisa sul server e condivisa fra le sorgenti OBS;
  - registro dei "non mostrati" con "Mostra ora";
  - preset "Bilanciato";
  - criteri di accettazione e quattro domande per il responsabile.
- **Icona** ([ICON.md](../proposals/ICON.md)):
  - tre SVG originali 256 × 256 (Scintilla, Flusso, Incudine), con anteprima a 32–256 px;
  - suggerita la Scintilla.

  L'icona va ospitata nello store **pubblico**, perché il repository StreamForge è privato: anche questa è una pubblicazione da approvare.

## 7. File

**Creati:**
- Workflow: `.github/workflows/release-image.yml`, `.github/workflows/load-diagnostics.yml`
- Test: `apps/server/test/restore-concurrency.test.ts`
- Script: `scripts/diag/{preload,load-diag,profile-summary}.mjs`
- Documenti: `docs/GHCR.md`, `docs/UMBREL_INSTALL.md`, `docs/ROLLBACK.md`, `docs/SECURITY_REVIEW_ADR028.md`, `docs/measurements/load-analysis-sprint1b.md`, `docs/measurements/diag-sprint1b/*.json`, `docs/proposals/{ALERT_BACKLOG,ICON}.md`, `docs/proposals/icon/{a-spark,b-flow,c-anvil}.svg`, `preview.html`, questo report

**Modificati:**
- Server:
  - `core/security/keys.ts`: permessi, tag GCM, validazione della busta
  - `core/backup.ts`: validazione dell'intestazione, passi del ripristino
  - `core/db/migrate.ts`: blocco sui database più recenti
- Test: `core.test.ts`, `keys.test.ts`, `backup.test.ts`
- Dashboard: `SecurityPage.tsx` (avviso sugli account del backup, verificato nel browser)
- Docker: `deploy/docker/Dockerfile` (etichette OCI `source` e `licenses`)
- Documenti: `docs/DECISIONS.md` (ADR-028/029/030 accettati, D-07, ADR-032/033 proposti), `docs/UMBREL_TEST.md`, `CHANGELOG.md`
- Fuori dal repository: `.claude/launch.json` della cartella superiore (anteprima delle icone)

## 8. Problemi e limiti noti

- **Raffiche ≥ 1.000 eventi:** obiettivo p95 ≤ 500 ms non rispettato. La causa è nota; le correzioni sono proposte.
- **Misure solo su runner GitHub:** sono rumorosi, e job diversi sono capitati su CPU diverse. Servono misure su un Umbrel reale ([UMBREL_TEST.md](../UMBREL_TEST.md), punto 8).
- **Uno strumento lento in `measure.mjs`:** campionava la RAM con `ps` sincrono ogni 100 ms, bloccando il generatore. Il nuovo `load-diag.mjs` non lo fa; `measure.mjs` è rimasto invariato per confrontabilità con il report precedente.
- **Link nel manifest Umbrel:** `website` e `repo` puntano al repository privato, quindi per chi non ha accesso danno 404. Sono accettabili per un test.

## 9. Decisioni richieste al responsabile

1. **Autorizzare la prima pubblicazione** su GHCR privato (`0.1.0`), oppure scegliere la build locale su Umbrel (strada B di UMBREL_TEST).
2. **Lo store `umbrel-store-michaelpiu` è pubblico:** aggiungervi StreamForge rende pubblici nome, descrizione e compose, ma non il codice né l'immagine. Va bene, oppure serve uno store di test separato?
3. **Approvare ADR-032** (workflow GHCR) e **ADR-033** (blocco sui database più recenti).
4. **Correzioni delle prestazioni:** approvare P2, e P1 con un ADR, prima o dopo le misure su Umbrel?
5. **Icona:** scegliere una proposta e autorizzarne la pubblicazione nello store.
6. **Alert Engine:** rispondere alle quattro domande di [ALERT_BACKLOG.md](../proposals/ALERT_BACKLOG.md) quando sarà il momento.

## 10. Prossimo passo

Mi fermo in attesa della revisione. Le verifiche fisiche su Umbrel e OBS restano a te, in quest'ordine:
1. dopo l'autorizzazione, avviare il workflow di pubblicazione;
2. seguire [UMBREL_INSTALL.md](../UMBREL_INSTALL.md);
3. eseguire [UMBREL_TEST.md](../UMBREL_TEST.md) e [OBS_TEST.md](../OBS_TEST.md).

I risultati andranno riportati nel report.

## 11. CI

| Run | Commit | Esito |
|---|---|---|
| CI [46184051441](https://github.com/MichaelPiu/StreamForge/actions/runs/46184051441) | `65541d0` | **verde in due tentativi consecutivi**: lint, typecheck, 91 test, build, test su Node 26.0.0, Docker amd64 e arm64 con container-test, prestazioni |
| Immagine GHCR, prova senza pubblicazione [46183162711](https://github.com/MichaelPiu/StreamForge/actions/runs/46183162711) | `460b9cc` | verde; job di pubblicazione saltati come previsto |
| Diagnosi sotto carico [46183165998](https://github.com/MichaelPiu/StreamForge/actions/runs/46183165998) | `460b9cc` | verde, 6 varianti; nessuna perdita |

**Un fallimento intermedio, riportato per trasparenza.** La CI sul commit `17d7762` è fallita nel test SIGKILL a 200 ms. Il server aveva salvato un evento ed era stato ucciso prima di rispondere, quindi il client aveva visto un errore di rete. È il comportamento corretto, perché il client riprova con la stessa chiave di idempotenza: l'errore era nell'invariante del test, che ora accetta "confermato o risposta persa" e continua a escludere gli eventi rifiutati con un errore HTTP. Il prodotto non è stato modificato.

---

## 12. Pubblicazione 0.1.0 su GHCR privato (autorizzazione del 2026-11-28)

| # | Condizione dell'autorizzazione | Stato | Prova |
|---|---|---|---|
| 1 | CI rieseguita per intero sull'ultimo commit `f5aaf4b` | **VERIFIED** | CI [46184604260](https://github.com/MichaelPiu/StreamForge/actions/runs/46184604260), tentativo 2: tutti e 6 i job verdi (lint, typecheck, 91 test, build; Node 26.0.0; Docker amd64/arm64; prestazioni amd64/arm64). Il tentativo 1 era già verde |
| 2 | Nessuna pubblicazione senza controlli verdi | **VERIFIED** | la pubblicazione è partita solo dopo l'esito del punto 1; il workflow costruisce e prova l'immagine **prima** del push |
| 3 | Solo GHCR, visibilità privata | **VERIFIED** | run [46185621844](https://github.com/MichaelPiu/StreamForge/actions/runs/46185621844), `publish = true`, conferma `PUBBLICA PRIVATA`, da `main` @ `f5aaf4b` |
| 4 | Workflow predisposto e conferma esplicita | **VERIFIED** | nessuna modifica al workflow prima della pubblicazione |
| 5 | Repository, immagini e sorgenti non pubblici | **VERIFIED** | senza login: repository → 404, pagina del pacchetto → 404, manifest → 401 |
| 6 | Pacchetto effettivamente privato | **VERIFIED** (per comportamento) | lettura anonima rifiutata dal workflow (HTTP 401) e dal Mac (token anonimo 401; manifest di tag, indice, amd64, arm64 tutti 401). L'impostazione "Private" nella pagina del pacchetto non l'ho letta via API, perché il token di `gh` non ha `read:packages`: puoi controllarla in GitHub → Packages → streamforge |
| 7 | Digest SHA256 registrati | **VERIFIED** | tabella sotto; anche in [GHCR.md](../GHCR.md), nel compose Umbrel e in ADR-032 |
| 8 | Nessun tag sovrascritto | **VERIFIED** | il passo "Il tag non deve esistere già" è passato: `0.1.0` non esisteva; è la prima versione |
| 9 | Nessuna credenziale nell'immagine | **VERIFIED** | `container-test.sh` sull'immagine **pubblicata**, scaricata per digest, amd64 e arm64: nessun file di chiavi/env/db/backup/pem, nessuna variabile sensibile, utente 1000; smoke test, persistenza dopo restart e SIGKILL, arresto pulito superati |
| 10 | Download con token temporaneo di sola lettura | **NOT VERIFIED** (preparato) | [UMBREL_INSTALL.md](../UMBREL_INSTALL.md): token classico solo `read:packages`, 7 giorni, `--password-stdin`, `docker logout` subito dopo il pull |
| 11 | Rollback | **PARTIALLY VERIFIED** | [ROLLBACK.md](../ROLLBACK.md), con una sezione nuova per l'installazione di prova; i comandi su Umbrel non sono provati |
| 12 | Report aggiornato | fatto | questa sezione |

**Immagine:**

| | Valore |
|---|---|
| Pacchetto | `ghcr.io/michaelpiu/streamforge`, pagina https://github.com/users/MichaelPiu/packages/container/package/streamforge (visibile solo al proprietario) |
| Tag | `0.1.0` (commit `f5aaf4b`) |
| **Indice multi-arch** (da usare) | `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` |
| linux/amd64 | `sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939`, 193 MiB |
| linux/arm64 | `sha256:e4ca6d1c905e528dc8f7c9aa4f1a0e819d015cd7e4360fdb84779370cf0778f8`, 194 MiB |

**Risultati della prova dell'immagine pubblicata** (job "verify", runner nativi):
- avvio `healthy`;
- smoke test end-to-end;
- persistenza e recupero dell'evento perso dopo `docker restart` e dopo SIGKILL;
- arresto pulito ("Arresto completato").

**Cambiamenti dopo la pubblicazione**, solo documentazione e configurazione, nessun codice:
- **Procedura di installazione** ([UMBREL_INSTALL.md](../UMBREL_INSTALL.md)): poiché lo store pubblico **non è autorizzato**, la strada principale è ora una **prova via SSH fuori dallo store**, con `docker run`, porta 3990 in LAN e dati in `~/streamforge-test/data`. Verifica dashboard, persistenza, WebSocket e OBS; **non** verifica app_proxy e login di Umbrel, che restano da fare con lo store.
- **Compose del pacchetto Umbrel:** l'immagine è fissata per digest. Il pacchetto **non** è stato copiato nello store.
- **DECISIONS:**
  - ADR-032 e ADR-033 accettati;
  - D-08: icona Scintilla preferita, non pubblicata;
  - D-09: nessun batching dell'Event Bus prima delle misure su Umbrel.

**Non fatto, come richiesto:**
- nessuna pubblicazione pubblica;
- nessun inserimento nello store Umbrel;
- nessuna modifica all'Event Bus;
- Sprint 2 non iniziato.

**Prossimo obiettivo** (lo esegue il proprietario dell'hardware): installare 0.1.0 su Umbrel seguendo [UMBREL_INSTALL.md](../UMBREL_INSTALL.md), poi [UMBREL_TEST.md](../UMBREL_TEST.md) e [OBS_TEST.md](../OBS_TEST.md), riportando i risultati.
