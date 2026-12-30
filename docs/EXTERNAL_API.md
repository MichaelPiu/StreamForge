# StreamForge — External API (`extapi`)

API esterna fuori processo per integrazioni dedicate (plugin ufficiale Elgato Stream Deck SDK v2, vedi [STREAMDECK.md](STREAMDECK.md); script; bot). Il server StreamForge resta l'unica fonte autorevole per autenticazione, autorizzazioni, audit, stato e revoca.

> **Nota:** tutti gli esempi in questo documento usano segnaposto chiaramente fittizi (`sfk_<KEY_ID>_<API_KEY_SECRET>`). Non inserire mai chiavi reali in file, repository o log.

---

## 1. Formato delle API Key e ciclo di vita

- **Formato:** `sfk_<id>_<secret>`
  - `<id>`: identificativo pubblico ULID (26 caratteri alfanumerici maiuscoli).
  - `<secret>`: token crittografico generato con `randomBytes` (40–64 caratteri URL-safe).
- **Conservazione:** il server memorizza in SQLite (`api_keys.hash`) esclusivamente l'hash SHA-256 del segreto e confronta le chiavi con `timingSafeEqual`. Il segreto completo viene restituito **una sola volta** alla creazione con header `Cache-Control: no-store`.
- **Gestione amministrativa** (richiede sessione amministrativa + CSRF per mutazioni):
  - `GET /api/v1/extapi/keys` — elenca `id`, `name`, `scopes`, `createdAt`, `lastUsed`, `revokedAt`, `status` (`active` | `revoked`).
  - `POST /api/v1/extapi/keys` — crea una nuova chiave `{ name, scopes }`.
  - `DELETE /api/v1/extapi/keys/:id` — revoca **permanentemente** la chiave impostando `revoked_at` (migrazione `extapi/0002_key_revocation`) e chiude immediatamente tutte le sessioni WebSocket attive associate con codice `4401 key_revoked`. Una chiave revocata non può essere riattivata.
- **Ripristino di un backup (in sviluppo per la 0.4.0):** revoca **tutte** le chiavi ripristinate, perché il backup non può sapere quali siano state revocate dopo. Vanno create di nuovo e sostituite nei programmi che le usano. Lo stesso vale per i **webhook in entrata** (`/hooks/…`): vanno ricreati, e l'indirizzo nuovo va inserito nei servizi esterni; se un trigger indica l'id del webhook, va aggiornato anche quello.

---

## 2. Scope granulari

Nessuna chiave possiede privilegi impliciti. Non sono ammessi scope vuoti, arbitrari o wildcard (`*`).

| Scope | Operazioni consentite |
|---|---|
| `status:read` | `GET /api/ext/v1/status`, WS `getStatus` |
| `obs:read` | `GET /api/ext/v1/obs/status`, `GET /api/ext/v1/obs/scenes`, WS `obsGetStatus`, `obsGetScenes` |
| `obs:control` | `POST /api/ext/v1/obs/scene`, `/obs/mute`, `/obs/output`, WS `obsSelectScene`, `obsSetMute`, `obsControlOutput` |
| `actions:read` | `GET /api/ext/v1/actions`, WS `getActions` |
| `actions:run` | `POST /api/ext/v1/actions/:id/run`, WS `doAction` |
| `events:read` | Sottoscrizione eventi su `/ws/ext` (`subscribe`) |
| `events:write` | `POST /api/ext/v1/events`, WS `publish` |
| `globals:read` | `GET /api/ext/v1/globals/:name`, WS `getGlobal` (variabili `__*` bloccate) |
| `globals:write` | `PUT /api/ext/v1/globals/:name` (variabili `__*` bloccate) |
| `creator:now_playing` | `PUT` e `DELETE /api/ext/v1/creator/now-playing` (solo con il modulo Creator attivo) |
| `creator:goal_adjust` | `POST /api/ext/v1/creator/goals/:id/adjust` (solo con il modulo Creator attivo) |

---

## 3. Endpoint REST (`/api/ext/v1/*`)

