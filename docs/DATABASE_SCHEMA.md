# StreamForge — Schema del database

> Stato: schema di riferimento (Fase 0) + **implementazione parziale nello Sprint 1** (vedi sotto).
> Database: **SQLite 3 in modalità WAL**, file unico `/data/streamforge.db`, driver `node:sqlite` integrato (ADR-020).
> Migrazioni: ogni modulo dichiara le proprie (`id` = `<modulo>/<NNNN>_<nome>`), applicate all'avvio ognuna nella propria transazione, con checksum (una migrazione già applicata non può essere modificata) e backup automatico del file prima di modificare un database esistente.

## Stato dopo lo Sprint 1b — tabelle realmente implementate

| Migrazione | Tabelle | File |
|---|---|---|
| `core/0001_event_log` | `events` (dedup `UNIQUE(platform,type,source_id)`), `event_deliveries` (stato per sottoscrittore: `pending/processing/done/dead`, tentativi, prossimo tentativo, ultimo errore) | `apps/server/src/core/events/bus.ts` |
| `core/0002_audit_log` | `audit_log` | `apps/server/src/core/audit.ts` |
| `core/0003_key_state` (Sprint 1b) | `key_state` (riga unica): identificativo della master key, stato della recovery key (`none/pending/confirmed`), date di creazione, conferma, rotazione, ultimo backup. **Nessuna chiave**, nemmeno cifrata | `apps/server/src/core/security/keys.ts` |
| `core/0011_restore_safety` (in sviluppo per la 0.4.0) | `restore_finalizations` (una riga per ripristino finalizzato), `restore_holds` (sospensioni dopo un ripristino: scritta per collegamenti e riscatti Channel Points, esecuzioni e consegne ad Automation; la rispettano Automation, bus, CP9 e consegna, la rilascia `/api/v1/recovery`). Dettagli al §12 | `apps/server/src/core/restore-safety.ts` |
| `community/0003_inventory` (0.4.0) | `community_inventory_items` (catalogo), `community_inventory` (lotti per utente), `community_inventory_ops` (operazioni e idempotenza), `community_inventory_moves` (cronologia) | `apps/server/src/modules/community/` |
| `community/0004_channel_rewards` (0.4.0) | `community_reward_links` (ricompensa Twitch → oggetto o azione; al massimo un collegamento non archiviato per ricompensa; nasce spento), `community_reward_redemptions` (registro dei riscatti, chiave `platform, broadcaster_id, redemption_id`: stato locale autorevole, ultimo stato visto su Twitch e intenzione remota in sospeso, distinti) | `apps/server/src/modules/community/channel-rewards-store.ts` |
| `auth/0001_users_sessions` | `users`, `sessions` (hash del token, CSRF, scadenze per inattività e assoluta) | `apps/server/src/modules/auth/service.ts` |
| `overlays/0001_overlays` | `overlays`, `overlay_tokens` (hash + copia cifrata, ADR-026; dallo Sprint 1b la copia cifrata di un token revocato è svuotata), `overlay_messages` (seq `AUTOINCREMENT`, ack, base del resume) | `apps/server/src/modules/overlays/service.ts` |

File fuori dal database, nella cartella dati: `keys/master.key` e `keys/recovery.json` (ADR-028), `backups/pre-migration-*.db` (copia prima di ogni migrazione), `backups/pre-restore-*/` (dati sostituiti da un ripristino), `restore/` (ripristino preparato, applicato al riavvio: `pending.json`, poi `finalize.json` fino alla finalizzazione).

Differenze rispetto allo schema di riferimento qui sotto: nello Sprint 1 `events` non ha ancora le FK verso `viewers` e `stream_sessions` (arriveranno con le integrazioni), le date di scheduling sono millisecondi `INTEGER`, e `event_deliveries` sostituisce la tabella generica `jobs` per la consegna degli eventi. Le altre tabelle (automazioni, alert, chat, plugin, variabili) sono ancora **solo progetto**.

## Convenzioni

