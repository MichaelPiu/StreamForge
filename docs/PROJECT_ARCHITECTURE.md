# StreamForge — Architettura del progetto

> Stato: **Fase 0 approvata; Sprint 1 completato** (in revisione). Ultimo aggiornamento: 2026-11-28.
> Le modifiche dello Sprint 1 sono marcate con 🆕 e motivate in `DECISIONS.md` (ADR-018 → ADR-027).

## 1. Vincoli che guidano l'architettura

Questi vincoli sono stati verificati in Fase 0 e determinano quasi tutte le scelte successive.

| # | Vincolo | Conseguenza |
|---|---------|-------------|
| V1 | StreamForge gira su **Umbrel** (tipicamente Raspberry Pi 4/5 o mini-PC, 4–16 GB RAM condivisi con altre app). | Un solo container applicativo, niente Redis/Postgres/broker esterni. Obiettivo: **< 250 MB RSS** a regime, < 5% CPU a riposo. |
| V2 | Il server Umbrel è **dietro NAT**, raggiungibile in LAN (`umbrel.local`) e, se l'utente lo vuole, via Tailscale. Non ha un URL HTTPS pubblico. | Preferire integrazioni **in uscita** (WebSocket/gRPC/socket.io avviati da noi). I webhook in ingresso (Kick, webhook generici) richiedono un tunnel opzionale. |
| V3 | **OBS gira sul PC dello streamer**, non sul server. | L'OBS Controller è un *client* obs-websocket v5 verso `IP_PC:4455`, con password. |
| V4 | **Meld Studio ascolta solo su `127.0.0.1:13376`** (Qt WebChannel, senza autenticazione) e controllo locale del PC (app, audio, finestre, media). | Il server Umbrel non vede il PC: il **Desktop Bridge** (`apps/desktop-bridge`, eseguibile Node 26 SEA) gira sul PC e apre una connessione WebSocket in uscita autenticata verso `/ws/bridge` (vedi `DESKTOP_BRIDGE.md`). |
| V5 | Il server non ha casse né schermo. | "Riproduci audio/video" e "mostra overlay" vengono eseguiti **dentro le Browser Source di OBS** (overlay renderer), non sul server. |
| V6 | I redirect OAuth verso `http://umbrel.local` non sono accettati da tutti i provider (Twitch richiede HTTPS salvo `localhost`). | Usare **Device Code Flow** dove esiste (Twitch: già in produzione nel progetto `twitch-first-chat`; Google: da verificare per gli scope YouTube). Fallback: redirect su `localhost` del PC + incolla codice. |
| V7 | Umbrel protegge ogni app con il proprio login (app_proxy). OBS non può fare login. | Rotte overlay escluse dall'auth Umbrel tramite `PROXY_AUTH_WHITELIST` (meccanismo già usato in produzione nel tuo store) e protette da token propri. |
| V8 | L'**app Stream Deck** gira sul PC dello streamer (macOS o Windows) ed esegue i plugin in un proprio runtime Node 24. | Il **plugin Stream Deck** (`apps/streamdeck-plugin`, SDK ufficiale Elgato, fuori dall'immagine Docker) gira sul PC e si collega in uscita all'API esterna (`/api/ext/v1/*`, `/ws/ext`) con una chiave a scope revocabile, conservata nel Keychain o nel Credential Manager; `/api/ext/*` e `/ws/ext` sono nella `PROXY_AUTH_WHITELIST` di Umbrel (vedi `STREAMDECK.md`). |

## 2. Stile architetturale: monolite modulare event-driven

Un unico processo Node.js contiene tutti i moduli, che **non si chiamano direttamente**: comunicano attraverso l'**Event Bus** interno tipizzato e attraverso interfacce (porte) registrate nel Core.

Perché non microservizi: su Umbrel ogni container Node costa 40–80 MB di RAM di base; 14 servizi separati costerebbero 1 GB solo per esistere, più la complessità di rete e deploy. Il monolite modulare offre gli stessi confini logici (ogni modulo ha la sua cartella, il suo schema DB, le sue API) e resta scomponibile in futuro. Vedi ADR-002 in `DECISIONS.md`.

