# Piano operativo della 0.4.0: CI, installazione di prova, pubblicazione

Ogni passo segnato **[autorizzazione]** richiede un sì esplicito del proprietario; un sì vale solo per quel passo. Se un passo fallisce ci si ferma: si corregge solo ciò che blocca il rilascio (D-95) e si riparte dal passo A.

| Passo | Contenuto | Pubblica qualcosa? |
|---|---|---|
| A | Commit della candidata | no |
| B | CI nel repository privato | no |
| C | Installazione della candidata sul Mac Pro e collaudo | no |
| D | Pubblicazione | **sì** |

## A. Commit della candidata [autorizzazione]

Contiene versioni 0.4.0, pacchetto Umbrel, script di aggiornamento e documenti. Il compose conserva l'immagine 0.3.0, perché il digest della 0.4.0 non esiste ancora. `package-lock.json` non cambia: `npm ci` lo accetta anche se riporta 0.3.0 per i pacchetti interni.

## B. CI [autorizzazione al push nel repository privato]

Il codice non pubblicato va solo in `MichaelPiu/sf-private-ci`, con l'URL esplicito nel comando di push: `origin` è il repository pubblico.

| # | Workflow | Input | Superato quando |
|---|---|---|---|
| B1 | `ci.yml` | `update_snapshots=true` | tutto verde su amd64 e arm64; si scaricano le immagini di riferimento |
| B2 | — | — | si guardano **una per una** le immagini nuove (`redemptions`, `points-balance`, `inventory-drops`). Un'immagine già esistente che risulta cambiata è una regressione da spiegare, non da accettare |
| B3 | commit delle immagini **[autorizzazione]** | `tests/browser/__screenshots__/linux-x64` e `linux-arm64` | — |
| B4 | `ci.yml` | `update_snapshots=false` | verde in modalità confronto |
| B5 | `umbrel-update.yml` | `from_version=0.3.0`, `candidate_image` vuoto | aggiornamento, riavvio, rollback e `.sfbak` verdi in umbrelOS 2.0.2 su amd64 e arm64 |
| B6 | `release-image.yml` | `version=0.4.0`, `publish=false` | immagini costruite e provate su amd64 e arm64, nessun push |

B5 costruisce la candidata e la serve da un registry interno al runner. È anche la prima prova della sandbox degli script dentro il container vero.

## C. Candidata sul Mac Pro

Conviene farlo dopo B5 verde: è lo stesso percorso, su dati sintetici. Non serve pubblicare nulla.

**Le istruzioni valgono se StreamForge è già installato da Umbrel.** I comandi con `sudo` chiedono la password di Umbrel. Nessun comando tocca altri container.

### C1. Mettere al sicuro i dati

1. Dashboard → **Sicurezza dati** → **Scarica backup**, poi controlla che la recovery key sia «confermata».
2. Annota la versione installata: se è la 0.2.x il ritorno segue ROLLBACK.md, sezione E; se è la 0.3.0, la sezione F.
3. Nessuna diretta in corso.

### C2. Copiare il sorgente (dal Mac)

L'archivio contiene solo i file del commit, quindi niente dati locali. Si esegue dalla cartella del repository; `HEAD` deve essere il commit della candidata.

```bash
git archive --format=tar.gz -o /tmp/streamforge-0.4.0.tar.gz HEAD && scp /tmp/streamforge-0.4.0.tar.gz umbrel@umbrel.local:
```

### C3. Costruire l'immagine (sul Mac Pro)

```bash
ssh umbrel@umbrel.local
```

Architettura attesa `x86_64`; il secondo comando non deve stampare nulla (porta 5555 libera):

```bash
uname -m; sudo ss -ltnp | grep ':5555 '
```

```bash
mkdir ~/sf-040 && tar -xzf ~/streamforge-0.4.0.tar.gz -C ~/sf-040 && cd ~/sf-040 && sudo docker build -f deploy/docker/Dockerfile --build-arg VERSION=0.4.0 -t 127.0.0.1:5555/streamforge:0.4.0 .
```

umbreld scarica sempre l'immagine da un registry. Se ne avvia uno raggiungibile solo dal server stesso:

```bash
sudo docker run -d --name sf-candidate-registry --restart unless-stopped -p 127.0.0.1:5555:5000 registry:2
```

```bash
sudo docker push 127.0.0.1:5555/streamforge:0.4.0
```

### C4. Copiare `keys/` e aggiornare

```bash
cd ~/umbrel/app-data/michaelpiu-streamforge/data && sudo cp -a keys backups/keys-prima-di-0.4.0 && sudo ls backups
```

Individua il pacchetto dello store da cui proviene l'app. Deve stampare **un solo** percorso; con più percorsi fermati, perché umbreld potrebbe usarne un altro:

```bash
ls -d ~/umbrel/app-stores/*/michaelpiu-streamforge
```

Copia di sicurezza del pacchetto attuale, che serve per il ritorno:

```bash
cp -a ~/umbrel/app-stores/*/michaelpiu-streamforge ~/sf-pkg-precedente && grep image: ~/sf-pkg-precedente/docker-compose.yml
```