- Chiavi primarie `TEXT` con **ULID** (ordinabili per tempo, generabili senza coordinamento).
- Date in `TEXT` ISO-8601 UTC.
- JSON in colonne `TEXT` con `CHECK (json_valid(col))`.
- Segreti mai in chiaro: colonne `*_enc BLOB` cifrate AES-256-GCM (vedi `SECURITY_PLAN.md`).
- Ogni modulo possiede le sue tabelle (prefisso logico); gli altri moduli le leggono solo tramite il servizio del modulo.
- `PRAGMA foreign_keys = ON`, `journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 3000`.

## Diagramma (sintesi)

```
users ─< sessions          integrations ─< oauth_tokens
users ─< api_tokens        integrations ─< integration_logs (ring)
users ─< audit_log

events ─< automation_runs ─< automation_run_steps
automations ─< automation_runs
automations ─< automation_versions

alert_profiles ─< alert_variants ─> media_assets
alert_profiles ─< alert_queue ─> events
overlays ─< overlay_tokens
overlays ─< widgets ─> media_assets

variables (scope: global|user|session)
viewers ─< viewer_platform_ids
chat_messages (retention breve)
jobs (coda/scheduler)      plugins ─< plugin_storage
settings (kv)              schema_migrations
```

## 1. Core e autenticazione

```sql
CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  applied_at  TEXT NOT NULL
);

CREATE TABLE settings (                 -- configurazione non segreta
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL CHECK (json_valid(value))
);

CREATE TABLE users (
  id             TEXT PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash  TEXT NOT NULL,          -- argon2id
  role           TEXT NOT NULL CHECK (role IN ('owner','admin','moderator','viewer')),
  totp_secret_enc BLOB,                  -- 2FA opzionale (Fase 7)
  created_at     TEXT NOT NULL,
  last_login_at  TEXT
);

CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,         -- hash SHA-256 del token di sessione (il token sta solo nel cookie)
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_secret   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  ip            TEXT,
  user_agent    TEXT
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE api_tokens (                 -- per Stream Deck, script, integrazioni esterne
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,       -- mostrato una sola volta alla creazione
  scopes      TEXT NOT NULL CHECK (json_valid(scopes)),
  created_at  TEXT NOT NULL,
  last_used_at TEXT,
  expires_at  TEXT,
  revoked_at  TEXT
);

CREATE TABLE audit_log (
  id         TEXT PRIMARY KEY,
  at         TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user','api_token','automation','plugin','system')),
  actor_id   TEXT,
  action     TEXT NOT NULL,                -- 'integration.connect', 'overlay.token.regenerate', 'chat.ban'...
  target     TEXT,
  details    TEXT CHECK (details IS NULL OR json_valid(details)),
  ip         TEXT
);
CREATE INDEX audit_at ON audit_log(at);
```

## 2. Integrazioni

```sql
CREATE TABLE integrations (
  id           TEXT PRIMARY KEY,           -- 'twitch', 'youtube', 'obs', 'plugin:xyz'
  enabled      INTEGER NOT NULL DEFAULT 0,
  config       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config)),  -- solo dati non segreti
  secrets_enc  BLOB,                        -- client secret, password OBS, JWT SE, socket token...
  status       TEXT NOT NULL DEFAULT 'disconnected',
  status_detail TEXT,
  updated_at   TEXT NOT NULL
);

CREATE TABLE oauth_tokens (
  id               TEXT PRIMARY KEY,
  integration_id   TEXT NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  account_role     TEXT NOT NULL CHECK (account_role IN ('broadcaster','bot')),
  external_user_id TEXT NOT NULL,
  external_login   TEXT,
  scopes           TEXT NOT NULL CHECK (json_valid(scopes)),
  access_token_enc  BLOB NOT NULL,
  refresh_token_enc BLOB,
  expires_at       TEXT,
  updated_at       TEXT NOT NULL,
  UNIQUE (integration_id, account_role)
);

CREATE TABLE integration_logs (           -- ring buffer: max N righe per integrazione (pulizia periodica)
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  integration_id TEXT NOT NULL,
  at             TEXT NOT NULL,
  level          TEXT NOT NULL,
  message        TEXT NOT NULL,
  data           TEXT
);
CREATE INDEX integration_logs_by ON integration_logs(integration_id, id);
```

