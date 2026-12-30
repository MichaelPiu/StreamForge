# StreamForge — Roadmap di sviluppo

> Stato: proposta Fase 0. Regola: **non si passa alla milestone successiva finché quella corrente non supera i criteri di completamento.** Le stime presuppongono un solo sviluppatore (Claude) con revisione del supervisore a ogni milestone.

## Principi trasversali

- **Definizione di "fatto"**: codice + test automatici verdi + documentazione aggiornata + (per le integrazioni) prova contro il servizio reale con esito registrato in `docs/verification/`. Interfacce senza backend funzionante non contano come fatte.
- **Ogni milestone produce un'immagine Docker installabile** sul tuo store Umbrel come versione `0.x` di prova.
- **Strategia di test**: unit (Vitest), integrazione con server mock per ogni provider (`test/mocks/`), E2E dashboard e overlay (Playwright), test di carico eventi, test manuali documentati contro servizi reali.

## Stato al 2026-12-30 — versione 0.4.0 (candidata, funzioni bloccate)

| Versione | Contenuto | Stato |
|---|---|---|
| 0.3.0 | Platform Expansion, M1–M5 | pubblicata il 2026-12-04 |
| 0.4.0 | Platform Completion: script in sandbox, Desktop Bridge, plugin Stream Deck, inventario, Channel Points, recupero dopo un ripristino, widget | funzioni bloccate (D-95); mancano CI, prove reali e pubblicazione: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md) |
| 0.4.1 | MIDI completo, comandi vocali, motore vocale locale, StreamElements, Streamlabs, bot Discord, API esterna Loyalty, altre pagine dedicate | rinviata, non iniziata |
| da definire | Kick in entrata | richiede un URL pubblico |

## Stato al 2026-11-29 — versione 0.2.0

La milestone "Overlay Studio, import/export e parità con Streamer.bot" (più la Fase 11, Interactive GIF & Sound) ha anticipato parti delle fasi 2–6. Dettaglio riga per riga in [STREAMERBOT_FEATURE_PARITY.md](STREAMERBOT_FEATURE_PARITY.md); riepilogo in [RELEASE_MILESTONE_REPORT.md](RELEASE_MILESTONE_REPORT.md).

| Fase | Stato nella 0.2.0 | Cosa manca per i criteri di completamento |
|---|---|---|
| 1 — Foundation | completata (0.1.0) | prova su Umbrel reale e in OBS (responsabile) |
| 2 — Integrations | Twitch (EventSub, chat, Helix) e OBS WebSocket 5 implementati, provati **solo contro server simulati** | prove reali registrate; YouTube, Kick, StreamElements/Streamlabs (donazioni), Meld |
| 3 — Automation Engine | motore, trigger, 101 sub-action, code, variabili, comandi, timer, cron, cronologia, import/export | editor a grafo (oggi editor ad albero), `wait` persistente oltre il riavvio, scenari su OBS reale |
| 4 — Alert Studio | alert, coda, varianti per evento, media library, template, editor | accorpamento gift, profanity filter, test visivi anteprima/OBS |
| 5 — Overlay Studio & Chat | editor a canvas, widget, 37 template, import/export `.sf-overlay` | multi-chat oltre Twitch, ruolo moderatore |
| 6 — Plugins & Advanced | API esterne con chiavi, webhook, Desktop Bridge nel browser | plugin host in sandbox (QuickJS), plugin di esempio |
| 7 — Release | — | QA completo, Pi 5, 1.0 |


---

## FASE 0 — Research & Architecture *(questa consegna)*

- **Obiettivi**: capire riferimenti, API e vincoli; scegliere stack e architettura.
- **Task**: analisi Streamer.bot e StreamElements, matrice, verifica API, licenze, stack, architettura, DB, sicurezza, roadmap, piano di test.
- **Criteri di completamento**: 7 documenti approvati dal supervisore; decisioni aperte di `DECISIONS.md` risolte.
- **Test**: n/a (documentale).
- **Dipendenze**: nessuna.
- **Rischi**: informazioni di fonte secondaria (marcate V3) da verificare in Fase 2.

