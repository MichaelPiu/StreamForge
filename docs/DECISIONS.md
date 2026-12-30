# StreamForge — Registro delle decisioni architetturali (ADR)

> Formato: contesto → decisione → alternative → conseguenze. Stato: **Proposta** (da approvare), **Accettata**, **Superata**.
> Le decisioni marcate ⚠️ richiedono una scelta esplicita del responsabile del progetto.

---

### ADR-001 — Progetto nuovo, riuso ragionato di `twitch-first-chat` — *Accettata (Fase 0)*
**Contesto**: la cartella di lavoro contiene progetti indipendenti; nessun repository StreamForge esiste. `twitch-first-chat` (MIT, tuo) è un'app Node 24 + SQLite + EventSub WS già pubblicata su Umbrel.
**Decisione**: creare `streamforge/` come nuovo repository; portare in TypeScript le parti già provate (Device Code Flow, client EventSub, hub overlay, packaging Umbrel) adattandole alle nuove interfacce. Non modificare `twitch-first-chat`.
**Alternative**: estendere `twitch-first-chat` (scartata: scopo e architettura troppo diversi).

### ADR-002 — Monolite modulare in un solo container — *Accettata (Fase 0)*
**Contesto**: Umbrel su hardware modesto; 14 componenti richiesti.
**Decisione**: un processo Node con moduli isolati per cartella, schema e interfaccia, comunicanti via event bus; worker thread per sandbox.
**Alternative**: microservizi con broker (NATS/Redis) — scartata per RAM (≥ 40 MB per servizio), complessità di deploy e nessun beneficio a scala mono-utente.
**Conseguenze**: scalabilità orizzontale non prevista (non necessaria). Confini modulari mantenuti con regole lint di import (`eslint-plugin-boundaries`) per poter estrarre un modulo in futuro.

### ADR-003 — Node.js LTS + TypeScript — *Accettata (Fase 0); versione: Node 26 (ADR-019, D-03)*
**Alternative valutate**:
| Opzione | Pro | Contro |
|---|---|---|
| **Node + TS** | Ecosistema migliore per WS/OBS/Twitch; stesso linguaggio di dashboard e overlay; esperienza già maturata nel progetto esistente | RAM superiore a Go/Rust |
| Go | RAM/CPU bassissime, binario unico | Tipi non condivisi con il frontend, sandbox JS per plugin più complessa |
| Rust | Prestazioni massime | Tempi di sviluppo molto più lunghi |
| .NET | Vicino a Streamer.bot | Immagine e RAM più pesanti, nessun vantaggio su Linux/ARM |
**Decisione**: Node 24 + TS; budget RAM verificato a ogni milestone. Se il budget fallisse, i colli di bottiglia si ottimizzano localmente.

### ADR-004 — SQLite con better-sqlite3 + Kysely — *Superata da ADR-020*
**Decisione**: SQLite WAL; driver `better-sqlite3` (maturo, sincrono, veloce) + Kysely (query tipizzate, migrazioni). 
**Alternative**: `node:sqlite` integrato (zero dipendenze native, già usato in `twitch-first-chat`; stabilità ancora inferiore e meno funzioni come backup online/funzioni custom) — tenuto come **fallback** se i prebuild ARM di better-sqlite3 dessero problemi; Postgres (scartato: servizio in più, RAM); ORM pesanti come Prisma (scartato: engine separato, RAM).

### ADR-005 — Coda persistente su SQLite, niente Redis — *Proposta*
**Contesto**: volumi attesi bassi (picchi di qualche centinaio di eventi/minuto durante un raid).
**Decisione**: tabella `jobs` con lock ottimistico + dispatcher in memoria. **Conseguenza**: un'unica istanza attiva per volume dati (vincolo già naturale su Umbrel).

### ADR-006 — Fastify + TypeBox + OpenAPI generato — *Proposta*
Una sola definizione di schema per validazione, tipi e documentazione API. Alternativa Express (scartata: validazione e OpenAPI andrebbero aggiunti a mano), tRPC (scartata: le API pubbliche devono essere REST/WS standard per client esterni).

### ADR-007 — React + Vite + Tailwind + Radix + React Flow per la dashboard — *Proposta*
React Flow (`@xyflow/react`, MIT) per l'editor a nodi evita mesi di lavoro su un canvas. Alternative: Svelte/SvelteKit (bundle più piccolo ma ecosistema minore per editor a nodi), Vue + Vue Flow (valida, nessun vantaggio decisivo). L'overlay ha un bundle separato e minimale.

### ADR-008 — Ogni utente usa le proprie app OAuth — *Proposta*
**Contesto**: StreamForge è self-hosted e open source; distribuire un client secret condiviso è insicuro e lo esporrebbe a limiti e revoche comuni.
**Decisione**: l'utente registra app proprie su Twitch, Google Cloud e Kick, con wizard guidati passo-passo in UI.
**Conseguenze**: setup iniziale più lungo (~10 minuti in totale). Per YouTube l'utente gestisce il proprio stato di verifica Google (vedi rischio refresh token 7 giorni).

### ADR-009 — Origine della chiave di cifratura — *Accettata: opzione A (D-05, Sprint 1b); implementazione in ADR-028*
| Opzione | Pro | Contro |
|---|---|---|
| **A. Chiave casuale in `/data/secret.key` + recovery key mostrata una volta** (raccomandata) | Indipendente dalla piattaforma; backup sicuri | L'utente deve conservare la recovery key per ripristinare su un altro server |
| B. Derivata da `APP_SEED` di Umbrel (HKDF) | Zero gestione per l'utente su Umbrel | Legata a Umbrel; chi ha il seed ha tutto; da verificare stabilità del seed tra reinstallazioni |
| C. Passphrase inserita a ogni avvio | Massima sicurezza | Inaccettabile: il servizio deve ripartire da solo dopo un riavvio |

### ADR-010 — Kick: solo API ufficiali, webhook via tunnel opzionale — *Proposta*
**Contesto**: gli eventi Kick arrivano solo via webhook HTTPS pubblico; il WebSocket del sito non è un'API pubblica.
**Decisione**: nessuna dipendenza da endpoint non documentati. Senza tunnel, Kick offre solo azioni in uscita; con tunnel (Cloudflare Tunnel consigliato) tutti gli eventi. Limite documentato in UI.
**Alternativa scartata**: client Pusher non ufficiale (violerebbe il requisito "niente scraping/metodi non autorizzati"). Potrebbe esistere come plugin di terze parti, a rischio dell'utente, mai incluso di default.

### ADR-011 — ⚠️ Meld Studio tramite Desktop Bridge — *Da decidere*
**Contesto**: Meld ascolta solo su `127.0.0.1` senza autenticazione.
**Opzioni**: (A) sviluppare un piccolo **Desktop Bridge** per Windows/macOS in Fase 2b (raccomandata: abilita anche hotkey, avvio programmi, VTube Studio, Voicemod in futuro); (B) rinviare Meld a dopo la 1.0; (C) supportare Meld solo quando StreamForge gira sullo stesso PC (installazione Docker Desktop, non Umbrel).
**Impatto**: (A) aggiunge un secondo artefatto da firmare e distribuire (esperienza già fatta con `twitch-first-chat-windows`).

### ADR-012 — Esecuzione di codice non fidato in QuickJS/WASM — *Superata da ADR-024 (indicazione 2 del supervisore)*
**Decisione**: script utente e plugin in `quickjs-emscripten` dentro worker thread con limiti di memoria/tempo.
**Alternative**: `isolated-vm` (V8 isolato, più veloce ma modulo nativo da compilare per ARM e manutenzione incerta), `node:vm` (scartato: **non** è un confine di sicurezza), container separato per plugin (troppa RAM).
**Conseguenza**: prestazioni script inferiori a V8 nativo, adeguate per logica di automazione.

### ADR-013 — "Riproduci audio/video" eseguiti nell'overlay — *Proposta*
Il server non ha uscita audio. Le azioni media vengono inviate a un overlay "media" in OBS. Documentato in UI: per sentire i suoni serve la Browser Source attiva con "Control audio via OBS".

### ADR-014 — "User join" sostituito da "primo messaggio nella live" — *Proposta*
Twitch non espone un evento affidabile di ingresso singolo spettatore. Trigger offerti: `first_message_in_stream` (affidabile) e `chatters_poll` (opzionale, ritardato, solo per moderatori). Nessuna promessa di "join in tempo reale".

### ADR-015 — Licenza di StreamForge — *Accettata: MIT (D-02, Sprint 1b)*
| Opzione | Effetto |
|---|---|
| **MIT** | Massima adozione e contributi; chiunque può farne un prodotto chiuso |
| **AGPL-3.0** | Le versioni modificate offerte come servizio devono restare aperte; scoraggia cloni commerciali |
| Proprietaria / source-available | Controllo totale; meno contributi |
Vincolo: se si sceglie MIT, **non** si potrà incorporare codice GPL (es. Firebot, GPL-3.0) — in ogni caso non copieremo codice di altri progetti, solo idee e documentazione pubblica.

