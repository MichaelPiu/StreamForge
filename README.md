# StreamForge

Piattaforma self-hosted per streamer (automazioni, alert, overlay e integrazioni), installabile su Umbrel OS.

**Stato: Sprint 1b (verifica delle fondamenta) in revisione.** Ci sono le fondamenta: login, Event Bus persistente, dashboard live, overlay per OBS che si riconnette e recupera gli eventi persi, cifratura dei segreti con recovery key, backup cifrati e ripristino. **Nessuna integrazione con piattaforme di streaming è ancora disponibile**, e nessuna viene simulata. Installazione su Umbrel e prova in OBS Studio **non ancora verificate**: vedi [docs/sprints/SPRINT_1B_REPORT.md](docs/sprints/SPRINT_1B_REPORT.md).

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
apps/overlay     runtime della Browser Source di OBS (TypeScript, ~4 KB compressi)
packages/shared  tipi condivisi (eventi, protocollo overlay, DTO)
deploy/          Dockerfile multi-arch, compose standalone, pacchetto Umbrel
docs/            architettura, decisioni, sicurezza, roadmap, report degli sprint
```

## Documentazione

| Documento | Contenuto |
|---|---|
| [docs/sprints/SPRINT_1B_REPORT.md](docs/sprints/SPRINT_1B_REPORT.md) | **Report dello Sprint 1b**: stato verificato di ogni requisito |
| [docs/sprints/SPRINT_1_REPORT.md](docs/sprints/SPRINT_1_REPORT.md) | Report dello Sprint 1 |
| [docs/UMBREL_TEST.md](docs/UMBREL_TEST.md) · [docs/OBS_TEST.md](docs/OBS_TEST.md) | Procedure manuali di verifica su Umbrel e in OBS Studio |
| [docs/DEPENDENCIES.md](docs/DEPENDENCIES.md) | Inventario delle dipendenze e delle licenze (generato) |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Guida per sviluppatori: configurazione, moduli, come aggiungere un'integrazione |
| [docs/PROJECT_ARCHITECTURE.md](docs/PROJECT_ARCHITECTURE.md) | Architettura, componenti, stack |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Decisioni ufficiali D-01…D-06 e registro ADR-001 → ADR-031 |
| [docs/SECURITY_PLAN.md](docs/SECURITY_PLAN.md) | Modello delle minacce e controlli |
| [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) | Schema, migrazioni implementate |
| [docs/API_INTEGRATIONS.md](docs/API_INTEGRATIONS.md) | Piattaforme: auth, eventi, limiti |
| [docs/FEATURE_MATRIX.md](docs/FEATURE_MATRIX.md) | Confronto con Streamer.bot e StreamElements |
| [docs/DEVELOPMENT_ROADMAP.md](docs/DEVELOPMENT_ROADMAP.md) | Milestone e criteri di completamento |
| [docs/REUSE_LOG.md](docs/REUSE_LOG.md) | Codice ripreso da twitch-first-chat (MIT) |

## Licenza

[MIT](LICENSE), Copyright (c) 2026 MichaelPiu and the StreamForge contributors. La licenza riguarda il codice originale di StreamForge; le dipendenze mantengono le proprie licenze, riportate in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Il codice eventualmente derivato da `twitch-first-chat` mantiene la sua licenza MIT: [third_party/twitch-first-chat/LICENSE](third_party/twitch-first-chat/LICENSE).

Contribuire: [CONTRIBUTING.md](CONTRIBUTING.md). Segnalare una vulnerabilità: [SECURITY.md](SECURITY.md). Modifiche: [CHANGELOG.md](CHANGELOG.md).