## FASE 1 — Foundation *(~3 sprint da 1 settimana)*

> **Stato (2026-11-28)**: Sprint 1 completato e in revisione: vedi [`sprints/SPRINT_1_REPORT.md`](sprints/SPRINT_1_REPORT.md). Implementati i task 1–11 tranne la **verifica reale** di Docker, Umbrel e OBS (task 11 e primi due criteri di completamento), proposta come Sprint 1b. Le scelte di stack sono cambiate rispetto a questo piano: `node:sqlite` invece di better-sqlite3 + Kysely, npm workspaces invece di pnpm, Node 26 (ADR-019 → ADR-022).

- **Obiettivi**: un'app installabile su Umbrel con login, dashboard vuota ma reale, event bus, WebSocket e un overlay di prova funzionante end-to-end.
- **Task**
  1. Monorepo pnpm + TypeScript strict + ESLint + Prettier + Vitest + CI GitHub Actions.
  2. Core: container moduli, ciclo di vita, config, shutdown ordinato.
  3. DB: SQLite + Kysely + sistema di migrazioni + backup pre-migrazione.
  4. Logging pino con redactor, pagina diagnostica (RAM, CPU, event-loop lag, versione).
  5. Auth: wizard primo avvio, argon2id, sessioni, CSRF, rate limit, API token.
  6. Secret Store (AES-256-GCM, `secret.key`, recovery key).
  7. Event Engine: schema `StreamEvent`, normalizzazione, dedup, event log, endpoint "evento di test".
  8. API Gateway: REST `/api/v1` + OpenAPI + WS admin con eventi live.
  9. Overlay Gateway: token overlay (genera/rigenera/revoca), WS con resume `seq` + ack, overlay "debug" che mostra eventi di test.
  10. Dashboard: shell (sidebar, layout, tema scuro, design token), login, pagina eventi live, impostazioni, diagnostica.
  11. Docker multi-stage multi-arch, health check, packaging Umbrel su store di test.
- **Criteri di completamento**
  - Installazione dal tuo store Umbrel senza terminale; primo accesso con password Umbrel; cambio password.
  - Evento di test inviato da dashboard compare nella Browser Source di OBS in < 500 ms in LAN.
  - Overlay che perde la connessione (kill del container) recupera da solo e non perde eventi.
  - RAM a riposo ≤ 120 MB su arm64.
  - Copertura test ≥ 80% su core/auth/events.
- **Test richiesti**: unit auth/crypto/migrazioni/dedup; integrazione CSRF, rate limit, resume WS; E2E login + overlay; test di riavvio container.
- **Dipendenze**: approvazione Fase 0.
- **Rischi**: build multi-arch di moduli nativi (`better-sqlite3`, `argon2`) → mitigazione: prebuild o fallback `node:sqlite` / `@node-rs/argon2`.

## FASE 2 — Integrations *(~4 sprint)*

- **Obiettivi**: eventi reali da tutte le piattaforme supportate dentro l'Event Engine; controllo OBS.
- **Task**
  1. SDK `Connector` + Integration Manager (stato, test, backoff, log per integrazione, UI uniforme).
  2. **Twitch** (port in TS del codice esistente + tutte le sottoscrizioni del documento API, azioni Helix, account bot).
  3. **OBS** obs-websocket v5: connessione, scene, sorgenti, audio, filtri, transizioni, screenshot, stream/record, eventi.
  4. **YouTube**: OAuth, ricerca live attiva, streamList gRPC, Super Chat/Sticker/membership, invio/moderazione, monitor quota.
  5. **StreamElements** (Astro) e **Streamlabs** (Socket API) → donazioni.
  6. **Kick**: OAuth PKCE, azioni in uscita, ricezione webhook firmati via tunnel (guida Cloudflare Tunnel).
  7. **2b — Desktop Bridge + Meld Studio** (se approvato: vedi DECISIONS ADR-011).
