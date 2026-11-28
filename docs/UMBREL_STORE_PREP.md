# Preparazione per l'Umbrel Community App Store (NON pubblicato)

> **Stato: preparato, non pubblicato.**
> - Il pacchetto è in [deploy/umbrel/michaelpiu-streamforge/](../deploy/umbrel/michaelpiu-streamforge/).
> - Non è stato copiato in nessuno store, compreso `umbrel-store-michaelpiu`, che per istruzione non va usato.
> - La pubblicazione richiede un'autorizzazione separata del responsabile del progetto.

## Fonti dei requisiti

Linee guida attuali del repository ufficiale [getumbrel/umbrel-apps](https://github.com/getumbrel/umbrel-apps), lette il 2026-11-28:
- `README.md`;
- `.agents/skills/umbrel-package-app/SKILL.md`;
- `.agents/skills/umbrel-test-app/SKILL.md`.

Formato dei Community App Store: modello [getumbrel/umbrel-community-app-store](https://github.com/getumbrel/umbrel-community-app-store).

## Contenuto del pacchetto

| File | Contenuto |
|---|---|
| `umbrel-app.yml` | manifest |
| `docker-compose.yml` | servizi `app_proxy` (solo env) e `web` |
| `data/.gitkeep` | cartella dati vuota |

L'icona Scintilla è in [`assets/icon.svg`](../assets/icon.svg) del repository: il manifest la collega con un URL raw di GitHub.

## Controllo rispetto alle linee guida ufficiali

| Requisito ufficiale | Pacchetto StreamForge | Esito |
|---|---|---|
| La cartella ha lo stesso nome dell'`id` (kebab-case) | `michaelpiu-streamforge/` = `id: michaelpiu-streamforge` | ✅ |
| `manifestVersion: 1` salvo funzioni più recenti | `1` | ✅ |
| `storage: dataRoot: data` | presente | ✅ |
| `version` è la versione dell'app, non `latest` né un digest | `"0.1.0"` | ✅ |
| `port` univoco nello store: è la porta di app_proxy; `APP_PORT` è la porta interna | `port: 3990`, `APP_PORT: 3990` | ✅ da confermare con il linter ufficiale (controlla i conflitti) |
| `releaseNotes: ""` e `gallery: []` per un'app nuova | sì | ✅ |
| `icon` ammesso nei Community App Store (omesso solo nello store ufficiale) | URL di `assets/icon.svg` | ✅ |
| `deterministicPassword: true` solo se la password dell'app è davvero `${APP_PASSWORD}` | `ADMIN_PASSWORD: ${APP_PASSWORD}` crea l'account `admin` al primo avvio | ✅ |
| `developer`, `website`, `repo`, `support` corretti | repository pubblico | ✅ |
| app_proxy: `APP_HOST` = `<app-id>_<servizio>_1` | `michaelpiu-streamforge_web_1` | ✅ |
| Nessun `ports:` per la UI web quando basta app_proxy | nessun `ports:` | ✅ |
| Login di Umbrel attivo; whitelist solo per i percorsi necessari | whitelist `/overlay/*`, `/overlay-assets/*`, `/ws/overlay` (OBS non ha i cookie di Umbrel); i percorsi sono protetti da token a 256 bit revocabile | ✅ motivato |
| `restart: on-failure`, `init: true` dove serve | sì | ✅ |
| `user: "1000:1000"` se l'immagine lo supporta | l'immagine gira come 1000 | ✅ |
| Dati persistenti in bind mount `${APP_DATA_DIR}/data/...`, nessun volume con nome | `${APP_DATA_DIR}/data:/data` | ✅ |
| Immagine prebuilt amd64 + arm64, scaricabile **senza credenziali** | pubblica dal rilascio 0.1.0 | ✅ verificato dal workflow `verify-public.yml` |
| Immagine fissata come `tag@sha256:<digest dell'indice>`, non `latest` | `0.1.0@sha256:65ebdae9…6170` | ✅ |
| Niente socket Docker, `privileged`, rete host, mount ampi | nessuno | ✅ |
| Si apre su una pagina web utile senza SSH | dashboard con login | ✅ |
| Backup: nessun `backupIgnore` su database e chiavi | nessun `backupIgnore` | ✅: database e `keys/` devono stare nei backup di Umbrel |
| Linter ufficiale `npm run lint:apps -- <id> --check-images` | eseguito in CI dal workflow `verify-public.yml` (job "Linter ufficiale Umbrel") | vedi [RELEASE_PUBLIC_0.1.0_REPORT.md](RELEASE_PUBLIC_0.1.0_REPORT.md) |
| Prova tramite Umbrel: installazione, apertura dalla home, credenziali, funzione principale, riavvio, persistenza, log | **da fare sull'hardware** ([UMBREL_INSTALL.md](UMBREL_INSTALL.md) Metodo A + [UMBREL_TEST.md](UMBREL_TEST.md)) | ☐ NOT VERIFIED |

## Come diventerebbe uno store (quando sarà autorizzato)

Un Community App Store è un repository GitHub con:
- `umbrel-app-store.yml` (`id`, `name`), dove l'`id` dello store è il **prefisso** di ogni app;
- una cartella per ogni app.

L'id `michaelpiu-streamforge` presuppone uno store con id `michaelpiu`, quello dello store esistente. Le opzioni sono due, e la scelta spetta al responsabile:

| Opzione | Cosa fare | Nota |
|---|---|---|
| **1. Store esistente** `umbrel-store-michaelpiu` (id `michaelpiu`) | copiare `deploy/umbrel/michaelpiu-streamforge/` nella radice dello store, commit, push | nessun cambio di id; lo store è già pubblico |
| **2. Store nuovo** (es. id `streamforge`) | nuovo repository dal modello ufficiale, con `umbrel-app-store.yml` e l'app rinominata `streamforge-…` | l'id dell'app cambierebbe, e va deciso **prima** del primo rilascio perché poi non si cambia più |

Dopo la pubblicazione: Umbrel → App Store → **⋯** → **Community App Stores** → incolla l'URL del repository dello store → installa StreamForge.

## Aggiornamenti e disinstallazione (dallo store)

- **Aggiornare:** nuova immagine con il workflow `release-image.yml`, poi nello store cambiare `version` in `umbrel-app.yml` e `image:` (tag@digest) nel compose. Umbrel propone l'aggiornamento; prima conviene scaricare un backup.
- **Rollback e disinstallazione:** [ROLLBACK.md](ROLLBACK.md). La disinstallazione da Umbrel cancella i dati dell'app.

## Controlli prima di pubblicare

1. `verify-public.yml` verde: immagine anonima e linter ufficiale.
2. Installazione con il Metodo A su almeno un Umbrel reale, amd64 (Mac Pro 6,1); arm64 se disponibile.
3. Checklist [UMBREL_TEST.md](UMBREL_TEST.md) e [OBS_TEST.md](OBS_TEST.md) completate.
4. `git grep -n ghp_` e `node scripts/check-secrets.mjs --history` puliti.
5. Autorizzazione esplicita del responsabile.