Umbrel aggiorna da solo la copia locale degli store e può sovrascrivere il pacchetto: sostituzione e aggiornamento stanno quindi in un unico comando.

```bash
PKG=$(ls -d ~/umbrel/app-stores/*/michaelpiu-streamforge) && IMG=$(sudo docker inspect --format '{{index .RepoDigests 0}}' 127.0.0.1:5555/streamforge:0.4.0) && IMG="127.0.0.1:5555/streamforge:0.4.0@${IMG#*@}" && cp ~/sf-040/deploy/umbrel/michaelpiu-streamforge/umbrel-app.yml "$PKG/" && sed -E "s#^( *image: ).*streamforge.*#\1$IMG#" ~/sf-040/deploy/umbrel/michaelpiu-streamforge/docker-compose.yml > "$PKG/docker-compose.yml" && grep image: "$PKG/docker-compose.yml" && sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge
```

### C5. Controllare

```bash
sudo umbreld client apps.state.query --appId michaelpiu-streamforge; sudo docker ps --filter name=michaelpiu-streamforge_web --format '{{.Image}} {{.Status}}'; sudo ls ~/umbrel/app-data/michaelpiu-streamforge/data/backups
```

Attesi: stato `ready`, immagine `127.0.0.1:5555/streamforge:0.4.0@…` `healthy`, un file `pre-migration-*.db`, versione 0.4.0 nella dashboard. Poi il collaudo: [REAL_TESTS_PLAN_0.4.0.md](REAL_TESTS_PLAN_0.4.0.md).

Finché gira la candidata non rimuovere il registry. Se Umbrel propone un «aggiornamento» alla 0.3.0, non accettarlo: riporterebbe la versione vecchia sul database nuovo, e l'app non partirebbe.

### C6. Tornare indietro

1. Rimetti il pacchetto precedente e aggiorna:
   ```bash
   PKG=$(ls -d ~/umbrel/app-stores/*/michaelpiu-streamforge) && cp ~/sf-pkg-precedente/umbrel-app.yml ~/sf-pkg-precedente/docker-compose.yml "$PKG/" && sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge
   ```
2. L'app non parte sul database migrato: è previsto. Rimetti i dati di prima con [ROLLBACK.md](ROLLBACK.md), sezione B, e controlla con la sezione F (o E per la 0.2.x).

### C7. Dalla candidata alla versione pubblicata

Quando la 0.4.0 sarà nello store, la versione installata avrà già lo stesso numero e Umbrel potrebbe non proporre nulla. In quel caso `sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge` rilegge il pacchetto dello store e passa all'immagine GHCR **(da verificare)**. Database e versione sono gli stessi se il codice non è cambiato. Poi si possono rimuovere registry e sorgente, creati in C3:

```bash
sudo docker rm -f sf-candidate-registry
```

## D. Pubblicazione

Solo con B verde, il collaudo minimo di C superato ([REAL_TESTS_PLAN_0.4.0.md](REAL_TESTS_PLAN_0.4.0.md)) e `node scripts/check-secrets.mjs --history` pulito.

| # | Passo | Note |
|---|---|---|
| D1 | Push su `main` del repository pubblico **[autorizzazione]** | `release-image.yml` pubblica solo da `main`; attendere `ci.yml` verde |
| D2 | `release-image.yml`: `version=0.4.0`, `publish=true`, `visibility=public`, `confirm=PUBBLICA PUBBLICA` **[autorizzazione]** | annotare il digest dell'indice. Il tag 0.4.0 non si può sovrascrivere |
| D3 | `verify-public.yml`: `version=0.4.0`, `digest=<indice>`, `check_latest=false` | `latest` resta alla 0.1.0; i valori predefiniti sono vecchi, vanno indicati tutti |
| D4 | Commit di rilascio con il digest **[autorizzazione]** | compose Umbrel, `deploy/docker-compose.yml`, README, GHCR.md, UMBREL_INSTALL.md, INSTALL_MACPRO.md, ROLLBACK.md, note di rilascio, data nel CHANGELOG |
| D5 | Tag `v0.4.0` e GitHub Release **[autorizzazione]** | il tag va sul commit da cui D2 ha costruito l'immagine, come per la 0.3.0 |
| D6 | `umbrel-update.yml`: `from_version=0.3.0`, `candidate_image=ghcr.io/michaelpiu/streamforge:0.4.0@<indice>` | prima dello store: prova l'immagine pubblicata |
| D7 | Copia del pacchetto in `umbrel-store-michaelpiu` **[autorizzazione]** | da un clone nuovo; `diff -r` con `deploy/umbrel/michaelpiu-streamforge/` senza differenze; Twitch First Chat non si tocca |
| D8 | `umbrel-e2e.yml`: `version=0.4.0`, `index_digest=<indice>` | installazione pulita dallo store |

**Se qualcosa va storto dopo D7:** `git revert` del commit nello store, che torna a proporre la 0.3.0. Chi ha già aggiornato segue ROLLBACK.md, sezione F. L'immagine su GHCR non si elimina.