Il codice non fidato non gira nel processo principale: gli script utente delle automazioni girano in QuickJS (WASM) dentro un **processo figlio** avviato con il permission model di Node (niente file, rete, processi, ambiente), con limiti di memoria, tempo e output (vedi `SCRIPTING.md`). I plugin con codice seguiranno lo stesso modello (`SECURITY_PLAN.md` § 8).

```
                    ┌─────────────────────── Container "streamforge" ────────────────────────┐
  Browser (admin) ──┤  API Gateway (Fastify: REST /api/v1 + WS /ws/admin)                    │
                    │      │ Auth Manager (sessioni, CSRF, rate limit, API token)            │
  OBS Browser   ────┤  Overlay Gateway (/overlay/:kind/:token  + WS /ws/overlay)            │
  Source            │      │                                                                 │
                    │  ┌───┴───────────────────── EVENT BUS (in-process, tipizzato) ───────┐ │
                    │  │  Event Engine: normalizza → dedup → persiste (event log) → emette │ │
                    │  └──┬──────────┬───────────┬───────────┬───────────┬───────────┬────┘ │
                    │     │          │           │           │           │           │      │
                    │ Automation   Alert      Chat       Overlay     Scheduler    Plugin    │
                    │ Engine       Engine     Manager    Renderer    (cron/timer) Host      │
                    │     │          │           │           │                      │ (worker│
                    │     └── Action Registry ───┴── Queue (persistente su SQLite) ─┘ +QuickJS)
                    │                │                                                       │
                    │  Integration Manager ── Twitch │ YouTube │ Kick │ SE │ Streamlabs      │
                    │                       └ OBS Controller │ Meld (via Desktop Bridge)      │
                    │                                                                         │
                    │  Logging & Diagnostics (pino → file a rotazione + ring buffer UI)       │
                    │  SQLite (WAL) /data/streamforge.db  ·  /data/media  ·  /data/secret.key │
                    └─────────────────────────────────────────────────────────────────────────┘
       in uscita ► Twitch EventSub WS · Helix · YouTube gRPC streamList · SE Astro WS
                   Streamlabs socket.io · Kick REST · OBS ws://PC:4455
       in ingresso (solo se tunnel attivo) ◄ Kick webhook · webhook generici /hooks/*
```

## 3. I 14 componenti