## 3. Eventi

```sql
CREATE TABLE events (
  id           TEXT PRIMARY KEY,           -- ULID
  platform     TEXT NOT NULL,
  type         TEXT NOT NULL,
  source_id    TEXT,                        -- id dal provider
  occurred_at  TEXT NOT NULL,
  received_at  TEXT NOT NULL,
  user_id      TEXT REFERENCES viewers(id),
  amount_value REAL,
  amount_currency TEXT,
  amount_normalized REAL,                   -- in valuta base, per soglie e statistiche
  stream_session_id TEXT REFERENCES stream_sessions(id),
  payload      TEXT NOT NULL CHECK (json_valid(payload)),
  is_test      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (platform, type, source_id)       -- deduplicazione definitiva tra riconnessioni/riavvii
);
CREATE INDEX events_time ON events(occurred_at);
CREATE INDEX events_type ON events(type, occurred_at);

CREATE TABLE stream_sessions (            -- una riga per live (per piattaforma), base per variabili 'session'
  id          TEXT PRIMARY KEY,
  platform    TEXT NOT NULL,
  external_id TEXT,
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  title       TEXT,
  category    TEXT,
  peak_viewers INTEGER
);
```

Retention: eventi conservati per sempre di default (sono pochi: migliaia al mese); pulizia configurabile.

## 4. Spettatori

```sql
CREATE TABLE viewers (                    -- identità unificata
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  notes        TEXT
);

CREATE TABLE viewer_platform_ids (
  viewer_id   TEXT NOT NULL REFERENCES viewers(id) ON DELETE CASCADE,
  platform    TEXT NOT NULL,
  external_id TEXT NOT NULL,
  login       TEXT,
  PRIMARY KEY (platform, external_id)
);
```

Il collegamento della stessa persona tra piattaforme è **manuale** (nessuna inferenza automatica).

## 5. Variabili

```sql
CREATE TABLE variables (
  scope        TEXT NOT NULL CHECK (scope IN ('global','user','session')),
  owner_id     TEXT NOT NULL DEFAULT '',   -- viewer_id per 'user', stream_session_id per 'session', '' per global
  name         TEXT NOT NULL,
  value        TEXT NOT NULL CHECK (json_valid(value)),
  type         TEXT NOT NULL CHECK (type IN ('string','number','boolean','json')),
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (scope, owner_id, name)
);
```

`temp` ed `event` vivono solo in memoria nel contesto della run. "Persistent" in UI = `global`/`user` (sopravvivono ai riavvii); `session` viene azzerato a ogni `stream.online`.

## 6. Automazioni

```sql
CREATE TABLE automation_groups (
  id    TEXT PRIMARY KEY,
  name  TEXT NOT NULL,
  sort  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE automations (
  id            TEXT PRIMARY KEY,
  group_id      TEXT REFERENCES automation_groups(id) ON DELETE SET NULL,
  name          TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  concurrency   TEXT NOT NULL DEFAULT 'parallel' CHECK (concurrency IN ('parallel','queue','drop','restart')),
  current_version INTEGER NOT NULL,
  trigger_index TEXT NOT NULL CHECK (json_valid(trigger_index)), -- tipi di trigger estratti dal grafo, per lookup rapido
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE automation_versions (        -- ogni salvataggio = nuova versione (undo, diff, rollback)
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  graph         TEXT NOT NULL CHECK (json_valid(graph)),   -- formato di import/export, con "schemaVersion"
  created_at    TEXT NOT NULL,
  created_by    TEXT,
  PRIMARY KEY (automation_id, version)
);

CREATE TABLE automation_runs (
  id            TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL,
  event_id      TEXT REFERENCES events(id),
  status        TEXT NOT NULL CHECK (status IN ('queued','running','waiting','done','failed','cancelled')),
  state         TEXT CHECK (state IS NULL OR json_valid(state)), -- variabili temp + cursore, per ripresa dopo riavvio
  resume_at     TEXT,
  started_at    TEXT,
  finished_at   TEXT,
  error         TEXT,
  is_test       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX runs_by_automation ON automation_runs(automation_id, started_at);
CREATE INDEX runs_waiting ON automation_runs(status, resume_at);

CREATE TABLE automation_run_steps (       -- traccia per il debugger; retention breve (es. 7 giorni / 10k run)
  run_id      TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  node_id     TEXT NOT NULL,
  status      TEXT NOT NULL,
  input       TEXT,
  output      TEXT,
  error       TEXT,
  started_at  TEXT NOT NULL,
  duration_ms INTEGER,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE cooldowns (
  key        TEXT PRIMARY KEY,             -- 'automation:<id>' o 'automation:<id>:user:<viewer>'
  until      TEXT NOT NULL
);
```

