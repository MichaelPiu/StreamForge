# StreamForge

Piattaforma self-hosted per streamer (automazioni, alert, overlay e integrazioni), installabile su Umbrel OS.

**Ultima versione pubblicata: 0.4.0** ([note di rilascio](docs/RELEASE_NOTES_0.4.0.md)). Prima di aggiornare dalla 0.3.0 scarica un backup: [procedura](docs/RELEASE_PLAN_0.4.0.md#e-installazione-dal-community-app-store).
- **Automazioni:** azioni con sub-action, trigger, code, variabili, comandi di chat, timer e pianificazioni.
- **Overlay Studio:** editor visuale con 37 template originali, import ed export `.sf-overlay` (anche widget StreamElements, con revisione di sicurezza).
- **Interactive GIF & Sound:** GIPHY e Tenor, suoni, Channel Points, richieste dalla chat.
- **Integrazioni:** Twitch (EventSub, chat, Helix), OBS WebSocket 5, API esterne e webhook.
- **Dalla 0.1.0:** Event Bus persistente, overlay che recupera gli eventi persi, segreti cifrati con recovery key, backup cifrati.

**Twitch, OBS, GIPHY e Tenor sono provati solo contro server simulati**, e l'installazione su un Umbrel reale e in OBS Studio è ancora da verificare: stato dettagliato in [docs/RELEASE_MILESTONE_REPORT.md](docs/RELEASE_MILESTONE_REPORT.md). Confronto con Streamer.bot: [docs/STREAMERBOT_FEATURE_PARITY.md](docs/STREAMERBOT_FEATURE_PARITY.md).

## Installazione

Immagine Docker pubblica, multi-arch (`linux/amd64` e `linux/arm64`): nessun login e nessuna compilazione.

```
ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454
```

| Dove | Come |
|---|---|
| **Umbrel** | [docs/UMBREL_INSTALL.md](docs/UMBREL_INSTALL.md): dal Community App Store `https://github.com/MichaelPiu/umbrel-store-michaelpiu` (app `michaelpiu-streamforge`), oppure installazione manuale. Guida passo passo per un server amd64 (Mac Pro 6,1): [docs/INSTALL_MACPRO.md](docs/INSTALL_MACPRO.md) |
| **Qualsiasi server con Docker** | vedi sotto |

```bash
mkdir -p streamforge-data && sudo chown 1000:1000 streamforge-data
SETUP_TOKEN=$(openssl rand -hex 16); echo "Codice di configurazione: $SETUP_TOKEN"
docker run -d --name streamforge --restart unless-stopped --init -p 3990:3990 \
  -v "$PWD/streamforge-data:/data" -e SETUP_TOKEN="$SETUP_TOKEN" \
  ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454
```

Poi:
1. apri `http://<indirizzo-del-server>:3990`;
2. crea l'account amministratore inserendo il codice di configurazione;
3. vai in **Sicurezza dati**: crea e salva la recovery key, poi scarica un backup.

In alternativa a `docker run`: [deploy/docker-compose.yml](deploy/docker-compose.yml).

La porta 3990 è pensata per la **rete locale**: non inoltrarla dal router verso Internet.

| Operazione | Come |
|---|---|
| Aggiornare | scarica un backup, `docker rm -f streamforge`, rilancia `docker run` con il nuovo `tag@digest`; i dati restano in `streamforge-data` |
| Tornare indietro | [docs/ROLLBACK.md](docs/ROLLBACK.md) |
| Disinstallare | `docker rm -f streamforge`, poi, solo se vuoi cancellare i dati, rimuovi la cartella `streamforge-data` (**irreversibile**: prima scarica un backup) |
| Versioni e digest | [docs/GHCR.md](docs/GHCR.md) |

## Avvio rapido (sviluppo)

Requisiti: Node.js 26 (versione esatta in `.node-version`; minima supportata 26.0.0).

```bash
npm install
npm run build
npm start --workspace @streamforge/server
```

Apri http://localhost:3990 e crea l'account amministratore. In alternativa imposta `ADMIN_PASSWORD` prima dell'avvio: l'account sarà `admin`.

Al primo accesso apri **Sicurezza dati** e crea la recovery key: viene mostrata una sola volta. Senza recovery key, un backup non è ripristinabile su un altro server e, se si perde anche la cartella dati, non è decifrabile da nessuno.

Sviluppo con ricarica automatica: `npm run dev` (backend sulla porta 3990) e `npm run dev:dashboard` (Vite sulla 5173, con proxy verso il backend).

## Comandi

| Comando | Cosa fa |
|---|---|
| `npm run check` | Tutto ciò che la CI richiede: typecheck, lint, test, licenze, segreti |
| `npm test` | Test automatici (Vitest): core, Event Bus, auth, chiavi e backup, overlay, riconnessione |
| `npm run typecheck` | TypeScript strict su tutti i pacchetti |
| `npm run lint` | ESLint, inclusa la regola che vieta al Core di importare moduli e integrazioni |
| `npm run build` | Dashboard + overlay + bundle del server in `apps/server/dist` |
| `node scripts/licenses.mjs` | Rigenera l'inventario delle dipendenze e `THIRD_PARTY_NOTICES.md` (`--check` in CI) |
| `node scripts/check-secrets.mjs --history` | Cerca file e pattern di segreti nei file e nella cronologia git |
| `node scripts/measure.mjs` | RAM, CPU, latenza p50/p95/p99, raffiche fino a 5000 eventi, riconnessione, recupero |
| `SF_BASE=… SF_PASSWORD=… node scripts/smoke.mjs` | Prova end-to-end contro un'istanza in esecuzione (anche su Umbrel) |
| `SF_BASE=… SF_PASSWORD=… node scripts/persistence-check.mjs write\|verify <file>` | Persistenza e recupero eventi attraverso un riavvio reale |
| `scripts/container-test.sh <immagine> <x64\|arm64>` | Prova completa di un'immagine Docker (usata in CI) |

## Struttura

```
apps/server      backend Node.js (Core, moduli, API, overlay gateway)
apps/dashboard   interfaccia web (React + Vite + Tailwind)
apps/overlay     runtime della Browser Source di OBS (TypeScript, ~35 KB compressi più i font usati)
packages/shared  tipi condivisi (eventi, protocollo overlay, automazioni, effetti, DTO)
packages/overlay-runtime  renderer degli overlay, template, animazioni, provider GIF (dashboard e OBS)
deploy/          Dockerfile multi-arch, compose standalone, pacchetto Umbrel (michaelpiu-streamforge)
assets/          icona dell'app
docs/            architettura, decisioni, sicurezza, roadmap, report degli sprint
```

## Documentazione

| Documento | Contenuto |
|---|---|
| [docs/RELEASE_MILESTONE_REPORT.md](docs/RELEASE_MILESTONE_REPORT.md) | **Rilascio 0.2.0**: cosa c'è, cosa manca, test, digest, stato di GitHub, GHCR e store |
| [docs/RELEASE_NOTES_0.4.0.md](docs/RELEASE_NOTES_0.4.0.md) · [docs/RELEASE_PLAN_0.4.0.md](docs/RELEASE_PLAN_0.4.0.md) · [docs/REAL_TESTS_PLAN_0.4.0.md](docs/REAL_TESTS_PLAN_0.4.0.md) | **Rilascio 0.4.0**: note, piano di pubblicazione, aggiornamento e collaudo reale |
| [docs/STREAMERBOT_FEATURE_PARITY.md](docs/STREAMERBOT_FEATURE_PARITY.md) | Parità con Streamer.bot, riga per riga |
| [docs/OVERLAY_STUDIO.md](docs/OVERLAY_STUDIO.md) · [docs/OVERLAY_LIBRARY.md](docs/OVERLAY_LIBRARY.md) | Overlay Studio, template, libreria |
| [docs/OVERLAY_IMPORT_EXPORT.md](docs/OVERLAY_IMPORT_EXPORT.md) · [docs/OVERLAY_FORMAT_SPEC.md](docs/OVERLAY_FORMAT_SPEC.md) · [docs/OVERLAY_SECURITY.md](docs/OVERLAY_SECURITY.md) | Import/export, formato `.sf-overlay`, sicurezza |
| [docs/INTERACTIVE_EFFECTS.md](docs/INTERACTIVE_EFFECTS.md) · [docs/GIF_PROVIDER_INTEGRATION.md](docs/GIF_PROVIDER_INTEGRATION.md) · [docs/SOUND_ENGINE.md](docs/SOUND_ENGINE.md) · [docs/CHANNEL_POINTS_INTEGRATION.md](docs/CHANNEL_POINTS_INTEGRATION.md) · [docs/GIF_QUEUE_MANAGER.md](docs/GIF_QUEUE_MANAGER.md) | Interactive GIF & Sound |
| [docs/INVENTORY_GUIDE.md](docs/INVENTORY_GUIDE.md) · [docs/INVENTORY_FINAL_CAMPAIGN.md](docs/INVENTORY_FINAL_CAMPAIGN.md) | Inventario degli oggetti virtuali (dalla 0.4.0): guida e checklist delle prove finali |
| [docs/RELEASE_PUBLIC_0.1.0_REPORT.md](docs/RELEASE_PUBLIC_0.1.0_REPORT.md) | Rilascio pubblico 0.1.0 |
| [docs/UMBREL_INSTALL.md](docs/UMBREL_INSTALL.md) · [docs/ROLLBACK.md](docs/ROLLBACK.md) | Installazione su Umbrel, aggiornamento, disinstallazione, rollback |
| [docs/sprints/SPRINT_1B_FINALIZATION_REPORT.md](docs/sprints/SPRINT_1B_FINALIZATION_REPORT.md) · [docs/sprints/SPRINT_1B_REPORT.md](docs/sprints/SPRINT_1B_REPORT.md) | Report dello Sprint 1b |
| [docs/sprints/SPRINT_1_REPORT.md](docs/sprints/SPRINT_1_REPORT.md) | Report dello Sprint 1 |
| [docs/UMBREL_TEST.md](docs/UMBREL_TEST.md) · [docs/OBS_TEST.md](docs/OBS_TEST.md) | Procedure manuali di verifica su Umbrel e in OBS Studio |
| [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) | Inventario delle dipendenze e delle licenze (generato) |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Guida per sviluppatori: configurazione, moduli, come aggiungere un'integrazione |
| [docs/PROJECT_ARCHITECTURE.md](docs/PROJECT_ARCHITECTURE.md) | Architettura, componenti, stack |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Decisioni ufficiali D-01…D-17 e registro ADR-001 → ADR-034 |
| [docs/SECURITY_PLAN.md](docs/SECURITY_PLAN.md) | Modello delle minacce e controlli |
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Schema, migrazioni implementate |
| [docs/API_INTEGRATIONS.md](docs/API_INTEGRATIONS.md) | Piattaforme: auth, eventi, limiti |
| [docs/FEATURE_MATRIX.md](docs/FEATURE_MATRIX.md) | Confronto con Streamer.bot e StreamElements |
| [docs/DEVELOPMENT_ROADMAP.md](docs/DEVELOPMENT_ROADMAP.md) | Milestone e criteri di completamento |
| [docs/REUSE_LOG.md](docs/REUSE_LOG.md) | Codice ripreso da twitch-first-chat (MIT) |

## Licenza

[MIT](LICENSE), Copyright (c) 2026 MichaelPiu and the StreamForge contributors. La licenza riguarda il codice originale di StreamForge; le dipendenze mantengono le proprie licenze, riportate in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Il codice eventualmente derivato da `twitch-first-chat` mantiene la sua licenza MIT: [third_party/twitch-first-chat/LICENSE](third_party/twitch-first-chat/LICENSE).

Contribuire: [CONTRIBUTING.md](CONTRIBUTING.md). Segnalare una vulnerabilità: [SECURITY.md](SECURITY.md). Modifiche: [CHANGELOG.md](CHANGELOG.md).