| # | Componente | Responsabilità | Dipende da | Note |
|---|-----------|----------------|-----------|------|
| 1 | **Core Engine** | Bootstrap, container dei moduli, ciclo di vita (`init → start → stop`), config, health. | — | Carica i moduli in ordine di dipendenza; shutdown ordinato su SIGTERM (Umbrel manda SIGTERM all'aggiornamento). |
| 2 | **Event Engine** | Riceve eventi grezzi dalle integrazioni, li **normalizza** nello schema `StreamEvent`, deduplica (id provider), salva nell'event log, li pubblica sul bus. | Core, DB | Unico punto di ingresso per tutti gli eventi. Consente replay e "test event". |
| 3 | **Automation Engine** | Valuta trigger → condizioni → esegue grafo di azioni. Variabili a 6 livelli. Debugger con trace per esecuzione. | Event bus, Action Registry, interfaccia pubblica dell'Alert Engine | Interprete di grafi (non codice generato). Vedi §5. Non conosce gli interni degli alert. |
| 4 | **Alert Engine** | Seleziona la variante di alert per l'evento, compone il payload, lo mette in coda, gestisce priorità, skip, pausa, deduplicazione e rate limit, invia all'overlay. | Event bus, Overlay Gateway | 🆕 **Modulo autonomo** (ADR-025): API, coda e runtime di rendering propri; funziona anche con l'Automation Engine spento. Coda per overlay con ack dal browser. |
| 5 | **Integration Manager** | Registro dei connettori; stato, auth, token, test, riconnessione con backoff, log per integrazione, permessi/scope. | Core, Secret Store | Ogni connettore implementa l'interfaccia `Connector` (§4). |
| 6 | **OBS Controller** | Client obs-websocket v5: scene, sorgenti, audio, filtri, transizioni, screenshot, stream/record, eventi. | Integration Manager | È un connettore con capability extra (azioni). |
| 7 | **Chat Manager** | Flusso chat unificato multi-piattaforma, comandi, auto-risposte, filtri, blacklist/whitelist, moderazione. | Event bus, connettori chat | Messaggi chat in ring buffer + tabella con retention breve (non vanno nell'event log principale: troppo volume). |
| 8 | **Overlay Renderer** | Serve gli overlay (bundle leggero separato), canale WS con resume, esegue alert/widget/audio nella Browser Source. | Overlay Gateway | Bundle < 60 KB gz, nessun framework pesante: deve girare bene nel CEF di OBS. |
| 9 | **Plugin System** | Installa/abilita/disabilita plugin, verifica manifest, permessi e dipendenze, esegue il codice in sandbox. | Core, Action/Trigger Registry | Vedi §7. |
| 10 | **Scheduler** | Timer, cron, ritardi persistenti (le "Attendi 10 minuti" sopravvivono al riavvio). | Queue, DB | Cron parser leggero (`croner`, MIT). |
| 11 | **API Gateway** | REST `/api/v1` (OpenAPI generato da schemi), WS admin, webhook in ingresso, rate limit. | Auth | Fastify + schemi TypeBox → validazione e documentazione dalla stessa fonte. |
| 12 | **Web Dashboard** | SPA React: dashboard a widget, editor automazioni, Alert Studio, Overlay Studio, multi-chat, integrazioni, impostazioni. | API Gateway | Servita come file statici dallo stesso container. |
| 13 | **Authentication Manager** | Account admin, sessioni, CSRF, API token con scope, token overlay, audit log. | DB, Secret Store | Mono-tenant (un'istanza = uno streamer), multi-utente opzionale (ruolo "moderatore") in Fase 5. |
| 14 | **Logging & Diagnostics** | Log strutturati JSON, correlazione per `traceId`, metriche (RAM/CPU/event-loop lag/code), pagina diagnostica, bundle di supporto con segreti oscurati. | — | pino (veloce, basso overhead). |

## 4. Contratti principali (interfacce)

### 4.1 Evento normalizzato

```ts
interface StreamEvent<T = unknown> {
  id: string;              // ULID interno
  sourceId: string;        // id del provider (per dedup), es. Twitch message_id
  platform: 'twitch' | 'youtube' | 'kick' | 'streamelements' | 'streamlabs' | 'obs' | 'meld' | 'system' | 'custom' | `plugin:${string}`;
  type: EventType;         // es. 'follow', 'sub', 'resub', 'gift_sub', 'raid', 'bits', 'donation', 'superchat', ...
  occurredAt: string;      // ISO dal provider
  receivedAt: string;
  user?: { id: string; login: string; displayName: string; roles: Role[]; avatarUrl?: string };
  amount?: { value: number; currency: string; normalized?: number }; // normalized = valore in valuta base dell'utente
  message?: { text: string; fragments?: Fragment[] };               // emote/menzioni già separate
  data: T;                 // payload specifico, tipizzato per `type`
  test?: boolean;          // eventi di prova: mai contati nelle statistiche
}
```

### 4.2 Connettore

```ts
interface Connector {
  id: string;                                  // 'twitch', 'obs', 'plugin:foo'
  manifest: ConnectorManifest;                 // scope richiesti, capability, schema config
  status(): ConnectorStatus;                   // disconnected | connecting | connected | degraded | error | needs_auth
  configure(cfg: unknown): Promise<void>;      // validato dallo schema del manifest
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  test(): Promise<TestResult>;                 // "Test connessione" in UI
  triggers?: TriggerDefinition[];              // eventi che il connettore può emettere
  actions?: ActionDefinition[];                // azioni che espone all'Automation Engine
}
```

Aggiungere una piattaforma = scrivere un `Connector` (interno o plugin) e registrarlo. Il Core non cambia: è il requisito "nuove integrazioni senza modificare il codice centrale".

### 4.3 Azione

```ts
interface ActionDefinition<I = unknown, O = unknown> {
  type: string;                    // 'obs.setScene', 'chat.send', 'alert.show', 'http.request'
  inputSchema: TSchema;            // genera automaticamente il form nell'editor visuale
  outputSchema?: TSchema;          // output disponibile come variabile nei blocchi successivi
  permissions?: Permission[];      // es. 'network:outbound' per http.request
  run(input: I, ctx: ActionContext): Promise<O>;
}
```

## 5. Automation Engine (dettaglio)

- **Modello**: un'automazione è un **grafo diretto aciclico** salvato come JSON versionato: nodi `trigger`, `condition` (con uscite *true/false*), `action`, `wait`, `branch`/`parallel`, `loop` (con limite), `call` (esegue un'altra automazione). Il grafo è il formato di import/export.
- **Esecuzione**: ogni attivazione crea un `Run` con stato persistente (`queued → running → waiting → done | failed | cancelled`). I nodi `wait` lunghi salvano lo stato nel DB e vengono ripresi dallo Scheduler: un riavvio non perde le automazioni a metà.
- **Concorrenza**: per automazione si sceglie `parallel` | `queue` (una alla volta, in ordine) | `drop` (ignora se già in corso) | `restart`. Corrisponde al "Queue"/"Concurrent" di Streamer.bot.
- **Cooldown** globali e per utente, **limiti di sicurezza**: profondità massima di `call` (10), numero massimo di nodi per run (1.000), timeout per azione.
- **Template engine** per testi: sintassi `{username}`, `{amount|currency}`, `{var:global.counter}`, con filtri sicuri (nessuna valutazione di codice). Le espressioni nelle condizioni usano un piccolo parser dedicato (confronti, AND/OR, regex con timeout), non `eval`.
- **Variabili**: `event` (sola lettura), `temp` (per run), `session` (per live, azzerate a `stream.online`), `user` (per spettatore, persistenti), `global` (persistenti), `persistent` = alias esplicito di global/user per chiarezza in UI. Scope e tipi in `DATABASE_SCHEMA.md`.
- **Debugger**: ogni run registra la traccia nodo per nodo (input, output, durata, errore). Il pannello "Test" lancia un evento finto e mostra il percorso evidenziato sul grafo.

## 6. Alert Engine e Overlay

🆕 **Autonomia dell'Alert Engine (ADR-025)**

```
 Event Bus ──(sottoscrittore durevole "alerts.engine")──► Alert Engine ──► coda alert ──► Overlay Gateway ──► Browser Source "alerts"
                                                              ▲   │
 Automation Engine ──(azione "alert.show" → AlertService.enqueue)┘   └──► Event Bus: alert.shown / alert.finished / alert.skipped
```

- L'Alert Engine reagisce agli eventi **da solo**, con regole proprie: le automazioni sono un ingresso in più, non un requisito.
- Dipendenze in un solo verso: Automation → Alerts (interfaccia pubblica). Alerts non importa nulla dell'Automation Engine.
- API proprie `/api/v1/alerts/*` (profili, varianti, coda: pausa, skip, replay, clear), runtime di rendering proprio nel bundle overlay (tipo `alerts`).
- Trasporto condiviso con gli altri overlay: il gateway WebSocket dello Sprint 1 (hello/seq/ack/resume, token per overlay).


- **Coda per overlay** persistente: `pending → showing → done | skipped | failed`. Priorità numerica, ritardo, durata, dedup per chiave (`platform+type+sourceId`), rate limit (max N alert/minuto con accorpamento, es. "12 gift sub da X" invece di 12 alert).
- **Protocollo overlay**: WS `/ws/overlay?token=…`, messaggi numerati con `seq`. Alla riconnessione il client manda l'ultimo `seq` visto e il server rimanda ciò che manca (resume). Heartbeat 15 s, backoff 1→30 s. L'overlay invia `ack` a fine alert: senza ack entro `durata+10s` l'alert è marcato `failed` e la coda prosegue.
- **HTML/CSS personalizzato**: renderizzato in un `<iframe sandbox="allow-scripts">` **senza** `allow-same-origin`, CSP restrittiva, comunicazione solo via `postMessage` con i dati dell'alert già sanificati. Così uno script personalizzato non può leggere il token dell'overlay né chiamare le API.
- **Audio/video**: riprodotti nella Browser Source (OBS li cattura con "Control audio via OBS"). Il TTS, se aggiunto, sarà un provider esterno o plugin (non incluso di default per RAM/CPU).

## 7. Plugin System

- **Manifest** `streamforge-plugin.json`: id, versione (semver), versione minima di StreamForge, dipendenze, **permessi dichiarati** (`network:outbound:<host>`, `events:read:<tipo>`, `actions:register`, `storage`, `secrets`, `overlay:widget`), entrypoint.
- **Esecuzione** (progetto, non ancora implementato): codice JS del plugin in **QuickJS (WASM) dentro un processo figlio** con permission model, come gli script delle automazioni (`SCRIPTING.md`); nessun accesso a `fs`, `process`, `require`. Il plugin vede solo un'API host (`sf.events.on`, `sf.actions.register`, `sf.http.fetch` filtrato per host dichiarati, `sf.storage`). Limiti: memoria (es. 32 MB), tempo CPU per chiamata, rate limit.
- **Installazione**: da file `.sfplugin` (zip firmato con hash) caricato dall'utente; schermata di consenso che elenca i permessi. Nessun download automatico da URL arbitrari in v1.
- **Widget overlay dei plugin**: girano nello stesso iframe sandbox degli alert personalizzati.

## 8. Stack tecnologico (raccomandato)

Motivazioni complete e alternative in `DECISIONS.md`.

| Strato | Scelta | Perché |
|-------|-------|--------|
| Runtime | 🆕 **Node.js 26 LTS** (ADR-019) | LTS attiva a novembre 2026; `node:sqlite` e `crypto.argon2` integrati, quindi zero moduli nativi; immagine `node:26-alpine` per amd64 e arm64. |
| Linguaggio | **TypeScript** (strict) in tutto il monorepo | Type safety richiesta; tipi condivisi tra backend, dashboard e overlay. |
| HTTP/WS | **Fastify 5** + `@fastify/websocket` (ws) | Veloce, schemi JSON nativi, plugin per rate limit, cookie, CSRF, static. |
| Validazione / OpenAPI | **TypeBox** | Una sola definizione → tipi TS + validazione runtime + OpenAPI. |
| Database | 🆕 **SQLite (WAL)** via `node:sqlite` integrato + migrazioni SQL versionate per modulo (ADR-020) | Zero servizi aggiuntivi e zero moduli nativi; backup = un file. Kysely rinviato alla Fase 3. |
| Coda / scheduler | Coda persistente **su SQLite** (🆕 consegne dell'Event Bus con retry e dead letter, ADR-023) + `croner` (Fase 3) | Niente Redis. Misurato nello Sprint 1: oltre 2.000 eventi/s consegnati su Mac M2 Pro. |
| Logging | **pino** + rotazione su file | Overhead minimo, JSON strutturato. |
| Sandbox | 🆕 Difesa a strati (ADR-024): plugin dichiarativi di default; codice in **processo separato** con permission model di Node + QuickJS; container opzionale per i plugin non verificati | QuickJS in un worker thread da solo non è una sandbox completa. |
| Frontend | **React 19 + Vite + TypeScript**, **Tailwind CSS 4**, primitive **Radix UI**, **TanStack Query**, **Zustand**, **Motion** per animazioni, **@xyflow/react** (React Flow, MIT) per l'editor a nodi, **Recharts** o **uPlot** per grafici | Stack maturo per UI "da prodotto"; React Flow evita di reinventare un canvas a nodi. |
| Overlay | **Preact** o vanilla TS, bundle separato | Deve essere minuscolo e stabile dentro OBS. |
| Client integrazioni | `obs-websocket-js` (MIT), client Twitch scritto in casa (già esistente), `@grpc/grpc-js` per YouTube streamList, `socket.io-client` per Streamlabs, `ws` per SE Astro | Dipendenze ufficiali o MIT, nessuno scraping. |
| Test | **Vitest** (unit/integrazione), **Playwright** (E2E dashboard + overlay), server mock per ogni provider | Già pattern `mock-twitch.js` nel progetto esistente. |
| Packaging | Dockerfile multi-stage, immagine **multi-arch amd64/arm64** su GHCR, pacchetto per il tuo community store Umbrel | Stesso flusso già usato per `twitch-first-chat`. |

## 9. Struttura delle cartelle (monorepo npm workspaces, 🆕 ADR-022)

```
streamforge/
├─ apps/
│  ├─ server/                 # processo Node: core + moduli
│  │  └─ src/
│  │     ├─ core/             # bootstrap, container, config, lifecycle, event bus
│  │     ├─ modules/
│  │     │  ├─ events/        # Event Engine + normalizzatori
│  │     │  ├─ automation/    # grafo, interprete, variabili, debugger
│  │     │  ├─ alerts/        # alert engine, coda, template
│  │     │  ├─ overlays/      # gateway overlay, widget, token
│  │     │  ├─ chat/          # chat manager, comandi, filtri
│  │     │  ├─ scheduler/
│  │     │  ├─ plugins/       # host, sandbox, manifest
│  │     │  ├─ auth/
│  │     │  └─ diagnostics/
│  │     ├─ integrations/
│  │     │  ├─ twitch/  youtube/  kick/  streamelements/  streamlabs/
│  │     │  ├─ obs/     meld/
│  │     │  └─ sdk/           # interfaccia Connector condivisa
│  │     ├─ api/              # rotte REST/WS, OpenAPI
│  │     └─ db/               # kysely, migrations/
│  ├─ dashboard/              # SPA React
│  ├─ overlay/                # runtime Browser Source
│  ├─ desktop-bridge/         # (Fase 2b/6) agente opzionale sul PC per Meld/azioni locali
│  └─ streamdeck-plugin/      # (0.4.0, fase 3) plugin Elgato Stream Deck sul PC, fuori dall'immagine
├─ packages/
│  ├─ shared/                 # tipi StreamEvent, schemi TypeBox, costanti
│  ├─ ui/                     # design system (componenti, token colore)
│  ├─ template-engine/        # {variabili} + filtri, usato da server e overlay
│  └─ plugin-sdk/             # tipi e helper per autori di plugin
├─ test/mocks/                # finti Twitch/YouTube/Kick/OBS/SE/Streamlabs
├─ deploy/
│  ├─ docker/Dockerfile
│  ├─ docker-compose.yml      # uso standalone (non Umbrel)
│  └─ umbrel/                 # umbrel-app.yml + docker-compose.yml per lo store
└─ docs/                      # questi documenti + ADR
```

## 10. Budget di risorse (obiettivi verificabili in Fase 1/7)

| Metrica | Obiettivo |
|--------|-----------|
| RAM a riposo (tutte le integrazioni connesse) | ≤ 180 MB RSS |
| RAM sotto carico (raid con 500 eventi/min) | ≤ 300 MB RSS |
| CPU a riposo su Pi 5 | ≤ 3% |
| Latenza evento → alert a schermo (LAN) | p95 ≤ 500 ms |
| Avvio a freddo | ≤ 5 s |
| Immagine Docker | ≤ 200 MB |
| Bundle overlay | ≤ 60 KB gz |

## 11. Riutilizzo di codice esistente

Il progetto `twitch-first-chat` (MIT, tuo) contiene codice già testato in produzione: Device Code Flow Twitch con refresh, client EventSub WebSocket con reconnect/keepalive, hub WebSocket per overlay, auth admin, packaging Umbrel con `PROXY_AUTH_WHITELIST`. Verrà **portato in TypeScript e adattato** all'interfaccia `Connector`, non copiato a scatola chiusa.

## 12. Core modulare (M1 della milestone Platform Expansion)

Servizi condivisi, passati ai moduli tramite `AppContext`. Ognuno esiste in una sola copia:

| Servizio | File | Cosa fa |
|---|---|---|
| Registro dei moduli | `core/module-registry.ts`, `packages/shared/src/modules.ts` | moduli core e opzionali, dipendenze, stato in `module_settings`, `STREAMFORGE_DISABLED_MODULES` |
| Scheduler | `core/scheduler.ts` | un solo timer per tutti i compiti periodici; `cancelOwner` quando un modulo si ferma |
| Queue Manager | `core/queue.ts` | lane con concorrenza, pausa, regole di avvio, backpressure, statistiche; backlog in memoria (`PriorityBacklog`) o persistente |
| Outbound HTTP | `core/net/outbound.ts` | richieste in uscita con politica `public`/`lan`/`trusted`, controllo degli indirizzi nella lookup del socket, limiti |
| Permessi | `core/permissions.ts`, `roleCapabilities()` | capability per prefisso di rotta, ruoli, fail-closed |

### Ciclo di vita di un modulo opzionale

1. `app.ts` applica le migrazioni di **tutti** i moduli, compresi quelli spenti, e registra i loro campi cifrati (D-19).
2. Il registro legge lo stato. Per ogni modulo attivo esegue `await import('./modules/<x>/module.ts')`. Il modulo diventa un chunk separato del bundle e viene aggiunto al `ModuleHost`.
3. Per i moduli spenti:
   - le sub-action falliscono con «Il modulo … è disattivato»;
   - le integrazioni non vengono registrate;
   - le loro rotte rispondono 404 `module_disabled`.
4. `PUT /api/v1/system/modules/:id` salva lo stato e chiede un riavvio nello stesso processo (`requestRestart`): `main.ts` chiude l'app e la ricostruisce.

### Modulo opzionale nuovo (dalla M2 in poi)

- **Registrazione:** una voce in `MODULES` (shared), le migrazioni in un file a parte (`migrations.ts`), la parte statica (campi cifrati) in `static.ts`, il resto caricato con `import()`.
- **Pagine della dashboard:** vanno in `MODULE_ROUTES` e `ROUTE_CAPABILITY` e si caricano con `lazy()`.
- **Timer:** solo tramite `ctx.scheduler`, con owner = id del modulo.
- **Code:** solo tramite `ctx.queues`.
- **Rete:** solo tramite `ctx.outbound`.

## 13. Automation Center (M2 della milestone Platform Expansion)

A single engine, two views: the list editor and the node editor (D-24). Both save the same `ActionDef`.

| Part | File | Notes |
|---|---|---|
| Executor | `modules/automation/engine.ts` | trace for every node (≤ 500 entries, net of debugger pauses), priority, cooldown, macros (`runMacro`), registry of types exposed by modules |
| Built-in sub-actions | `modules/automation/core-subactions.ts` | plus `logic.try` and `core.call_macro` |
| Debugger, Prova | `modules/automation/debugger.ts` | sessions outside the queues (`__debug`), simulated by default (D-30: `subActionEffect` in `packages/shared`), pause before nodes (`beforeNode`), limits, live state on `/ws/admin` (`automation_debug`) |
| Versions, drafts, templates | `modules/automation/store.ts` (migration `automation/0004`) | versions per save, drafts separate from the active action, user templates; compact trace (D-31) |
| Graph model | `packages/shared/src/automation-graph.ts` | `toGraph`, `toTree`, `validateGraph`, `canConnect`, `removeNodes`, `insertNode`, `duplicateNodes` |
| Diff, templates | `packages/shared/src/automation-tools.ts` | `diffActions`, `stableJson`, `AUTOMATION_TEMPLATES` |
| Editor | `apps/dashboard/src/pages/automation/` | lazy chunk with `@xyflow/react`; the route is `/automations/flow/:id` |

Timers: the resumption of delayed runs, the TimerDef timers and cron are tasks of the single Scheduler (owner `automation`).

Upgrade and rollback of automation data: `scripts/upgrade-check.mjs` (phases seed → upgraded → restarted → rolled-back), run with local processes by `scripts/upgrade-local.mjs` (in `perf-compare.yml`) and inside umbrelOS by `umbrel-update.yml`.

## 14. Chat & Moderation (M3 della milestone Platform Expansion)

Design and limits: [M3_ARCHITECTURE.md](M3_ARCHITECTURE.md). Decisions D-32…D-36.

| Part | File | Notes |
|---|---|---|
| Filters | `modules/moderation/filters.ts` | normalisation (NFKC, diacritics, substitutions inside words, letter runs), 10 filters; word lists compiled once per rule |
| Engine | `modules/moderation/engine.ts` | ephemeral listener, trust levels, ladder and strikes (bounded LRU), observe mode, breaker, lane `moderation`, fallback, undo, permits |
| Store | `modules/moderation/store.ts` (migration `moderation/0001_init`) | settings, rules, trust levels, log (pruned beyond 90 days or 50,000 rows) |
| API and sub-actions | `modules/moderation/module.ts` | `/api/v1/moderation/*` (capabilities `chat:read`, `chat:moderate`, `moderation:write`), `moderation.*` sub-actions, `chatPolicy` |
| Twitch adapter | `integrations/twitch/connector.ts` | `chat.unban`, `chat.warn` (scope `moderator:manage:warnings`), emote count |
| YouTube adapter | `integrations/youtube/connector.ts`, `modules/youtube/module.ts` | optional module, off by default; device flow with the user's Google client, polling within a quota budget |
| Dashboard | `pages/ModerationPage.tsx`, `pages/ChatPage.tsx`, `pages/IntegrationsPage.tsx` | rules, log with undo, trust levels, test box; per-message actions; YouTube setup |

Measurement: `scripts/measure-moderation.mjs` (cost per message through the real engine), also in `perf-compare.yml`.