- **Criteri di completamento**: per ogni integrazione, checklist in `API_INTEGRATIONS.md §9` spuntata con prova reale registrata; riconnessione automatica verificata (rete staccata 60 s); nessun token in log/API (test automatico).
- **Test richiesti**: mock server per ogni provider, test contratto sui payload reali salvati (anonimizzati), test riconnessione, test reali manuali.
- **Dipendenze**: Fase 1; account di test (Twitch, YouTube, Kick, SE, Streamlabs) **forniti dal responsabile del progetto**.
- **Rischi**: quota YouTube, Kick richiede URL pubblico, cambi di API (Kick è la più giovane e cambia spesso), Meld non raggiungibile dal server.

## FASE 3 — Automation Engine *(~4 sprint)*

- **Obiettivi**: motore di automazione completo con editor visuale e debugger.
- **Task**: modello del grafo + validazione; interprete con run persistenti; registry di trigger/azioni/condizioni alimentato dai connettori; variabili a 6 livelli; template engine; cooldown/concorrenza; Scheduler (cron, intervalli, solo-se-live, wait persistenti); azioni base (chat, OBS, HTTP, webhook, Discord, variabili, wait, call, alert); editor React Flow (palette, form generati dagli schemi, rami, validazione live, undo/redo, gruppi); test con payload modificabile + traccia sul grafo; import/export JSON versionato; comandi chat.
- **Criteri di completamento**: i 4 scenari di esempio del brief funzionano end-to-end su OBS reale (follower → alert + cambio scena; donazione > 50 € → variante speciale; raid → sequenza; comando chat → alert); una `wait` di 10 minuti sopravvive al riavvio; loop trigger→azione→trigger bloccato dal limitatore.
- **Test richiesti**: unit interprete (ogni tipo di nodo), property-based su condizioni, integrazione end-to-end con mock, E2E editor.
- **Dipendenze**: Fase 2 (almeno Twitch + OBS).
- **Rischi**: complessità UX dell'editor → prototipo navigabile da approvare a inizio fase.

## FASE 4 — Alert Studio *(~4 sprint)*

- **Obiettivi**: alternativa completa all'AlertBox, interamente locale.
- **Task**: alert engine (varianti, priorità, condizioni, accorpamento gift, profanity filter); coda (priorità, ritardo, skip, pausa, resume, clear, dedup, rate limit, replay); media library con upload sicuri; editor visuale (layout, testi, font, colori, posizione, animazioni entrata/uscita, durata, suoni, volume, variabili, CSS/HTML in sandbox, anteprima live identica al render OBS); libreria di **template originali** in 10 categorie; pannello coda in dashboard; integrazione con Automation Engine (azione "mostra alert" e trigger "alert terminato").
- **Criteri di completamento**: 100 eventi in 10 secondi gestiti senza perdite né duplicati, con accorpamento; anteprima e OBS visivamente identiche (screenshot test); suite XSS verde; ≥ 20 template.
- **Test richiesti**: unit coda, E2E editor, test visivi Playwright, test XSS/sandbox, test carico.
- **Dipendenze**: Fase 1 (overlay), Fase 2 (eventi reali), Fase 3 (azioni).
- **Rischi**: prestazioni animazioni nel CEF di OBS su PC modesti → solo animazioni CSS su transform/opacity.

## FASE 5 — Overlay Studio & Chat *(~3 sprint)*

- **Task**: editor overlay a canvas con widget (recent, top, goal, chatbox, event list, countdown, timer, info stream, custom); goal persistenti; multi-chat unificata con badge/emote; moderazione (ban, timeout, delete) multipiattaforma; filtri, blacklist/whitelist; risposte automatiche; ruolo "moderatore" per utenti della dashboard.
- **Criteri di completamento**: chat Twitch+YouTube(+Kick con tunnel) nella stessa vista con latenza < 1 s; moderazione verificata su account reali; ogni widget disponibile come URL dedicato in OBS.
- **Dipendenze**: Fasi 2–4. **Rischi**: volume chat su canali grandi → virtualizzazione lista, retention breve.

