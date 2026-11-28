# Report Sprint 1 — Fase 1 Foundation

> Data: 2026-11-28 · Stato: **completato, in attesa di revisione** · Prossimo sprint: **non avviato**

## 1. Sintesi

Lo Sprint 1 ha prodotto le fondamenta funzionanti di StreamForge. Il monorepo TypeScript contiene un backend Node.js 26 con Event Bus persistente, autenticazione e API protette; una dashboard React collegata in tempo reale; un overlay per OBS che si riconnette da solo e recupera gli eventi persi; il packaging Docker multi-arch e il pacchetto Umbrel.

Sono stati verificati su questa macchina (macOS arm64): 54 test automatici (ripetuti più volte, sempre verdi), typecheck, lint, build completa, smoke test end-to-end, misure di RAM, CPU e latenza, e prove manuali nel browser.

**Non** sono stati verificati: l'immagine Docker reale, l'installazione su Umbrel e la visualizzazione in OBS. Su questa macchina non ci sono né Docker né OBS, e non c'è accesso a un server Umbrel. I dettagli sono nella sezione 3.

## 2. Obiettivi di consegna

| Obiettivo | Stato | Prova |
|---|---|---|
| Monorepo funzionante | ✅ Verificato | npm workspaces: `apps/server`, `apps/dashboard`, `apps/overlay`, `packages/shared`. `npm ci`, `npm run check`, `npm run build` funzionano anche da una copia pulita |
| Backend avviabile | ✅ Verificato | `npm start`; avvio a freddo < 1 s; arresto ordinato su SIGTERM (verificato) |
| Dashboard collegata al backend | ✅ Verificato nel browser | Login, dashboard live, eventi, overlay, diagnostica, impostazioni; canale WebSocket live con riconnessione |
| Database e migrazioni | ✅ Verificato | SQLite WAL con `node:sqlite`; 4 migrazioni per modulo; checksum; backup automatico prima della migrazione; migrazione fallita = nessuna modifica parziale (test) |
| Autenticazione | ✅ Verificato | argon2id integrato, sessioni su DB (scadenza per inattività 7 g, assoluta 30 g), cambio password che chiude le altre sessioni, blocco dopo 5 tentativi, bootstrap da `APP_PASSWORD` di Umbrel |
| Protezione delle API | ✅ Verificato | Sessione obbligatoria, token CSRF, controllo dell'origine (anche dietro proxy fidato), rate limit, validazione con rifiuto delle proprietà sconosciute, CSP e header di sicurezza, nessun segreto nei log (tutto coperto da test) |
| Event Bus funzionante | ✅ Verificato | Persistenza prima della consegna, deduplicazione, retry con backoff, timeout, dead letter con retry manuale, recupero dopo crash, ordine per sottoscrittore (test dedicati) |
| Primo evento di test persistente | ✅ Verificato | Evento di test dalla dashboard o dall'API → event log → sopravvive al riavvio (visto nel browser dopo il riavvio del server) |
| Overlay collegato via WebSocket | ✅ Verificato | Protocollo v1 `hello`/`welcome`/`event`/`ack`/`ping`; token da 256 bit rigenerabile e revocabile |
| Riconnessione automatica dell'overlay | ✅ Verificato (test automatico) · 🟡 parziale nel browser | Test automatico: il client reale dell'overlay si riconnette da solo dopo il riavvio del server e recupera l'evento perso. Browser: verificato il passaggio a "reconnecting" e il recupero dell'evento perso alla riapertura della sorgente; il riavvio del server di anteprima chiude però la scheda, quindi la riconnessione **della stessa scheda** non è stata osservata nel browser |
| Primo evento visualizzato correttamente in OBS | ⚠️ **Non verificato in OBS** | Verificato nel Chromium del browser integrato (OBS usa CEF, anch'esso basato su Chromium): card animata con nome, importo e messaggio. OBS non è installato qui. Checklist in §7 |
| Docker funzionante su Umbrel | ⚠️ **Non verificato** | Dockerfile scritto e **simulato passo per passo** (build pulita, dipendenze di produzione, layout `/app`, smoke test superato, 0 moduli nativi). Workflow CI pronto per build e smoke test reali su runner **amd64 e arm64 nativi**, non ancora eseguito (repository non pubblicato). Umbrel non testato |
| Test automatici e documentazione | ✅ | 54 test; documentazione aggiornata (vedi §5) |

## 3. Cosa NON è stato verificato e perché

1. **Immagine Docker reale**: Docker non è installato su questa macchina. Mitigazione: simulazione dei passaggi del Dockerfile e workflow CI `image` che costruisce e prova l'immagine su `ubuntu-latest` (amd64) e `ubuntu-24.04-arm` (arm64), stampando `docker stats`. Serve un repository GitHub per eseguirlo.
2. **Umbrel**: non ho accesso a un server Umbrel. Il pacchetto riprende lo schema già in produzione con `twitch-first-chat`. Restano due punti aperti: (a) come l'app_proxy tratta l'header `Host` (il controllo di origine gestisce entrambi i casi, con test, ma va confermato); (b) consumi reali su Pi.
3. **OBS**: non installato. Il runtime overlay usa solo API supportate da Chromium 103+ (CEF di OBS 28+) e nessun framework.
4. **Misure su hardware Umbrel**: le misure sono su Mac M2 Pro e servono come riferimento, non come prova degli obiettivi (indicazione 6).

## 4. Misure reali (macOS arm64, Apple M2 Pro, Node 26.13.1)

Dettagli e limiti in [`docs/measurements/sprint1-darwin-arm64.md`](../measurements/sprint1-darwin-arm64.md).

| Metrica | Misurato (2 esecuzioni) | Obiettivo da verificare su Umbrel |
|---|---|---|
| RSS a riposo | 129,1–129,4 MB | ≤ 180 MB |
| CPU a riposo | 0,2–0,3 % | ≤ 3 % su Pi 5 |
| Latenza evento → overlay p95 | 7,8–7,9 ms | ≤ 500 ms |
| Raffica di 300 eventi | consegnati in ~148 ms (~2.000 ev/s) | — |
| RSS di picco | 119–150 MB | ≤ 300 MB |
| Immagine: layout `/app` | 37 MB (+ base `node:26-alpine`) | ≤ 200 MB totali |
| Bundle overlay / dashboard (gzip) | 4,2 KB / 101 KB | ≤ 60 KB overlay |

Nessun compromesso sull'affidabilità per rientrare nei numeri: ogni evento viene scritto su disco in transazione prima della consegna.

## 5. File creati o modificati

Tutto è nella cartella `streamforge/`, che è un repository git inizializzato ma **senza commit**.

**Configurazione del monorepo**: `package.json`, `package-lock.json`, `tsconfig.base.json`, `eslint.config.js`, `vitest.config.ts`, `.gitignore`, `.dockerignore`, `.editorconfig`.

**packages/shared**: `src/index.ts` (evento normalizzato, protocollo overlay v1, DTO).

**apps/server** (backend):
- `src/core/`: `config.ts`, `logger.ts` (oscuramento dei segreti, ring buffer), `ids.ts` (ULID), `modules.ts` (ciclo di vita), `integrations.ts` (SDK Connector + registro), `audit.ts`, `db/database.ts`, `db/migrate.ts`, `events/bus.ts` (Event Bus persistente), `security/password.ts`, `security/secretbox.ts`.
- `src/api/`: `http.ts` (Fastify, CSRF, origine, rate limit, CSP, gestione errori), `admin-hub.ts` (WebSocket live della dashboard).
- `src/modules/`: `auth/service.ts`, `auth/routes.ts`, `events/module.ts`, `overlays/service.ts`, `overlays/gateway.ts`, `overlays/module.ts`, `system/module.ts`.
- `src/app.ts` (punto di composizione), `src/app-context.ts`, `src/main.ts`, `src/integrations/index.ts` (vuoto per scelta).
- `test/`: `helpers.ts`, `core.test.ts`, `eventbus.test.ts`, `auth.test.ts`, `overlay.test.ts`, `static.test.ts`.
- `build.mjs` (bundle esbuild + copia dell'interfaccia web).

**apps/dashboard**: `src/App.tsx`, `src/main.tsx`, `src/styles.css`, `src/lib/{api,live,live-context,format}.ts`, `src/components/{ui,EventRow,TestEventForm}.tsx`, `src/pages/{AuthScreen,DashboardPage,EventsPage,OverlaysPage,IntegrationsPage,DiagnosticsPage,SettingsPage}.tsx`, `index.html`, `vite.config.ts`, `public/favicon.svg`.

**apps/overlay**: `src/connection.ts` (connessione resiliente, testata anche in Node), `src/main.ts` (rendering sicuro con `textContent`), `src/style.css`, `index.html`, `vite.config.ts`.

**Deploy e script**: `deploy/docker/Dockerfile`, `deploy/docker-compose.yml`, `deploy/umbrel/streamforge/{umbrel-app.yml,docker-compose.yml}`, `.github/workflows/ci.yml`, `scripts/smoke.mjs`, `scripts/measure.mjs`.

**Licenze**: `third_party/twitch-first-chat/LICENSE` (MIT, copia dell'originale).

**Documentazione**:
- nuovi: `README.md` (riscritto), `docs/DEVELOPMENT.md`, `docs/REUSE_LOG.md`, `docs/measurements/sprint1-darwin-arm64.md`, questo report;
- aggiornati: `docs/DECISIONS.md` (ADR-018 → ADR-027, stati delle ADR di Fase 0), `docs/SECURITY_PLAN.md` (§8 plugin riscritto, §6 token overlay, §9 whitelist), `docs/PROJECT_ARCHITECTURE.md` (stack, Alert Engine autonomo), `docs/DATABASE_SCHEMA.md` (stato reale delle tabelle), `docs/DEVELOPMENT_ROADMAP.md` (stato dello sprint).

**Fuori dal progetto**: aggiunta la configurazione di anteprima `streamforge` in `../.claude/launch.json`. Nessun file esistente di altri progetti è stato modificato.

## 6. Come sono state applicate le 8 indicazioni

| # | Indicazione | Come è stata applicata |
|---|---|---|
| 1 | Eventi persistenti, retry, dedup, recupero | ADR-023; `core/events/bus.ts`; 11 test dedicati, incluso un crash simulato a metà consegna |
| 2 | Plugin: QuickJS + worker non bastano | ADR-024 e `SECURITY_PLAN §8` riscritto: 7 livelli (dichiarativi di default, processo separato con permission model, rete solo via host, container opzionale, API a capacità, limiti di risorse, firma). Nessun codice di plugin nello Sprint 1 |
| 3 | Alert Engine autonomo | ADR-025 e `PROJECT_ARCHITECTURE §6`: sottoscrittore diretto dell'Event Bus, API e runtime propri, dipendenza solo Automation → Alerts. Il trasporto overlay che userà è già implementato |
| 4 | Nuove piattaforme senza toccare il Core | ADR-018: SDK `Connector`, `IntegrationRegistry`, migrazioni per modulo, regola ESLint che impedisce al Core di importare moduli e integrazioni; test con un connettore definito solo nel test |
| 5 | Compatibilità ARM64/AMD64 e Umbrel | Zero moduli nativi (`node:sqlite`, `crypto.argon2`), controllo automatico nel Dockerfile, build su `$BUILDPLATFORM`, CI su runner nativi di entrambe le architetture. **Esecuzione reale ancora da fare** (§3) |
| 6 | Misurare i consumi senza sacrificare affidabilità | `scripts/measure.mjs`, pagina Diagnostica (RSS, CPU, event loop, DB, code), misure registrate. Gli obiettivi restano da verificare su Umbrel |
| 7 | Riuso di twitch-first-chat verificato, attribuzioni MIT | `docs/REUSE_LOG.md`: 6 componenti esaminati, nessun file copiato, ripresi solo schemi documentati; licenza MIT conservata; Twitch rinviato allo Sprint 2 con verifica |
| 8 | Nessuna funzionalità simulata presentata come reale | Registro integrazioni vuoto e dichiarato tale in UI; eventi di test sempre `system` + `test: true` + etichetta "TEST" (ADR-027) |

## 7. Problemi individuati (e risolti durante lo sprint)

Tutti trovati da test o verifiche, non ipotizzati:

1. **Fastify eliminava in silenzio le proprietà sconosciute** invece di rifiutarle → configurato AJV con `removeAdditional: false` (test).
2. **La fiducia nel proxy "a numero di hop" viene ignorata da Fastify** (scelta di sicurezza della libreria): con l'impostazione prevista per Umbrel, `X-Forwarded-Host` non sarebbe stato letto → `TRUST_PROXY` ora accetta indirizzi o CIDR (`uniquelocal` su Umbrel), con test.
3. **Ricaricare `/overlays` dava 404**: il fallback della SPA escludeva tutto ciò che inizia con `/overlay` → trovato nel browser, corretto, test aggiunto.
4. **Il dispatcher dell'Event Bus poteva far cadere il processo** con un errore del database → ora registra l'errore e riprova dopo 5 s.
5. **Il ritardo dell'event loop risultava gonfiato** di 20 ms (includeva l'intervallo di campionamento) → corretto.
6. **Il rate limit del login (10/min) scattava nella suite di test** → i test ora riusano una sessione: il limite funziona e non viene aggirato.

## 8. Problemi e rischi aperti

| # | Problema | Impatto | Proposta |
|---|---|---|---|
| R1 | Docker, Umbrel e OBS non verificati | Alto: obiettivi di consegna non dimostrati | Sprint 1b "verifica su hardware" (§10) |
| R2 | `node:sqlite` è ancora marcato sperimentale in Node 26 | Medio: possibili cambi di API | API usata minima e incapsulata in un solo file (`core/db/database.ts`); fallback a better-sqlite3 documentato |
| R3 | Comportamento dell'app_proxy di Umbrel su `Host`/`X-Forwarded-Host` non confermato | Medio: se sbagliato, la dashboard risponde 403 sulle modifiche | Gestiti entrambi i casi; prima cosa da provare su Umbrel |
| R4 | Il progetto è dentro **iCloud Drive** (inclusi `node_modules` e `.data/`) | Medio: sincronizzazione lenta, possibili conflitti sul database SQLite di sviluppo | Spostare il repository fuori da iCloud o pubblicarlo su GitHub |
| R5 | L'ack degli overlay è per overlay, non per singola sorgente | Basso: con più Browser Source sullo stesso URL basta l'ack di una | Ack per client nella Fase 4 (Alert Engine) |
| R6 | Recovery key della cifratura non ancora disponibile (ADR-009 aperta) | Basso ora (si cifrano solo i token overlay); alto dalla Fase 2 (token OAuth) | Decidere ADR-009 prima dello Sprint 2 |
| R7 | Nessun commit, nessun repository remoto, CI mai eseguita | Medio | Serve l'approvazione per creare il repository e fare il primo commit |
| R8 | Un solo account (owner); nessun ruolo moderatore | Basso, è una scelta | Fase 5 |

## 9. Decisioni da approvare

1. **ADR-019**: Node.js 26 LTS invece di 24.
2. **ADR-020**: `node:sqlite` integrato invece di better-sqlite3 + Kysely (Kysely rinviato alla Fase 3).
3. **ADR-021**: argon2id integrato in Node. **ADR-022**: npm workspaces invece di pnpm.
4. **ADR-024**: modello di sicurezza dei plugin a strati (vincola la Fase 6).
5. **ADR-026**: token overlay salvato anche cifrato, per poter ricopiare l'URL dalla dashboard.
6. **Ancora aperte dalla Fase 0**: ADR-009 (chiave di cifratura e recovery key), ADR-015 (licenza: va decisa **prima** di pubblicare il repository), ADR-011 (Meld), ADR-017 (distribuzione).
7. **Operative**: creare il repository GitHub `streamforge` (pubblico o privato), fare il primo commit e il push per eseguire la CI su amd64 e arm64; pubblicare l'immagine `0.1.0` su GHCR solo dopo la verifica.

## 10. Prossimo task consigliato

**Sprint 1b — Verifica su hardware reale** (breve, prima dello Sprint 2):
1. Primo commit + push su GitHub → la CI costruisce e prova l'immagine su amd64 e arm64 (health check, smoke test, `docker stats`).
2. Pubblicazione di `0.1.0` su GHCR, inserimento nel tuo store con il digest dell'immagine e installazione su Umbrel.
3. Verifica in OBS: Browser Source 1920×1080, evento di test, riavvio dell'app da Umbrel con OBS aperto, verifica della riconnessione con `?debug`.
4. `docker exec … node smoke.mjs` e `docker stats` su Umbrel, risultati in `docs/measurements/`.

Per i punti 2–4 serve il tuo intervento, perché richiedono il tuo account GitHub, l'Umbrel e OBS. Solo dopo: **Sprint 2 — Twitch + OBS** (Fase 2), a partire dalla verifica del codice Twitch di `twitch-first-chat`.