## 7. Coda e scheduler

```sql
CREATE TABLE jobs (                       -- coda persistente generica
  id          TEXT PRIMARY KEY,
  queue       TEXT NOT NULL,               -- 'automation', 'scheduler', 'webhook-out', 'chat-out'
  payload     TEXT NOT NULL CHECK (json_valid(payload)),
  run_at      TEXT NOT NULL,
  priority    INTEGER NOT NULL DEFAULT 0,
  attempts    INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
  locked_until TEXT,
  last_error  TEXT
);
CREATE INDEX jobs_ready ON jobs(queue, status, run_at, priority);

CREATE TABLE schedules (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('cron','interval','once')),
  spec        TEXT NOT NULL,               -- espressione cron o ms
  only_when_live INTEGER NOT NULL DEFAULT 0,
  timezone    TEXT NOT NULL DEFAULT 'Europe/Rome',
  enabled     INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT
);
```

## 8. Alert

```sql
CREATE TABLE media_assets (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('image','gif','video','audio','font')),
  filename    TEXT NOT NULL,               -- nome originale (solo display)
  storage_path TEXT NOT NULL UNIQUE,       -- /data/media/<sha256>.<ext>, nome generato dal server
  mime        TEXT NOT NULL,               -- verificato dal contenuto, non dall'estensione
  size_bytes  INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  width INTEGER, height INTEGER, duration_ms INTEGER,
  created_at  TEXT NOT NULL
);

CREATE TABLE alert_profiles (             -- un "AlertBox": insieme di regole collegato a un overlay
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  overlay_id  TEXT NOT NULL REFERENCES overlays(id) ON DELETE CASCADE,
  settings    TEXT NOT NULL CHECK (json_valid(settings)), -- intervallo tra alert, rate limit, accorpamento gift, profanity filter
  paused      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE alert_variants (
  id          TEXT PRIMARY KEY,
  profile_id  TEXT NOT NULL REFERENCES alert_profiles(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL,
  name        TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  priority    INTEGER NOT NULL DEFAULT 0,   -- la variante con condizione soddisfatta e priorità più alta vince
  condition   TEXT CHECK (condition IS NULL OR json_valid(condition)), -- es. amount_normalized >= 50
  design      TEXT NOT NULL CHECK (json_valid(design)), -- layout, testi, font, colori, animazioni, durata, media ids, custom css/html
  template_id TEXT REFERENCES alert_templates(id) ON DELETE SET NULL
);

CREATE TABLE alert_templates (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL,               -- minimal, gaming, neon, cyberpunk, esports, elegant, funny, retro, animated, minimalist
  builtin     INTEGER NOT NULL DEFAULT 0,
  design      TEXT NOT NULL CHECK (json_valid(design)),
  preview_asset_id TEXT REFERENCES media_assets(id)
);

CREATE TABLE alert_queue (
  id           TEXT PRIMARY KEY,
  profile_id   TEXT NOT NULL REFERENCES alert_profiles(id) ON DELETE CASCADE,
  event_id     TEXT REFERENCES events(id),
  variant_id   TEXT REFERENCES alert_variants(id),
  dedup_key    TEXT,
  priority     INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL CHECK (status IN ('pending','showing','done','skipped','failed')),
  rendered     TEXT NOT NULL CHECK (json_valid(rendered)), -- payload finale già sanificato inviato all'overlay
  not_before   TEXT NOT NULL,
  shown_at     TEXT,
  finished_at  TEXT,
  error        TEXT,
  UNIQUE (profile_id, dedup_key)
);
CREATE INDEX alert_queue_next ON alert_queue(profile_id, status, priority DESC, not_before);
```

