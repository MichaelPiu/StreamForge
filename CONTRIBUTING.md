# Contribuire a StreamForge

Il repository è privato durante lo sviluppo iniziale. Queste regole valgono per chiunque vi lavori, persone o agenti.

## Prima di iniziare

- Node.js **26** (versione esatta in `.node-version`). `npm install` rifiuta versioni diverse (`engine-strict`).
- `npm install`, poi `npm run check`: typecheck, lint, test, licenze, segreti. Deve passare prima di ogni commit.
- Guida tecnica: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Decisioni vincolanti: [docs/DECISIONS.md](docs/DECISIONS.md).

## Regole

1. **Niente simulazioni presentate come funzionalità reali.** Un'integrazione è "funzionante" solo dopo un test contro il servizio reale. Gli eventi di prova sono sempre `platform: "system"` e marcati TEST.
2. **Niente codice o asset proprietari** (Streamer.bot, StreamElements, …). Solo documentazione pubblica e idee; nessuna protezione aggirata; nessuna API o endpoint inventati.
3. **Il Core non importa moduli né integrazioni** (regola ESLint). Una nuova piattaforma si aggiunge in `apps/server/src/integrations/<id>/`.
4. **Migrazioni**: mai modificare una migrazione già applicata; crearne una nuova con id `<modulo>/NNNN_nome`.
5. **Segreti**: mai in chiaro nel database, nei log, nel repository, nelle risposte API. Solo tramite `KeyManager` (`core/security/keys.ts`). `scripts/check-secrets.mjs` blocca i file e i pattern più comuni, ma non sostituisce l'attenzione.
6. **Dipendenze**: versioni esatte (`save-exact`), solo licenze permissive per ciò che viene distribuito. Dopo ogni modifica: `node scripts/licenses.mjs` e commit di `docs/DEPENDENCIES.md` e `THIRD_PARTY_NOTICES.md`.
7. **Codice derivato da `twitch-first-chat`**: registrarlo in [docs/REUSE_LOG.md](docs/REUSE_LOG.md) con il commento d'intestazione indicato lì.
8. **Test**: ogni correzione di un bug ha un test che fallisce senza la correzione.

## Commit e pull request

- Un argomento per commit, messaggio che spiega il perché.
- La CI (`.github/workflows/ci.yml`) deve essere verde: controlli, test su Node 26.0.0, immagine Docker amd64 e arm64 su runner nativi, prova del container.
- Ogni sprint si chiude con un report in `docs/sprints/` che distingue ciò che è **verificato** da ciò che non lo è.

## Licenza dei contributi

Contribuendo accetti che il tuo codice sia distribuito con la licenza MIT del progetto ([LICENSE](LICENSE)).