Tutte le richieste richiedono header `Authorization: Bearer sfk_<KEY_ID>_<API_KEY_SECRET>`. Tutti i body sono validati con `additionalProperties: false`.

| Metodo e percorso | Scope | Body / Parametri | Risposta |
|---|---|---|---|
| `GET /api/ext/v1/status` | `status:read` | — | `{ version, uptimeSec, modules: { enabled }, integrations, obs }` |
| `GET /api/ext/v1/obs/status` | `obs:read` | — | `{ connected, status, currentScene, streaming, recording, recordingPaused, replayBuffer }` |
| `GET /api/ext/v1/obs/scenes` | `obs:read` | — | `{ currentScene, scenes: [{ name, index }] }` (`503` se OBS scollegato) |
| `POST /api/ext/v1/obs/scene` | `obs:control` | `{ sceneName: string (1..128) }` | `{ ok: true, sceneName }` |
| `POST /api/ext/v1/obs/mute` | `obs:control` | `{ inputName: string (1..128), muted?: boolean }` | `{ ok: true, inputName, muted }` |
| `POST /api/ext/v1/obs/output` | `obs:control` | `{ target: 'stream'\|'record'\|'replay', action }` | `{ ok: true, target, action, active? }` |
| `GET /api/ext/v1/actions` | `actions:read` | — | Elenco sintetico azioni |
| `POST /api/ext/v1/actions/:id/run` | `actions:run` | `{ args?: Record<string, string\|number\|boolean> }` | `202 { runId }` |
| `POST /api/ext/v1/events` | `events:write` | `{ name, data?, user? }` | `201 { eventId }` |
| `GET /api/ext/v1/globals/:name` | `globals:read` | — | `{ name, value }` |
| `PUT /api/ext/v1/globals/:name` | `globals:write` | `{ value, persisted? }` | `{ ok: true }` |
| `PUT /api/ext/v1/creator/now-playing` | `creator:now_playing` | brano in riproduzione | brano salvato (modulo Creator) |
| `DELETE /api/ext/v1/creator/now-playing` | `creator:now_playing` | — | `{ ok: true }` (modulo Creator) |
| `POST /api/ext/v1/creator/goals/:id/adjust` | `creator:goal_adjust` | `{ delta: number }`; `:id` è l'id o il nome dell'obiettivo | obiettivo aggiornato (modulo Creator) |

### Allowlist OBS obbligatoria

L'API esterna **non espone mai** `obs.request` generico né accetta `requestType` liberi dal client. Le sole combinazioni ammesse su `/api/ext/v1/obs/output` sono:
- `target: "stream"` → `action`: `start`, `stop`, `toggle`
- `target: "record"` → `action`: `start`, `stop`, `toggle`, `pause`, `resume`
- `target: "replay"` → `action`: `save`

Esempio fittizio:

```bash
curl -X POST http://127.0.0.1:3990/api/ext/v1/obs/scene \
  -H "Authorization: Bearer sfk_<KEY_ID>_<API_KEY_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"sceneName":"Live"}'
```

---

## 4. Protocollo WebSocket (`/ws/ext`)

### Policy Origin
- Client nativi (es. plugin Stream Deck, CLI, script) **non inviano** l'header `Origin`: l'upgrade è consentito ma richiede sempre una API key valida.
- Qualsiasi richiesta di upgrade che includa un header `Origin` viene rifiutata con **`403 origin_not_allowed`** (protezione CSWSH).

### Autenticazione
1. **Handshake HTTP (raccomandato):** passare `Authorization: Bearer sfk_<KEY_ID>_<API_KEY_SECRET>` (e opzionalmente `X-Session-Id: <id>` per la sostituzione ordinata di sessioni duplicate) nell'upgrade. In caso di successo il server invia subito `{ "type": "welcome", "name": "...", "scopes": [...], "version": "..." }`; in caso di chiave invalida/revocata l'upgrade fallisce con `401`.
2. **Primo messaggio (compatibilità client esistenti):** entro `5 s` dall'apertura, inviare `{ "type": "auth", "key": "sfk_<KEY_ID>_<API_KEY_SECRET>", "sessionId": "opzionale" }`.