### ADR-016 — Identità visiva originale — *Proposta*
Palette scura con accenti viola (#7C5CFF), blu elettrico (#3B82F6), ciano (#22D3EE); tipografia Inter (OFL, self-hosted) + JetBrains Mono (OFL). Nessun asset, nome o stile riconoscibile di StreamElements/Streamer.bot/Twitch nei template. Loghi delle piattaforme usati solo per identificare le integrazioni, secondo le rispettive brand guidelines.

### ADR-017 — Distribuzione — *Accettata (D-06, Sprint 1b): repository privato, poi Umbrel Community App Store*
(A) **community store esistente `umbrel-store-michaelpiu`** (raccomandata per le versioni 0.x: già funzionante, nessuna revisione esterna); (B) proposta allo store ufficiale `getumbrel/umbrel-apps` alla 1.0 (richiede revisione Umbrel e requisiti propri, da verificare al momento). Le due cose non si escludono.


---

## Decisioni dello Sprint 1 (2026-11-28)

### ADR-018 — Registro delle integrazioni e punto di composizione unico — *Accettata (indicazione 4)*
**Contesto**: nuove piattaforme vanno aggiunte senza modificare il Core.
**Decisione**: il Core (`apps/server/src/core/`) definisce i contratti (`Connector`, `AppModule`, `EventBus`, `IntegrationRegistry`) e **non importa mai** moduli, integrazioni o API. Una regola ESLint (`no-restricted-imports` su `src/core/**`) lo impone in CI. Le integrazioni concrete si aggiungono in `src/integrations/<id>/` e si elencano in `src/integrations/index.ts`. Moduli e integrazioni portano le **proprie migrazioni**, con id per modulo (es. `overlays/0001_overlays`).
**Verifica**: il test `IntegrationRegistry` registra un connettore definito solo nel test, che emette eventi sul bus senza alcuna modifica al Core. Anche l'errore di un connettore resta isolato.

### ADR-019 — Node.js 26 LTS al posto di 24 — *Accettata (D-03, Sprint 1b)*
**Contesto**: a novembre 2026 Node 26 è la LTS attiva; Node 24 è in manutenzione. L'ambiente di sviluppo ha Node 26.13.1 e l'immagine `node:26-alpine` esiste per amd64 e arm64 (verificato su Docker Hub).
**Decisione**: sviluppo, test e immagine su Node 26, così si collauda esattamente ciò che si distribuisce. Node 26 offre anche `crypto.argon2` integrato (ADR-021).
**Alternativa**: Node 24 (ancora supportato), che però richiederebbe una libreria argon2 nativa o scrypt.

### ADR-020 — `node:sqlite` integrato invece di better-sqlite3 + Kysely — *Accettata (D-04, Sprint 1b; sostituisce ADR-004)*
**Contesto**: indicazione 5 (compatibilità reale ARM64/AMD64). `better-sqlite3` è un modulo nativo, da compilare o scaricare precompilato per ogni architettura e versione di Node.
**Decisione**: driver `node:sqlite` integrato (già usato con successo in `twitch-first-chat`), con un involucro tipizzato minimo (`core/db/database.ts`: transazioni annidate, cache degli statement, backup a caldo). Query SQL scritte a mano e migrazioni SQL versionate per modulo. **Kysely rinviato**: si rivaluta quando le query diventeranno complesse (Fase 3), con un dialect per `node:sqlite`.
**Conseguenze**: zero moduli nativi nell'immagine, verificato automaticamente dal Dockerfile (la build fallisce se trova file `.node`). Verifica dello Sprint 1b: in Node 26.13.1 il caricamento di `node:sqlite` **non emette più** l'avviso `ExperimentalWarning` (verificato), SQLite incluso 3.54.1. API usate: `DatabaseSync`, `prepare`, `exec`, `backup`, apertura `readOnly`. Rischio monitorato a ogni aggiornamento di Node; la CI esegue i test anche sulla versione minima dichiarata (26.0.0).

### ADR-021 — argon2id integrato in Node — *Proposta*
`crypto.argon2('argon2id', …)` di Node 26 sostituisce le librerie native (`argon2`, `@node-rs/argon2`). Parametri OWASP minimi (19 MiB, t=2, p=1), formato PHC, rehash automatico se i parametri aumentano.

### ADR-022 — npm workspaces invece di pnpm — *Proposta*
Monorepo con **npm workspaces**: nessuno strumento in più da installare (né su Umbrel né in CI), lockfile unico, e `npm ci --workspace` per le dipendenze di produzione del solo server. pnpm resta un'opzione se il monorepo cresce molto.

### ADR-023 — Event Bus persistente: semantica di consegna — *Accettata (indicazione 1)*
- **Persistenza prima della distribuzione**: evento e righe di consegna (una per sottoscrittore durevole) vengono scritti nella stessa transazione SQLite.
- **Deduplicazione**: vincolo `UNIQUE(platform, type, source_id)`. Per gli eventi di test la `source_id` è una chiave di idempotenza generata dal client.
- **At-least-once** per i sottoscrittori durevoli, che devono essere idempotenti. Retry con backoff esponenziale e jitter (1 s → 5 min), timeout per consegna, `dead` dopo `maxAttempts` (default 8), con retry manuale dalla dashboard.
- **Recupero dopo riavvio**: le consegne `processing` tornano `pending` all'avvio. Il test `eventbus.test.ts` simula un crash a metà consegna.
- **Ordine**: per ogni sottoscrittore una consegna alla volta, in ordine di evento. Un evento in retry non blocca i successivi (niente head-of-line blocking).
- **Effimeri**: la dashboard live riceve gli eventi dopo il commit, senza garanzie.
- **Limite noto**: un sottoscrittore registrato dopo la pubblicazione di un evento non lo riceve (nessun backfill). Da rivalutare se servirà il replay storico.

### ADR-024 — Sicurezza del Plugin Engine: difesa a strati — *Proposta (indicazione 2, sostituisce ADR-012)*
QuickJS in un worker thread **non** è una sandbox completa: il worker condivide processo, memoria e permessi del server, e la superficie reale d'attacco è l'API host esposta al plugin. Il modello completo è in `SECURITY_PLAN.md §8`. In sintesi:
1. **Plugin dichiarativi di default**: manifest + configurazione JSON (azioni HTTP a modello, widget, trigger), senza codice eseguibile. Coprono la maggior parte dei casi.
2. **Plugin con codice in un processo separato**, mai nel processo principale: processo figlio con il permission model di Node (niente scrittura su file, niente processi figli, niente worker né addon nativi, lettura limitata alla cartella del plugin), dentro cui gira QuickJS. Rete solo tramite l'host, via IPC, con allowlist.
3. **Isolamento a container opzionale** per i plugin non verificati: container "plugin runner" con filesystem in sola lettura, `cap_drop: ALL`, `no-new-privileges`, limiti di memoria e PID, senza rete. Da verificare su Umbrel in Fase 6.
4. **API host a capacità**: ogni chiamata è controllata contro i permessi concessi; i segreti non vengono mai passati al plugin; protezione SSRF; rate limit; audit log.
5. **Filiera**: pacchetti firmati (ed25519) e hash bloccati; riapprovazione dei permessi a ogni aggiornamento; *safe mode* che avvia senza plugin.
**Livelli di fiducia**: ufficiale (codice nel repository, revisionato) → verificato (firmato da una chiave nota) → non verificato (opt-in esplicito e solo con il runner a container).
**Nello Sprint 1** il Plugin Engine non è implementato: la decisione fissa i vincoli prima di scrivere codice.

### ADR-025 — Alert Engine autonomo — *Accettata (indicazione 3)*
- L'Alert Engine è un **modulo indipendente** (`modules/alerts/`, Fase 4) con proprie tabelle, API (`/api/v1/alerts/*`), coda e runtime di rendering (overlay di tipo `alerts`).
- **Ingresso diretto dall'Event Bus**: è un sottoscrittore durevole (`alerts.engine`) con regole proprie (varianti, condizioni, priorità). Gli alert funzionano anche con l'Automation Engine **disattivato**.
- **Ingresso da altri moduli** solo tramite la sua interfaccia pubblica (`AlertService.enqueue(request)`). L'Automation Engine la usa attraverso l'azione registrata `alert.show`. Dipendenza in un solo verso: Automation → Alerts, mai il contrario.
- **Uscita**: l'Alert Engine pubblica eventi propri (`alert.shown`, `alert.finished`, `alert.skipped`) sull'Event Bus, così le automazioni possono reagire senza accoppiamento diretto.
- **Rendering**: usa lo stesso trasporto overlay (gateway WebSocket con `seq`/ack/resume, già implementato nello Sprint 1) ma con tipi di messaggio e runtime di rendering propri, separati dall'overlay "eventi".

### ADR-026 — Token overlay cifrato e rivisualizzabile — *Proposta*
**Contesto**: il piano iniziale salvava solo l'hash del token, quindi l'URL era visibile una sola volta. Ma lo streamer deve poter ricopiare l'URL per riconfigurare OBS.
**Decisione**: il token è salvato **due volte**: come hash SHA-256, per la ricerca all'arrivo della connessione, e cifrato con AES-256-GCM legato alla riga, per mostrarlo all'amministratore autenticato. Mai in chiaro su disco né nei log (gli URL degli overlay vengono mascherati dal logger).
**Compromesso**: chi possiede sia il database sia `secret.key` può ricostruire gli URL. Il danno è limitato: un URL overlay permette solo di **vedere** gli eventi di quell'overlay, non di controllarli.

### ADR-027 — Eventi di test: piattaforma `system`, sempre marcati — *Accettata (indicazione 8)*
Gli eventi di test servono a collaudare overlay e code. Sono sempre `platform: "system"` e `test: true`, mostrati con l'etichetta "TEST" nella dashboard e nell'overlay, e mai attribuiti a Twitch, YouTube o altre piattaforme. Il registro delle integrazioni nello Sprint 1 è vuoto e la UI lo dichiara.

---

## Decisioni ufficiali del responsabile del progetto (Sprint 1b, 2026-11-28)

> Registrate su indicazione esplicita del responsabile. **Non vanno modificate senza una nuova approvazione.**

| Id | Decisione | ADR collegati |
|---|---|---|
| **D-01** | Repository GitHub: **StreamForge** | — |
| **D-02** | Licenza: **MIT** per il codice originale di StreamForge. Non sostituisce le licenze di terze parti (vedi `THIRD_PARTY_NOTICES.md`, `docs/DEPENDENCIES.md`) | ADR-015 |
| **D-03** | Runtime: **Node.js 26** | ADR-003, ADR-019 |
| **D-04** | Database: **SQLite tramite `node:sqlite`** | ADR-020 |
| **D-05** | Cifratura delle credenziali: **chiave casuale dedicata + recovery key** | ADR-009, ADR-028 |
| **D-06** | Distribuzione iniziale: **repository privato**, successivamente **Umbrel Community App Store** | ADR-017, ADR-029 |
| **D-08** | Icona preferita: proposta **Scintilla** (`docs/proposals/icon/a-spark.svg`). Non pubblicata | — |
| **D-09** | Nessuna modifica all'Event Bus per il batching prima delle misure su Umbrel | — |
| **D-10** | Distribuzione **pubblica** autorizzata (2026-11-28): repository GitHub pubblico, immagine GHCR `0.1.0` pubblica (stesso contenuto già verificato, nessuna ricompilazione), tag `latest` solo se identico a `0.1.0`. **Non** autorizzati: pubblicazione su qualsiasi store Umbrel, Sprint 2 | ADR-017, ADR-034 |
| **D-07** | Autore dei commit: **MichaelPiu** (indirizzo noreply di GitHub). Approvato nella revisione dello Sprint 1b | — |

L'approvazione comunica anche che "le decisioni architetturali sono state approvate". Le altre proposte dello Sprint 1 (ADR-021 argon2id integrato, ADR-022 npm workspaces, ADR-024 sicurezza dei plugin a strati, ADR-026 token overlay cifrato) sono quindi considerate approvate in blocco; se il responsabile intendeva approvare solo le sei voci sopra, vanno riconfermate singolarmente.

## Decisioni dello Sprint 1b

### ADR-028 — Gerarchia delle chiavi, recovery key, backup — *Accettata (revisione Sprint 1b, con verifica finale di sicurezza: [SECURITY_REVIEW_ADR028.md](SECURITY_REVIEW_ADR028.md))*
**Contesto**: D-05 chiede una chiave casuale dedicata più una recovery key, con prima configurazione, visualizzazione una tantum, conferma, backup, ripristino, rotazione, gestione di chiave errata e di backup senza chiave. Vincoli: primitive consolidate, nessuna chiave nel database, nei log, nel repository o nella dashboard.
**Decisione**:
- **Master key (MK)**: 32 byte da `crypto.randomBytes`, in `DATA_DIR/keys/master.key` (cartella 0700, file 0600, scrittura atomica con fsync). Il database contiene solo il suo identificativo pubblico (HMAC-SHA256 con etichetta fissa, 64 bit).
- **Segreti nel database**: AES-256-GCM con sottochiave `HKDF-SHA256(MK, info "streamforge/secrets/v2")`, nonce casuale da 96 bit, associated data = id della chiave + contesto della riga. Formato `v2.<keyId>.<nonce>.<ct>.<tag>`.
- **Recovery key (RK)**: 32 byte casuali, mostrati una volta in base32 Crockford con 16 bit di controllo (11 gruppi da 5). Mai salvata. Serve solo ad aprire la **busta di recupero**: la MK cifrata con AES-256-GCM sotto `HKDF-SHA256(RK, sale casuale, "streamforge/recovery-wrap/v1")`, in `keys/recovery.json` e dentro ogni backup.
- **Stati**: `none → pending` (generata, non confermata) `→ confirmed` (reinserita dall'utente). Generazione, sostituzione e rotazione richiedono di nuovo la password.
- **Rotazione della MK**: nuova MK scritta come `master.key.next`, ricifratura di tutti i campi registrati in **una** transazione, poi rename. All'avvio una rotazione interrotta viene completata (se il database l'ha registrata) o annullata. La RK si mantiene se l'utente la fornisce, altrimenti se ne emette una nuova.
- **Chiave assente o diversa**: se il database contiene dati cifrati, StreamForge **non genera** una nuova chiave e resta "bloccato" (gli overlay continuano a funzionare grazie all'hash del token). Uscite: sblocco con la RK, ripristino di un backup, oppure scarto esplicito dei segreti (testo di conferma + password).
- **Backup `.sfbak`**: database intero cifrato con AES-256-GCM, chiave `HKDF(MK, sale)`, intestazione in chiaro ma autenticata (associated data). Ripristino: verifica completa (decifratura, `integrity_check`, coerenza con l'intestazione, versione delle migrazioni) **prima** di toccare qualsiasi cosa; applicazione al riavvio, con passi idempotenti e copia dei dati sostituiti in `backups/pre-restore-<data>/`; tutte le sessioni invalidate.
**Alternative scartate**: chiave derivata dalla password (cambierebbe con la password, e su Umbrel la password iniziale è di sistema); cifratura asimmetrica della busta (permetterebbe la rotazione senza RK, ma aggiunge primitive senza un bisogno reale ora); KDF lenta sulla RK (inutile: ha già 256 bit di entropia).
**Conseguenze**: se si perdono sia la RK sia la cartella dati, i backup `.sfbak` non sono decifrabili da nessuno. Comunicato in dashboard, `SECURITY.md` e `SECURITY_PLAN.md`. `backups/pre-restore-*` contiene anche la master key sostituita (stessi permessi della cartella `keys/`): va eliminato a mano quando non serve più.

### ADR-029 — CI senza pubblicazione delle immagini — *Accettata (revisione Sprint 1b)*
La CI costruisce e prova l'immagine su runner **nativi** amd64 e arm64, ma non pubblica nulla finché il sistema di distribuzione non è approvato. Il job `publish` dello Sprint 1 è stato rimosso. Per installare su Umbrel servirà un passo di pubblicazione approvato (GHCR privato o pubblico, digest fissato nel compose).

### ADR-030 — Riavvio nello stesso processo — *Accettata (revisione Sprint 1b, con test aggiuntivi in `restore-concurrency.test.ts`)*
Dopo la preparazione di un ripristino il server chiude e ricostruisce l'applicazione nello stesso processo Node (`main.ts`), invece di uscire e affidarsi alla restart policy: funziona allo stesso modo in Docker, su Umbrel (`restart: on-failure`, che non riavvierebbe dopo un'uscita con codice 0) e in sviluppo.

### ADR-032 — Pubblicazione manuale dell'immagine su GHCR privato — *Accettata (autorizzazione 0.1.0, 2026-11-28)*
Workflow `release-image.yml`, solo a mano, solo da `main`; il predefinito è una prova senza pubblicazione. Per pubblicare servono `publish = true` e la conferma testuale `PUBBLICA PRIVATA`. Le credenziali sono solo il `GITHUB_TOKEN` del job, con `packages: write` limitato ai job che pubblicano. Le versioni non si sovrascrivono. Dopo il push il workflow verifica che la lettura anonima sia rifiutata, altrimenti fallisce, e riprova l'immagine pubblicata su amd64 e arm64. Su Umbrel serve un token classico con solo `read:packages`, a scadenza breve, rimosso dopo il pull ([GHCR.md](GHCR.md)). Prima pubblicazione: `0.1.0` dal commit `f5aaf4b`, indice `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`. Pubblicazione pubblica e inserimento nello store pubblico Umbrel **non autorizzati**.

### ADR-033 — Una versione vecchia non si avvia su un database più recente — *Accettata (2026-11-28)*
Se il database contiene migrazioni sconosciute al codice (rollback dell'immagine), l'avvio si ferma con un messaggio che rimanda a [ROLLBACK.md](ROLLBACK.md), invece di scrivere su uno schema che il codice non conosce. Il rollback dei dati passa dal backup `.sfbak` o dalla copia automatica `pre-migration`.

### ADR-034 — Distribuzione pubblica e installazione manuale su Umbrel — *Accettata (D-10)*
**Repository:** reso pubblico con la cronologia intatta, dopo un audit di segreti, dati personali, percorsi locali, licenze e CI ([RELEASE_PUBLIC_0.1.0_REPORT.md](RELEASE_PUBLIC_0.1.0_REPORT.md)).

**Immagine:** il pacchetto GHCR è reso pubblico dalle impostazioni GitHub. L'API non lo permette, quindi lo fa il responsabile. Per GHCR non si torna più a privato.

**Tag e verifiche:**
- `latest` è una copia byte per byte del manifest di `0.1.0` (`promote-latest.yml`);
- i pacchetti Umbrel usano sempre `tag@digest`;
- `release-image.yml` verifica ora la visibilità **dichiarata** (public o private);
- `verify-public.yml` verifica senza credenziali sorgenti, immagine e pacchetto Umbrel, con il linter ufficiale.

**Installazione su Umbrel, finché lo store non è autorizzato:**
- **Metodo A:** pacchetto caricato a mano nella cartella dello store ufficiale sul server e installato con `umbreld client`, secondo la procedura di prova documentata da Umbrel;
- **Metodo B:** `docker run` con `SETUP_TOKEN`.

Il pacchetto è stato spostato in `deploy/umbrel/michaelpiu-streamforge/`, perché il nome della cartella deve coincidere con l'id.

### ADR-031 — Recupero completo degli eventi persi — *Accettata (correzione)*
Alla riconnessione l'overlay riceve **tutti** gli eventi persi entro la finestra di replay (5 minuti), letti a pagine da 500, con un limite di sicurezza di 20.000. Prima ne riceveva al massimo 100 e il resto andava perso: bug trovato in questo sprint e coperto da un test. **Da decidere con l'Alert Engine**: l'overlay attuale mostra gli eventi in fila, 5 secondi ciascuno, quindi un recupero di centinaia di eventi produce una coda molto lunga. Il protocollo li consegna tutti; la politica di visualizzazione (raggruppare, saltare, limitare) è una scelta del futuro Alert Engine, non di questo sprint.

## D-11 — Pubblicazione nel Community App Store (2026-11-29)

**Decisione del responsabile:** StreamForge 0.1.0 è pubblicato in `umbrel-store-michaelpiu` (id store `michaelpiu`, app `michaelpiu-streamforge`).

**Scelte:**
- Il compose fissa il **digest dell'indice multi-arch**. Su amd64 si risolve nell'immagine `2f205957…7939` e su arm64 in `e4ca6d1c…78f8`. Un digest di sola piattaforma escluderebbe arm64.
- Nessuna protezione è stata disattivata. Il login di Umbrel resta attivo; la whitelist è limitata ai percorsi dell'overlay. Il login di StreamForge resta attivo dietro Umbrel.
- La prova di riferimento prima di ogni aggiornamento dello store è `umbrel-e2e.yml`, cioè umbrelOS containerizzato secondo la skill ufficiale. Non sostituisce la prova su hardware reale.


## Decisioni della milestone Overlay Studio, import/export e parità con Streamer.bot (0.2.0, 2026-11-29)

### D-12 — I file degli overlay stanno nel database
Immagini, suoni, font e pacchetti importati sono salvati come BLOB in SQLite (tabelle `assets` e `overlay_package_files`), deduplicati per SHA-256, con una quota di 300 MB.
- **Perché:** finiscono automaticamente nei backup cifrati `.sfbak` e nel ripristino, senza un secondo meccanismo per una cartella di file; nessun percorso del filesystem è mai costruito da un nome scelto dall'utente.
- **Costo:** il database cresce con i media. La quota totale, il limite per caricamento (60 MB) e quello per file dentro un pacchetto ZIP (25 MB) lo tengono sotto controllo; se servirà più spazio si valuterà un archivio a parte con lo stesso backup.

### D-13 — Twitch con Device Code Flow e Client ID pubblico
StreamForge si collega a Twitch con il Device Code Flow (client pubblico, nessun client secret): l'utente autorizza su `twitch.tv/activate` dal proprio browser. I token sono cifrati con la master key.
- **Perché:** su Umbrel l'indirizzo del server è locale e varia: un redirect OAuth richiederebbe di registrare un URL per ogni installazione. Il Device Code Flow non ha redirect e non chiede di mettere un segreto nel container.
- **Limite:** il Client ID lo registra l'utente nella propria console Twitch (istruzioni nella pagina Integrazioni). Twitch e OBS sono provati solo contro server simulati in CI.

### D-14 — Nessun codice di terze parti eseguito dal server
Il codice HTML/CSS/JS di un overlay importato o scritto a mano gira **solo nel browser** (OBS o anteprima), in un `iframe sandbox="allow-scripts"` senza `allow-same-origin`, con CSP `connect-src 'none'` salvo host approvati nella schermata di revisione. Il server non esegue mai script degli utenti; le sub-action "codice" di Streamer.bot (C#) non hanno equivalente lato server (riga NON APPLICABILE nella matrice di parità).

### D-15 — GIF cercate dal browser, mai dal server
Ricerche e trending di GIPHY e Tenor partono dalla dashboard o dall'overlay, con la chiave API dell'utente, senza proxy e senza cache lato server, come chiedono i termini dei provider; l'attribuzione ("Powered By GIPHY", "Via Tenor") è sempre visibile. Le richieste dalla chat passano dai filtri e dalla blocklist prima della ricerca. Tenor non accetta nuovi client dal gennaio 2026: funziona solo con chiavi già esistenti.

### D-16 — Desktop Bridge nel browser, non un servizio sul PC
MIDI, sintesi vocale, tasti e gamepad passano da una pagina della dashboard aperta sul PC dello streamer (Web MIDI, Web Speech, Gamepad API), collegata al server. Niente servizio nativo da installare e niente accesso all'hardware dal container. Limiti: i tasti funzionano solo con la pagina in primo piano; niente scorciatoie globali di sistema (BLOCCATA nella matrice).

### D-17 — Un'unica release e prova di aggiornamento prima dello store
La milestone esce come 0.2.0, senza versioni intermedie. Prima di aggiornare lo store, `umbrel-update.yml` installa la 0.1.0 dallo store pubblico dentro umbrelOS containerizzato, la aggiorna alla candidata con `umbreld` e prova il rollback con la copia pre-migration, su amd64 e arm64. Lo store pubblico non viene toccato durante la prova.

## Decisioni della milestone Platform Expansion (0.3.0, in corso)

Decisioni D1–D5 della [roadmap](PLATFORM_EXPANSION_ROADMAP.md#7-decisioni-richieste-al-proprietario), approvate dal proprietario il 2026-11-29 con queste condizioni:
- **URL pubblico:** opzionale e **disattivato di default**. Nessuna esposizione automatica di dashboard, API o servizi interni.
- **YouTube:** OAuth e configurazione forniti dall'utente; gestione di quota, rate limit e rinnovo dei token.
- **`@xyflow/react`:** caricato solo quando si apre l'editor.
- **Govee:** è la prima integrazione Smart Lights, come provider indipendente, disattivabile e sostituibile. Nessun servizio cloud diventa obbligatorio per il Core.
- **Versione:** 0.3.0, con la 0.2.0 come rollback immutabile.

### D-18 — Moduli opzionali: attivazione con riavvio nello stesso processo
Un modulo opzionale si attiva o disattiva dalla pagina Moduli (solo il proprietario) o con `STREAMFORGE_DISABLED_MODULES`.
- **Come funziona:**
  - Il cambio di stato ricostruisce l'app nello stesso processo (lo stesso meccanismo del ripristino di un backup, circa 0,1 s).
  - Un modulo spento non viene importato (chunk separato di esbuild), non registra rotte, non avvia timer, connessioni né code.
- **Perché non a caldo:** Fastify non permette di rimuovere rotte dopo l'avvio. Ricostruire l'app è più semplice e più sicuro che tenere rotte "dormienti".
- **Limite onesto:** il codice di un modulo già caricato e poi disattivato resta in memoria (gli import ESM non si scaricano) fino al riavvio del container. Però non esegue nulla.

### D-19 — Lo schema di tutti i moduli resta applicato
Le migrazioni dei moduli opzionali vengono applicate anche quando il modulo è spento. Anche i campi cifrati del modulo (per esempio le chiavi GIPHY/Tenor) restano registrati per la rotazione delle chiavi.
- **Perché:** disattivare un modulo non deve mai perdere o rendere illeggibili i suoi dati. Riattivandolo, tutto è com'era.

### D-20 — Permessi per capability, decisi per prefisso di rotta
Ogni rotta `/api/v1` richiede una capability (`automation:write`, `effects:control`, `users:manage`…), decisa in un solo file (`core/permissions.ts`) in base al prefisso e al metodo.
- **Ruoli:**
  - `owner`: tutto;
  - `admin`: tutto tranne utenti, moduli e sicurezza dei dati;
  - `moderator`: live, chat, coda effetti, esecuzione azioni.
- **Fail-closed:** una rotta non descritta richiede `security:manage`, cioè solo il proprietario. Un test fallisce se una rotta registrata ricade in questo caso.
- **Nota:** nella 0.2.0 il ruolo era salvato ma non applicato. Non era sfruttabile, perché esisteva solo il proprietario e non c'era modo di creare altri utenti.

### D-21 — Richieste in uscita con controllo degli indirizzi nella connessione
`core/net/outbound.ts` sostituisce `fetch` per automazioni, Discord e Twitch.
- **Controllo nel socket:** l'indirizzo viene verificato nella `lookup` usata dal socket, non in un controllo preliminare separato. Così un nome che cambia IP tra controllo e connessione (DNS rebinding) viene bloccato.
- **Altre protezioni:**
  - i redirect sono seguiti solo se richiesto, e ricontrollati;
  - limiti di dimensione (letta in streaming), timeout e richieste al minuto per host;
  - i metadati cloud (169.254.169.254) sono bloccati anche con la rete locale ammessa;
  - dalla 0.3.0 anche il loopback (127.0.0.0/8, ::1) è bloccato con la rete locale ammessa: è StreamForge stesso (API interne, webhook in entrata). Resta raggiungibile solo dagli endpoint fissi del codice (`trusted`).

### D-22 — Scheduler unico e timer solo quando servono
I compiti periodici passano da `core/scheduler.ts`: un solo timer di sistema, armato sulla scadenza più vicina.
- **Compiti a richiesta:** ping dei WebSocket, campionamento della CPU, statistiche live e cron esistono solo quando c'è qualcuno da servire (dashboard, overlay, client API, pianificazioni attive).
- **A riposo:** resta solo la pulizia oraria degli overlay.
- **Timeout locali:** i timeout legati a una singola operazione (hello di un overlay, sicurezza di un effetto, prossima consegna dell'Event Bus) restano locali e si armano solo durante l'operazione.

### D-23 — Un solo Queue Manager per code diverse
Le code delle azioni (persistenti in SQLite, FIFO) e la coda degli effetti (in memoria, a priorità con overflow) sono lane dello stesso `core/queue.ts`.
- **In comune:** concorrenza, pausa, regole di avvio, backpressure e statistiche.
- **Diverso:** solo il backlog.
- **Backpressure delle azioni:** oltre 10 000 esecuzioni in attesa in una coda, le nuove vengono registrate come **fallite con motivo**, mai perse in silenzio.

### D-24 — Editor visuale come vista dell'albero, non come secondo motore (M2)
The tree of `SubActionNode`s stays the only executable format.
- **The graph is a view of it**, converted both ways (`toGraph` / `toTree`) by pure functions in `packages/shared/src/automation-graph.ts`.
- **Validation:** `toTree` rejects:
  - nodes with two predecessors;
  - cycles;
  - detached pieces (only the root is reported);
  - ports a type doesn't have;
  - outputs that are already connected.
- **Ports:** `next` (sequence), `body` (containers), `then`/`else` (If, Try), `trigger`.
- **Positions:** go in the optional field `ActionDef.layout`, ignored by the engine.
- **Exit criterion:** `toTree(toGraph(a)) ≡ a`, layout excluded. Verified on:
  - 1,000 random trees;
  - the templates;
  - every action saved through the API.
- **Anomalous trees:** the API accepts children on sub-actions that don't use them (imported data). The graph keeps them on their own ports, so the round-trip stays exact.
- **Why:** two formats (graph and tree) executed separately would mean two engines to keep aligned. A view costs a conversion and nothing else.

### D-25 — Il debugger esegue davvero, fuori dalle code (M2)
A debug session runs the action's real sub-actions. There is no "simulation", because a dry run would give false results for chat, OBS and the network.
- **Separate from the live queues:** the session runs outside the queues (pseudo-queue `__debug`), so a pause in the debugger doesn't block the live automations.
- **Limits:**
  - 3 open sessions;
  - 10 minutes paused at most;
  - no retries;
  - no repetition after a restart.
- **Trace:** durations are net of the pauses.
- **Permissions:** debugging requires `automation:run` (moderator allowed); restoring versions and templates requires `automation:write`.

### D-26 — Versioni a ogni salvataggio, bozze separate dall'azione attiva (M2)
- **Versions:**
  - every save through the API creates a version, but only if something changed;
  - the last 50 are kept;
  - restoring creates a new version;
  - the last version of a deleted action stays for 30 days, so the action can be restored;
  - an action created before versions existed (0.2.0) gets its previous state saved on the first save.
- **Editor draft:**
  - goes in `automation_action_drafts` and never touches the active action;
  - saving deletes it;
  - the server answers `null` when there is none.

### D-27 — Macro con argomenti isolati (M2)
A macro is an action with `kind: 'macro'`, declared inputs and outputs, and no triggers.
- **Call:** `core.call_macro` runs it with **new** arguments (its inputs only).
- **Return:** it copies back to the caller **only** the declared outputs, with an optional prefix.
- **Why not "Esegui azione":** "Esegui azione" with wait shares the arguments; that would let a reused macro read or overwrite the caller's variables.
- **Shared limits:** depth limit and trace shared with "Esegui azione"; calling a macro with "Esegui azione" is an explicit error.

### D-28 — Priorità e cooldown delle azioni (M2)
- **Priority:**
  - 0–100 per action, plus an override per run (manual or API);
  - the queue orders by priority, then by arrival;
  - it's a column of `automation_runs` with an index, so it survives restarts.
- **Cooldown (global and per user):**
  - applies only to runs started by a trigger; a manual test always goes through;
  - a skip is configured behaviour, not a loss: it is counted (`skipped` counter in the queue stats) but not written to the history, which a cooldown would otherwise flood.

### D-29 — Tipi esposti dai moduli e tipi non più disponibili (M2)
- **Registration by modules:** `engine.register(type, handler, descriptor?)` and `engine.registerTrigger(descriptor)` let a module or plugin add sub-actions and triggers to the catalog and to validation.
- **Smart devices:** the "Smart Device" category appears only when a provider registers (M6). It is never simulated.
- **Types that disappeared:** a type already present in a saved action stays saveable even if its module no longer registers it. At runtime it fails with a clear message, so an action doesn't become uneditable because a plugin was removed.

### D-30 — Prova e debug simulati per impostazione (M2, verifica)
Prova and Debug in the editor must not cause effects by accident during a test.
- **Outside the queues:** both are debugger sessions in the `__debug` pseudo-queue.
  - They take no lane slots and are never resumed or retried after a restart.
  - Pausing, clearing or stopping a live queue does not touch them, and the other way round.
- **Simulated by default:** every sub-action has an effect (`subActionEffect`):
  - `none`: logic, arguments, local reads, waits, comments, "Esegui azione" inline and macros (their nodes are judged one by one);
  - `state`: globals, counters, points, files, queues, action/trigger state, queued runs, custom events;
  - `external`: chat, Twitch, OBS, overlays, effects, network, Desktop Bridge.
  In simulation only `none` nodes run; the others appear in the trace as `simulated`.
- **Real effects:** they need an explicit checkbox, which is not remembered. The session is audited as `automation.debug_started_real_effects`.
- **Integration and plugin types:** they declare `effect` in their descriptor. Without a declaration they count as `external`, to be safe.
- **"Esegui" in the action list:** it is still the real run in the action's queue, as in 0.2.0.

### D-31 — Traccia aggregata per nodo e compatta (M2, verifica)
- **Problem:** in the three-way comparison on the same machine (5 rounds, medians), the M2 engine was 9% slower than M1 on amd64.
  - With the trace turned off, M2 matched M1, so all the cost was the trace.
  - It had one entry per node execution: 106 for an action with a 100-step loop, up to the cap of 500. Every entry was written, read back and sent to the dashboard.
- **Fix:**
  - **One entry per node and depth.** Repetitions (loops, a macro called again) add up in that entry:
    - `n` executions and the total duration;
    - the worst outcome (error > caught > simulated > flow > ok);
    - the last error message.
    This is what the editor shows per node, and long loops are no longer cut at 500 entries.
  - **"Caught" is decided when the error happens:** inside a "Prova" block and not an abort or timeout. Entries are no longer rewritten afterwards. The type of the failing node travels with the error and feeds `%lastErrorType%`.
  - **Compact storage:** the trace is stored as tuples.
  - **Fewer reads:** live notifications, cancel and the run list don't read the trace.

### D-32 — Moderazione come modulo opzionale con ascoltatore effimero (M3)
- **Choice:** the moderation engine reads chat from an ephemeral bus listener, not a durable subscriber.
- **Why:**
  - a durable subscriber writes a delivery row for every event and retries after a restart;
  - for moderation a late timeout for an old message is worse than none.
- **Consequences:**
  - nothing is written for a message that matches no rule (verified by a test that counts SQLite changes);
  - messages received more than 30 s earlier are ignored;
  - if the process stops between receiving a message and acting on it, that message is not moderated (documented limit);
  - commands and moderation read the same event independently; the only link is the `chatPolicy` hook (blocked users run no commands), so the core automation module does not import the optional module.

### D-33 — Valori prudenti e protezioni contro azioni distruttive (M3)
- **Defaults:**
  - global observe mode after an upgrade and on new installs;
  - every new rule in observe unless saved as enforce;
  - breaker at 20 enforced actions per minute: it switches the engine to observe, writes an audit entry and waits for a person;
  - automatic timeouts capped at 600 s (setting, max 14 days).
- **Irreversible actions:**
  - a ban happens only as an explicit ladder step;
  - saving such a rule needs `confirmBan`; a manual ban needs `confirm`;
  - escalation never invents a ban; blocked users can never be banned automatically.
- **Never acted on:** test events and StreamForge's own messages.
- **Undo:** an applied timeout or ban can be undone from the log (unban), once.

### D-34 — Adapter di chat come Connector con capacità dichiarate (M3)
- **Choice:** no new interface. A chat adapter is a `Connector` that declares `actions:chat.*`.
- **Fallback:** when a platform lacks the action of a step, the engine falls back to a weaker supported one (ban → timeout → delete; timeout → delete) and the log says so. An action with nothing to fall back to is logged as `unsupported`.
- **Queue:** enforced actions go through the Queue Manager lane `moderation`, one at a time in arrival order, with a bounded retry on 429 (2 s, then 5 s).

### D-35 — YouTube: lettura con `liveChatMessages.list` entro un budget di quota (M3)
- **Choice:** poll `liveChatMessages.list` at the interval the server asks for, or slower, so that `liveHours` of polling fit the daily budget set by the user (default 6,000 units over 8 h: one poll every 24 s).
- **Why not `streamList`:** its HTTP chunk format is not described precisely enough to implement without a real test.
- **No timers when idle:** nothing is polled until a live chat is found, on request or 60 s after a stream goes online elsewhere. The first page after (re)starting only skips history.
- **Quota:** every call is counted per Pacific day before it is sent; ban calls are counted at 200 units, the quota calculator's value. A server-side `quotaExceeded` marks the day as spent.
- **Identity:** YouTube channel ids are case-sensitive; logins are lower-case in StreamForge. The adapter remembers the id of every author seen in the chat, and an unknown user is a clear error, never a guess.

### D-36 — Kick non implementato in M3 (M3)
- **Why:** the official API delivers chat only through webhooks to a public HTTPS URL. That needs a tunnel, and decision D1 keeps public exposure off by default.
- **Excluded:** unofficial Pusher WebSocket feeds.
- **Status:** "integration that requires external configuration". It waits for the owner's decision Q2 (M3_ARCHITECTURE.md §9).

### D-37 — Changes from the M3 verification (M3)
- **Strikes per mode:** an observed match counts only towards the observed ladder. So switching a rule or the whole module from observe to enforce always starts from the first step.
  - **Why:** before, matches observed in the last few minutes pushed the first enforced action straight to a timeout. That is an accidental escalation.
- **Audit of automation moderation:** `chat.timeout`, `chat.ban`, `chat.unban`, `chat.warn` and `chat.delete_message` run for real by an automation, and `moderation.set_trust`, now write an audit entry with the action and the run. Simulated runs (Prova, Debug) write none.
- **One transaction per message:** the log rows of a message that matches several rules are written in a single transaction.
  - **Effect:** p95 with 1,000 rules drops from 3.3 to 1.2 ms (Mac).
- **Rule limit unchanged at 200:** 500 and 1,000 rules are measured only as a stress test past the limit.


### D-38 — Registro dei punti nel core, append-only e idempotente (M4)
- **Choice:** `points_ledger` in the automation core, with one row per change and a UNIQUE idempotency key. `automation_points` stays the materialised balance, written in the same transaction, so the 0.2.0 sub-actions, the command cost and the overlay leaderboard are unchanged.
- **Migration:** one `opening` row per existing balance; `SUM(delta) = balance` from then on, checked by `/api/v1/automation/points/verify`.
- **Corrections:** never an edit or a delete. A `reversal` row points at the original, at most once per row, never below zero. A reset writes `reset` rows.
- **Fix:** the command cost uses the key `cmd:<event>:<command>`, so an at-least-once re-delivery no longer charges twice.

### D-39 — Community: modulo facoltativo, spento, guadagno idempotente (M4)
- **Choice:** optional module `community`, off by default, depending on automation. Earning runs in one durable Event Bus subscriber, idempotent per event and rule; events are published only after the transaction commits.
- **No money:** no bonus proportional to bits or donations (0 by default, never multiplied); points can't be bought or converted.
- **No timers:** quest periods are computed when needed; the scheduler is used only while a timed poll or giveaway is open.

### D-40 — Giochi solo con punti virtuali (M4)
- **Choice:** dice and roulette only, off by default, with minimum and maximum bet, per-user cooldown and a daily loss cap. Every result is a `game` ledger row.
- **Never:** real money, deposits, withdrawals or any cash-out.

### D-41 — Soundboard sulla lane comune e sul canale overlay degli effetti (M4)
- **Choice:** optional module `soundboard`, off by default, depending on effects. It uses lane `soundboard` of the shared Queue Manager and the effects overlay channel (`sf.effect`), with two small hooks in effects (`deliver`, `onForeignAck`). No second queue system and no overlay change.
- **Costs:** charged through the ledger and refunded when a sound never plays (kill switch, no overlay, restart).
- **Limit:** cooldowns are in memory and start over after a restart.

### D-42 — Soundboard web spenta, con URL pubblico esplicito e token con hash (M4)
- **Choice:** off by default; it answers only with `remote.enabled` and an explicit public URL (https, or http for localhost/.local). Links carry a 32-byte token in the URL fragment; only its SHA-256 is stored. Expiry ≤ 30 days, optional maximum plays, allowed sounds and viewer binding, revocation.
- **Isolation:** own routes `/sb/` and `/api/sb/v1/`; a token opens nothing under `/api/v1` and never uses the dashboard session.
- **Limits:** per link and per IP. Behind a proxy the per-IP limit needs `TRUST_PROXY`.

### D-43 — Audio caricato: magic bytes e durata misurata (M4)
- **Choice:** WAV, MP3, OGG (Vorbis/Opus), M4A recognised from the magic bytes; the duration is measured from the container headers, and a file whose duration can't be measured is refused. Stored as assets by generated id, never executed. Pack import is all or nothing.

### D-44 — Modifiche dalla verifica di M4 (M4)
- **Web soundboard:** a refused play (cooldown, kill switch, sound not allowed) gives back the play it counted against the link's maximum.
- **Tests added** for the Twitch reward binding (simulated redemption) and for link expiry and maximum plays.
- **Benchmark:** idle RAM with the modules off and on measured with the same start procedure.

### D-45 — Approvazione di M4 e decisioni Q1–Q5 (proprietario, 2026-12-01)
- **M4 approvata e chiusa.** Codice verificato `7b23725`; report e misure `0d08fa7`.
- **Q1:** il registro dei punti e lo storico delle transazioni si conservano per intero.
- **Q2:** i punti della 0.2.0 non generano XP retroattivi.
- **Q3:** trasferimenti tra spettatori solo tramite automazioni M2, con permessi, limiti e audit.
- **Q4:** rinviata a M8. Nessuna modifica globale alla configurazione WAL ora; l'ottimizzazione futura va misurata sull'intera applicazione.
- **Q5:** quiz e trivia, sfide, battaglie di squadra, audio ducking e pacchetti audio originali aggiuntivi restano nel backlog. Non sono implementati, non vanno dichiarati tali, e M4 non si amplia.
- **Deviazioni accettate:** Community p99 2–14 ms sui runner CI (obiettivo < 0,1 ms); RAM +4,7 MB sul Mac con entrambi i moduli (obiettivo < 2 MB per modulo). Gli obiettivi restano quelli originali e risultano non raggiunti.
- **Soundboard web:** resta disattivata per impostazione predefinita. Prima di esporla tramite tunnel o reverse proxy vanno verificati i punti S1–S5 della roadmap § 9 (proxy fidati espliciti, identificazione dei client, limite per spettatore, spoofing di `X-Forwarded-For`, separazione dalle API amministrative). Non ci si fida indiscriminatamente di `X-Forwarded-For`.

### D-46 — Modulo Creator facoltativo e spento (M5, C1)
- **Choice:** Goal Studio, top supporter, Now Playing e profilo nel modulo `creator`, `defaultEnabled: false`, nessuna dipendenza. Spento: nessuna rotta, nessun sottoscrittore, nessun compito dello Scheduler, nessun aggancio al registro punti. Il widget «goal» della 0.2.0 funziona anche senza.
- **Riuso:** Event Bus (sottoscrittore durevole), Scheduler (conservazione dei supporter), registro trigger e sotto-azioni di M2, capability/RBAC di M1, chiavi dell'API esterna, stato degli overlay dello Studio. Nessuna coda, scheduler o motore nuovo.

### D-47 — Obiettivi incrementali e idempotenti (M5)
- **Choice:** ogni obiettivo tiene il suo valore e si aggiorna evento per evento; il valore completo si ricalcola dalla cronologia solo alla creazione, al cambio di periodo/metrica/valuta o con «Ricalcola».
- **Idempotenza:** `creator_seen` (id dell'evento o del movimento del registro) nella stessa transazione dell'aggiornamento; linea di base per id ULID (`baseline_event`, `baseline_ledger`), non per orario: un evento ricevuto nello stesso millisecondo del ricalcolo non si perde e non si conta due volte.
- **Traguardi:** una volta per epoca (`sourceId` `goal:<id>:<epoca>:…`, deduplicato dal bus); l'azzeramento apre un'epoca nuova. Un ricalcolo segna i traguardi già superati senza ricompense arretrate.
- **Ricorsione:** gli eventi Creator portano `__chain`; le sotto-azioni che modificano obiettivi si fermano a 16 passaggi.
- **Donazioni:** un obiettivo conta una sola valuta; nessuna conversione.

### D-48 — Supporter: dati personali con conservazione (M5)
- **Choice:** righe per utente e ora (UTC); conservazione predefinita 90 giorni, cancellazione automatica (Scheduler, ogni 6 ore) e manuale (per utente o totale, registrata nell'audit). Esclusi dalle esportazioni degli overlay; inclusi nel backup cifrato.
- **Classifica:** quella della live corrente in memoria, aggiornata per evento; quelle a 7 giorni, 30 giorni e totale calcolate da SQLite al massimo una volta al minuto per gli overlay (sostituito da D-57: solo su richiesta, cache condivisa). Il periodo «live» parte dall'ora d'inizio della live (granularità di un'ora).

### D-49 — Fotogrammi chiave nel formato e compatibilità esplicita con la 0.2.0 (M5, C2)
- **Choice:** `Layer.keyframes` (x, y, scala, rotazione, opacità; andamenti da elenco chiuso) e `keyframesLoop`, compilati per la Web Animations API sull'elemento del livello (con la rotazione di base); spenti con «movimento ridotto». `formatVersion` resta 1.
- **Nessuna perdita silenziosa:** `v020Losses()` elenca le funzioni che la 0.2.0 scarterebbe; l'esportazione le mostra e richiede la conferma; il manifest le dichiara.

### D-50 — Now Playing senza servizi musicali (M5, C3) e niente pagina mance (C4)
- **Choice:** Now Playing dalla dashboard, da una sotto-azione M2 (anche da webhook in entrata) o dall'API esterna con il permesso `creator:now_playing`. Nessun OAuth musicale. Copertina e avatar solo da file caricati (`asset:<id>`), mai immagini esterne.
- **Mance:** escluse dalla 0.3.0.

### D-51 — Contest rinviato (M5, C5)
- **Choice:** il proprietario ha approvato il contest solo come riuso di sondaggi e giveaway M4, da rinviare se serve un motore nuovo. Un contest con iscrizioni (testo o opera dello spettatore) e voto tra le iscrizioni richiede uno stato che giveaway e sondaggi non hanno (l'elenco delle iscrizioni con contenuto, la loro moderazione, il passaggio iscrizioni → sondaggio). Rinviato al backlog; nessun codice.

### D-52 — Test nel browser con Playwright solo in CI (M5, C6)
- **Choice:** `@playwright/test` come dipendenza di sviluppo; Chromium scaricato solo sul runner CI (amd64 e arm64), mai nell'immagine né sul Mac del proprietario. Immagini di riferimento per sistema e architettura, rigenerate solo con `update_snapshots`.
- **Limite:** è Chromium, non OBS (CEF): versioni, compositore e GPU diversi.

### D-53 — Estensioni dello shim StreamElements (M5, C8)
- **Choice:** `widget-button` (solo campi dichiarati `button`, solo al livello che li dichiara), `event:skip` («Salta alert in OBS»), `bot:counter` (in sola lettura, dai contatori di StreamForge). `delete-message(s)` e `alertService:toggleSound` restano non supportati e la revisione lo segnala.


### D-54 — Stato ai widget personalizzati e fotogrammi separati da ingresso/permanenza (M5)
- **Correzione (bug dalla 0.2.0):** lo stato aggiornato non arrivava ai widget personalizzati già caricati: `StreamForge.on('state')` e `onSessionUpdate` (shim StreamElements) ricevevano solo lo stato del caricamento, contro quanto dichiarato in `OVERLAY_STUDIO.md`. Trovato dal test Playwright di `bot:counter` sui runner amd64 e arm64; ora `setState` lo inoltra a tutti i frame. Effetto atteso: un widget che ascolta lo stato riceve un messaggio in più per ogni aggiornamento.
- **Scostamento dall'architettura (rischio K2):** l'architettura proponeva di comporre fotogrammi chiave e ingresso/permanenza sulla stessa proprietà (`composite: 'add'`) con un avviso nell'editor. Implementazione: i fotogrammi animano l'elemento esterno del livello, ingresso e permanenza il contenuto interno; i due non si sovrappongono mai, quindi l'avviso non serve. Verificato nel browser (test «fotogrammi chiave»).

### D-55 — Verifiche di chiusura di M5 (richieste dal proprietario)
- **Audit di Now Playing da automazione:** le sotto-azioni `creator.now_playing_set` e `creator.now_playing_clear` ora scrivono nell'audit (`by: 'automation'`, id dell'azione), come la dashboard (utente) e l'API esterna (chiave). Prima della verifica il percorso M2 non era registrato. Un test fallisce senza la correzione (controllato a mano).
- **`Scheduler.runNow(owner, name)`:** esegue subito un compito pianificato esistente, come al suo turno. Serve ai test per provare la cancellazione automatica dei supporter con il compito reale, non chiamando la funzione. Nessun timer in più.
- **Test nel browser in due progetti:** `render` (runtime degli overlay, immagini di riferimento) e `dashboard` (dashboard e server compilati, database temporaneo, end-to-end). In modalità confronto `updateSnapshots: 'none'` e un passo della CI verificano che nessuna immagine di riferimento sia stata scritta; le immagini si rigenerano solo con l'input `update_snapshots` del workflow.
- **Dimensioni dei bundle nel confronto a sei:** `scripts/bundle-sizes.mjs` misura server, dashboard e Browser Source di tutte le build (grezzi e gzip), insieme al modello di CPU del runner.

### D-56 — Contest: variante ridotta rinviata (M5, decisione del proprietario)
- **Choice:** il proprietario ha approvato M5 (codice `65bd256`, report `b4a86e1`) e ha deciso di non costruire la variante ridotta del contest (sondaggio tra gli iscritti a un giveaway). Resta nel backlog insieme al contest completo (D-51). M5 non si amplia.

### D-57 — Classifiche dei supporter su richiesta, condivise e in cache (M5, decisione del proprietario)
- **Decisione:** le classifiche lunghe (7 giorni, 30 giorni, tutto) si calcolano solo quando qualcuno le usa; nessuna query periodica; risultati condivisi fra gli overlay; invalidazione coerente; protezione contro le query ripetute.
- **Prima:** con il modulo Creator acceso, ogni aggiornamento dello stato degli overlay ricalcolava tutte e tre le classifiche al massimo una volta al minuto, anche senza alcun widget «Top supporter» (≈ 10 ms di query con molte righe).
- **Ora (intervento circoscritto):**
  - lo Studio passa al modulo i periodi mostrati dai widget `top-supporters` degli overlay connessi (anche dentro i gruppi; letti per revisione del documento). Senza overlay che li mostrano: nessuna query delle classifiche lunghe. La classifica della live resta in memoria come prima;
  - una sola cache per periodo (prime 10 righe), condivisa da overlay, dashboard, API e sotto-azione `creator.top_supporters`. Una voce vale finché non cambiano i dati (versione incrementata a ogni evento di supporto) e l'inizio del periodo (ora UTC). Oltre 10 righe (dashboard con `limit` più alto) la query è diretta;
  - dati cambiati: dashboard, API e sotto-azione leggono sempre il valore aggiornato. Per gli overlay una classifica si ricalcola al massimo una volta ogni 10 s per periodo (`RANKING_MIN_GAP_MS`); nel frattempo resta l'ultima e un solo compito rinviato nello Scheduler del modulo (`supporters-refresh`, nessun timer proprio, tolto allo spegnimento) porta il valore finale;
  - cancellazioni (manuali e automatiche) e cambi d'impostazioni svuotano la cache: valgono subito, anche entro i 10 s;
  - lo Studio non calcola più lo stato quando salva il documento di un overlay senza Browser Source collegati (prima lo calcolava e lo inviava a nessuno).
- **Effetto sul carico:** zero query senza widget delle classifiche lunghe; con quei widget e una raffica continua di eventi, al massimo una query ogni 10 s per periodo mostrato (prima: tutte e tre ogni 60 s, mostrate o no). I 10 s sono una scelta di implementazione, non un valore dell'approvazione: si possono cambiare.
- **Prove:** `apps/server/test/m5-supporter-rankings.test.ts` (7 test: servizio con orologio simulato e server reale con overlay collegati via WebSocket). Due mutazioni controllate a mano: calcolare sempre le classifiche lunghe fa fallire 5 test; togliere la protezione contro le query ripetute ne fa fallire 2.

### D-58 — Perimetro della release 0.3.0 (B0, decisione del proprietario, 2026-12-02)
- **Decisione:** la 0.3.0 comprende solo M1 (Core modulare), M2 (Automation Center), M3 (Chat & Moderazione), M4 (Community & Soundboard), M5 (Overlay & Creator Tools, incluso D-57).
- **Esclusi:** M6, M7 e M8 non fanno parte della 0.3.0 e non sono autorizzate; nessuna funzione delle milestone future entra nella release.
- **Conseguenza:** le parti di M8 necessarie alla release (rollback R2, compatibilità R1, piani R3/R4/R5, documenti) si fanno come interventi circoscritti dentro il perimetro M1–M5, senza funzioni nuove.
- **Autorizzato nella stessa decisione:** implementazione di R1 e R2 (proposta in RELEASE_0.3.0_R1_R2_PROPOSAL.md). Pubblicazione della 0.3.0 non autorizzata.

### D-59 — R1: automazioni tra 0.3.0 e 0.2.0 (2026-12-02)
- **Rilevamento:** `packages/shared/src/automation-compat.ts` confronta ogni azione con il catalogo della 0.2.0 pubblicata (96 sub-action, 41 trigger, generati dal tag con `scripts/v020-automation-fixture.mjs`) e con il suo comportamento letto dal codice del tag.
  - **Rifiuto del file intero da parte della 0.2.0:** tipi di sub-action o di trigger sconosciuti.
  - **Comportamento diverso:** macro; priorità diversa da 50; cooldown; Timeout/Ban/Elimina messaggio con piattaforma diversa da Twitch (nella 0.2.0 vanno sempre a Twitch); invio in chat su YouTube o Kick; trigger YouTube o con piattaforma YouTube/Kick; comandi solo YouTube/Kick; riferimenti ad azioni, comandi, timer o pianificazioni assenti; esclusione a catena.
  - **Solo estetiche:** le posizioni nell'editor.
- **Esportazione completa:** versione 1 se la 0.2.0 la eseguirebbe in modo identico, altrimenti `version: 2` con `requires: "0.3.0"`. La 0.2.0 controlla la versione prima di scrivere e rifiuta tutto (prova con la 0.2.0 vera).
- **Esportazione per la 0.2.0** (`target: "0.2.0"`): contiene solo le azioni che lì si comportano in modo identico, con versione 1 e i campi neutri tolti.
  - Se resta fuori qualcosa: 409 `compat_losses` con l'elenco, finché l'utente non conferma (`acknowledgeLosses`).
  - Se non resta nulla: 422.
  - **Nessuna conversione approssimata:** un'azione YouTube resta fuori, non diventa Twitch.
- **Esportazioni parziali** (`actionIds`): includono le azioni e macro chiamate, e i comandi, timer e pianificazioni dei trigger.
- **Import di un file versione 1** (può venire dalla 0.2.0): Timeout/Ban/Elimina messaggio **senza** piattaforma sono fissati su Twitch, come nella 0.2.0; il numero è nel risultato (`pinnedToTwitch`). Una piattaforma esplicita resta com'è. I template non sono toccati.
- **Dashboard:** prima dell'esportazione mostra l'elenco con i motivi. Scelte: «Esporta completo (solo 0.3.0)», «Esporta per 0.2.0 (N di M azioni)», «Annulla». «Esportate» appare solo dopo il download.
- **Audit:** `automation.exported` con target, versione e conteggi, senza contenuti.
- **Fuori da R1, invariato e documentato nelle note di rilascio:** le azioni già nel database aggiornato con moderazione senza piattaforma agiscono sulla piattaforma dell'evento (M3).

### D-60 — R2: rollback 0.3.0 → 0.2.0 e recupero (2026-12-02)
- **Regola:** un caso di rollback è documentato come supportato solo se un test lo prova. La prova è la 0.2.0 vera (`upgrade-check.mjs`: in locale e in umbrelOS containerizzato su amd64 e arm64) oppure vitest (`r2-rollback.test.ts`). Vitest basta per chiavi e backup perché quel codice è identico al tag `v0.2.0`.
- **Provati con la 0.2.0 vera:**
  - copia pre-migration;
  - ripristino del `.sfbak` di prima dell'aggiornamento dopo il rollback;
  - copia pre-migration mancante: database nuovo con la stessa `keys/`, poi il `.sfbak`.
- **Provati con vitest:**
  - master key ruotata dopo l'aggiornamento: dopo la copia pre-migration la cifratura resta bloccata (mismatch) e la recovery key non la sblocca. Si recupera con la copia di `keys/` oppure con il `.sfbak` e la recovery key di allora. Senza nessuna delle due resta solo lo scarto dei segreti;
  - recovery key sostituita: il rollback funziona e la recovery key va rigenerata.
- **Procedura:** nella checklist «Prima di ogni aggiornamento» entra la copia di `keys/` (ROLLBACK.md).
- **Non provati e dichiarati tali:**
  - `data/files/`, che non è nel `.sfbak`;
  - token di Twitch rinnovati;
  - interfaccia di Umbrel;
  - Mac Pro reale.

### D-61 — Decisioni casuali ripetibili nei nuovi tentativi (Step 4.4.7d, 2026-12-11)
- **Problema (B-1, I-1):** un nuovo tentativo o la ripresa dopo un riavvio rifacevano le scelte casuali. Un ramo diverso usava una chiave diversa, quindi l'effetto veniva eseguito due volte; un importo estratto di nuovo causava un falso conflitto.
- **Scelta:** registro delle decisioni per esecuzione (`RunCtx.idem.decisions`), passato ai nuovi tentativi nell'argomento riservato `__decisions`, come `__runKey`.
  - Attivo solo con `maxAttempts > 1` e fuori dal debugger.
  - Un nuovo tentativo già creato (`attempt > 1`) usa sempre il registro, anche se intanto `maxAttempts` è sceso a 1 (correzione R-2).
  - Con `maxAttempts` 1 non si scrive nulla e il comportamento non cambia.
- **Chiave del punto decisionale:** hash del percorso `<azione>:<nodo>#<occorrenza>` dalla radice. Le occorrenze si contano per genitore. Il percorso distingue:
  - iterazioni dei cicli;
  - chiamate della stessa macro da nodi o iterazioni diversi;
  - rami paralleli, perché nodi diversi danno percorsi diversi.
  - Per la scelta casuale al livello principale si usa `<azione>@top#<n>`.
  - Il percorso viaggia in `AsyncLocalStorage`, perché i rami paralleli condividono il contesto.
  - L'ordine di arrivo nel tempo non entra nella chiave.
- **Persistenza:** prima di eseguire ciò che dipende dalla decisione, l'intero registro viene scritto nella riga dell'esecuzione `running` con `json_set(args, '$.__decisions', …)`, in un'unica istruzione.
  - Se la riga non viene aggiornata o la scrittura fallisce, il nodo fallisce senza effetti; il registro in memoria si aggiorna solo dopo la scrittura.
- **Valori:** un numero estratto è un intero finito di qualsiasi grandezza, anche oltre `Number.MAX_SAFE_INTEGER`: JSON e SQLite lo conservano identico (correzione R-1). NaN e ±Infinity non entrano nel registro: il nodo fallisce senza usarli.
- **Errori senza nuova estrazione:**
  - decisione registrata non più valida, per esempio un'azione modificata tra i tentativi;
  - registro illeggibile;
  - oltre 500 decisioni per esecuzione;
  - scelta in rami paralleli con lo stesso nodo sotto lo stesso genitore (id duplicati), dove l'ordine non è ripetibile.
- **Riservatezza:** `__decisions` non è mai un argomento delle sotto-azioni. Viene tolto da nuovi avvii, API, debugger, azioni concatenate e rimessa in coda, e non compare nelle API delle esecuzioni.
- **Fonti coperte:**
  - azione con `random`;
  - `logic.group` con `random`;
  - `core.random_number`;
  - `core.random_choice`;
  - `file.read_lines` in modalità casuale. Si ripete lo stesso indice finché il numero di righe non cambia, anche se il contenuto del file è cambiato.
- **Limiti dichiarati, non coperti:**
  - `%random(a,b)%`, `%pick(a|b)%` e `random()` nelle espressioni: nessuna identità stabile per ogni chiamata;
  - `core.script`;
  - effetti e suoni casuali;
  - rami che dipendono da stato esterno: saldo, variabili globali, risposte HTTP, ora.
  - Per un valore casuale che incide su un effetto va usato `core.random_number`.
- **Limite residuo della 4.4.7, invariato:** le chiavi degli effetti (`subActionKey`) numerano le occorrenze per nodo nell'intera esecuzione. Se la stessa macro o lo stesso nodo con effetti viene raggiunto da rami paralleli, l'ordine di arrivo può cambiare tra un tentativo e l'altro. Le chiavi non sono state modificate.

### D-62 — Percorsi delle decisioni compatti, scelta per id e limite di passi condiviso (Step 4.4.7e, 2026-12-12)
Correzioni delle riserve R-3 e R-4 della review di 4.4.7 + 4.4.7d (D-61) e di un difetto distinto emerso nell'analisi: il conteggio dei passi nei rami paralleli.
- **Memoria dei percorsi (R-3):** le occorrenze e le occorrenze in corso dei nodi stavano in mappe per esecuzione con chiavi a percorso completo, quindi la memoria cresceva come passi per profondità (misurati circa 47 MB in una prova avversa). Ora ogni nodo in esecuzione ha un frame con il riferimento al genitore e i contatori dei propri figli.
  - Il percorso intero non è memorizzato: si ricompone risalendo i frame solo quando serve registrare o recuperare una decisione casuale.
  - Ogni esecuzione ha la propria radice, senza stato condiviso. I contatori vivono quanto il nodo in esecuzione e crescono con i nodi distinti, non con i passi eseguiti.
  - Un'esecuzione senza decisioni casuali non accumula percorsi.
  - Nessun hash incrementale: avrebbe aggiunto lavoro a ogni nodo senza un vantaggio misurato.
- **Compatibilità delle chiavi:** formato e semantica delle chiavi delle decisioni non cambiano (`<azione>:<nodo>#<occorrenza>` dalla radice, `<azione>@top#<n>` al livello principale). Un registro già salvato resta valido. La prova confronta il motore del commit `4526b83` con quello nuovo su cicli, macro, rami paralleli e scelta al livello principale.
- **Scelta registrata riconosciuta per id (R-4):** prima la decisione si riconosceva per posizione e id insieme, e riordinare, disattivare o rimuovere un altro figlio faceva fallire il nuovo tentativo, senza doppio effetto. Ora il figlio registrato si cerca per id tra i figli attivi.
  - Id presente una sola volta: si riusa quel figlio, anche se la posizione è cambiata.
  - Id duplicato (la validazione non lo vieta): servono posizione e id insieme, altrimenti errore.
  - Id non più presente: errore senza nuova estrazione e senza eseguire un altro figlio.
  - Vale anche per la scelta casuale al livello principale.
  - Un gruppo che non è più casuale non consulta la decisione registrata.
  - Un figlio scelto modificato tenendo lo stesso id esegue il nuovo contenuto, come ogni nodo nei nuovi tentativi.
- **Limite di passi (MAX_STEPS):** il contatore ora è uno solo per esecuzione, condiviso da macro, azioni in linea e rami paralleli.
  - Prima ogni macro lavorava su una copia e al termine riscriveva il valore nel chiamante: due macro in parallelo si sovrascrivevano (registrati circa 6000 passi invece di circa 12.000) e il limite si aggirava.
  - Controllo e incremento avvengono nello stesso tratto sincrono, senza aggiornamenti persi.
  - Limite esatto di 10.000 passi: il nodo 10.000 può essere eseguito, il 10.001 no. Il valore registrato non supera mai 10.000 (prima, al limite, 10.001).
  - Raggiunto il limite, nessun nodo parte, anche negli altri rami.
  - Ogni nuova esecuzione e ogni nuovo tentativo ha un contatore indipendente, come le azioni concatenate. Il contatore non è un limite sull'intera catena.
- **Prove:** `apps/server/test/p4-engine-limits-and-picks.test.ts`. Riserve aperte sui test, da trattare in un hardening successivo: la misura della memoria non è automatizzata nella suite; i test R-4 dipendono da `Math.random` globale e da `retryDelayMs`; alcuni test R-3 sono accoppiati alla struttura interna.
- **Aggiornamento 2026-12-17 (Step 4.4.7f, 4.4.7g, 4.4.7i).** Le voci precedenti restano invariate; questo punto registra solo lo stato successivo.
  - *Test consolidati (commit `66adecd`):* `p4-engine-limits-and-picks.test.ts`, `p4-random-decisions-fixes.test.ts`, `p4-random-decisions.test.ts` e `p4-random-retry-b1-repro.test.ts` non dipendono più da `Math.random` globale né da `retryDelayMs` brevi.
    - Il nuovo tentativo resta in coda (`retryDelayMs` 300.000) e il test lo rilascia in modo esplicito.
    - Il casuale è fissato per test; il salvataggio delle decisioni è osservato direttamente.
    - I rami paralleli si sincronizzano con cancelli espliciti invece che con attese.
    - La crescita dei percorsi (R-3) è verificata contando gli oggetti raggiungibili dallo stato per esecuzione.
  - *Riserve che restano:* la memoria reale sotto carico non è misurata in modo automatico; la prova di R-3 conta strutture, non byte.
  - *Dipendenze temporali residue*, non regressioni accertate:
    - un test di arresto in `p4-random-decisions.test.ts` tiene viva l'esecuzione con un `core.delay` di 60 s;
    - `p4-community-idempotency*.test.ts` e `p4-points-idempotency.test.ts` usano `retryDelayMs` 100, ma nell'intervallo non modificano nulla.
  - *Deduplicazione per evento dopo il cambio delle chiavi community (4.4.7i).* Prima di `d4da609` la chiave era `<op>:<eventId>:<azione>`, ora è `<op>:sa:<runKey>:<azione>:<nodo>:<n>`. Ci si è chiesti se lo stesso evento potesse produrre due esecuzioni con runKey diversi e quindi due effetti economici. Prove in `apps/server/test/p4-event-dedup.test.ts`, con bus, motore e database reali.
    - *Fatti verificati.*
      - Lo stesso `sourceId` ricevuto due volte produce un solo evento: vincolo `UNIQUE (platform, type, source_id)`, permanente.
      - La consegna al motore è at-least-once: viene ripetuta dopo un'eccezione, dopo un timeout, dopo un riavvio con consegna «processing» e con il retry manuale di una consegna «dead».
      - Ogni ripetizione è comunque fermata dall'indice unico `automation_runs_event_source` su `source = event:<eventId>:<triggerId>`: `INSERT OR IGNORE`, nessuna seconda esecuzione.
      - Verificato su: riconsegna dopo successo; errore prima della creazione; errore dopo la creazione; errore tra due trigger (si crea solo l'esecuzione mancante); riavvio prima di segnare la consegna; riavvio durante l'esecuzione (ripresa con lo stesso runKey).
      - In questi casi saldo, XP, riscatti e righe del registro restano invariati.
    - *Cambiamento di comportamento voluto, non un duplicato:* la stessa azione con due trigger che corrispondono allo stesso evento ha due esecuzioni e ora due accrediti community, come già succedeva per `points.*`. Prima di `d4da609` il secondo accredito community era scartato.
    - *Rischio teorico, riprodotto solo in condizioni artificiali:* la deduplicazione per esecuzione dura quanto la riga in `automation_runs`. La pulizia rimuove le esecuzioni concluse da più di 7 giorni, all'avvio del motore. Servono tutte queste condizioni insieme:
      - un primo tentativo di consegna crea l'esecuzione di un trigger e poi fallisce su un altro;
      - la consegna arriva a «dead»;
      - il server viene riavviato oltre 7 giorni dopo;
      - l'utente ritenta la consegna dalla dashboard.

      In questo caso l'azione già eseguita riparte con un runKey nuovo e l'effetto community si ripete; con le chiavi per evento non si sarebbe ripetuto. Il test simula in SQL gli 8 tentativi e i 7 giorni e inietta il guasto.
    - *Osservazione collaterale:* se `handleEvent` si interrompe dopo aver creato un'esecuzione, il `pump` finale non avviene e l'esecuzione resta in coda fino al `pump` successivo (altro evento, riavvio, avvio manuale, riconsegna riuscita). Comporta ritardo, non duplicati.
    - *Classificazione:* il doppio effetto per riconsegna è NON RAGGIUNGIBILE nei percorsi ordinari. Il caso «dead» più pulizia è riprodotto solo in modo artificiale e resta un rischio residuo documentato, senza correzione in questo passo.
    - *Seguito (aggiunto con lo Step 4.4.7k):* l'analisi 4.4.7j ha trovato un secondo percorso che non richiede alcun intervento: consegna «pending» con il server spento per più di 7 giorni. La pulizia avviene in `engine.start()`, prima di `bus.start()`. Entrambi i percorsi sono corretti in D-63 e verificati dai test di `p4-event-dedup.test.ts`.

### D-63 — Retention delle esecuzioni da evento condizionata alla consegna (Step 4.4.7k, 2026-12-17)
Correzione del rischio residuo registrato in D-62 (4.4.7i) e analizzato in 4.4.7j.
- **Problema:** l'unicità di `event:<eventId>:<triggerId>` (indice `automation_runs_event_source`) impedisce una seconda esecuzione dello stesso evento e trigger solo finché la riga esiste. `pruneRuns`, chiamata soltanto da `engine.start()`, eliminava le esecuzioni concluse da più di 7 giorni anche se la consegna dell'evento al motore poteva ancora essere ripetuta. Alla riconsegna, il trigger già elaborato ripartiva con un runKey nuovo e gli effetti economici si ripetevano. Due percorsi:
  - consegna «dead», riavvio oltre i 7 giorni, retry manuale dalla dashboard;
  - consegna «pending» (o «processing») con il server spento per più di 7 giorni: al riavvio la pulizia precede `bus.start()` e la riconsegna è automatica.
- **Decisione:** `pruneRuns(olderThanMs, subscriber)` non elimina un'esecuzione `event:%` se esiste una riga di `event_deliveries` per quell'evento e per `subscriber` con stato diverso da `done`.
  - La protezione copre ogni stato diverso da `done` (`pending`, `processing`, `dead` e qualsiasi stato futuro): sono gli unici da cui il bus può riconsegnare. Una consegna `done` non torna mai riconsegnabile.
  - L'id dell'evento si ricava da `source` come il tratto tra `event:` e il primo `:` successivo. È un ULID generato dal bus, quindi non contiene `:`; anche gli id dei trigger (`ID_RE`) non lo contengono.
  - La ricerca usa la chiave primaria `(event_id, subscriber)` di `event_deliveries`; la scansione esterna usa `automation_runs_finished`. Il piano è verificato da un test con `EXPLAIN QUERY PLAN`.
  - Restano invariate la pulizia delle esecuzioni manuali (`manual:`), API (`api:`), `requeue:`, `retry:` e pianificate, e quella delle esecuzioni da evento con la consegna `done` o già eliminata dal bus.
  - Conservare la riga del primo tentativo basta: l'indice unico vale solo per le origini `event:`.
  - Non cambiano runKey, chiavi del ledger, registro delle decisioni né semantica dei nuovi tentativi.
- **Dipendenza esplicita:** il modulo Automation legge la tabella `event_deliveries` del bus, nello stesso database. Lo schema del bus è migrato prima dell'avvio dei moduli. Il nome del sottoscrittore (`AUTOMATION_SUBSCRIBER`) ora è definito in `engine.ts` e `module.ts` lo riesporta: stesso valore e stessa API, nessun import circolare, nessuna stringa duplicata.
- **Alternative scartate:**
  - *Registro dedicato evento×trigger (B):* stesse garanzie, ma con una tabella, una migrazione, un backfill e una pulizia legata alla stessa condizione.
  - *runKey derivato da evento e trigger (C):* deduplica gli effetti del ledger, non l'esecuzione. Messaggi, overlay, richieste HTTP e `add_points` con `once: false` si ripeterebbero, e un ramo casuale potrebbe cambiare perché il registro delle decisioni andrebbe perso.
- **Crescita dei dati:** una consegna non conclusa trattiene tutte le esecuzioni da evento di quell'evento, una per trigger elaborato, non una sola. Prova misurata: 4 eventi con 5 trigger ciascuno (20 esecuzioni); con 3 consegne non concluse («dead», «processing», «pending») restano 15 esecuzioni e vengono eliminate solo le 5 dell'evento con la consegna `done`. Quando le consegne diventano `done`, alla pulizia successiva vengono eliminate tutte e 15.
  - Le consegne «dead» non vengono mai eliminate dal bus: le loro esecuzioni restano finché la consegna non è ritentata con successo.
  - Non è previsto alcun limite, perché riaprirebbe la regressione.
- **Prerequisito dello schema del bus:** `pruneRuns` richiede la tabella `event_deliveries`. Senza la tabella la query fallisce («no such table»): non c'è un ripiego silenzioso, ed è voluto.
  - Nell'applicazione la condizione è garantita dall'ordine delle migrazioni: in `app.ts` `EVENT_BUS_MIGRATIONS` precede quelle dei moduli e `migrate()` termina prima di `engine.start()`.
  - Un uso dello store fuori dall'applicazione (test o strumenti con le sole `AUTOMATION_MIGRATIONS`) che chiami `pruneRuns` deve inizializzare anche lo schema del bus. Oggi nessun uso del genere chiama `pruneRuns`.
- **Nessuna migrazione e nessun nuovo timer:** la pulizia resta all'avvio del motore.
- **Compatibilità con le installazioni esistenti e con la 0.3.0:**
  - *Schema SQLite:* invariato. Nessuna migrazione, nessuna tabella o indice nuovi. I database esistenti si aprono senza modifiche (provato da T10). La compatibilità dello schema con la 0.3.0 è dedotta da questa assenza di modifiche.
  - *Downgrade reale alla 0.3.0:* non verificato. Non si dichiara una compatibilità completa a runtime con il ritorno alla 0.3.0, che non applica questa protezione e torna alla pulizia precedente.
- **Limiti:**
  - Le esecuzioni già eliminate prima di questa correzione non si possono recuperare: una consegna «dead» antica, ritentata dopo l'aggiornamento, può ancora ripetere l'effetto.
  - La deduplicazione resta legata all'id del trigger. Un trigger rimosso e riaggiunto, un'azione duplicata, un import in modalità copia o una `PUT` via API senza id producono un id nuovo. Una consegna non conclusa riconsegnata dopo quella modifica crea un'esecuzione per il nuovo trigger. Le modifiche dalla dashboard (lista e Flow Editor) e il ripristino di una versione conservano gli id.
  - Il `requeue` manuale di un'esecuzione resta un nuovo avvio esplicito, con un runKey nuovo.
- **Prove:** `apps/server/test/p4-event-dedup.test.ts`, test da T1 a T13, piano della query e compatibilità con un database esistente.
  - T1, T2 e T3 riproducono i percorsi con un riavvio reale del server.
  - Con la protezione rimossa (mutazione su copia), T2 e T3 osservano il doppio effetto e T1 la perdita dell'esecuzione.
  - Altre mutazioni intercettate: protezione solo per «dead», nessun filtro sul sottoscrittore, protezione anche con la consegna `done`, nessuna protezione per «pending».

## Inventario degli oggetti virtuali (Fase 4, Step 4.5)

Decisioni D-64–D-74, approvate dal proprietario il 2026-12-17 (Step 4.5.1), dopo le analisi 4.5.0 e 4.5.0a, con le precisazioni dello Step 4.5.1a. **Nessuna è ancora implementata** e nessun test citato qui esiste ancora. Tutto vive nel modulo facoltativo `community` (spento per impostazione predefinita, D-39): nessun nuovo modulo, timer o dipendenza.

### D-64 — Catalogo, saldi per scadenza, operazioni e movimenti in sola aggiunta
- **Scelta:** modello ibrido con quattro tabelle nuove (migrazione `community/0003_inventory`, solo aggiunte): catalogo, saldo per utente, oggetto e scadenza, operazioni, movimenti (una riga per lotto toccato). Operazione, movimenti e saldi cambiano nella stessa transazione.
- **Alternative scartate:** un solo saldo per utente e oggetto (non regge scadenze diverse); lotti di acquisizione senza registro (perde lo storico); registro con saldo sempre ricalcolato (lento, deve ricostruire i lotti).
- **Schema di riferimento** (i dettagli si fissano nello Step 4.5.2):

```sql
CREATE TABLE community_inventory_items (
  id TEXT PRIMARY KEY, name_key TEXT NOT NULL UNIQUE,
  def TEXT NOT NULL CHECK (json_valid(def)), archived_at INTEGER
);
CREATE TABLE community_inventory (
  user TEXT NOT NULL COLLATE NOCASE, item_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 1000000),
  PRIMARY KEY (user, item_id, expires_at)
);
CREATE INDEX community_inventory_item ON community_inventory(item_id);
CREATE INDEX community_inventory_expiry ON community_inventory(expires_at) WHERE expires_at > 0;
CREATE TABLE community_inventory_ops (
  id TEXT PRIMARY KEY, idem_key TEXT UNIQUE, fingerprint TEXT,   -- NULL solo per le scadenze
  kind TEXT NOT NULL CHECK (kind IN ('grant','purchase','use','transfer','expire','revoke')),
  ref TEXT, actor TEXT, reason TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL CHECK (json_valid(result)), created_at INTEGER NOT NULL
);
CREATE INDEX community_inventory_ops_ref ON community_inventory_ops(ref) WHERE ref IS NOT NULL;
CREATE TABLE community_inventory_moves (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, op_id TEXT NOT NULL REFERENCES community_inventory_ops(id),
  user TEXT NOT NULL COLLATE NOCASE, item_id TEXT NOT NULL, item_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL, delta INTEGER NOT NULL CHECK (delta <> 0),
  lot_after INTEGER NOT NULL CHECK (lot_after >= 0), created_at INTEGER NOT NULL
);
CREATE INDEX community_inventory_moves_user ON community_inventory_moves(user, seq);
CREATE INDEX community_inventory_moves_item ON community_inventory_moves(item_id, seq);
CREATE INDEX community_inventory_moves_op ON community_inventory_moves(op_id);
```

- **Integrità (`inventoryVerify()`):**
  - per ogni utente, oggetto e scadenza, la somma dei movimenti è la quantità del lotto (0 se la riga manca);
  - ogni `lot_after` coincide con il saldo progressivo del suo lotto, in ordine di `seq`, e quel saldo non va mai sotto zero;
  - ogni operazione ha almeno una riga di movimento e ogni riga ha la sua operazione;
  - nei trasferimenti uscite ed entrate coincidono per scadenza, stesso oggetto, utenti diversi;
  - le righe di scadenza sono solo negative e riguardano lotti con `expires_at > 0` già superato.
- **Numeri:** quantità, TTL, timestamp e somme sono interi rappresentabili senza perdita di precisione (`Number.isSafeInteger`; i timestamp entro `MAX_TIME_MS`).
- **Limiti:** quantità di un lotto e saldo complessivo di utente e oggetto (tutti i lotti) si controllano entrambi; massimo 1.000.000 (o `maxPerUser`, D-66). Per operazione: assegnazione da 1 a 10.000; trasferimento da 1 a 100; consumo tramite chat da 1 a 100. Limiti ulteriori richiedono approvazione.
- **Crescita:** operazioni e movimenti non si eliminano (come il registro dei punti, D-45 Q1).

### D-65 — Scadenze lazy, senza timer
- **Unità:** millisecondi UTC interi; `expires_at = 0` significa senza scadenza.
- **Confine:** disponibile se `expires_at = 0` oppure `expires_at > now`; a `now = expires_at` è scaduto. Un solo `now` per transazione.
- **Letture:** filtrano sempre le scadenze; non dipendono dal fatto che la scadenza sia già stata materializzata.
- **Consumo:** ordine `expires_at = 0, expires_at ASC` (prima ciò che scade prima, i senza scadenza per ultimi). Il trasferimento conserva la scadenza di ogni lotto.
- **Assegnazioni:** nessuna può creare una quantità già scaduta (scadenza assoluta `<= now` rifiutata, TTL positivo).
- **Materializzazione:** un'operazione `expire` (senza chiave di idempotenza) con i suoi movimenti e la rimozione del lotto, in un'unica transazione. Avviene durante le scritture sulla stessa coppia utente-oggetto e all'avvio del modulo, in transazioni a blocchi (500 lotti).
- **Perché senza chiave:** una chiave `expire:<utente>:<oggetto>:<scadenza>` poteva ripetersi (orologio spostato indietro, stessa scadenza riassegnata) e bloccare per sempre la coppia utente-oggetto. La rimozione del lotto nella stessa transazione basta.
- **Orologio spostato indietro:** i lotti già materializzati non tornano; quelli non ancora materializzati tornano disponibili. Limite accettato.
- **Da misurare:** il costo della pulizia all'avvio su database grandi (lineare nei lotti scaduti, non ancora misurato).

### D-66 — Catalogo archiviabile
- **Campi:** nome, descrizione, icona, `enabled`, `transferable` (falso per impostazione predefinita), `maxPerUser` (0 = 1.000.000), `ttlSec` (assente = non scade; vale solo per le assegnazioni successive). Massimo 300 oggetti complessivi, **compresi gli archiviati**: l'archiviazione non libera un posto.
- **Id:** generati solo dal server, mai riutilizzati. Nessuna eliminazione fisica: solo archiviazione, rifiutata se un premio cita l'oggetto.
- **Nomi:** unici su `name_key` = NFKC, spazi compattati e rimossi ai bordi, minuscole (`toLowerCase`, indipendente dalla lingua del sistema). **Nella 0.4.0 i nomi degli oggetti archiviati restano riservati.**
- **Restrizioni sui nomi:** solo quelle necessarie: nome non vuoto, nessun carattere di controllo, e non può terminare con uno spazio seguito da un numero intero (serve a `!use <nome> [n]`, D-70). I caratteri simili di alfabeti diversi (omografi) non sono rilevati.
- **Risoluzione di un riferimento:** prima l'id esatto, poi `name_key`.
- **Oggetto disattivato o archiviato:** bloccati assegnazione, acquisto, uso e trasferimento; consentiti consultazione (marcato «non attivo»), revoca amministrativa e scadenza. `has_item` risponde falso.
- **`maxPerUser` ridotto sotto un saldo:** nessuna confisca; si rifiutano le nuove entrate finché il saldo non scende; uso e uscite restano possibili.

### D-67 — Premi inventario: esclusivi, atomici, non rimborsabili dopo la consegna
- **Premio:** nuovo `fulfil.kind = 'items'` con `grants` (da 1 a 5 oggetti diversi). `grants` è ammesso solo con `items`: nessun premio misto con azione o suono. I premi esistenti non cambiano.
- **Atomicità:** controlli sugli oggetti, addebito, riscatto, assegnazione ed evasione in una sola transazione, in questo ordine; se un controllo fallisce non si addebita nulla. Il riscatto nasce evaso e `fulfilAutomatic` non interviene. Un oggetto disattivato, archiviato o oltre `maxPerUser` annulla l'acquisto.
- **Nessun rimborso** ordinario o automatico dopo la consegna: errore 409 `items_delivered`. La decisione si basa sui dati immutabili del riscatto (operazioni con `ref` = id del riscatto), non sulla configurazione corrente del premio. Modificare il premio, disattivare o archiviare l'oggetto, trasferire o far scadere non cambia nulla.
- **Nessuna nuova evasione:** un riscatto inventario non può essere evaso di nuovo tramite endpoint o sub-action (oggi nessuna sub-action evade riscatti).
- **Rettifiche:** esplicite e tracciate (revoca degli oggetti, D-69; punti con la rettifica esistente), con motivo e riferimento al riscatto. Non liberano scorte né limiti per utente.
- **Avviso:** la dashboard comunica chiaramente la non rimborsabilità dei premi inventario.
- **Conferma per gli acquisti da chat:** prima dell'addebito serve una conferma esplicita. Il meccanismo si progetta nello Step 4.5.7, senza nuovi timer. Requisiti: la conferma è legata all'identità completa `piattaforma:login` dell'acquirente e alla specifica offerta; una conferma ripetuta non genera un secondo acquisto; se prezzo o contenuto del premio cambiano prima della conferma, si conferma di nuovo. I premi tradizionali non cambiano.
- **Blocco fino alla conferma:** l'unico percorso d'acquisto oggi è la sub-action `community.buy` (usata da `!buy`). Finché il requisito qui sopra non è soddisfatto, `community.buy` rifiuta i premi `items` senza addebito, quindi nessuna automazione può acquistarli. Il trattamento delle invocazioni non originate dalla chat si definisce nello Step 4.5.7.
- **Evento `community_redemption`:** resta, e non cambia la natura atomica e definitiva del riscatto. La pubblicazione avviene dopo il commit e un suo fallimento non può far apparire fallito un acquisto già registrato.
- **Alternative scartate:** rimborso di quantità equivalenti (può togliere oggetti di un altro acquisto); provenienza tracciata per unità (complessa e segue i trasferimenti verso terzi).

### D-68 — Cinque sub-action Community; trasferimenti solo tramite automazioni (applica D-45 Q3)

| Sub-action | Parametri | Argomenti restituiti | Chiave |
|---|---|---|---|
| `community.give_item` | `user`, `item`, `quantity` (1), `expiresInSec` facoltativo, `reason` | `itemOk`, `itemDuplicate`, `itemError`, `itemQuantity`, `inventoryItemName` | `invgive:` + chiave del nodo |
| `community.use_item` | `user`, `item`, `quantity` (1) | `useOk`, `useDuplicate`, `useError`, `itemQuantity` | `invuse:` + chiave del nodo |
| `community.transfer_item` | `from`, `to`, `item`, `quantity` | `itemTransferOk`, `itemTransferDuplicate`, `itemTransferError` | `invxfer:` + chiave del nodo |
| `community.get_inventory` | `user`, `into` (`inventory`), `limit` (10) | `<into>Text`, `<into>Count`, `<into>N`, `<into>NQuantity` | sola lettura |
| `community.has_item` | `user`, `item`, `quantity` (1) | `hasItem`, `itemQuantity` | sola lettura |

- **Errori:** `not_found`, `disabled`, `invalid`, `insufficient`, `limit`, `blocked`, `not_transferable`, `conflict`.
- **Argomenti:** le nuove sub-action usano `inventoryItemName`, perché `itemName` è già impostato da `community.buy`; gli argomenti esistenti non si rinominano. Nello Step 4.5.5 si verifica l'intero insieme dei nuovi argomenti contro il catalogo esistente. Un'esecuzione successiva della stessa sub-action sovrascrive i propri argomenti, secondo la semantica attuale del motore.
- **Trasferimento, limiti:** stessa piattaforma; destinatario già noto; al massimo 100 unità; oggetto `transferable`; limite del destinatario; mittente e destinatario non bloccati; mai verso sé stessi (confronto senza maiuscole). Uscita ed entrata sono una sola operazione. Nessun limite giornaliero nella 0.4.0.
- **Nessuna rotta API e nessuna operazione dalla dashboard per trasferire.**
- **Confine di autorizzazione:** le automazioni configurate dall'amministratore. Quelle esposte agli spettatori non devono permettere di scegliere un mittente diverso dalla propria identità, salvo un comportamento amministrativo configurato esplicitamente.
- **Audit:** l'operazione registra mittente, destinatario, azione ed esecuzione; in più una voce nel log di audit.
- **Fuori perimetro:** `points.transfer` non ha limiti né controllo di conflitto sulla chiave. È un problema separato, da valutare, che non blocca l'inventario.

### D-69 — Assegnazioni e revoche amministrative tracciate
- **Richiedono:** permesso `community:adjust` (regola esplicita in `permissions.ts`), motivo obbligatorio (3–300 caratteri), identificazione dell'attore, chiave idempotente, e riferimento facoltativo all'operazione o al riscatto originale.
- **Assegnazione:** nuova acquisizione, con il TTL del catalogo o una scadenza assoluta futura. **Revoca:** toglie quantità disponibili, mai sotto zero.
- **Uso per conto dell'utente:** distinto dalla revoca. Richiede `community:adjust`, motivo, attore autenticato, chiave idempotente e audit; rispetta le quantità disponibili e, dopo il commit, emette `community_item_used` (D-70). La revoca non genera eventi di consumo.
- **Utenti bloccati:** la revoca resta consentita (anche come nuovo tentativo), con permessi e audit, per poter gestire il loro inventario; assegnazione e uso per conto sono rifiutati.
- Non sono un rimborso automatico e non modificano i movimenti originali: aggiungono nuovi movimenti.
- **Compensazione automatica** di un'operazione: fuori perimetro.
- **API interne:** elenco oggetti in `GET /api/v1/community` (`community:read`), salvataggio e archiviazione del catalogo (`community:write`), inventario di un utente e storico dei movimenti (`community:read`), rettifiche sotto il profilo utente (`community:adjust`). Nessuno scope External API (L-6) e nessun permesso nuovo.
- **Interfaccia:** dentro `CommunityPage` (L-3). La dashboard genera l'id della richiesta con `crypto.getRandomValues` (`randomUUID` non esiste su HTTP in LAN).

### D-70 — Comandi di chat disattivati e evento `community_item_used`
- **Comandi:** `!inv` e `!use <nome> [n]`, installati **disattivati**. Cooldown per utente: 10 s e 5 s. Risposte di al massimo 200 caratteri («+N altri»), con messaggi d'errore fissi che non ripetono il testo dell'utente.
- **Parsing di `!use`:** un solo token è sempre il nome. Con più token, l'ultimo è la quantità se è un intero (solo cifre ASCII `0`–`9`), altrimenti fa parte del nome. Il resto del testo è il nome. Quantità predefinita 1, massimo 100.

| Testo | Nome | Quantità |
|---|---|---|
| `!use pozione` | `pozione` | 1 |
| `!use pozione rossa 2` | `pozione rossa` | 2 |
| `!use 2024` | `2024` | 1 |
| `!use 2024 3` | `2024` | 3 |
| `!use pozione 0` · `!use pozione 101` | — | errore di quantità, senza consumo |
| `!use pozione -1` · `!use pozione 2.5` | tutto il testo | 1 (di norma `not_found`) |
| `!use` | — | errore fisso, senza consumo |

  La restrizione sui nomi (D-66) usa la stessa definizione di intero: `Anno 2024` non è un nome ammesso, `2024` e `3 stelle` sì.
- **Identità:** quella completa `piattaforma:login` del mittente reale, mai presa dal testo del comando; il solo login non basta e per questi comandi non c'è ripiego su Twitch. Le identità di piattaforme diverse restano separate.
- **Evento:** solo per l'operazione «usa» (sub-action, chat, «usa per conto» dalla dashboard con gli stessi requisiti di D-69); mai per revoca, scadenza o trasferimento. `sourceId = use:<opId>`. Pubblicato dopo il commit, con filtro per oggetto. Il payload contiene `userKey` e `sourcePlatform`, così un'azione collegata agisce sull'utente della piattaforma giusta.
- **Ripubblicazione:** il nuovo tentativo di un consumo riuscito può ripubblicare l'evento, ma con il payload e l'origine salvati alla prima esecuzione, senza ripetere il consumo, senza azzerare la catena, e con la deduplicazione del bus su `sourceId`.
- **Rifiuto di sicurezza:** un nuovo tentativo rifiutato (autorizzazione o blocco) non ripubblica l'evento.
- **Fallimento della pubblicazione:** il consumo resta registrato e non va dichiarato annullato. Senza un nuovo tentativo l'evento può andare perso (crash tra commit e pubblicazione), come per gli altri eventi community.
- **Cicli:** valgono le protezioni esistenti (un'azione non riattiva sé stessa, catena di 16, sospensione a 4 livelli, budget di 256 esecuzioni per radice). Il budget per radice è in memoria e si azzera al riavvio; la profondità della catena viaggia con l'evento.

### D-71 — Decisioni L della Fase 4 (recuperate dalla sessione originale del 2026-12-10)
Registrate ora; il loro contenuto non cambia.
- **L-1 — non approvata:** nessun tick periodico e nessuna eccezione a D-39.
- **L-2:** spettatore attivo = utente che ha scritto in chat negli ultimi N minuti, usando `automation_chatters`; nessun nuovo permesso OAuth.
  - *Nota:* questa definizione vale per le funzioni basate su `automation_chatters`. I punti per permanenza dello Step 4.4.2 usano un modello diverso e proprio (`community_live`, `community_presence`, accredito lazy tra due messaggi; M4_ARCHITECTURE § 3.4).
- **L-3:** interfaccia minima indispensabile in `CommunityPage`; pagine dedicate rinviate alla Fase 8.
- **L-4:** inventario con quantità, scadenza facoltativa e consumo tramite dashboard, sub-action o comando. Trasferimenti tra utenti solo tramite automazioni.
- **L-5:** il widget saldo mostra solo l'utente configurato esplicitamente; non usa automaticamente l'ultimo spettatore che ha interagito.
- **L-6:** scope dell'API esterna per il Loyalty rinviati alla Fase 7.

### D-72 — Oggetti esclusivamente virtuali
- Gli oggetti si possono acquistare nello shop con punti virtuali, **mai con denaro reale**, e **non si convertono** in punti né in denaro. Nessun cash-out, deposito o prelievo (coerente con D-39 e D-40, che restano invariate).

### D-73 — Idempotenza obbligatoria per operazione
- **Tabella delle operazioni** (D-64): chiave univoca, fingerprint SHA-256 di un JSON canonico, esito originale persistito. Nessun `once:false` per le nuove operazioni che modificano.
- **Sicurezza prima di tutto:** autenticazione e autorizzazione (compreso il blocco dell'utente) precedono la restituzione di qualsiasi esito. Poi si cerca il duplicato, **prima** dei controlli sullo stato corrente di oggetto e saldo.
- **Utente bloccato:** il blocco precede l'esito salvato. Ripetendo un'operazione riuscita dopo il blocco si ottiene `blocked`: nessun esito divulgato, nessun nuovo movimento, operazione originale immutata, nessun evento ripubblicato. Dopo lo sblocco, la stessa richiesta autorizzata restituisce l'esito originale con `Duplicate=true`. Nei trasferimenti il controllo riguarda entrambe le parti. La revoca amministrativa (D-69) non è soggetta al blocco.
- **Blocco e disattivazione sono diversi:** un oggetto disattivato o archiviato non impedisce il recupero autorizzato dell'esito originale.
- **Chiavi amministrative** (`invadm:<requestId>`): l'operazione conserva l'identificativo dell'account che l'ha creata. La stessa chiave usata da un altro attore dà `conflict`, senza effetti e senza esito.
- **Altre chiavi:** `invbuy:<idRiscatto>`; per le sub-action `<prefisso>:sa:<runKey>:<azione>:<nodo>:<n>`. Caso peggiore 159 caratteri; oltre 200 si rifiuta, **mai** si tronca.
- **Fingerprint:** tipo di operazione, utenti in minuscolo, riferimento all'oggetto come richiesto (normalizzato), quantità, `expiresInSec` e `expiresAt` in campi distinti, come passati. Per le rettifiche amministrative anche motivo e riferimento. Esclusi nome visualizzato, TTL del catalogo e, per le sub-action, il testo del motivo (può contenere variabili).
- **Esito:** stessa chiave e stesso fingerprint restituiscono quello salvato (oggetto e nome di allora, quantità, lotti con scadenze assolute, saldi): nessun ricalcolo del TTL, nessun fallimento per rinomina, disattivazione o saldo cambiato dopo. Fingerprint diverso: `conflict`.
- **Errori di dominio:** non sono persistiti come operazioni riuscite; un tentativo successivo rivaluta.
- **Limite ereditato (D-61):** in rami paralleli che usano lo stesso nodo le occorrenze possono scambiarsi tra i tentativi: nessun doppio effetto, ma un `conflict` e un effetto può mancare.

### D-74 — Rollback 0.4.0 → 0.3.0 solo con immagine e dati precedenti
- Lo schema è additivo, ma questo **non** significa compatibilità con il migratore della 0.3.0: secondo la lettura del codice, la 0.3.0 rifiuta un database con migrazioni sconosciute (anche a modulo spento) e un backup più recente. Vale già per le migrazioni della 0.4.0 precedenti all'inventario; la voce «schema» di D-63 riguarda solo la modifica di D-63.
- **Rollback:** immagine precedente **e** copia pre-migration o backup `.sfbak` di prima dell'aggiornamento. I dati creati dopo il backup non ci saranno.
- **Vietato** forzare il downgrade cancellando righe da `schema_migrations`: la 0.3.0 addebiterebbe i premi `items` senza consegnarli e, salvandoli, ne perderebbe la configurazione.
- **Il downgrade reale non è stato eseguito né verificato.** L'aggiornamento di `ROLLBACK.md` è **obbligatorio** nello Step 4.5.9, prima della pubblicazione della 0.4.0.

### Prove richieste per D-64–D-74 (non ancora implementate)
- **Schema e integrità:** migrazione su database popolato; invariante con saldi progressivi `lot_after`; limiti per lotto e complessivi; scadenze già trascorse rifiutate.
- **Concorrenza:** 50 usi e trasferimenti paralleli sullo stesso lotto senza negativi né doppi consumi; riscatti paralleli con scorta e `maxPerUser`.
- **Idempotenza:** stessa chiave dopo rinomina, disattivazione, cambio di saldo e TTL; fingerprint diverso; motivo o riferimento diverso; conflitto tra attori amministrativi; riavvio reale; chiavi di 159 e oltre 200 caratteri; rami paralleli.
- **Blocco e idempotenza:** operazione riuscita, blocco, retry `blocked` senza esito, movimenti o eventi; sblocco e retry con `Duplicate=true`; trasferimento con mittente o destinatario bloccato; revoca su utente bloccato; oggetto disattivato che non impedisce il recupero.
- **Conferma d'acquisto:** premi `items` rifiutati da `community.buy` prima della conferma; identità completa e offerta specifica; conferma ripetuta; prezzo o contenuto cambiato.
- **Limiti e argomenti:** 300 oggetti con gli archiviati; 10.000, 100 e 1.000.000 ai confini; nessuna collisione tra gli argomenti; ogni riga della tabella di `!use`.
- **Shop:** nessun addebito senza consegna; 409 `items_delivered`, anche con premio modificato e oggetto archiviato; nuova evasione impossibile; pubblicazione fallita dopo un commit riuscito.
- **Scadenze:** confine esatto, più lotti, trasferimento, orologio avanti e indietro, riacquisizione con la stessa scadenza; costo della pulizia su 100.000 righe misurato.
- **Eventi e chat:** ripubblicazione con payload e origine originali; cicli sulla stessa azione e in catena A↔B; parsing di `!use`; isolamento delle identità tra piattaforme.
- **Compatibilità:** elenco di migrazioni della 0.3.0 su un database 0.4.0 → `MigrationError` (simulazione, non un downgrade reale).
- **Unicode:** nomi equivalenti in forma composta e scomposta, maiuscole non ASCII.

## Inventario: decisioni complementari (Step 4.5.9)

Registrate il 2026-12-22, in sola aggiunta: D-64–D-74 restano come approvate. La frase iniziale di quella sezione («Nessuna è ancora implementata») descrive il 2026-12-17: da allora le decisioni sono state implementate negli Step 4.5.2–4.5.8. **Nessuna versione pubblicata le contiene ancora.** D-75, D-76 e D-77 sono state approvate dal proprietario con lo Step 4.5.8b. D-78 e D-79 mettono per iscritto due scelte già approvate e implementate nello Step 4.5.7, che D-67 e D-70 rinviavano o davano per implicite.

### D-75 — Lettura dei lotti attuali di un oggetto
- **Rotta interna:** `GET /api/v1/community/profiles/:user/inventory/:itemId/lots`, permesso `community:read`. Nessuno scope External API (L-6).
- **Fonte:** lettura diretta dei saldi (`community_inventory`), mai ricostruzione dalla cronologia.
- **`asOf`:** ogni risposta usa un solo istante, restituito al client; tutti i lotti di quella risposta sono valutati rispetto a esso. Confine esclusivo come in D-65: a `asOf = expiresAt` il lotto è già scaduto e non compare.
- **Pagine:** 50 lotti, al massimo 200. Ordine FEFO, con il lotto senza scadenza per ultimo.
- **Sola lettura:** nessuna scrittura e nessuna materializzazione delle scadenze.
- **Limite dichiarato:** tra una pagina e l'altra non c'è un'istantanea immutabile. Ogni pagina ha il proprio `asOf` e può riflettere modifiche avvenute nel frattempo.
- **Compatibilità:** rotta aggiuntiva; il contratto precedente dell'inventario di un profilo non cambia.

### D-76 — Recupero delle rettifiche amministrative dall'esito incerto
- **Problema:** se la risposta a una rettifica si perde, l'operatore non sa se è stata eseguita; ripeterla con un nuovo identificativo potrebbe raddoppiarla.
- **Scelta:** la dashboard conserva la richiesta in `sessionStorage` **prima** dell'invio, con `requestId` e parametri congelati. Mai `localStorage`.
- **Isolamento:** per account dell'operatore e per origine della pagina.
- **Nuovo tentativo:** solo esplicito e sempre con la stessa richiesta; nessun tentativo automatico. L'idempotenza del server (D-73) impedisce il doppio effetto.
- **Eliminazione:** appena l'esito è definitivo. Al logout, alla fine della sessione o al cambio di account si eliminano le richieste degli altri, con un avviso se erano ancora da chiarire.
- **Abbandono:** esplicito. Elimina solo il promemoria locale: **non annulla** un'operazione che il server avesse già registrato.
- **Storage non disponibile:** la richiesta parte solo dopo un secondo consenso esplicito dell'operatore.
- **Limiti accettati:**
  - il motivo è conservato in chiaro, perché fa parte dell'impronta della richiesta; il browser può scrivere `sessionStorage` su disco;
  - la dashboard non conosce un identificativo di sessione, quindi l'isolamento è per account e non per sessione;
  - l'isolamento tra schede dello stesso amministratore non è completo (una scheda duplicata può ricevere una copia dello storage).

### D-77 — Nessun acquisto amministrativo dalla dashboard
- La dashboard è uno strumento amministrativo: configura premi e catalogo, consulta e rettifica. **Non acquista.**
- Gli acquisti di premi inventario avvengono solo dalla chat, con l'identità autentica dello spettatore e la conferma esplicita (D-67, D-78).
- Nessun endpoint di acquisto amministrativo e nessun acquisto per conto di uno spettatore. Per dare un oggetto si usa l'assegnazione tracciata (D-69), che non addebita punti e non crea un riscatto.
- Un portale per gli spettatori è rinviato e richiede una decisione propria.

### D-78 — Offerte di acquisto casuali in memoria (modello A)
Completa D-67, che rinviava il meccanismo di conferma allo Step 4.5.7.
- **Codice:** 96 bit dal generatore crittografico di Node, in base64url (16 caratteri). Non deriva da dati pubblici né dal numero di acquisti.
- **Validità:** 120 secondi. Al massimo 1000 offerte in tutto e una per coppia spettatore/premio: la nuova invalida la precedente. Nessun timer: la scadenza si valuta alla lettura; quando manca spazio si tolgono le scadute, poi la più vecchia.
- **Legame:** identità completa `piattaforma:login`, premio e condizioni mostrate. Se le condizioni cambiano, nessun addebito e serve una nuova conferma.
- **Non è una prenotazione:** punti, scorte, limiti e oggetti si verificano al momento della conferma.
- **Solo in memoria:** le offerte pendenti si perdono al riavvio e il loro codice non vale più. Limite accettato: nessun addebito è avvenuto, basta chiedere una nuova offerta.
- **Acquisti completati:** persistenti, con chiave `invc:<codice>`. La stessa conferma restituisce l'esito originale anche dopo la scadenza o un riavvio, senza un secondo addebito.
- **Chat:** l'offerta contiene prezzo, oggetti, avviso di non rimborsabilità e sintassi, e non si accorcia mai. Se non sta in 200 caratteri è rifiutata con un errore.
- **Invocazioni non originate dalla chat autentica:** `community.buy` continua a rifiutare i premi `items`, senza addebito.

### D-79 — Provenienza persistita di `community_item_used`
Precisa la «ripubblicazione con l'origine salvata» di D-70.
- **Cosa si salva:** con il risultato del consumo, nella stessa transazione, la provenienza della run (`chain`, `root`, `actor`). Mai letta dagli argomenti dell'automazione.
- **Ripubblicazione:** usa la provenienza salvata, quindi un nuovo tentativo non azzera la catena e non acquisisce l'autorità di chi ritenta.
- **Proprietario e attore sono distinti:** `userKey` e `sourcePlatform` indicano di chi è l'oggetto, non con quale autorità agisce la run.
- **Operazioni senza provenienza:** ripubblicate come `system:unverified`, cioè senza autorità.
- **Riservatezza:** la provenienza è un dato interno; non compare nelle API, nel payload dell'evento né negli argomenti.
- **Nessun outbox:** se il processo si ferma tra il commit e la pubblicazione, e nessuno ritenta, l'evento è perso mentre il consumo resta. Limite accettato, già in D-70.

## Decisioni della Fase 4.6 — Channel Points e Community (approvate il 2026-12-22)

> Le decisioni D-80…D-88 sono approvate. **Approvato non vuol dire realizzato:** ogni voce indica cosa esiste dallo Step 4.6.1 (schema, configurazione e API interne) e cosa manca ancora. Dallo Step 4.6.2d i collegamenti si possono attivare, solo con una richiesta esplicita; il comportamento è provato con un server Twitch simulato.
>
> Termini: la **ricompensa** è quella dei Channel Points su Twitch; il **premio** e il suo riscatto sono dello Shop (D-67); l'**oggetto** è dell'inventario (D-64); il **collegamento** lega una ricompensa a un oggetto o a un'azione.

### D-80 — Channel Points verso inventario e automazioni, nessuna conversione
- Un collegamento consegna un oggetto dell'inventario (`inventory`) oppure avvia un'azione scelta dall'utente (`action`).
- **Nessuna nuova conversione** dei Channel Points in punti Loyalty o XP. Il bonus Loyalty già esistente per l'evento `channel_points` resta com'è.
- **Realizzato (4.6.1, 4.6.2b, 4.6.2d):** configurazione, consegna e avvio.

### D-81 — Identità canonica del riscatto
- Un riscatto è identificato da `(platform, broadcaster_id, redemption_id)`. Il `sourceId` degli eventi non cambia: la deduplicazione semantica è del registro, non dell'Event Bus.
- `active_since` delimita i riscatti di competenza del collegamento.
- La futura chiave dell'inventario dipende solo dall'identità canonica: mai da collegamento, esecuzione, oggetto, quantità o versione della configurazione. Trovare la chiave non basta: si verifica che l'operazione corrisponda alla consegna prevista.
- **Realizzato (4.6.1, 4.6.2b, 4.6.2d):** chiave del registro e dell'inventario. `active_since` è l'istante dell'ultima attivazione esplicita: un riscatto precedente è rifiutato.

### D-82 — Due tabelle persistenti e registro non eliminabile
- `community_reward_links` (collegamenti) e `community_reward_redemptions` (registro). Solo aggiunte, nella migrazione `community/0004_channel_rewards`; vale D-74, nessun downgrade sul posto.
- Un collegamento si archivia e non si elimina; una ricompensa ha al massimo un collegamento non archiviato. Nessuna API o pulizia elimina righe del registro.
- Il registro tiene distinti lo stato locale (autorevole), l'ultimo stato visto su Twitch e l'intenzione remota non confermata.
- La configurazione applicata si fissa all'acquisizione: le modifiche valgono per i riscatti successivi.
- Non si salvano testo dello spettatore, token o risposte HTTP.
- **Realizzato (4.6.1, 4.6.2b, 4.6.2d):** schema, vincoli, acquisizione dagli eventi e tutti gli stati, `started` compreso.

### D-83 — Registro e consegna nella stessa transazione
- La riga del registro e l'operazione dell'inventario si confermano o si annullano insieme. L'atomicità va verificata su rollback, eccezioni e database occupato: transazioni annidate non bastano a dimostrarla.
- **Provenienza autentica:** il controllo dell'attore non basta se `eventId` può essere riscritto verso un altro riscatto dello stesso spettatore. Se il contesto del motore non è sufficiente, serve una modifica minima separata e approvata.
- **Realizzato** (4.6.2a, 4.6.2b).

### D-84 — Un solo avvio automatico per le azioni
- Per i collegamenti `action` StreamForge avvia l'azione al massimo una volta in automatico. Non garantisce che gli effetti dell'azione avvengano esattamente una volta.
- **Realizzato (4.6.2d):** registro (`started`, `run_id`) ed esecuzione in coda nella stessa transazione, solo dal wrapper operativo. Un duplicato non avvia nulla. Dopo un ripristino l'esecuzione non conclusa resta sospesa.

### D-85 — Aggiornamenti remoti disattivati e intenzione persistita
- Il completamento e l'annullamento automatici su Twitch sono spenti per impostazione predefinita e vietati per i collegamenti `action`.
- L'intenzione si salva prima della chiamata. L'annullamento automatico vale solo per rifiuti certi dell'inventario, mai dopo un esito incerto. Un 403 definitivo non è un esito incerto.
- Un backup ripristinato non ripristina lo stato di Twitch: un'intenzione salvata non si presume ancora valida.
- **Realizzato (4.6.1, 4.6.2c, 4.6.2d):** opzioni spente di norma, intenzione, un solo invio, rilettura. Per non sprecare quell'unico invio, un'altra automazione lascia la consegna al wrapper operativo e questo aspetta che Twitch sia collegato, finché gli restano tentativi.

### D-86 — Un solo responsabile dell'aggiornamento remoto
- Se un'altra automazione può aggiornare lo stesso riscatto, la convivenza richiede una conferma esplicita e Community non assume la gestione remota automatica.
- L'analisi è statica e prudente: segue trigger per id, per titolo e senza filtro, rami condizionali, azioni e macro. Con riferimenti dinamici, script o richieste di rete l'esito è «incerto». «Nessun conflitto rilevato» non è una garanzia di esclusiva.
- Un'azione già attiva sulla stessa ricompensa non si può scegliere. Le automazioni esistenti non si modificano e non si bloccano.
- La gestibilità della ricompensa è confermata solo dal sì di Twitch; ogni altro caso è «sconosciuta».
- **Realizzato (4.6.1, 4.6.2a, 4.6.2c, 4.6.2d):** rilevazione, divieti, controllo immediatamente prima dell'invio e CP9. All'attivazione la conferma riguarda i conflitti di quel momento: se cambiano, si ripete.

### D-87 — Wrapper di proprietà del collegamento
- Ogni collegamento possiede un'azione generata con il suo trigger. L'azione scelta dall'utente non gli appartiene: non si modifica, non si elimina e non si disattiva.
- Archiviare spegne il wrapper senza eliminarlo. Un wrapper modificato o eliminato si segnala «da riparare»; nessuna riparazione automatica.
- **Realizzato (4.6.1):** wrapper creato con il collegamento, spento, il cui unico nodo fallisce con un messaggio chiaro: anche acceso a mano non consegna e non avvia nulla.
- **Realizzato (4.6.2d):** l'attivazione esplicita sostituisce solo il provvisorio intatto con il wrapper operativo. Uno modificato o eliminato richiede una riparazione esplicita, che non attiva.

### D-88 — Recupero manuale e permessi
- Un operatore potrà elaborare di nuovo un riscatto rifiutato e aggiornare Twitch a mano. Servirà `community:adjust`; la configurazione resta `community:write`, la lettura `community:read`.
- La modifica di `core/permissions.ts` è autorizzata solo per lo Step 4.6.3.
- **Realizzato (4.6.3):** consultazione, recupero di un riscatto, verifica e chiusura di un aggiornamento incerto, tutti con `community:adjust`. **Non realizzato:** l'invio manuale di uno stato a Twitch; nessuna rotta di recupero modifica Twitch.

## Provenienza dei riscatti: decisioni complementari (Step 4.6.2a)

> Approvate il 2026-12-22. Come per D-80…D-88, ogni voce distingue ciò che esiste da ciò che manca.

### D-89 — Provenienza autentica dei riscatti
- La consegna dell'inventario da Channel Points richiede un evento originale autentico e un'identità canonica completa (D-81), incluso il canale (`broadcaster_id`). Eventi derivati, non verificabili o senza canale non autorizzano la consegna.
- Gli aggiornamenti remoti originati da riscatti richiedono le stesse garanzie e, in più, la corrispondenza tra il canale del riscatto e l'account Twitch autorizzato al momento della chiamata.
- Gli argomenti dell'automazione (`eventId`, `rewardId`, `redemptionId`, `broadcasterId`…) sono informativi: non sono mai la fonte.
- **Realizzato (4.6.2a–4.6.2a.3):** `engine.provenance(ctx)`, con riferimento all'evento conservato dal motore e canale letto dall'evento salvato. **Non realizzato:** la consegna, il confronto con il canale del collegamento e quello con l'account autorizzato.

### D-90 — Compatibilità storica conservativa
- Le esecuzioni storiche senza provenienza sufficiente restano non verificabili, anche se ripetute.
- Gli eventi storici senza canale non vengono associati all'account collegato in seguito: il canale resta non disponibile.
- Nessuna ricostruzione arbitraria e nessuna attribuzione retroattiva di privilegi.
- **Realizzato (4.6.2a–4.6.2a.3):** nessun backfill e nessuna migrazione; lo stato è esplicito nel contratto.

### D-91 — Operazioni amministrative e CP9
- Le operazioni amministrative esplicite già supportate si preservano, dopo aver verificato le autorizzazioni effettive.
- Per un riscatto autentico si usano solo gli identificativi autorevoli. Per eventi derivati o non verificabili gli argomenti ordinari non sono un ripiego.
- **Non realizzato** (Step 4.6.2c): `twitch.redemption_status` usa ancora gli argomenti, come nella 0.3.0.

## Consegna, ripristino e sessioni: decisioni registrate con lo Step 4.6.3

> Approvate durante gli Step 4.6.2b–4.6.3 e registrate qui il 2026-12-30. Nessun collegamento è attivabile.

### D-92 — Durata effettiva ed errori separati
- L'acquisizione di un riscatto fissa la durata **effettiva**: quella del collegamento, altrimenti quella del catalogo in quel momento. Nel registro `null` significa solo «senza scadenza». Le modifiche successive non cambiano i riscatti già acquisiti.
- Gli errori restano separati: rifiuto definitivo dell'inventario, condizione temporanea, errore di configurazione, conflitto di integrità, errore inatteso. Solo il primo rende il riscatto `rejected`.
- **Realizzato (4.6.2b).** Il recupero manuale usa la stessa configurazione fissata.

### D-93 — Protezione dopo il ripristino di un backup
- Un backup riporta autorizzazioni e lavoro che nel frattempo possono essere cambiati o conclusi. Prima che parta qualunque modulo, una sola transazione durevole revoca sessioni, dispositivi Bridge, **tutte** le chiavi API esterne e **tutti** i webhook in entrata, spegne e sospende i collegamenti, sospende riscatti, esecuzioni (con le derivate) e consegne pertinenti e contrassegna ciò che riparte con limiti. Se non riesce, il server non parte.
- Una sospensione o un contrassegno limitano l'autorità esistente e non la ampliano mai. Dati illeggibili, incompleti o di versione sconosciuta restano restrittivi.
- Rilasciare è un atto amministrativo individuale, motivato e registrato, e **non** autorizza a eseguire di nuovo: non avvia nulla e non invia nulla a Twitch.
- I riscatti assenti dal backup non si recuperano da soli: scelta individuale, verifica remota aggiornata e conferma esplicita che la consegna può essere duplicata (A7).
- Il protocollo di finalizzazione è il 5; le finalizzazioni concluse con un protocollo precedente non si convertono.
- **Limiti accettati:** F4 non è una protezione causale universale; un evento esterno autentico non collegabile è un fatto nuovo; le pianificazioni periodiche producono scatti nuovi; un timer a scatto singolo può ripetere effetti ordinari, non quelli vietati; `SIGKILL` non equivale a una mancanza di corrente; il ritorno a una versione precedente richiede la sua immagine e il backup precedente alle migrazioni. Nessuna promessa di una sola consegna attraverso un ripristino che cancella la storia successiva.
- **Realizzato (4.6.2c.3.1–4.6.3);** interfaccia nella Dashboard, pagina Recupero, con il commit 89.

### D-94 — Sessioni OAuth separate
- Ogni operazione su Twitch appartiene alla sessione OAuth in cui è nata: dopo una disconnessione, un nuovo collegamento o un cambio di account il suo risultato non modifica la sessione corrente. Lo stesso vale per i token arrivati tardi.
- L'account si verifica sul token usato, non su quanto salvato in precedenza. Il rinnovo è uno solo per volta e credenziali e stato si salvano in un'unica transazione.
- **Realizzato (4.6.2c.1c).** Dettagli in [CHANNEL_POINTS_INTEGRATION.md](CHANNEL_POINTS_INTEGRATION.md#collegamento-twitch-sessioni-rinnovi-e-disconnessione-in-sviluppo-per-la-040).

## Rilascio 0.4.0

### D-95 — Perimetro definitivo e blocco delle funzioni (2026-12-30)
- La 0.4.0 comprende ciò che è nel commit 89 (`fd87e82`). Da qui si correggono solo problemi che bloccano il rilascio.
- **Rinviati alla 0.4.1:** MIDI completo, comandi vocali, motore vocale locale, StreamElements, Streamlabs, bot Discord, API esterna per il Loyalty (L-6), altre pagine dedicate.
- **Kick in entrata** resta subordinato alla disponibilità di un URL pubblico.
- Push, tag, immagine GHCR e Community App Store richiedono ciascuno un'autorizzazione distinta: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md).