## 9. Overlay e widget

```sql
CREATE TABLE overlays (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('alerts','scene','widget')),
  width       INTEGER NOT NULL DEFAULT 1920,
  height      INTEGER NOT NULL DEFAULT 1080,
  layout      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(layout))
);

CREATE TABLE overlay_tokens (
  id          TEXT PRIMARY KEY,
  overlay_id  TEXT NOT NULL REFERENCES overlays(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,        -- SHA-256 del token presente nell'URL
  token_hint  TEXT NOT NULL,               -- ultimi 4 caratteri per riconoscerlo in UI
  created_at  TEXT NOT NULL,
  revoked_at  TEXT,
  last_used_at TEXT
);

CREATE TABLE widgets (
  id          TEXT PRIMARY KEY,
  overlay_id  TEXT NOT NULL REFERENCES overlays(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,               -- 'recent_follower', 'goal', 'chatbox', 'event_list', 'countdown', 'plugin:<id>:<widget>'
  config      TEXT NOT NULL CHECK (json_valid(config)),
  position    TEXT NOT NULL CHECK (json_valid(position)),
  z_index     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE goals (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  metric      TEXT NOT NULL,               -- 'followers', 'subs', 'donations', 'bits', 'custom'
  target      REAL NOT NULL,
  current     REAL NOT NULL DEFAULT 0,
  starts_at   TEXT, ends_at TEXT,
  reset_policy TEXT NOT NULL DEFAULT 'never'
);
```

## 10. Chat

```sql
CREATE TABLE chat_messages (              -- retention breve (default 7 giorni), pulizia oraria
  id           TEXT PRIMARY KEY,
  platform     TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  channel_id   TEXT NOT NULL,
  viewer_id    TEXT REFERENCES viewers(id),
  text         TEXT NOT NULL,
  fragments    TEXT,                        -- emote/menzioni
  badges       TEXT,
  at           TEXT NOT NULL,
  deleted      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (platform, source_id)
);
CREATE INDEX chat_at ON chat_messages(at);

CREATE TABLE chat_commands (
  id          TEXT PRIMARY KEY,
  trigger     TEXT NOT NULL,               -- '!discord'
  aliases     TEXT,
  platforms   TEXT NOT NULL,
  min_role    TEXT NOT NULL DEFAULT 'everyone',
  cooldown_global_s INTEGER NOT NULL DEFAULT 0,
  cooldown_user_s   INTEGER NOT NULL DEFAULT 0,
  response    TEXT,                        -- risposta semplice; oppure automation_id
  automation_id TEXT REFERENCES automations(id) ON DELETE SET NULL,
  enabled     INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE chat_filters (
  id      TEXT PRIMARY KEY,
  kind    TEXT NOT NULL CHECK (kind IN ('blacklist_word','blacklist_regex','links','caps','symbols','emote_spam','whitelist_user','blacklist_user')),
  config  TEXT NOT NULL CHECK (json_valid(config)),
  action  TEXT NOT NULL CHECK (action IN ('delete','timeout','ban','flag')),
  enabled INTEGER NOT NULL DEFAULT 1
);
```

## 11. Plugin

```sql
CREATE TABLE plugins (
  id           TEXT PRIMARY KEY,           -- dal manifest, es. 'com.example.spotify'
  version      TEXT NOT NULL,
  manifest     TEXT NOT NULL CHECK (json_valid(manifest)),
  package_sha256 TEXT NOT NULL,
  granted_permissions TEXT NOT NULL CHECK (json_valid(granted_permissions)),
  enabled      INTEGER NOT NULL DEFAULT 0,
  installed_at TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE plugin_storage (
  plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);
```

## 12. Backup e restore