### Messaggi client → server
- `{ "type": "ping" }` → risposta `{ "type": "pong" }` (in aggiunta al ping/pong WebSocket di controllo ogni `30 s`).
- `{ "type": "subscribe", "events": ["*"] }` → richiede scope `events:read`.
- `{ "type": "request", "id": "<reqId>", "method": "<method>", "params": { ... } }` → risposta `{ "type": "response", "id": "<reqId>", "ok": true|false, ... }`.
  - Metodi supportati (proprietà sconosciute in `params` respinte con `code: "invalid_input"`): `getStatus`, `obsGetStatus`, `obsGetScenes`, `obsSelectScene`, `obsSetMute`, `obsControlOutput`, `getActions`, `doAction`, `publish`, `getGlobal`.

### Codici di chiusura WebSocket
- `1001 shutdown` — arresto del server o del modulo.
- `1009 message_too_big` — messaggio superiore a `16 KiB`.
- `4400 bad_message` — payload binario o JSON non valido.
- `4401 invalid_key` / `auth_timeout` / `key_revoked` — autenticazione fallita, scaduta o chiave revocata.
- `4409 session_replaced` — nuova connessione autenticata con lo stesso `sessionId`.
- `4429 too_many_connections` / `auth_rate_limited` — superato il limite di connessioni per chiave (`4`) o di autenticazioni fallite.

---

## 5. Rate limiting, audit e codici di errore

| Risorsa / Controllo | Limite predefinito | Codice in caso di superamento |
|---|---|---|
| Richieste REST e messaggi WS | `120 / min` per chiave (condiviso REST + WS, più tetto esterno per IP) | `429` / `code: "rate_limited"` |
| Operazioni controllo OBS (`obs:control`) | `60 / min` per chiave (REST + WS) | `429` / `code: "rate_limited"` |
| Handshake WebSocket `/ws/ext` | `30 / min` per IP | `429` (`rate_limited`) |
| Tentativi autenticazione falliti | `10 / min` per IP | `429` (`auth_rate_limited`) |
| Connessioni WS simultanee | `4` per chiave | `4429` (`too_many_connections`) |
| Dimensione massima messaggio WS | `16 KiB` | `1009` (`message_too_big`) |

- **Codici di errore principali:** `400 invalid_input` / `unknown_method`, `401 invalid_key`, `403 scope` / `origin_not_allowed` / `reserved`, `404 not_found`, `413 too_large`, `429 rate_limited` / `auth_rate_limited`, `502 obs_error`, `503 obs_unavailable`.
- **Audit:** registra `extapi.key_created`, `extapi.key_revoked`, `extapi.auth_failed`, `extapi.auth_rate_limited`, `extapi.origin_rejected`, `extapi.scope_denied`, `extapi.obs_control` con deduplicazione `1/60s` per eventi ripetitivi e tetto rigido alle mappe in memoria (`10.000` voci). Non registra mai segreti, header `Authorization` o payload di autenticazione.

---

## 6. Limiti e funzionalità non ancora implementate

- Il plugin Elgato Stream Deck usa solo le rotte e i metodi descritti sopra: cinque azioni (StreamForge Status, OBS Switch Scene, OBS Stream / Record / Replay, OBS Audio Mute, Run StreamForge Action) e archivio credenziali nativo (Keychain su macOS, Credential Manager su Windows). Dettagli, scope consigliati e limiti in [STREAMDECK.md](STREAMDECK.md).
- Non esiste una lettura dello stato mute degli ingressi OBS: `POST /api/ext/v1/obs/mute` restituisce lo stato solo dopo un comando.
- Per il replay buffer è disponibile solo `save`: avvio e arresto non sono esposti.
- L'API esterna non espone esecuzione di comandi desktop arbitrari, shell o JavaScript; eventuali automazioni che usano il Desktop Bridge restano soggette ai controlli server e all'allowlist locale del Bridge.
