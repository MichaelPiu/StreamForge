# Changelog

Formato: [Keep a Changelog](https://keepachangelog.com/it/1.1.0/). Versioni: [SemVer](https://semver.org/lang/it/). 

## [Non rilasciato]

## [0.4.0] — Platform Completion (2027-01-01)

Funzioni bloccate dal 2026-12-30 (D-95). Le verifiche automatiche usano servizi simulati: ciò che resta da provare con account e dispositivi reali è in [REAL_TESTS_PLAN_0.4.0.md](docs/REAL_TESTS_PLAN_0.4.0.md).

### Comportamenti cambiati
- **Ripristino di un backup:** revoca sessioni, dispositivi Bridge, **tutte** le chiavi API e **tutti** i webhook in entrata, spegne i collegamenti Channel Points e sospende il lavoro legato ai riscatti. Chiavi e webhook vanno rigenerati. Il semplice **aggiornamento** non revoca nulla.
- **Riesecuzione di una simulazione:** resta una simulazione; il passaggio agli effetti reali va chiesto in modo esplicito.
- **Stato dei riscatti Twitch dalle automazioni:** si modifica solo il riscatto che ha avviato l'esecuzione, se la sua origine è verificata.
- **Sub-action dei punti:** un nuovo tentativo non accredita e non addebita una seconda volta.
- **Riconoscimento vocale nel browser:** parte solo dopo un consenso esplicito, perché alcuni browser inviano l'audio ai propri server.

### Automazioni
- **Script JavaScript** («Esegui script»): QuickJS in un processo separato, senza file, rete, processi né segreti, con limiti di tempo e memoria ([SCRIPTING.md](docs/SCRIPTING.md)).
- Limite alle esecuzioni parallele; scelte casuali e decisioni conservate tra un tentativo e l'altro; annullamento durevole.
- Provenienza dell'esecuzione verificata e propagata anche ad azioni chiamate, comandi e timer.

### Community
- **Inventario virtuale:** catalogo, lotti con scadenza, assegnazione, consumo, trasferimento e cronologia; premi dello Shop che consegnano oggetti; comandi `!buy`, `!inv`, `!use`, installati disattivati ([INVENTORY_GUIDE.md](docs/INVENTORY_GUIDE.md)).
- **Channel Points:** una ricompensa Twitch consegna un oggetto o avvia un'azione, con una sola consegna locale per riscatto, registro, controllo dei conflitti e riconciliazione con Twitch. I collegamenti nascono spenti ([CHANNEL_POINTS_INTEGRATION.md](docs/CHANNEL_POINTS_INTEGRATION.md)).
- Punti per il tempo di permanenza, moltiplicatori configurabili, cronologia delle transazioni con filtri e pagine.

### Recupero dopo un ripristino
- Pagina **Recupero**: ripristini registrati, elementi sospesi, rilascio individuale con motivo, recupero dei riscatti assenti dal backup con conferma del rischio di doppia consegna.
- La finalizzazione di un ripristino è durevole: se non riesce, il server non parte ([ROLLBACK.md](docs/ROLLBACK.md), F5).

### Desktop Bridge e Stream Deck
- **Desktop Bridge:** programma per il PC che si collega in uscita al server; abbinamento monouso, permessi per dispositivo, allowlist locale delle applicazioni, revoca immediata, audit ([DESKTOP_BRIDGE.md](docs/DESKTOP_BRIDGE.md)).
- **Plugin Stream Deck** e API esterna con permessi per stato, scene e controlli OBS. Il plugin non è nel Marketplace ([STREAMDECK.md](docs/STREAMDECK.md)).

### Overlay
- Tre widget: ultimi riscatti, saldo punti, oggetti ricevuti.

### Twitch e affidabilità
- Sessioni OAuth separate: un risultato arrivato tardi non modifica il collegamento corrente; credenziali e stato si salvano insieme.
- Transazioni SQLite più robuste dopo un errore.

### Distribuzione
- Sette migrazioni, con copia automatica del database prima di applicarle. Lockfile invariato rispetto all'ultimo commit di sviluppo.
- Prova di aggiornamento e rollback con partenza dalla 0.3.0 (`scripts/upgrade-check-0.3.0.mjs`), usata in locale e da `umbrel-update.yml`.
- `deploy/docker-compose.yml` indicava ancora la 0.2.0: ora la 0.4.0.
- CI: un errore degli script di misura non è più nascosto da `tee`; porta di misura fuori dall'intervallo delle connessioni in uscita.
- Il contesto di build Docker esclude anche `.private`, `.claude` e `logs`.

### Rinviato alla 0.4.1 (D-95)
MIDI completo, comandi vocali, motore vocale locale, StreamElements, Streamlabs, bot Discord, API esterna per il Loyalty, altre pagine dedicate. Kick in entrata richiede un URL pubblico.

### Limiti noti
- Un'automazione con uno script si esporta con l'indicazione «richiede 0.3.0» invece di 0.4.0. La 0.3.0 rifiuta comunque l'intero file senza scrivere nulla.
- Il trigger «file modificato» è elencato ma nessun componente lo produce.
- Nessuna garanzia di consegna unica attraverso un ripristino che cancella la storia successiva, né di rimborso automatico dei Channel Points.

## [0.3.0] — Platform Expansion (2026-12-04)

Milestone Platform Expansion (M1–M5) più le correzioni dell'audit di rilascio del 2026-12-03. Include tutte le correzioni della [0.2.1](#021--aggiornamento-di-sicurezza).

### Sicurezza e protezioni (audit di rilascio)
- **Protezione dai cicli delle automazioni:**
  - eventi e messaggi generati da StreamForge (azioni, risposte dei comandi, invii dalla dashboard, effetti, soundboard, OBS) portano la loro provenienza;
  - **comportamento cambiato:** i messaggi inviati da StreamForge non attivano più il trigger «Messaggio in chat». Per riaverli serve l'opzione esplicita «Includi i messaggi inviati da StreamForge» sul trigger;
  - un'azione non si riattiva da sola con ciò che ha prodotto, anche con l'opzione attiva;
  - limite di profondità della catena (3 passaggi per le catene di chat, 16 in generale) e di esecuzioni per singola origine;
  - un'azione che ricompare ripetutamente nella stessa catena, o che risponde a raffica ai messaggi dell'account collegato, viene **sospesa** con un avviso nella dashboard;
  - ogni blocco finisce nel registro di audit (raggruppato, senza contenuti dei messaggi);
  - **comportamento cambiato:** «Variabile globale cambiata» scatta solo quando il valore cambia davvero;
  - l'esportazione per la 0.2.0 segnala le azioni che risponderebbero a sé stesse.
- **Canale live della dashboard:** ogni messaggio arriva solo ai ruoli che hanno il permesso di leggerlo; un cambio di ruolo vale subito, senza nuovo accesso.
- **Richieste HTTP in uscita:** **comportamento cambiato:** con «Consenti richieste verso la rete locale» il computer stesso (localhost, 127.0.0.1, ::1) resta escluso.
- **API esterna via WebSocket:** limite di richieste per chiave (120 al minuto); oltre il limite la richiesta riceve un errore e la connessione resta aperta.
- **Accesso:** il registro dei tentativi falliti ha una durata e una dimensione massime.
- **Integrazioni spente:** le loro rotte restano chiuse qualunque sia la forma dell'indirizzo.
- **Backup:** **comportamento cambiato:** il download del backup cifrato chiede la password dell'account, in una finestra di conferma; una password sbagliata resta nella finestra. Serve il permesso «sicurezza dei dati» (solo il proprietario); al massimo 10 tentativi al minuto. Il formato `.sfbak` non cambia: i backup scaricati dalla 0.2.x si ripristinano sulla 0.3.0 (un backup della 0.3.0 resta non ripristinabile sulla 0.2.x, che non conosce le migrazioni nuove: come prima). Chi chiama `POST /api/v1/backup` da uno script deve inviare `{"password": "…"}`.
- **Widget personalizzati:** i percorsi relativi dei pacchetti importati (script, stili, immagini) si caricano dalla cartella del pacchetto; l'isolamento del frame resta invariato. Lo spazio di archiviazione dei widget compatibili StreamElements ha limiti di chiavi e dimensione per livello.
- **CI:** le azioni dei workflow sono fissate per commit.
- **Dipendenze di sviluppo:** `cross-spawn` 7.1.2 (solo lockfile, nessun cambiamento in produzione).
- **Accessibilità:** gli interruttori della dashboard hanno un nome accessibile.

### M1 — Core modulare e performance
- **Moduli attivabili:**
  - Effetti interattivi, API esterna, Twitch, OBS Studio e Desktop Bridge si spengono dalla nuova pagina **Moduli** (solo il proprietario) o con `STREAMFORGE_DISABLED_MODULES`.
  - Un modulo spento non viene caricato e non avvia timer, connessioni né code; i suoi dati restano nel database.
- **Scheduler unico:** nessun timer periodico a riposo tranne la pulizia oraria. Ping, statistiche e cron partono solo quando servono.
- **Queue Manager comune** per code delle azioni ed effetti, con statistiche nella pagina Moduli e backpressure delle azioni.
- **Richieste HTTP in uscita centralizzate:**
  - protezione SSRF anche contro il DNS rebinding;
  - redirect ricontrollati;
  - limiti di dimensione, tempo e frequenza.
- **Permessi granulari:**
  - capability per ogni rotta e ruoli `owner`, `admin` e `moderator`;
  - pagina **Utenti e ruoli** per creare amministratori e moderatori;
  - la dashboard mostra solo le pagine consentite.
- **Dashboard più leggera:** le pagine si caricano quando si aprono. Il primo caricamento scende da ~600 KB a ~293 KB (92 KB compressi).
- **Misure:** RAM per modulo e test prolungato (soak) in CI su amd64 e arm64.

### M2 — Automation Center
- **Editor visuale a nodi** (nuovo, nella pagina Automazioni):
  - si apre su ogni azione esistente, che torna identica;
  - palette con ricerca, clic o trascinamento;
  - collegamenti validati (un solo predecessore, nessun ciclo, porte del tipo giusto);
  - duplicazione, annulla/ripeti, riordino automatico, bozza salvata da sola.
  L'editor a elenco resta disponibile.
- **Prova e debugger:**
  - la prova mostra su ogni nodo esito e durata;
  - il debug si ferma ai punti di interruzione o procede passo-passo, mostra gli argomenti e si può continuare o fermare;
  - entrambi girano fuori dalle code della live e, per impostazione, in **simulazione**: chat, Twitch, OBS, overlay, effetti, rete, globali, contatori, code e file non vengono toccati e i nodi compaiono come «simulato»;
  - gli effetti reali vanno chiesti ogni volta con una casella e finiscono nell'audit.
- **Versioni:** ogni salvataggio crea una versione (ultime 50), con confronto e ripristino; anche le azioni eliminate si ripristinano per 30 giorni.
- **Template:** 9 template originali e template dell'utente (con le macro e i comandi che servono). Applicare un template crea sempre copie nuove.
- **Macro:** azioni riutilizzabili con ingressi e uscite, chiamate con "Chiama macro", con argomenti isolati da quelli del chiamante.
- **Priorità** nelle code delle azioni (0–100) e **cooldown** globale e per utente sulle azioni.
- **Prova / In caso di errore:** nuovo blocco con `%lastError%` e `%lastErrorType%`.
- **Traccia** di ogni esecuzione nella cronologia: per ogni nodo esito, durata e ripetizioni.
- **Duplicazione** di un'azione (con i trigger della copia disattivati).
- **Integrazioni e plugin** possono esporre al motore le proprie sub-action e i propri trigger.
- **Corretto:**
  - con una coda in pausa e azioni in attesa, la 0.2.0 riarmava un timer da 50 ms finché la coda restava in pausa;
  - l'import in "copia" non aggiornava i riferimenti di "Esegui azione" verso le azioni copiate.
  - le azioni salvate con la 0.2.0 risultano con priorità 50 anche nell'API (prima il campo mancava).
- **Traccia leggera:** una voce per nodo, con il numero di ripetizioni nei cicli e la durata totale; un ciclo da 1000 giri non viene più troncato. Salvata in forma compatta e non inclusa nelle notifiche live.
- **Dashboard:**
  - primo caricamento a 290 KB (era 293 KB in M1);
  - l'editor (con `@xyflow/react`, MIT) è un chunk separato che si scarica solo quando si apre.

### M3 — Chat e moderazione
- **Moderazione automatica** (nuovo modulo, attivo ma **in osservazione**: nessuna azione reale finché non la attivi):
  - filtri per parole vietate (resistenti a maiuscole, accenti, sostituzioni come 0→o, lettere ripetute e separatori), link con domini consentiti e permessi temporanei, maiuscole, simboli, lunghezza, emote, menzioni, flood, ripetizioni ed espressioni regolari;
  - scala delle azioni per regola (registro, eliminazione, avviso, timeout, ban) in base alle infrazioni dell'utente nella finestra;
  - livelli di fiducia: bloccato (anche senza comandi), normale, fidato, esente;
  - interruttore di sicurezza, tetto ai timeout automatici, ban solo con conferma esplicita, annulla dal registro;
  - le infrazioni registrate in osservazione non contano per la scala applicata: passando ad «applica» si parte sempre dal primo passo;
  - registro di audit anche per timeout, ban, revoche, avvisi, eliminazioni e livelli di fiducia eseguiti da un'automazione.
- **Dashboard:** pagina **Moderazione** (modalità, regole, registro, utenti, statistiche, prova di un messaggio) e azioni sui messaggi nella pagina Chat.
- **Automazioni:** trigger «Regola di moderazione scattata»; sub-action per revoca del ban, avviso, livello di fiducia, permesso per i link e azzeramento delle infrazioni. Timeout, ban ed eliminazione valgono sulla piattaforma del messaggio.
- **Twitch:** revoca del ban e avvisi formali. Gli avvisi richiedono di ricollegare Twitch, le altre funzioni no.
- **YouTube** (modulo spento di default): chat delle live, Super Chat e abbonamenti, eliminazione, timeout, ban e revoca, con il progetto Google Cloud dell'utente e un budget di quota giornaliero. Provato solo con un server simulato.
- **Kick:** valutato e non incluso (serve un URL pubblico per i webhook).

### M4 — Community e Soundboard
- **Registro dei punti** (nel core): ogni variazione di saldo è una riga in sola aggiunta, con chiave di idempotenza; il saldo della 0.2.0 resta e si aggiorna nella stessa transazione. Correzioni con storno, azzeramento registrato, verifica `SUM = saldo`. **Corretto un difetto preesistente:** il costo di un comando poteva essere addebitato due volte se l'evento di chat veniva riconsegnato.
- **Community** (modulo spento di default): punti ed XP dalla chat con regole anti-farming, livelli, badge, quest giornaliere, settimanali e su date, streak, Loyalty Shop (stock, limiti, rimborso se l'evasione fallisce), classifiche, giveaway e sondaggi, giochi con soli punti virtuali (dadi e roulette, spenti di default). I punti non hanno valore monetario e non si convertono in nulla.
- **Soundboard** (modulo spento di default): pacchetti importabili, dissolvenze, politiche di sovrapposizione, kill switch, `!sound` e `!soundpack`; soundboard web per gli spettatori con token temporanei e revocabili, **disattivata** finché non si configura un URL pubblico.
- **Non inclusi** (restano nel backlog): quiz e trivia, sfide, battaglie di squadra, audio ducking, pacchetti audio aggiuntivi.

### M5 — Overlay e Creator Tools
- **Creator Tools** (modulo spento di default): Goal Studio (follower, abbonamenti e regali, bits, donazioni in una valuta, punti virtuali, personalizzato; periodi, traguardi, conteggio incrementale e idempotente), top supporter con pesi e valute separate (conservazione 90 giorni, cancellazione automatica e manuale; classifiche lunghe calcolate solo se un overlay le mostra), Now Playing dalla dashboard, da un'automazione o dall'API esterna, profilo del creator.
- **Overlay Studio:** fotogrammi chiave nella timeline, numeri animati, `glass-reflection`, widget «Top supporter» e «Social link», quattro template nuovi (41 in tutto). Il Browser Source è più leggero (circa 64 kB invece di 106 kB).
- **Compatibilità con la 0.2.0:** un pacchetto `.sf-overlay` con funzioni che la 0.2.0 non conosce si esporta solo dopo una conferma che elenca le perdite; il manifest le dichiara.
- **Shim StreamElements:** pulsanti dei campi, «Salta alert», `bot:counter` in sola lettura.
- **Corretto un difetto della 0.2.0:** i widget personalizzati già caricati non ricevevano gli aggiornamenti dello stato.
- **Non inclusi:** contest e pagina mance.

### Limiti noti prima della release (audit del 2026-12-02, [RELEASE_0.3.0_READINESS.md](docs/RELEASE_0.3.0_READINESS.md))
- **Esportazione delle automazioni verso la 0.2.0 (R1, D-59):**
  - prima di esportare la dashboard elenca ciò che la 0.2.0 rifiuterebbe o eseguirebbe diversamente;
  - «Esporta per 0.2.0» produce un file `version: 1` con le sole azioni che nella 0.2.0 si comportano in modo identico, e solo dopo conferma;
  - l'esportazione completa ha `version: 2` e la 0.2.0 la rifiuta senza scrivere nulla;
  - i file della 0.2.0 importati nella 0.3.0 fissano su Twitch timeout, ban ed eliminazione senza piattaforma;
  - nessuna azione YouTube diventa Twitch.
- **Tornare alla 0.2.0 (R2, D-60):** procedura in [ROLLBACK.md, sezione E](docs/ROLLBACK.md#e-rollback-dalla-030-alla-020), con copia di `keys/` prima dell'aggiornamento. Provati: copia pre-migration; `.sfbak` dopo il rollback; copia mancante; rotazione della master key; recovery key sostituita. Tutto ciò che è stato fatto dopo l'aggiornamento si perde. Note di rilascio: [RELEASE_NOTES_0.3.0.md](docs/RELEASE_NOTES_0.3.0.md).
- **Comportamento cambiato:** timeout, ban ed eliminazione dei messaggi delle automazioni agiscono sulla piattaforma dell'evento (predefinito «Quella dell'evento»); nella 0.2.0 andavano sempre a Twitch. Vale per le azioni già nel database aggiornato; i file importati dalla 0.2.0 restano su Twitch.
- **Non verificato con servizi reali:** Twitch, YouTube, OBS, programma musicale, widget StreamElements, umbrelOS sul Mac Pro, rollback dall'interfaccia di Umbrel. Non coperti da test: `data/files/` nel rollback, token di Twitch rinnovati dopo l'aggiornamento. Verificato con eventi simulati, Chromium e umbrelOS in container.

## [0.2.1] — Aggiornamento di sicurezza

### Sicurezza
- Corretto il modo in cui vengono serviti i file dei pacchetti overlay importati ([GHSA-j75p-xx8c-65vj](https://github.com/MichaelPiu/StreamForge/security/advisories/GHSA-j75p-xx8c-65vj)). Aggiornamento consigliato.

### Note
- Nessuna migrazione del database: dati, chiavi e configurazioni restano invariati. Prima di aggiornare scarica comunque un backup cifrato ([ROLLBACK.md](docs/ROLLBACK.md)).

## [0.2.0] — Overlay Studio, import/export, parità con Streamer.bot, Interactive GIF & Sound (2026-11-29)

Immagine pubblica `ghcr.io/michaelpiu/streamforge:0.2.0@sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`, costruita dal commit `6c55b1a` (tag `v0.2.0`). Community App Store aggiornato. Aggiornamento dalla 0.1.0 e rollback verificati in umbrelOS containerizzato su amd64 e arm64. **Non** verificati: Umbrel reale, OBS Studio, Twitch e OBS WebSocket reali ([report](docs/RELEASE_MILESTONE_REPORT.md)).

### Aggiunto
- **Motore di automazione** (Event Bus unificato): azioni con sub-action annidate (101 tipi), circa 40 trigger, code con concorrenza e blocco, variabili (argomenti, globali persistenti, utente), condizioni, cicli, espressioni matematiche, regex con limiti, tentativi, cronologia delle esecuzioni, import/export delle azioni.
- **Comandi di chat** con alias, permessi, cooldown globali e per utente; **timer**, **pianificazioni cron**, gruppi e citazioni.
- **Overlay Studio**: editor visuale (livelli, trascinamento, maniglie, proprietà, griglia, annulla/ripeti), 37 template originali in 20 stili, 22 animazioni d'ingresso e 14 di ciclo con durata, intensità, velocità e rispetto di "riduci movimento", widget (alert, goal, contatori, timer, chat, ultimi eventi, testo dinamico), anteprima dal vivo con eventi di esempio, URL da copiare per OBS.
- **Editor avanzato HTML/CSS/JS** per livelli personalizzati, in un iframe sandbox con CSP e host di rete approvati uno per uno.
- **Formato `.sf-overlay`** ([specifica](docs/OVERLAY_FORMAT_SPEC.md)) con manifest, licenza e attribuzione (nessun DRM); export di overlay e collezioni.
- **Import** di `.sf-overlay`, ZIP, HTML, SVG, immagini, audio, font e widget StreamElements (con shim di compatibilità e limiti documentati), con **schermata di revisione** obbligatoria prima di attivare codice o host di rete.
- **Libreria**: template ufficiali, importati, collezioni, preferiti, recenti, pacchetti, ricerca e filtri.
- **Interactive GIF & Sound**: GIPHY e Tenor (chiave dell'utente, ricerca dal browser, attribuzione), libreria locale, 16 suoni sintetizzati originali, 12 effetti visivi, mixer con volumi per canale, coda Sequenziale/Pila/Casuale/Schermo intero/Caos limitato, comandi di chat, Channel Points di Twitch (stati di riscatto gestiti), modalità richieste GIF con filtri, blocklist e moderazione; overlay "Interactive GIF & Sound"; 13 sub-action.
- **Twitch**: collegamento con Device Code Flow, EventSub WebSocket (16 sottoscrizioni), chat, azioni Helix (annunci, shoutout, titolo e categoria, riscatti, moderazione).
- **OBS WebSocket 5**: scene, sorgenti, filtri, registrazione e streaming, eventi.
- **API esterne** (`/api/ext/v1`, `/ws/ext`) con chiavi a permessi e **webhook in entrata**; su Umbrel fuori dal login di Umbrel, protetti da chiavi e token.
- **Desktop Bridge** nel browser: MIDI, sintesi vocale, tasti (pagina in primo piano), gamepad.
- Nuove pagine: Automazioni, Comandi, Variabili, Chat, Studio, Libreria, Effetti, Import/Export, Integrazioni, Plugin, Bridge.
- Prova di aggiornamento e rollback su umbrelOS containerizzato (`umbrel-update.yml`).
- Documentazione: [matrice di parità con Streamer.bot](docs/STREAMERBOT_FEATURE_PARITY.md), [Overlay Studio](docs/OVERLAY_STUDIO.md), [import/export](docs/OVERLAY_IMPORT_EXPORT.md), [sicurezza degli overlay](docs/OVERLAY_SECURITY.md), [libreria](docs/OVERLAY_LIBRARY.md), [effetti interattivi](docs/INTERACTIVE_EFFECTS.md), [provider GIF](docs/GIF_PROVIDER_INTEGRATION.md), [motore audio](docs/SOUND_ENGINE.md), [Channel Points](docs/CHANNEL_POINTS_INTEGRATION.md), [coda GIF](docs/GIF_QUEUE_MANAGER.md), [report della milestone](docs/RELEASE_MILESTONE_REPORT.md).

### Sicurezza
- Import: controllo ZIP Slip, zip bomb (limiti per voce, totale e rapporto di compressione), tipo reale dei file dai magic byte, SVG ripuliti, scansione del codice, nessuna esecuzione lato server.
- Le chiavi dei provider GIF e i token di Twitch e OBS sono cifrati con la master key e inclusi nei backup cifrati.

### Modificato
- Migrazioni automatiche dalla 0.1.0, con copia del database in `data/backups/pre-migration-…` prima di applicarle. La 0.1.0 si rifiuta di partire su un database 0.2.0: per tornare indietro serve la copia ([ROLLBACK.md](docs/ROLLBACK.md)).
- Il server registra un evento `system.started` a ogni avvio (trigger delle automazioni); le misure contano solo gli eventi iniettati.

### Community App Store Umbrel (2026-11-29)
- StreamForge 0.1.0 pubblicato in `umbrel-store-michaelpiu` (app `michaelpiu-streamforge`). Linter ufficiale pulito; installazione dallo store provata su umbrelOS 2.0.2 containerizzato amd64 e arm64 ([report](docs/UMBREL_STORE_RELEASE_REPORT.md)). Prova su Umbrel reale e OBS in attesa.

### Distribuzione pubblica 0.1.0 (2026-11-28)
- Repository e immagine GHCR **pubblici** (MIT): pull anonimo verificato su amd64 e arm64, `latest` = stesso digest di `0.1.0`, linter ufficiale Umbrel senza errori ([report](docs/RELEASE_PUBLIC_0.1.0_REPORT.md)). Nessuna pubblicazione su store Umbrel.
- Guida operativa per l'installazione su Mac Pro 6,1 / amd64: [docs/INSTALL_MACPRO.md](docs/INSTALL_MACPRO.md).

### Pubblicazione 0.1.0 (2026-11-28)
- Prima immagine privata su GHCR: `ghcr.io/michaelpiu/streamforge:0.1.0@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` (linux/amd64, linux/arm64), dal commit `f5aaf4b`. Non è un rilascio pubblico.

### Sprint 1b — Finalizzazione (2026-11-28)

#### Aggiunto
- Workflow manuale per l'immagine privata su GHCR (prova senza pubblicazione come predefinito, verifica di riservatezza, nessuna sovrascrittura delle versioni); istruzioni per Umbrel e procedura di rollback.
- Una versione vecchia si ferma su un database aggiornato da una più recente (rollback sicuro).
- Strumenti di diagnosi del carico (`scripts/diag/`) e workflow manuale sui runner Linux.
- Test del ripristino con richieste e connessioni concorrenti, crash a ogni passo, SIGTERM e SIGKILL durante il riavvio.

#### Corretto
- Un backup con intestazione manomessa produceva un errore 500 invece di un errore di formato.
- Una busta di recupero con tag malformato produceva un errore interno.
- Permessi troppo larghi su cartella e file delle chiavi già esistenti non venivano corretti.


### Sprint 1b — Verifica delle fondamenta (2026-11-28)

#### Aggiunto
- Recovery key (256 bit, mostrata una volta, con conferma del salvataggio), master key in `keys/master.key`, rotazione delle chiavi con ricifratura transazionale, sblocco dopo la perdita della master key, azzeramento controllato dei segreti.
- Backup cifrati `.sfbak` (AES-256-GCM, intestazione autenticata) e ripristino verificato prima di essere applicato, con riavvio automatico nello stesso processo e copia dei dati sostituiti in `backups/pre-restore-…`.
- Pagina **Sicurezza dati** nella dashboard e avviso globale finché la recovery key non è confermata.
- Licenza MIT, `THIRD_PARTY_NOTICES.md`, inventario delle dipendenze (`docs/DEPENDENCIES.md`) con controllo automatico delle licenze.
- Controllo dei segreti (`scripts/check-secrets.mjs`) su file e cronologia git.
- CI: lint, typecheck, test (anche su Node 26.0.0), build, immagine Docker amd64 e arm64 su runner nativi con prova del container (persistenza, riavvio, SIGKILL, arresto pulito), misure di prestazioni su Linux.
- Script `scripts/measure.mjs` esteso: raffiche da 100 a 5000 eventi, p50/p95/p99, riconnessione, recupero, verifica di nessuna perdita.

#### Corretto
- Dopo una riconnessione l'overlay riceveva solo i primi 100 eventi persi: ora li riceve tutti, a pagine.
- I token degli overlay revocati non conservano più la copia cifrata.

#### Modificato
- `secret.key` (Sprint 1) viene spostata automaticamente in `keys/master.key`; i segreti nel vecchio formato restano leggibili e vengono convertiti alla prima rotazione.
- Immagine Docker basata su `node:26.13.1-alpine3.24` bloccata per digest.

### Sprint 1 — Fondamenta (2026-11-28)

#### Aggiunto
- Monorepo (server Fastify, dashboard React, overlay OBS, tipi condivisi), database SQLite con migrazioni per modulo, autenticazione e protezione delle API, Event Bus persistente (deduplicazione, retry, dead letter, recupero dopo il riavvio), overlay via WebSocket con riconnessione e recupero degli eventi, eventi di test, Dockerfile multi-arch e pacchetto Umbrel (non ancora verificati su hardware).
