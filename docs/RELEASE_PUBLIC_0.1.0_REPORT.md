# Report: rilascio pubblico StreamForge 0.1.0

- **Data:** 2026-11-28
- **Ruolo:** release engineer
- **Stato:** **IN CORSO, fermo in attesa di un'azione del responsabile** (fase 3: visibilità del pacchetto GHCR)

## Riepilogo

| Fase | Stato |
|---|---|
| 1. Audit prima della pubblicazione | **VERIFIED**, nessun problema critico |
| 2. Repository pubblico | **VERIFIED** con accesso anonimo |
| 3. Pacchetto GHCR pubblico, tag `latest` | **IN ATTESA**: la visibilità del pacchetto si cambia solo dall'interfaccia web di GitHub (azione del responsabile) |
| 4. Installazione manuale su Umbrel | procedura pronta ([UMBREL_INSTALL.md](UMBREL_INSTALL.md)), **NOT VERIFIED** sull'hardware |
| 5. Preparazione Community App Store | pacchetto pronto ([UMBREL_STORE_PREP.md](UMBREL_STORE_PREP.md)), **non pubblicato** |
| 6. Verifica finale anonima | **in attesa della fase 3** (workflow `verify-public.yml` pronto) |

## Stato iniziale (verificato, non assunto)

- **Repository:** `MichaelPiu/StreamForge` **privato**, solo il branch `main`, pulito, HEAD `db9eea1`, allineato con `origin/main`. CI verde su `db9eea1` ([46186207488](https://github.com/MichaelPiu/StreamForge/actions/runs/46186207488)).
- **Pacchetto:** `ghcr.io/michaelpiu/streamforge` privato:
  - token anonimo → 401, pagina → 404;
  - tag `0.1.0` dal commit `f5aaf4b`, indice `sha256:65ebdae9…6170`;
  - amd64 `sha256:2f205957…7939`, arm64 `sha256:e4ca6d1c…78f8`, come riportato nella richiesta.
- **Segreti del repository:** nessuno (`gh secret list` vuoto); nessun environment; nessun tag git.

## Fase 1: audit

| Controllo | Esito |
|---|---|
| Branch pulito e aggiornato | ✅ `main` allineato, nessuna modifica locale |
| Test, lint, typecheck | ✅ `npm run check`: 91/91 test, typecheck, lint, licenze, segreti |
| CI verde sull'ultimo commit | ✅ `db9eea1`, poi `45d4a06` ([46188553702](https://github.com/MichaelPiu/StreamForge/actions/runs/46188553702)): 6/6 job, compreso Docker amd64 e arm64 con `container-test.sh` |
| Immagini amd64 e arm64 avviabili | ✅ la CI costruisce e avvia l'immagine su runner nativi a ogni commit. L'immagine **pubblicata** era già stata provata dopo il push (run [46185621844](https://github.com/MichaelPiu/StreamForge/actions/runs/46185621844), job "verify"): avvio healthy, smoke test con WebSocket, persistenza dopo restart e SIGKILL |
| Credenziali, token, chiavi, database, backup, `.env`, recovery key nel repository e nella **cronologia** | ✅ `check-secrets.mjs --history`: nessuno. Nessun file sensibile è mai stato tracciato |
| Credenziali nelle immagini | ✅ `container-test.sh` sull'immagine pubblicata: nessun file di chiavi, env, db, backup o pem; nessuna variabile sensibile; utente 1000 |
| Dati personali | ✅ autore e committer di tutti i commit: `MichaelPiu <…@users.noreply.github.com>`. Nessuna email personale. Le uniche email nel repository sono quelle degli autori delle dipendenze dentro `THIRD_PARTY_NOTICES.md`, che vanno riportate per licenza |
| Percorsi locali e configurazioni private | ✅ nessun percorso `/Users/…` nei file tracciati. Restano solo menzioni descrittive nei report degli sprint (iCloud, `launch.json` fuori dal repository), senza dati. Le password nei test e negli script di misura sono valori usa e getta per istanze temporanee |
| `.gitignore`, Dockerfile, compose, workflow | ✅ `.gitignore` esclude database, chiavi, backup, `.env`, `keys/`. Dockerfile con immagine base fissata per digest e utente non root. I workflow non contengono segreti, hanno permessi minimi e i workflow di pubblicazione partono solo a mano. Con il repository pubblico, la CI sulle pull request dei fork riceve un token in sola lettura |
| Dipendenze, licenze, THIRD_PARTY_NOTICES | ✅ `licenses.mjs --check`: 97 dipendenze distribuite e 209 di sviluppo, tutte con licenza ammessa; avvisi aggiornati |
| Licenza MIT | ✅ `LICENSE` MIT, "Copyright (c) 2026 MichaelPiu and the StreamForge contributors"; GitHub la riconosce (`spdx_id: MIT`) |
| Istruzioni comprensibili | ✅ riscritte per chi non conosce il progetto: README (Docker), [UMBREL_INSTALL.md](UMBREL_INSTALL.md), [ROLLBACK.md](ROLLBACK.md) |

**Problemi critici: nessuno.** Correzioni fatte prima della pubblicazione (solo documentazione, pacchetto e workflow; **nessuna modifica al codice dell'applicazione**):
- Il pacchetto Umbrel era nella cartella `streamforge/`, ma le linee guida ufficiali chiedono che la cartella abbia lo stesso nome dell'id. Ora è in `deploy/umbrel/michaelpiu-streamforge/`.
- `release-image.yml` falliva per costruzione su un pacchetto pubblico, perché verificava solo la riservatezza. Ora verifica la visibilità **dichiarata**.
- `deploy/docker-compose.yml` compilava dai sorgenti. Ora usa l'immagine pubblicata, fissata per digest.

## Fase 2: repository pubblico

Commit pubblicato: `45d4a06` (cronologia intatta, 14 commit).

| Verifica anonima (senza credenziali) | Esito |
|---|---|
| Comando | `gh repo edit --visibility public` |
| `https://github.com/MichaelPiu/StreamForge` | **HTTP 200** |
| API `GET /repos/MichaelPiu/StreamForge` senza token | `visibility: public`, `license: MIT`, `default_branch: main` |
| `git clone` con helper delle credenziali disattivato | riuscito, HEAD `45d4a06` |
| Icona `raw.githubusercontent.com/…/assets/icon.svg` | **HTTP 200** |
| GitHub Actions | attive (nessuna modifica) |

## Fase 3: pacchetto GHCR, IN ATTESA

**Verificato dopo la pubblicazione del repository:** il pacchetto è **ancora privato** (token anonimo → 401, pagina → 404). Rendere pubblico il repository non cambia la visibilità del pacchetto. L'API REST di GitHub non offre il cambio di visibilità dei pacchetti, quindi serve l'interfaccia web, con l'account proprietario.

**Cosa deve fare il responsabile (2 minuti):**
1. Apri https://github.com/users/MichaelPiu/packages/container/package/streamforge, con l'accesso a GitHub fatto.
2. A destra: **Package settings**.
3. In fondo, **Danger Zone** → **Change visibility** → seleziona **Public** → digita `streamforge` → **I understand the consequences, change package visibility**.
4. ⚠️ Secondo la documentazione GitHub, un pacchetto reso pubblico **non può tornare privato**.
5. Avvisami. Dopo l'avviso eseguirò senza ricompilare nulla:
   - il workflow `promote-latest.yml` (`latest` = copia esatta del manifest `0.1.0`);
   - `verify-public.yml` (clone anonimo, pull anonimo amd64/arm64 per tag, digest e `latest`, `container-test.sh` con WebSocket, persistenza e riavvio, linter ufficiale Umbrel);
   - le verifiche anonime dal Mac;
   - poi completerò questo report.

## Fasi 4–5 (preparate)

- **Installazione su Umbrel (Mac Pro 6,1, amd64):** [UMBREL_INSTALL.md](UMBREL_INSTALL.md).
  - **Metodo A (consigliato):** app caricata a mano nella cartella dello store ufficiale sul server e installata con `umbreld client`, secondo la procedura di prova documentata da Umbrel. Ha l'icona nella home, il login di Umbrel davanti e i dati in app-data.
  - **Metodo B:** `docker run` con `SETUP_TOKEN`.
  - In entrambi i casi: una sola porta (3990) in LAN, nessun token, nessuna compilazione.
- **Community App Store:** [UMBREL_STORE_PREP.md](UMBREL_STORE_PREP.md). Contiene:
  - pacchetto conforme alle linee guida attuali di `getumbrel/umbrel-apps`;
  - icona Scintilla;
  - le due opzioni di store, fra cui scegliere;
  - i controlli prima di pubblicare.

  **Non pubblicato.**

## Modifiche e commit

| Commit | Contenuto |
|---|---|
| `45d4a06` | Preparazione della distribuzione pubblica (documentazione, pacchetto Umbrel, icona, workflow `promote-latest`/`verify-public`, visibilità in `release-image`, compose standalone). Nessuna modifica al codice dell'applicazione |
| questo commit | report e stato reale del pacchetto (privato, in attesa) |

## Problemi residui

- **Pacchetto GHCR privato** finché non viene cambiata la visibilità: in attesa del responsabile.
- **Metodo A su Umbrel non verificato:** i comandi `umbreld client` vengono dalle linee guida ufficiali di Umbrel ma non sono stati provati sulla tua versione di umbrelOS. Non è verificato nemmeno se un aggiornamento dello store ufficiale rimuove il pacchetto copiato a mano.

## Verifiche che restano a carico del responsabile

1. Cambiare la visibilità del pacchetto (fase 3).
2. Installazione sul Mac Pro 6,1: [UMBREL_INSTALL.md](UMBREL_INSTALL.md).
3. [UMBREL_TEST.md](UMBREL_TEST.md) e [OBS_TEST.md](OBS_TEST.md).
4. Autorizzazione separata per qualsiasi store Umbrel e per lo Sprint 2.
