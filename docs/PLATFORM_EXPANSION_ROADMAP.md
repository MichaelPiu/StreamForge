# StreamForge: roadmap tecnica di "Master Expansion & Complete Platform"

> **Documento storico della 0.3.0**, pubblicata il 2026-12-04. Per la 0.4.0 e la 0.4.1: [DEVELOPMENT_ROADMAP.md](DEVELOPMENT_ROADMAP.md) e D-95.
>
> **Stato al 2026-12-01:**
> - fase 0 completata;
> - **M1 approvata** dal proprietario il 2026-12-01 ([M1_REPORT.md](M1_REPORT.md), con lo scostamento RAM di +1 MB accettato e documentato);
> - **M2 approvata** dal proprietario il 2026-12-01 ([M2_REPORT.md](M2_REPORT.md), architettura in [M2_ARCHITECTURE.md](M2_ARCHITECTURE.md)). Codice verificato: commit `2ac8ce9`; report e misure: commit `be1fa75`;
> - **M3 approvata e chiusa** dal proprietario il 2026-12-01 ([M3_REPORT.md](M3_REPORT.md)). Codice verificato: commit `b500740` (solo test in più rispetto a `a28e495`, su cui sono state fatte misure e prova umbrelOS); report e misure: commit `87b4631`;
> - **M4 approvata e chiusa** dal proprietario il 2026-12-01 ([M4_REPORT.md](M4_REPORT.md), architettura in [M4_ARCHITECTURE.md](M4_ARCHITECTURE.md)), con le deviazioni documentate: due obiettivi prestazionali non raggiunti e accettati, funzioni della riga M4 non implementate e rimaste nel backlog (§ 9). Codice verificato: commit `7b23725`; report e misure: commit `0d08fa7`. Decisioni Q1–Q5: D-45 in [DECISIONS.md](DECISIONS.md);
> - **M5 approvata e chiusa** dal proprietario il 2026-12-02 ([M5_REPORT.md](M5_REPORT.md), architettura approvata `f0b820c` con le condizioni C1–C8 in [M5_ARCHITECTURE.md](M5_ARCHITECTURE.md)). Codice approvato: commit `65bd256` (CI in modalità confronto, confronto a sei con dimensioni dei bundle e aggiornamento/rollback su umbrelOS eseguiti su questo commit; tutti gli obiettivi C7 raggiunti); report: commit `b4a86e1`. Dopo l'approvazione: D-56 (contest ridotto nel backlog) e D-57 (classifiche dei supporter su richiesta, intervento circoscritto nel commit `b4fd8bf`, CI verde su amd64 e arm64: M5_REPORT § 11). **M6 non è autorizzata** e richiede una nuova approvazione esplicita del proprietario;
> - attività aperte prima della release: [§ 9, backlog di rilascio](#9-backlog-di-rilascio-030).
>
> **Dove si lavora:** branch `milestone/platform-expansion`, creato da `main` @ `7e69a36`.
>
> **Riferimento per il rollback:** la 0.2.0.
> - Indice: `ghcr.io/michaelpiu/streamforge:0.2.0@sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`.
> - Manifest amd64: `sha256:010987c9…666d`.
> - Manifest arm64: `sha256:8151b5ea…d8ae`.
>
> **Regole della milestone:**
> - lo store `umbrel-store-michaelpiu` non si tocca fino alla release finale;
> - non si pubblicano versioni intermedie;
> - la release finale è una sola, la 0.3.0.

---

## 1. Stato di partenza (analisi della 0.2.0)

### 1.1 Architettura

StreamForge è un monolite modulare event-driven (ADR-001, [PROJECT_ARCHITECTURE.md](PROJECT_ARCHITECTURE.md)). È composto da:
- `packages/shared`: tipi e documento dell'overlay;
- `packages/overlay-runtime`: rendering e player degli effetti, eseguito nel browser o in OBS;
- `apps/server`: Fastify 5 con `node:sqlite` in WAL;
- `apps/dashboard`: React con Tailwind 4;
- `apps/overlay`: pagina della Browser Source.

**Dimensioni del codice:**
- circa 19 400 righe TypeScript lato server e pacchetti;
- 177 casi di test;
- nessuna dipendenza nativa (SQLite è incluso in Node 26).

| Componente | Dove | Stato |
|---|---|---|
| Event Bus persistente (at-least-once, dedup, replay) | `core/events/bus.ts` | solido, misurato: p95 2,6 ms a 20 eventi/s |
| Module Host (dipendenze, init/start/stop) | `core/modules.ts` | **nessuna abilitazione o disabilitazione**: avvia sempre tutti i moduli |
| Automation Engine | `modules/automation/*`: engine, store, scheduler, vars, validate, commands | 101 tipi di sub-action, code, cron, timer, retry, cronologia di 7 giorni |
| Integration Registry e connettori | `core/integrations.ts`, `integrations/{twitch,obs}` e Desktop Bridge | Twitch (Device Code + EventSub) e OBS WebSocket v5, provati solo contro server simulati |
| Overlay: gateway, Studio, pacchetti `.sf-overlay` | `modules/overlays/*` | 37 template originali, import e export sicuri |
| Effetti GIF e suoni, coda con priorità | `modules/effects/*` | GIPHY e Tenor dal browser, libreria locale, mixer |
| API esterna, chiavi con permessi, webhook in entrata | `modules/extapi` | Stream Deck e Touch Portal tramite HTTP e WebSocket |
| Autenticazione, ruoli, cifratura, recovery key, `.sfbak` | `modules/auth`, `core/security`, `core/backup.ts` | ruoli `owner`, `admin`, `moderator` |

### 1.2 Copertura rispetto alle 20 fasi richieste

| Fase | Cosa c'è già | Cosa manca davvero |
|---|---|---|
| 1 Architettura | core unico e servizi condivisi | moduli attivabili e disattivabili, caricamento lazy (server e dashboard), misura della RAM per modulo |
| 2 Automation | actions, sub-actions, trigger, condizioni, variabili, code, cron, retry, cronologia, import ed export | **editor visuale a nodi**, debugger passo-passo, versionamento, priorità vera nelle code delle azioni, macro |
| 3 Chat | Twitch: comandi, alias, ruoli, cooldown, citazioni, contatori, classifiche, gruppi | YouTube, Kick (bloccato: § 2), chat unificata multi-piattaforma, profili utente con storico |
| 4 Overlay Studio | 37 template, editor con livelli, formati 16:9, 9:16 e 1:1, undo e redo | timeline delle animazioni, raggruppamento, alcune tipologie (Music Player, Top Donor, Sponsor) e animazioni (liquid, morphing) da verificare una per una |
| 5 Import/export | `.sf-overlay`, ZIP con protezioni, sandbox, permessi | conversione dei widget StreamElements supportati (solo HTML, CSS e JS con i campi documentati) |
| 6 GIF & Sound | provider, coda, priorità, cooldown, posizioni | collezioni, preferiti, Chaos Mode controllata, richieste GIF da chat con moderazione |
| 7 Soundboard | solo suoni come effetti | **modulo Soundboard completo**, pacchetti di suoni, ducking, Web Soundboard per la community |
| 8 Community | punti interni, classifiche | **RPG** (XP, livelli, badge, quest), **Loyalty Shop**, giochi senza denaro, giveaway |
| 9 Smart Environment | — | **modulo intero** |
| 10 Control Room | dashboard desktop | **Control Room responsive** per tablet e smartphone, profili, kill switch globale |
| 11 Controller | Desktop Bridge nel browser (MIDI, hotkey in primo piano, voce), API per Stream Deck | gamepad, registratore di macro, profili. Plugin nativi Elgato e Touch Portal (§ 2) |
| 12 Creator Tools | widget obiettivo ed eventi recenti | **Goal Studio**, top supporter, giveaway e contest, Now Playing |
| 13 Analytics | cronologia eventi ed esecuzioni | **modulo intero**: aggregati, grafici, CSV, retention |
| 14 AI Assistant | — | **modulo intero**, facoltativo |
| 15 Plugin | API esterna con chiavi (processi esterni) | **plugin installabili** con manifest, permessi e isolamento |
| 16 Moderazione | timeout, ban ed eliminazione su Twitch | filtri, flood e link, regole, registro della moderazione, AI facoltativa |
| 17–20 | processi di release, test e documenti della 0.2.0 | da estendere a ogni nuovo modulo |

### 1.3 Debito tecnico e colli di bottiglia trovati

1. **Nessun modulo si può disattivare.**
   - `ModuleHost.start()` avvia tutto, e `app.ts` importa staticamente ogni modulo.
   - È il punto da cui parte la fase 1.
2. **Dashboard in un unico bundle.**
   - Un solo `index-*.js` da circa 600 KB, senza code splitting: ogni pagina viene caricata subito.
   - Con 14 moduli peggiorerebbe linearmente.
3. **Due code diverse.**
   - Le code delle azioni (`automation/engine.ts`, solo FIFO) e la coda con priorità degli effetti (`effects/queue.ts`) hanno logiche simili ma separate.
   - Vanno unificate in un Queue Manager comune, con priorità, backpressure e overflow.
4. **Timer sparsi.**
   - Ci sono 7 `setInterval` indipendenti: diagnostica ogni 10 s, statistiche agli admin ogni 5 s, Bridge ogni 15 s, prune ogni ora, ping del gateway, ping dell'API esterna, validate di Twitch.
   - Il timer del Bridge gira anche se il Bridge non è mai stato usato.
   - Le statistiche agli admin partono anche senza admin collegati.
   - Serve uno Scheduler unico (una sola wheel) che spenga i compiti dei moduli disattivati e quelli senza destinatari.
5. **RBAC grossolano.**
   - Tre ruoli fissi.
   - Control Room, Web Soundboard, plugin e AI hanno bisogno di permessi per capacità, come già avviene per le chiavi dell'API esterna.
6. **Nessun client HTTP in uscita comune.**
   - Le chiamate a Twitch, alla richiesta web delle automazioni e ai webhook non passano da un unico punto con protezione SSRF, timeout, limiti di dimensione e rate limit.
   - Con molte nuove integrazioni (luci, AI, YouTube) serve un servizio unico.

---

## 2. Vincoli esterni che cambiano il perimetro

Sono dichiarati fin d'ora, per non promettere funzioni che non possono funzionare.

| Vincolo | Su cosa pesa | Soluzione proposta |
|---|---|---|
| **Umbrel è in LAN e non ha un URL pubblico** | Web Soundboard per gli spettatori, login Twitch degli spettatori (OAuth con redirect), pagina per le mance, eventi di Kick (solo webhook HTTPS) | Le funzioni restano complete ma **disattivate finché non si configura un URL pubblico** (tunnel scelto dall'utente: Tailscale Funnel, Cloudflare Tunnel o reverse proxy). Senza URL pubblico funzionano in LAN e da chat: `!sound` e i punti funzionano già senza pagina web. Decisione D1 |
| **YouTube Data API: quota di 10 000 unità al giorno** | Chat e Super Chat di YouTube | Il polling della chat consuma quota. Serve un progetto Google Cloud dell'utente, con l'intervallo che YouTube indica (`pollingIntervalMillis`) e un consumo di quota visibile. Decisione D2 |
| **Plugin nativi Stream Deck e Touch Portal** | Stream Deck e Touch Portal "integrati" | Vanno installati sul PC: sono pacchetti a parte, non funzioni del server. Si propone un plugin Stream Deck originale (SDK Elgato ufficiale, Node) e un plugin Touch Portal (SDK ufficiale), che usano solo l'API esterna esistente. Escono come asset della release, non nell'immagine |
| **Il container non vede USB, seriale, HID o audio del PC** | Arduino ed ESP32 via seriale, MIDI, gamepad, Voicemod, tasti globali | Si passa dal **Desktop Bridge nel browser** (Web Serial, Web MIDI, Gamepad API), come già avviene per MIDI e voce. ESP32 e Arduino in rete usano MQTT o HTTP. Voicemod ha un'API locale sul PC, quindi passa anch'essa dal Bridge |
| **Govee** | luci Govee | API cloud con chiave dell'utente (rate limit stretto) e LAN API UDP solo su alcuni modelli: supporto dichiarato modello per modello |
| **Philips Hue** | Hue | API v2 locale del bridge: l'abbinamento richiede di premere il pulsante fisico. Si usano gli eventi SSE del bridge, senza polling |
| **AI** | AI Assistant e moderazione AI | Disattivata di default. Provider compatibile con l'API OpenAI o Anthropic, oppure un endpoint locale (per esempio Ollama) configurato dall'utente. Nessun modello gira nell'immagine |
| **Proprietà intellettuale** | matrici di parità e template | Ci si basa sulla documentazione pubblica delle funzioni, senza copiare codice, UI, nomi di asset o testi |

---

## 3. Architettura di destinazione (fase 1)

### 3.1 Module Manifest e attivazione

```ts
interface ModuleManifest {
  id: 'automation' | 'chat' | 'alerts' | 'studio' | 'effects' | 'soundboard' | 'community'
    | 'smart' | 'control-room' | 'controllers' | 'analytics' | 'creator' | 'ai' | 'plugins';
  core?: boolean;             // automation, studio e chat: sempre attivi
  dependsOn?: string[];
  load: () => Promise<AppModule>;   // import() dinamico: il codice non viene caricato se il modulo è disattivato
  permissions: string[];      // capacità esposte al RBAC
}
```

**Regole:**
- Le **migrazioni** di tutti i moduli si applicano sempre, perché lo schema resta coerente anche se un modulo è spento. Il **codice** e i **timer** partono invece solo se il modulo è attivo.
- Attivare o disattivare un modulo avviene a caldo: `stop()` libera timer, connessioni e sottoscrizioni al bus, e un test lo verifica.
- Quando un modulo si spegne, le sue sub-action e i suoi trigger restano nel catalogo come "modulo disattivato". Le automazioni che li usano falliscono con un messaggio chiaro e non vengono cancellate.
- La dashboard carica ogni pagina con `React.lazy` e il menu mostra solo i moduli attivi.

### 3.2 Servizi condivisi

Nessun modulo crea un proprio motore. Ogni servizio esiste in una sola copia:

| Servizio | Origine |
|---|---|
| **Event Bus e Event Router** | esistente |
| **Trigger, Action e Condition Registry** | estrazione dall'Automation Engine attuale; ogni integrazione e plugin vi registra le proprie capacità |
| **Queue Manager** | unifica le due code: FIFO o priorità, concorrenza, backpressure, overflow (`drop`, `replace-lowest`, `reject`), persistenza facoltativa |
| **Scheduler** | una sola timer wheel per intervalli, cron e timeout; i compiti di un modulo fermo vengono rimossi |
| **Outbound HTTP** | `fetch` con blocco degli IP privati quando non serve la LAN, oppure una allowlist esplicita dei dispositivi locali; timeout, limite di dimensione delle risposte e rate limit per host |
| **Secrets** | `KeyManager` esistente: le chiavi delle nuove integrazioni sono cifrate come quelle di Twitch e OBS |
| **Capabilities e RBAC** | permessi per capacità, per esempio `soundboard.play`, `obs.scene.set` o `points.grant`; i ruoli sono insiemi di permessi; le chiavi API, le sessioni della Control Room, i token della Web Soundboard e i plugin usano tutti lo stesso modello |

### 3.3 Budget prestazionale (obiettivi da misurare, non risultati)

| Indicatore | Baseline misurata 0.2.0 (linux amd64, runner CI) | Obiettivo |
|---|---:|---:|
| RAM a riposo, moduli base | 140,0 MB | ≤ 160 MB |
| RAM con i moduli core attivi e le integrazioni collegate | — | ≤ 220 MB |
| CPU a riposo | 0,3 % | ≈ 0 (≤ 0,5 %) |
| Event Bus p95 a 20 eventi/s | 2,6 ms | ≤ 3,5 ms |
| Eventi persi o duplicati | 0 | 0 |
| JS della dashboard al primo caricamento | ~600 KB (non compresso) | ≤ 250 KB, con le pagine dei moduli lazy |

**Come si misura:**
- `scripts/measure.mjs` viene esteso con una misura **per modulo**: RSS con tutti i moduli spenti, poi con un modulo alla volta acceso.
- Si aggiunge un test di **soak di 30 minuti** con eventi continui, che controlla la crescita dell'heap e l'assenza di perdite.
- Ogni sotto-milestone si chiude con la tabella aggiornata. Un modulo che supera il budget va ottimizzato, oppure documentato come costo opzionale.

### 3.4 Dipendenze

La regola resta: prima si guarda se basta lo stack esistente. Candidate, tutte pure JS e compatibili con ARM64:

| Candidata | Uso | Alternativa senza dipendenze |
|---|---|---|
| `@xyflow/react` (MIT, solo dashboard e lazy) | editor visuale a nodi | editor SVG proprio: più lavoro, meno funzioni di accessibilità. Decisione D3 |
| `mqtt` (MIT) | MQTT, ESP32, Home Assistant via MQTT | client MQTT 3.1.1 minimale proprio, di circa 400 righe |
| nessuna | Hue, Nanoleaf e WLED (HTTP, SSE, WebSocket), OSC e Art-Net (UDP via `node:dgram`), Home Assistant (WebSocket con `ws`, già presente) | — |
| nessuna | grafici di Analytics | SVG nella dashboard |

---

## 4. Sotto-milestone interne

Ognuna si chiude con test verdi, CI verde, misure e documenti aggiornati, ma **senza pubblicare nulla**. Alla fine esce una sola release.

| # | Sotto-milestone | Fasi coperte | Contenuto principale | Criterio di uscita |
|---|---|---|---|---|
| **M1** | Core modulare e performance | 1, parte della 17, harness della 18 | Module Manifest, attivazione a caldo, Queue Manager unico, Scheduler unico, Outbound HTTP, Capabilities e RBAC, code splitting della dashboard, misura per modulo, soak test | 0.2.0 → M1 con le stesse funzioni e tutti i test esistenti verdi; RAM a riposo ≤ baseline + 5 MB; un modulo spento non ha timer né connessioni |
| **M2** | Automation Center | 2 | editor visuale a nodi (conversione bidirezionale con il formato attuale delle azioni, quindi niente doppio motore), debugger passo-passo, versioni con diff e ripristino, template, priorità nelle code, macro, eventi personalizzati | ogni azione esistente si apre nell'editor e torna identica; test di round-trip |
| **M3** | Chat, moderazione e YouTube | 3, 16 | chat unificata, profili utente multi-piattaforma (solo collegamenti verificati), filtri (parole, link, flood, caps, emote), registro della moderazione, auto-timeout dove l'API lo consente, YouTube (D2), Kick predisposto tramite webhook (D1), AI moderation facoltativa (dopo M7) | test con server simulati per YouTube, Twitch e Kick; nessuna regola AI sostituisce quelle esplicite |
| **M4** | Community Center e Soundboard | 7, 8 | punti con regole e transazioni (ledger con saldo verificabile), XP, livelli, badge, quest, streak, Loyalty Shop, giochi senza denaro (dadi, ruota, quiz, trivia, voti, giveaway, sfide, obiettivi e battaglie di squadra), Soundboard con pacchetti, ducking, fade, kill switch, `!sound` e `!soundpack`, Web Soundboard con token temporanei e revocabili | transazioni atomiche (test di concorrenza); nessun cash-out; Web Soundboard attiva solo con un URL pubblico configurato |
| **M5** | Overlay, effetti e Creator Tools | 4, 5, 6, 12 | timeline delle animazioni, gruppi, tipologie e animazioni mancanti (rilevate voce per voce rispetto all'elenco della fase 4), conversione dei widget StreamElements supportati, collezioni, preferiti, Chaos Mode, richieste GIF da chat, Goal Studio, top supporter, contest, Now Playing (da sorgenti autorizzate, o inserito a mano o via API) | ogni template e tipologia è provato in un test di rendering; round-trip dell'export senza perdite |
| **M6** | Control Room, controller e Smart Environment | 9, 10, 11 | Control Room responsive (PWA facoltativa, senza installazioni) con sessioni e ruoli dedicati, profili e kill switch globale; gamepad, Web Serial e registratore di macro nel Bridge; plugin Stream Deck e Touch Portal originali come asset; Hue, Nanoleaf, WLED, MQTT, Home Assistant, OSC, Art-Net, Govee (D4), luci reattive all'audio (analisi nel browser, nessun audio sul server) | ogni connettore ha un simulatore nei test; zero polling dove il dispositivo offre eventi |
| **M7** | Analytics, AI Assistant e plugin | 13, 14, 15 | aggregati incrementali (tabelle per giorno, senza scansioni complete), grafici, CSV, retention e cancellazione; AI facoltativa con budget, timeout e conferma per le azioni che cambiano la configurazione; plugin con manifest e permessi, eseguiti in **processi figli** con il permission model di Node (`--permission`, accesso solo alla propria cartella, rete solo tramite il proxy delle capacità), più install, update, disable, uninstall e log | test di isolamento: un plugin non legge il DB, i segreti o altri file; l'AI non esegue azioni senza conferma |
| **M8** | Sicurezza, performance, documenti e release | 17–20 | audit completo di ogni modulo (SECURITY_REVIEW), confronto con la baseline 0.2.0, matrici di parità con Streamer.bot, Lumia, StreamElements e Streamlabs (con Touch Portal e Stream Deck), STREAMFORGE_MODULES, PLUGIN_DEVELOPMENT, migrazioni 0.2.0 → 0.3.0, e infine la release | tutti i 13 controlli della fase 20 |

**Ordine e motivi:**
- M1 viene prima perché tutto il resto dipende da moduli attivabili e da servizi condivisi.
- M2 viene presto perché ogni modulo successivo espone azioni nell'editor.
- M4 viene prima di M5 e M6 perché i punti alimentano shop, soundboard e luci.

---

## 5. Release unica (fase 20)

La versione proposta è la **0.3.0**. La sequenza ripete quella già verificata per la 0.2.0:
1. CI verde su `main` con build amd64 e arm64.
2. `release-image.yml` con conferma: tag immutabile e digest.
3. `verify-public.yml`.
4. `umbrel-e2e.yml` e `umbrel-update.yml`, cioè installazione, aggiornamento 0.2.0 → 0.3.0 e rollback a 0.2.0, su amd64 e arm64.
5. Linter Umbrel con `--check-images`.
6. Solo dopo, aggiornamento dello store.

`latest` non si usa mai come riferimento di deployment.

**Dati durante l'aggiornamento:**
- le migrazioni sono solo additive;
- prima di ogni migrazione si fa una copia `pre-migration` automatica, come già avviene;
- un test di migrazione parte da un database 0.2.0 popolato.

---

## 6. Stima e rischi

**Dimensione:**
- È di gran lunga la milestone più grande: circa 3–4 volte la 0.2.0.
- A titolo indicativo servono **30–45 sessioni di lavoro**, con M1, M2 e M4 come le più pesanti.

**Rischi principali:**
- **RAM con molti moduli attivi.** Si mitiga con il caricamento lazy e la misura per modulo, e un modulo che sfora resta opzionale.
- **Isolamento dei plugin.** Il permission model di Node è stabile in Node 26 ma non è una sandbox di sicurezza totale: un plugin installato resta codice di cui l'utente si fida, con capacità limitate. Va documentato senza esagerare le garanzie.
- **API esterne mai provate dal vero.** Twitch, YouTube, Hue e gli altri sono provati con simulatori. Le prove reali spettano all'utente, come per la 0.2.0.
- **Perimetro.** Se un punto risulta impraticabile, finisce nella matrice come "bloccato" o "dipendenza esterna", senza pulsanti finti.

---

## 7. Decisioni richieste al proprietario

| # | Decisione | Proposta |
|---|---|---|
| D1 | Esposizione pubblica per Web Soundboard, login degli spettatori, mance e Kick | Funzioni complete ma **spente di default**; si attivano solo inserendo un URL pubblico (tunnel a scelta dell'utente). La guida documenta Tailscale Funnel e Cloudflare Tunnel |
| D2 | YouTube | Sì, con un progetto Google Cloud dell'utente e il consumo di quota mostrato |
| D3 | Editor a nodi | `@xyflow/react` caricato in lazy solo nella pagina dell'editor. Il server non ne risente |
| D4 | Govee | Solo LAN API, sui modelli che la supportano. La cloud API resta facoltativa |
| D5 | Versione finale | 0.3.0, con la 0.2.0 come rollback |

Finché non c'è risposta si procede con le proposte, che restano reversibili prima della release.

---

## 8. Collaudo 0.2.0 in corso

Il collaudo sul Mac Pro della 0.2.0 pubblicata ([MACPRO_REAL_HARDWARE_TEST.md](MACPRO_REAL_HARDWARE_TEST.md)) è indipendente da questo branch e prosegue in parallelo. I problemi trovati lì vengono segnalati prima di qualsiasi correzione. Se servisse, una correzione andrebbe su `main` come 0.2.x, solo con il consenso esplicito del proprietario.

---

## 9. Backlog di rilascio 0.3.0

Attività chieste dal proprietario all'approvazione di M2 (2026-12-01). Vanno chiuse prima della release 0.3.0; nessuna autorizza da sola l'avvio di una milestone, la pubblicazione di immagini GHCR, modifiche allo store o release intermedie.

| # | Attività | Stato | Chiusa quando |
|---|---|---|---|
| R1 | **Rollback compatibile con 0.2.0, soprattutto per le automazioni con macro.** Oggi la 0.2.0 rifiuta per intero un'esportazione che contiene macro (risposta 400, nessuna scrittura), ma l'esportazione della 0.3.0 non lo segnala. Non deve essere possibile creare un'esportazione apparentemente valida che la versione precedente non sa importare | **fatto** (`0b8b4fd`, D-59; CI 46939994608, umbrel-update 46939942982) | esiste un'esportazione "per 0.2.0" che la 0.2.0 importa sempre, oppure l'esportazione dichiara in modo esplicito e bloccante che non è importabile dalla 0.2.0; un test in `umbrel-update.yml` e in `upgrade-local.mjs` lo verifica su amd64 e arm64 |
| R2 | **Documentare che il rollback ripristina il database precedente** e che versioni, bozze, macro, template e ogni altra modifica successiva all'aggiornamento vanno perse | **fatto** (`1f39da8`, D-60; ROLLBACK.md § E) | [ROLLBACK.md](ROLLBACK.md) § B e le note di rilascio 0.3.0 lo dicono prima dei comandi, con il rimedio di R1 |
| R3 | **Pianificare i test reali OBS e Twitch** (Prova e Debug con effetti reali attivi, azioni OBS, chat, punti canale) | da pianificare | piano di prova scritto, da eseguire nell'ambiente del proprietario; finché non è eseguito i test restano "non verificati" |
| R4 | **Pianificare la validazione su umbrelOS reale e Mac Pro amd64** (installazione, aggiornamento 0.2.0 → 0.3.0, rollback) | da pianificare | piano scritto, collegato al collaudo 0.2.0 di [MACPRO_REAL_HARDWARE_TEST.md](MACPRO_REAL_HARDWARE_TEST.md) (§ 8), da eseguire dal proprietario |
| R5 | **Test browser automatizzati per l'editor visuale**, quando possibile | da fare | test in CI che aprono l'editor, convertono un'azione avanti e indietro, eseguono Prova in simulazione e controllano che non parta nessuna richiesta esterna |

**Integrazioni reali di M3 non verificate** (chieste dal proprietario all'approvazione di M3, 2026-12-01; dettaglio in [M3_REPORT.md § 8.1](M3_REPORT.md)). Restano nel backlog e "non verificate" finché il proprietario non le esegue:

| Integrazione | Rientra in |
|---|---|
| Moderazione Twitch su un canale reale (nuovo scope `moderator:manage:warnings`; elimina, avvisa, timeout, ban, unban, annulla; prima osservazione, poi applicazione) | R3 |
| YouTube su una live reale (progetto Google Cloud e client OAuth del proprietario, lettura chat entro la quota, azioni di moderazione, costo reale della quota) | R3 |
| Falsi positivi nella chat reale (modalità osservazione con registro prima di passare ad applicazione) | R3 |
| umbrelOS sul Mac Pro reale (aggiornamento, riavvio e rollback con dati M3; benchmark con 20, 100 e 200 regole) | R4 |
| Aggiornamento dal Community App Store (solo con la release 0.3.0) | R4 |
| Azioni sui singoli messaggi nella pagina Chat con messaggi Twitch reali e test E2E nel browser | R3, R5 |

**Integrazioni reali di M4 non verificate** (chieste dal proprietario all'approvazione di M4, 2026-12-01; dettaglio in [M4_REPORT.md § 8.1](M4_REPORT.md)). Restano nel backlog e "non verificate" finché il proprietario non le esegue:

| Integrazione | Rientra in |
|---|---|
| Punti canale Twitch collegati ai suoni su un canale reale (Affiliate o Partner): riscatto, suono, stato del riscatto | R3 |
| Guadagno di punti dalla chat su una live reale, con le impostazioni anti-farming | R3 |
| Soundboard web tramite il tunnel o il reverse proxy del proprietario, aperta da un'altra rete (con `TRUST_PROXY`) | R3 |
| Audio della soundboard in OBS reale (volume, sovrapposizione, kill switch) | R3 |
| umbrelOS sul Mac Pro reale (aggiornamento, riavvio e rollback con dati M4; `measure-community.mjs`) | R4 |
| Aggiornamento dal Community App Store (solo con la release 0.3.0) | R4 |

**Funzioni della riga M4 non implementate** (Q5, decisione del proprietario all'approvazione di M4: non eliminarle). Restano nel backlog; non sono implementate e non vanno dichiarate tali. M4 non viene ampliata: la milestone in cui farle la decide il proprietario.

| Funzione | Stato |
|---|---|
| Quiz e trivia | non implementati |
| Sfide | non implementate |
| Battaglie di squadra | non implementate |
| Audio ducking | non implementato (la soundboard ha dissolvenza e politiche di sovrapposizione, non abbassa altro audio) |
| Pacchetti audio originali aggiuntivi | non prodotti (c'è solo il pacchetto sintetico della 0.2.0; i pacchetti si possono importare) |

**Obiettivi prestazionali di M4 non raggiunti** (deviazioni accettate dal proprietario il 2026-12-01; gli obiettivi restano quelli originali e restano **non raggiunti**; misure in [M4_REPORT.md § 4.3](M4_REPORT.md)):

| Obiettivo originale | Misurato | Causa |
|---|---|---|
| Community: p99 per messaggio di chat sotto 0,1 ms | 2–14 ms sui runner CI (amd64 e arm64), 1,6 ms sul Mac di sviluppo | code dovute ai checkpoint del WAL di SQLite (verificato sul Mac; causa probabile sui runner). Q4: nessuna modifica globale al WAL ora; ottimizzazione rinviata a M8, misurata sull'intera applicazione |
| RAM a riposo: meno di +2 MB per modulo | +1,4 MB (amd64) e +2,7 MB (arm64) con entrambi i moduli attivi; **+4,7 MB sul Mac** con entrambi i moduli attivi | non attribuita con certezza (M4_REPORT.md § 4.3) |

**Soundboard web remota: verifica prima dell'esposizione** (richiesta del proprietario all'approvazione di M4). La funzione remota resta **disattivata per impostazione predefinita** (`remote.enabled: false` in `packages/shared/src/soundboard.ts`; i link non si creano finché non è attivata e non c'è un URL pubblico). Prima di consentirne l'esposizione tramite tunnel o reverse proxy vanno verificati tutti i punti seguenti; finché non lo sono, la guida non deve proporre l'esposizione. La colonna "Stato attuale" descrive il codice, **non è una verifica**.

| # | Da verificare | Stato attuale (dal codice, non verificato end-to-end) | Chiuso quando |
|---|---|---|---|
| S1 | Configurazione esplicita dei proxy attendibili | `TRUST_PROXY` vuoto per impostazione predefinita: nessun proxy è fidato. Se impostato, Fastify riceve solo l'elenco di indirizzi indicato; la fiducia "a numero di hop" non è usata | test che avvia il server con e senza `TRUST_PROXY` e controlla l'indirizzo client risultante; guida che spiega il valore da impostare per tunnel e reverse proxy |
| S2 | Identificazione corretta dei client | il limite per IP usa l'indirizzo calcolato da Fastify; senza `TRUST_PROXY`, dietro un proxy tutti gli spettatori risultano un solo client | test con richieste da un proxy fidato che inoltra indirizzi diversi: ciascuno ha il proprio limite |
| S3 | Rate limit per spettatore | esistono il limite per link (6/min predefinito) e per IP (30/min); non c'è un limite per spettatore distinto dal link | definito cosa identifica uno spettatore (link personale o IP fidato), con test |
| S4 | Protezione contro lo spoofing di `X-Forwarded-For` | senza `TRUST_PROXY` l'header è ignorato; con `TRUST_PROXY` conta solo se la richiesta arriva da un indirizzo fidato. **Non c'è ancora un test** | test: una richiesta diretta con `X-Forwarded-For` falso non cambia l'IP né aggira il limite, con e senza `TRUST_PROXY` |
| S5 | Separazione completa dalle API amministrative | la soundboard web usa solo `/sb/` e `/api/sb/v1` con token propri; il token non apre una sessione amministrativa. Non c'è un test che lo dimostri su tutte le rotte | test: un token della soundboard web ottiene 401 su ogni rotta `/api/v1`; il tunnel può esporre solo `/sb/` e `/api/sb/v1` (configurazione documentata) |

**Integrazioni reali di M5 non verificate** (dettaglio in [M5_REPORT.md § 8](M5_REPORT.md#8-real-checks-still-missing-and-limits)). Restano nel backlog e "non verificate" finché il proprietario non le esegue:

| Integrazione | Rientra in |
|---|---|
| Obiettivi mossi da eventi Twitch reali (follow, sub, regali, bits) e YouTube reali (Super Chat, abbonamenti) | R3 |
| Template, fotogrammi chiave, numeri animati e `glass-reflection` in OBS reale (CEF, cadenza dei fotogrammi) | R3 |
| Now Playing inviato da un vero programma musicale tramite API esterna o webhook | R3 |
| Widget StreamElements del proprietario con i nuovi eventi dello shim | R5 / manuale |
| umbrelOS sul Mac Pro reale (aggiornamento, riavvio e rollback con dati M5; `measure-creator.mjs`) | R4 |
| Aggiornamento dal Community App Store (solo con la release 0.3.0) | R4 |

**Funzioni di M5 rinviate** (non implementate, non vanno dichiarate tali). Le classifiche lunghe dei supporter su richiesta non sono più qui: fatte dopo l'approvazione (D-57).

| Funzione | Stato |
|---|---|
| Contest (iscrizioni con contenuto e voto) | rinviato (C5, D-51) |
| Contest ridotto (sondaggio tra gli iscritti a un giveaway) | rinviato dal proprietario (D-56) |
| Pagina mance | esclusa dalla 0.3.0 (C4) |
| Test nel browser dell'editor visuale (R5) | ancora da fare: M5 ha introdotto Playwright, i test di rendering degli overlay e un progetto end-to-end della dashboard (esportazione), non i test dell'editor |
| Nome accessibile degli interruttori di selezione nella pagina Import/Export | da fare (trovato durante le verifiche di M5, fuori dal perimetro) |