- Backup **a caldo** con l'API di backup di SQLite (`db.backup()`) → `streamforge-YYYYMMDD-HHMM.sfbackup` = zip con `streamforge.db`, `media/`, `manifest.json` (versione app, versione schema, hash).
- La chiave di cifratura **non** è inclusa di default: il backup è utilizzabile su una nuova installazione solo fornendo la *recovery key* mostrata alla prima configurazione (vedi `SECURITY_PLAN.md`), oppure scegliendo esplicitamente "includi chiave" con una password di esportazione.
- Restore: validazione del manifest, backup del DB corrente, sostituzione, applicazione delle migrazioni mancanti, riavvio dei moduli.
- Un restore da versione più nuova verso più vecchia viene rifiutato.

### Finalizzazione di un ripristino (`core/0011_restore_safety`)

Protocollo, ordine e limiti: [CHANNEL_POINTS_INTEGRATION.md](CHANNEL_POINTS_INTEGRATION.md#ripristino-di-un-backup-finalizzazione-durevole-in-sviluppo-per-la-040). Migrazione solo additiva; le date sono testo ISO 8601 UTC, come nelle altre tabelle del Core. Per il downgrade vale D-74.

**`restore_finalizations`** — scritta nella stessa transazione delle protezioni applicate.

| Colonna | Contenuto |
|---|---|
| `restore_id` | chiave primaria: UUID casuale dell'operazione di ripristino |
| `protocol` | quali protezioni sono state applicate. `1` = revoca di sessioni e dispositivi Bridge, con audit, **e nient'altro**; `2` = `1` più collegamenti Channel Points spenti e sospesi e riscatti aperti sospesi; `3` = `2` più esecuzioni (`interrupted`) e consegne ad Automation (`dead`) pertinenti, fermate e sospese; `4` = `3` più derivate delle esecuzioni sospese e contrassegno di ciò che riparte con limiti; `5` (attuale) = `4` più revoca di tutte le chiavi API esterne e di tutti i webhook in entrata. Le righe esistenti non si convertono |
| `binding` | impronta che lega marker e database |
| `backup_created_at`, `finalized_at` | data del backup e della finalizzazione |
| `sessions_revoked`, `bridge_devices_revoked` | conteggi |

Un ripristino sostituisce il database: restano le registrazioni contenute nel backup più quella nuova.

**`restore_holds`** — una riga per elemento sospeso. Attiva finché `released_at` è vuoto.

| Colonna | Contenuto |
|---|---|
| `id` | chiave primaria |
| `restore_id` | ripristino d'origine (FK) |
| `kind`, `ref` | `link`, `redemption`, `run` o `delivery`, e identificativo dell'elemento; unici per ripristino. `link`: ID del collegamento; `redemption`: `twitch:<broadcaster_id>:<redemption_id>`; `run`: `automation_runs.id`; `delivery`: `<event_id>:<subscriber>` |
| `reason` | motivo, al massimo 60 caratteri: `link_active` per i collegamenti; `incoherent`, `remote_pending`, `received` o `started` per i riscatti; `run_redemption`, `run_direct`, `run_redemption_unknown`, `run_direct_unknown` per le esecuzioni; `delivery_redemption` per le consegne. Elenco completo per le esecuzioni in CHANNEL_POINTS_INTEGRATION.md |
| `previous` | JSON, al massimo 1000 caratteri: solo i valori precedenti indispensabili. Mai segreti né argomenti di automazioni |
| `held_at`, `released_at`, `released_by` | sospensione e rilascio; data e autore del rilascio vanno insieme |

Indice parziale `restore_holds_active(kind, ref)` sulle sospensioni attive. Lo schema non impone una sola sospensione attiva per elemento: lo garantisce il codice, che conserva eventuali doppioni già presenti (l'audit li conta per collegamenti e riscatti). Una sospensione `run` attiva esclude la riga dalla pulizia della cronologia di Automation. Regole e matrici: [CHANNEL_POINTS_INTEGRATION.md](CHANNEL_POINTS_INTEGRATION.md#sospensioni-dopo-un-ripristino-in-sviluppo-per-la-040).
