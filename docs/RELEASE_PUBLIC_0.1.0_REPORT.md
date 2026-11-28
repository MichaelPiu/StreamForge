# Report: rilascio pubblico StreamForge 0.1.0

- **Data:** 2026-11-28
- **Ruolo:** release engineer
- **Stato:** **distribuzione pubblica COMPLETATA e verificata senza credenziali.** Fermo in attesa di approvazione: nessuna pubblicazione su store Umbrel, Sprint 2 non iniziato.

## Riepilogo

| Fase | Stato |
|---|---|
| 1. Audit prima della pubblicazione | **VERIFIED**, nessun problema critico |
| 2. Repository pubblico | **VERIFIED** con accesso anonimo |
| 3. Pacchetto GHCR pubblico, tag `latest` | **VERIFIED**: pacchetto pubblico, `latest` = stesso digest di `0.1.0`, nessuna ricompilazione |
| 4. Installazione manuale su Umbrel | procedura pronta ([UMBREL_INSTALL.md](UMBREL_INSTALL.md)), **NOT VERIFIED** sull'hardware |
| 5. Preparazione Community App Store | pacchetto pronto, linter ufficiale Umbrel senza errori ([UMBREL_STORE_PREP.md](UMBREL_STORE_PREP.md)), **non pubblicato** |
| 6. Verifica finale anonima | **VERIFIED** su runner nativi amd64 e arm64 ([46191175375](https://github.com/MichaelPiu/StreamForge/actions/runs/46191175375)) |

## Stato finale

| | Valore |
|---|---|
| Repository | https://github.com/MichaelPiu/StreamForge: pubblico, MIT, `main` |
| Pacchetto | https://github.com/users/MichaelPiu/packages/container/package/streamforge: **pubblico**, reso pubblico dal responsabile dall'interfaccia web |
| Immagine da usare | `ghcr.io/michaelpiu/streamforge:0.1.0@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` |
| Tag `0.1.0` | indice `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` (commit `f5aaf4b`, run [46185621844](https://github.com/MichaelPiu/StreamForge/actions/runs/46185621844)), invariato |
| Tag `latest` | **stesso** indice `sha256:65ebdae9…6170`, creato dal run [46191034060](https://github.com/MichaelPiu/StreamForge/actions/runs/46191034060) copiando byte per byte il manifest di `0.1.0` |
| linux/amd64 | `sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939` (193 MiB) |
| linux/arm64 | `sha256:e4ca6d1c905e528dc8f7c9aa4f1a0e819d015cd7e4360fdb84779370cf0778f8` (194 MiB) |

Nessun tag o digest è stato sovrascritto; nessuna nuova immagine e nessuna release aggiuntiva sono state create.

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


## Fase 3: pacchetto GHCR pubblico e `latest`

1. **Visibilità:** dopo la pubblicazione del repository il pacchetto era ancora privato (token anonimo → 401). Il cambio di visibilità dei pacchetti non esiste nell'API REST, quindi l'ha fatto il responsabile dall'interfaccia web (Package settings → Danger Zone → Public). Un primo tentativo aveva cambiato la pagina del repository invece di quella del pacchetto: la verifica anonima lo ha rilevato (403 su tutti i riferimenti).
2. **Verifica anonima dal Mac dopo il cambio**, senza nessuna credenziale:

| Richiesta | Esito |
|---|---|
| Token anonimo `ghcr.io/token?scope=…:pull` | HTTP 200 |
| Manifest `0.1.0` | HTTP 200, `docker-content-digest: sha256:65ebdae9…6170` |
| Indice per digest, immagine amd64, immagine arm64 | HTTP 200 ciascuno |
| Piattaforme nell'indice | `linux/amd64` → `2f205957…7939`, `linux/arm64` → `e4ca6d1c…78f8` |

3. **`latest`** con il workflow `promote-latest.yml` (run [46191034060](https://github.com/MichaelPiu/StreamForge/actions/runs/46191034060), confermato con `LATEST 0.1.0`): `latest` non esisteva; il manifest di `0.1.0` è stato verificato (sha256 e piattaforme), copiato e riletto. Controllo indipendente dal Mac, senza credenziali: `latest` → HTTP 200, `docker-content-digest: sha256:65ebdae9…6170`.

La conferma visiva dell'impostazione "Public" nella pagina del pacchetto spetta al responsabile: il token `gh` di questo Mac non ha lo scope `read:packages`. Le prove anonime sopra dimostrano comunque che il pacchetto è leggibile da chiunque.

## Fase 6: verifica finale anonima

Workflow `verify-public.yml`, run [46191175375](https://github.com/MichaelPiu/StreamForge/actions/runs/46191175375), con `GITHUB_TOKEN` senza permessi (`permissions: {}`) e Docker con una configurazione vuota:

| Job | Verifiche | Esito |
|---|---|---|
| Codice sorgente senza login | clone con helper delle credenziali disattivato; `LICENSE` MIT; API anonima `visibility: public`; icona raw HTTP 200 | ✅ |
| Pull anonimo amd64 (runner nativo) | pull per tag `0.1.0`, per digest e per `latest`; RepoDigests = `sha256:65ebdae9…6170`; architettura scaricata `linux/amd64`; `imagetools inspect` mostra amd64 + arm64 | ✅ |
| Pull anonimo arm64 (runner nativo) | come sopra, architettura scaricata `linux/arm64` | ✅ |
| `container-test.sh` (in entrambi i job) | nessun file di chiavi/db/backup/env/pem e nessuna variabile sensibile nell'immagine; utente `uid=1000`; Node v26.13.1; health check; login; overlay servito senza login; **WebSocket** collegato ed evento consegnato (8 ms amd64, 6 ms arm64); deduplicazione; **persistenza** e recupero dell'evento perso dopo `docker restart` e dopo **SIGKILL**, senza duplicati | ✅ |
| Linter ufficiale Umbrel | `npm run lint:apps -- michaelpiu-streamforge --check-images` nel repository `getumbrel/umbrel-apps`: **"No issues found."** (controlla anche che l'immagine sia scaricabile e multi-arch) | ✅ |

**Primo tentativo fallito, corretto senza indebolire il controllo.** Il run [46191071643](https://github.com/MichaelPiu/StreamForge/actions/runs/46191071643) si è fermato prima del pull, al controllo "Nessuna credenziale Docker presente": i runner GitHub hanno già voci `auths` in `~/.docker/config.json`. Correzione (commit `627def4`, solo nel workflow): il job usa un `DOCKER_CONFIG` nuovo e vuoto, così il pull è davvero anonimo. Il controllo resta e ora verifica anche `credsStore` e `credHelpers`.

## Fasi 4–5 (preparate)

- **Installazione su Umbrel (Mac Pro 6,1, amd64):** [UMBREL_INSTALL.md](UMBREL_INSTALL.md).
  - **Metodo A (consigliato):** app caricata a mano nella cartella dello store ufficiale sul server e installata con `umbreld client`, secondo la procedura di prova documentata da Umbrel. Ha l'icona nella home, il login di Umbrel davanti e i dati in app-data.
  - **Metodo B:** `docker run` con `SETUP_TOKEN`.
  - In entrambi i casi: una sola porta (3990) in LAN, nessun token, nessuna compilazione. Backup, ripristino, aggiornamento, rollback ([ROLLBACK.md](ROLLBACK.md)) e disinstallazione sono documentati.
- **Community App Store:** [UMBREL_STORE_PREP.md](UMBREL_STORE_PREP.md). Contiene:
  - pacchetto conforme alle linee guida attuali di `getumbrel/umbrel-apps`, verificato dal linter ufficiale;
  - icona Scintilla;
  - le due opzioni di store, fra cui scegliere;
  - i controlli prima di pubblicare.

  **Non pubblicato.** Il repository `umbrel-store-michaelpiu` non è stato toccato.

## CI

| Commit | Workflow | Esito |
|---|---|---|
| `45d4a06` | CI [46188553702](https://github.com/MichaelPiu/StreamForge/actions/runs/46188553702) | ✅ 6/6 job |
| `627def4` | CI e verifica pubblica [46191175375](https://github.com/MichaelPiu/StreamForge/actions/runs/46191175375) | ✅ |
| questo commit | CI | vedi la pagina Actions del repository |

## Modifiche e commit

| Commit | Contenuto |
|---|---|
| `45d4a06` | Preparazione della distribuzione pubblica (documentazione, pacchetto Umbrel, icona, workflow `promote-latest`/`verify-public`, visibilità in `release-image`, compose standalone). Nessuna modifica al codice dell'applicazione |
| `4a07ce2` | Report intermedio (pacchetto ancora privato) |
| `627def4` | `verify-public.yml`: Docker con configurazione vuota sui runner |
| questo commit | Report finale; `GHCR.md` e `UMBREL_STORE_PREP.md` con lo stato reale |

Nessuna modifica al codice dell'applicazione, all'Event Bus, alla cifratura o alla versione di Node. Nessun test eliminato.

## Problemi residui

- **Metodo A su Umbrel non verificato:** i comandi `umbreld client` vengono dalle linee guida ufficiali di Umbrel ma non sono stati provati sulla tua versione di umbrelOS. Non è verificato nemmeno se un aggiornamento dello store ufficiale rimuove il pacchetto copiato a mano.
- **Nessuna prova su umbrelOS né con OBS:** le verifiche sopra sono su runner Linux, non su Umbrel. I picchi di latenza misurati sui runner (analisi Sprint 1B) vanno rimisurati sul Mac Pro prima di qualsiasi modifica all'Event Bus (D-09).

## Verifiche che restano a carico del responsabile

1. Facoltativo: confermare a vista che la pagina del pacchetto mostri "Public".
2. Installazione sul Mac Pro 6,1: [UMBREL_INSTALL.md](UMBREL_INSTALL.md), Metodo A (o B se `umbreld client` non è disponibile).
3. [UMBREL_TEST.md](UMBREL_TEST.md) e [OBS_TEST.md](OBS_TEST.md).
4. Autorizzazione separata per qualsiasi store Umbrel e per lo Sprint 2.
