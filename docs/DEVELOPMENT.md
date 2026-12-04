# Guida per sviluppatori

## Variabili d'ambiente

| Variabile | Default | Descrizione |
|---|---|---|
| `PORT` | `3990` | Porta HTTP |
| `HOST` | `0.0.0.0` | Interfaccia di ascolto |
| `DATA_DIR` | `.data` | Database, chiavi (`keys/master.key`, `keys/recovery.json`), backup pre-migrazione e pre-ripristino |
| `PUBLIC_DIR` | — | Cartella con `dashboard/` e `overlay/` compilati. Senza, il server espone solo le API |
| `ADMIN_PASSWORD` | — | Crea l'account owner al primo avvio, se non esistono utenti (su Umbrel: `${APP_PASSWORD}`) |
| `ADMIN_USERNAME` | `admin` | Nome dell'account creato da `ADMIN_PASSWORD` |
| `SETUP_TOKEN` | — | Se impostato, la creazione del primo account dalla dashboard richiede questo codice |
| `TRUST_PROXY` | — | Indirizzi dei proxy fidati per `X-Forwarded-*` (IP, CIDR, `loopback`, `uniquelocal`); su Umbrel: `uniquelocal` |
| `ALLOWED_ORIGINS` | — | Origini extra ammesse per le richieste della dashboard, separate da virgola |
| `API_RATE_LIMIT_PER_MINUTE` | `600` | Limite globale di richieste API per IP |
| `SCRIPT_MEMORY_MB` | `64` | Memoria massima del processo sandbox degli script (24–512), vedi `SCRIPTING.md` |
| `TEST_EVENTS_PER_MINUTE` | `60` | Limite degli eventi di test |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |

## Architettura del codice (Sprint 1)

```
apps/server/src/
  main.ts              avvio e arresto ordinato (SIGTERM)
  app.ts               punto di composizione: l'unico file che conosce tutti i moduli
  app-context.ts       servizi condivisi passati ai moduli
  core/                contratti e infrastruttura, non importa mai moduli né integrazioni (regola ESLint)
    db/                node:sqlite + migrazioni per modulo
    events/bus.ts      Event Bus persistente (dedup, retry, dead letter, recupero dopo riavvio)
    integrations.ts    SDK Connector + IntegrationRegistry
    modules.ts         ciclo di vita dei moduli con ordine di dipendenza
    security/          argon2id; keys.ts (master key, recovery key, rotazione); recovery-key.ts (formato)
    backup.ts          backup .sfbak cifrati, ripristino preparato e applicato all'avvio
    audit.ts logger.ts config.ts ids.ts
  api/                 Fastify: CSRF, rate limit, header di sicurezza, WebSocket admin
  modules/             auth, events, overlays, security (recovery key, backup), system
  integrations/        index.ts: elenco dei connettori (vuoto nello Sprint 1)
```

## Aggiungere un'integrazione

1. Crea `apps/server/src/integrations/<id>/index.ts` con una classe che implementa `Connector` (`core/integrations.ts`).
2. Nel `start(ctx)` collegati al servizio e chiama `ctx.emit({ type, sourceId, user, amount, message, data })` per ogni evento. `sourceId` deve essere l'id fornito dal provider: è la base della deduplicazione.
3. Aggiorna lo stato con `ctx.setStatus('connected' | 'error' | …)`.
4. Aggiungi il connettore all'array in `src/integrations/index.ts`.
5. Se servono tabelle, esponile come migrazioni con id `<id>/0001_<nome>`.

Il Core non va modificato. Una integrazione va dichiarata funzionante solo dopo un test contro il servizio reale (vedi `API_INTEGRATIONS.md §9`).

## Salvare un segreto (token OAuth, chiavi API)

Mai in chiaro. Cifrarlo con `ctx.keys.encrypt(valore, aad)` dove `aad` identifica la riga (es. `integration_accounts:access_token:<id>`), e registrare il campo, così rotazione e azzeramento lo includono:

```ts
ctx.keys.registerField({ name: 'token Twitch', table: 'integration_accounts', idColumn: 'id', column: 'access_token_enc', aad: (id) => `integration_accounts:access_token:${id}`, onReset: () => disconnettiTutto() });
```

La colonna deve essere `TEXT NOT NULL DEFAULT ''`: la stringa vuota significa "nessun segreto". Se le chiavi sono bloccate, `encrypt`/`decrypt` lanciano `KeysLockedError` (HTTP 423): il modulo deve degradare (es. integrazione disconnessa), non bloccarsi.

## Sottoscrivere gli eventi in un modulo

```ts
ctx.bus.subscribe('mio-modulo.qualcosa', async (event, attempt) => {
  // Deve essere idempotente: in caso di errore o riavvio può essere chiamato di nuovo.
}, { maxAttempts: 8, timeoutMs: 15_000 });
```

Per aggiornamenti che possono andare persi (UI live) usa `ctx.bus.onEvent(listener)`.

## Protocollo overlay v1

Client → server: `hello {protocol, token, lastSeq}`, `ack {seq}`, `pong {t}`.
Server → client: `welcome {overlayId, currentSeq, replayed}`, `event {seq, payload}`, `ping {t}`, `error {code, message}`.
Chiusure: `4401` token non valido, `4403` revocato, `4400` errore di protocollo, `4429` troppi client. Con questi codici il client non riprova a raffica (un tentativo al minuto).

## Aggiornare Node.js

La versione è bloccata in tre punti, da aggiornare insieme: `.node-version` (sviluppo e CI), `engines` in `package.json` (minima supportata, provata in CI dal job `node-min`) e `NODE_IMAGE` nel Dockerfile, con **tag e digest** dell'indice multi-arch:

```bash
curl -s "https://hub.docker.com/v2/repositories/library/node/tags/?name=26.13.1-alpine" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>JSON.parse(d).results.forEach(t=>console.log(t.name,t.digest)))'
```

## Verifica su Umbrel e in OBS

Procedure complete: [UMBREL_TEST.md](UMBREL_TEST.md) e [OBS_TEST.md](OBS_TEST.md). Riassunto storico (Sprint 1):

1. Pubblicare l'immagine multi-arch: tag `v0.1.0` → workflow `publish`.
2. Sostituire nel `deploy/umbrel/michaelpiu-streamforge/docker-compose.yml` il tag con il **digest** pubblicato e copiare la cartella nello store `umbrel-store-michaelpiu` come `michaelpiu-streamforge`.
3. Installare dall'App Store di Umbrel, aprire l'app, accedere con `admin` e la password mostrata da Umbrel.
4. Creare un overlay, aggiungere l'URL in OBS come Browser Source (1920×1080), inviare un evento di test: deve apparire la card.
5. Riavviare l'app da Umbrel con OBS aperto: la sorgente deve riconnettersi da sola (verificabile aprendo l'URL con `?debug`).
6. Prova end-to-end dentro il container, via SSH su Umbrel: `sudo --preserve-env=SF_PASSWORD docker exec -e SF_PASSWORD michaelpiu-streamforge_web_1 node smoke.mjs`, con la password letta prima da `read -rs SF_PASSWORD; export SF_PASSWORD` (mai scritta nel comando; vedi [INSTALL_MACPRO.md](INSTALL_MACPRO.md) V3). Dal PC non funziona, perché le API sono dietro il login di Umbrel.
6b. **Da verificare**: se l'app_proxy di Umbrel preserva `Host` o invia `X-Forwarded-Host`. Il controllo di origine gestisce entrambi i casi con `TRUST_PROXY=uniquelocal` (test automatico con `loopback`), ma il comportamento reale del proxy va confermato: se creare un overlay dalla dashboard dà errore 403 "Origine non ammessa", è questo il punto.
7. Annotare `docker stats` (RAM/CPU) nel report.
