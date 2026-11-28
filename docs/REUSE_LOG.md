# Registro del riuso di codice: twitch-first-chat

> Indicazione 7 dell'approvazione: "riutilizza twitch-first-chat solo dopo aver verificato ogni componente, mantenendo le attribuzioni MIT e documentando eventuali modifiche".

## Origine e licenza

- Progetto: `twitch-first-chat` v1.0.0 (commit `a75ad1f`), https://github.com/MichaelPiu/twitch-first-chat
- Licenza: MIT, `Copyright (c) 2026 MichaelPiu`.
- Testo della licenza conservato in [`third_party/twitch-first-chat/LICENSE`](../third_party/twitch-first-chat/LICENSE). Va mantenuto finché nel repository resta codice derivato da quel progetto.

## Componenti esaminati nello Sprint 1

| Componente originale | Verifica eseguita | Esito | Uso in StreamForge |
|---|---|---|---|
| `src/hub.js`: hub WebSocket overlay/admin | Lettura completa del codice | Ping/pong con `terminate` dei socket morti: **corretto, riusato come schema**. Coda in memoria con TTL di 60 s: **non adatta**, perché si perde a ogni riavvio e non ha numerazione per il resume. | Riscritto in `apps/server/src/modules/overlays/gateway.ts`: stessa idea di heartbeat, più protocollo con `hello`/`seq`/`ack`, messaggi persistiti su SQLite, rate limit per IP, limite di client per overlay. Nessuna riga copiata alla lettera. |
| `src/adminAuth.js`: accesso alla dashboard | Lettura completa | Password unica confrontata con `sha256` + `timingSafeEqual`: corretto per quel progetto, ma **senza hash a riposo** e senza utenti. Blocco per IP dopo 5 tentativi: **idea mantenuta**. | Sostituito da `modules/auth/service.ts`: utenti, argon2id, sessioni su DB con scadenza per inattività e assoluta, CSRF, blocco per utente+IP, audit log. |
| `Dockerfile` | Lettura e confronto con le esigenze | Utente non root uid 1000, health check `wget`, `VOLUME /data`: **corretti, riusati come schema**. | `deploy/docker/Dockerfile`: aggiunti build multi-stage su `$BUILDPLATFORM`, controllo automatico di assenza di moduli nativi, Node 26. |
| Pacchetto Umbrel (`umbrel-store-michaelpiu/michaelpiu-twitch-first-chat`) | Lettura; il meccanismo `PROXY_AUTH_WHITELIST` è **in produzione** sul tuo store con questa app | Schema valido. | `deploy/umbrel/streamforge/`: stessa struttura, whitelist limitata a `/overlay/*`, `/overlay-assets/*`, `/ws/overlay`. |
| `src/db.js`: SQLite via `node:sqlite` | Lettura | Pragma WAL/synchronous/busy_timeout e permessi `0600`: **corretti**. | Stessi pragma in `core/db/database.ts`, più transazioni annidate, cache degli statement e backup a caldo. |
| `src/twitch/*` (Device Code Flow, EventSub) | **Non ancora verificati** | — | Sprint 2. Ogni file verrà riletto, testato contro il mock esistente (`test/mock-twitch.js`) e contro Twitch reale prima del porting in TypeScript. |

## Regola per gli sprint successivi

Ogni componente portato da `twitch-first-chat` deve avere in questa tabella: file d'origine, verifica eseguita (lettura e test), modifiche apportate e file di destinazione. Il codice derivato riporta in testa il commento `// Derivato da twitch-first-chat (MIT) — vedi docs/REUSE_LOG.md`.

Nello Sprint 1 nessun file è stato copiato: sono stati ripresi solo schemi e idee, quindi nessun file porta ancora quel commento.
