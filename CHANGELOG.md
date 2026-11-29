# Changelog

Formato: [Keep a Changelog](https://keepachangelog.com/it/1.1.0/). Versioni: [SemVer](https://semver.org/lang/it/). Nessuna versione è ancora stata rilasciata.

## [Non rilasciato]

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