## FASE 6 — Plugins & Advanced *(~4 sprint)*

- **Task**: plugin host QuickJS + manifest + permessi + install/uninstall/enable; plugin-sdk e 2 plugin di esempio (es. Ko-fi via webhook, Spotify "now playing"); script engine nelle automazioni; API pubbliche documentate (REST + WS) per Stream Deck/Companion; import/export globale; template di automazione (loyalty, giveaway, quote, contatori, subathon); Desktop Bridge esteso (hotkey, avvio programmi) se approvato.
- **Criteri di completamento**: test di evasione sandbox verdi; un plugin di esempio installabile da file senza riavvio.
- **Rischi**: superficie di sicurezza → revisione dedicata.

## FASE 7 — Release *(~2 sprint)*

- **Task**: QA completo, test di performance su Pi 5 e x86, audit sicurezza (vedi SECURITY_PLAN §12), documentazione utente (IT/EN), backup/restore da UI verificati, aggiornamenti con migrazioni testate da ogni versione precedente, pacchetto Umbrel definitivo, release candidate.
- **Criteri di completamento**: budget risorse rispettati; zero bug bloccanti; aggiornamento da 0.x a 1.0 senza perdita dati; restore su installazione pulita verificato.

---

## Piano di test complessivo

| Livello | Strumento | Quando |
|---|---|---|
| Unit | Vitest | Ogni commit (CI) |
| Integrazione con mock provider | Vitest + mock server | Ogni commit |
| Contratto payload reali | Fixture anonimizzate da eventi reali | Ogni commit |
| E2E dashboard e overlay | Playwright (Chromium, simile al CEF di OBS) | Ogni PR |
| Visivi alert | Playwright screenshot | Ogni PR (Fase 4+) |
| Carico | Script che inietta eventi (raid, gift bomb) | Fine milestone |
| Risorse | Misura RSS/CPU in container su arm64 | Fine milestone |
| Servizi reali | Checklist manuale con prova registrata | Ogni integrazione |
| Sicurezza | Test dedicati + npm audit + Trivy + ZAP baseline | Ogni milestone, completo in Fase 7 |

---

## Primo sprint operativo proposto (Fase 1 — Sprint 1, 1 settimana)

**Obiettivo dello sprint**: "scheletro che respira" — container installabile, login funzionante, evento di test che arriva a un overlay in OBS.

| # | Task | Criterio di accettazione |
|---|---|---|
| 1 | Inizializzare repository git `streamforge` (monorepo pnpm, TS strict, lint, Vitest, CI) | `pnpm test` e `pnpm lint` verdi in CI |
| 2 | Core: container moduli + lifecycle + config da env | Avvio/arresto ordinato testato |
| 3 | DB: Kysely + runner migrazioni + migrazione 0001 (core, auth, settings, events) | Migrazione idempotente; backup pre-migrazione |
| 4 | Logger pino + redactor | Test: un token finto non compare mai nei log |
| 5 | Auth minima: wizard owner, login, sessione, CSRF | Test integrazione verdi |
| 6 | Event bus + endpoint "evento di test" + event log | Evento salvato e pubblicato; dedup testata |
| 7 | Overlay debug + token overlay + WS con resume | E2E: overlay riceve eventi; recupero dopo disconnessione |
| 8 | Dashboard shell: login, sidebar, pagina eventi live (tema scuro con design token) | E2E login + evento live |
| 9 | Dockerfile multi-arch + compose standalone + bozza pacchetto Umbrel | Immagine < 200 MB, health check OK, avvio in < 5 s |

**Fuori dallo sprint**: qualsiasi integrazione reale (Fase 2).
**Input necessari dal responsabile**: approvazione stack e decisioni aperte; nome dell'account/organizzazione GitHub e del registro immagini; conferma dell'uso dello store `umbrel-store-michaelpiu`.
