# Piano operativo della 0.4.0: CI, pubblicazione, installazione dallo store

Ogni passo segnato **[autorizzazione]** richiede un sì esplicito del proprietario; un sì vale solo per quel passo. Se un passo fallisce ci si ferma: si corregge solo ciò che blocca il rilascio (D-95) e si riparte dal passo A.

| Passo | Contenuto | Pubblica qualcosa? |
|---|---|---|
| A | Commit della candidata | no |
| B | CI nel repository privato | no |
| C | Installazione manuale della candidata sul Mac Pro: **facoltativa** | no |
| D | Pubblicazione | **sì** |
| E | Installazione dal Community App Store e collaudo reale | no |

Percorso scelto dal proprietario il 2026-12-30: **A → B → D → E**. Il passo C resta come riserva: serve solo se occorre provare sul Mac Pro qualcosa che non si può pubblicare prima.

## A. Commit della candidata [autorizzazione]

Contiene versioni 0.4.0, pacchetto Umbrel, script di aggiornamento e documenti. Il compose conserva l'immagine 0.3.0, perché il digest della 0.4.0 non esiste ancora. `package-lock.json` non cambia: `npm ci` lo accetta anche se riporta 0.3.0 per i pacchetti interni.

## B. CI [autorizzazione al push nel repository privato]

Il codice non pubblicato va solo in `MichaelPiu/sf-private-ci`, con l'URL esplicito nel comando di push: `origin` è il repository pubblico.

| # | Workflow | Input | Superato quando |
|---|---|---|---|
| B1 | `ci.yml` | `update_snapshots=true` | tutto verde su amd64 e arm64; si scaricano le immagini di riferimento |
| B2 | — | — | si guardano **una per una** le immagini nuove (`widget-redemptions`, `widget-points-balance`, `widget-inventory-drops`): devono essere tre per architettura. Un'immagine già esistente che risulta cambiata è una regressione da spiegare, non da accettare |
| B3 | commit delle immagini **[autorizzazione]** | `tests/browser/__screenshots__/linux-x64` e `linux-arm64` | — |
| B4 | `ci.yml` | `update_snapshots=false` | verde in modalità confronto |
| B5 | `umbrel-update.yml` | `from_version=0.3.0`, `candidate_image` vuoto | aggiornamento, riavvio, rollback e `.sfbak` verdi in umbrelOS 2.0.2 su amd64 e arm64 |
| B6 | `release-image.yml` | `version=0.4.0`, `publish=false` | immagini costruite e provate su amd64 e arm64, nessun push |

B5 costruisce la candidata e la serve da un registry interno al runner. È anche la prima prova della sandbox degli script dentro il container vero.

### Esiti sul commit 90 (`63043c4`, 2026-12-31)

| # | Esito |
|---|---|
| B1 | **non superato**: due difetti dei test, nessuno del prodotto. Playwright, job Docker e soak di `ci.yml` non sono partiti, perché dipendono dal job principale |
| B2–B4 | da fare |
| B5 | superato su amd64 e arm64 |
| B6 | superato su amd64 e arm64, nessun push |

I due difetti, corretti dopo il commit 90:

- `core-db-transaction.test.ts` terminava il processo su Node 26.0.0: la pulizia chiamava `setAuthorizer()` su un database già chiuso, un crash di Node corretto dalla 26.7.0 (nodejs/node#64811). Il prodotto non usa `setAuthorizer()`.
- `restore-safety.test.ts`, «percorso completo»: oltre i 20 secondi sui runner x64 perché partiva insieme ad altri server. La prima correzione non bastava (vedi sotto).

### Esiti sul commit 91 (`d6b47e5`, 2026-12-31)

B1 **non superato**: 3045 test su 3046, sia su Node 26.13.1 sia su 26.0.0. Il crash su Node 26.0.0 è risolto. Resta il limite di 20 secondi del «percorso completo»: `concurrent: false` lo separava dai test dello stesso gruppo, ma i gruppi concorrenti vicini partivano comunque insieme. Ora tutto il gruppo è non concorrente e quel test gira davvero da solo; limite e controlli non cambiano.

Il commit 91 cambia solo documenti e due file di test, che non entrano nell'immagine né nel server compilato: gli esiti di B5, B6 e del confronto delle prestazioni sul commit 90 restano validi.

Le immagini dei tre widget della Community non potevano nascere da B1: il confronto riguardava solo i template, e nessun template li usa. Una prova dedicata in `tests/browser/render.spec.ts` le aggiunge.

### Esiti sul commit 92 (`1373f3c`, 2026-12-31)

| # | Esito |
|---|---|
| B1 | 3046 test su 3046 su Node 26.13.1 e su 26.0.0; controlli statici, build, Docker, prestazioni e soak di 10 minuti verdi su amd64 e arm64. Playwright **non superato**: 18 prove su 20 su ogni architettura, per due selettori superati nei test della dashboard |
| B2 | tre immagini nuove per architettura, guardate una per una; le 41 già esistenti per architettura sono identiche byte per byte |
| B3, B4 | da fare: il confronto visivo delle immagini nuove non è ancora stato eseguito |

I due difetti di `tests/browser/dashboard.spec.ts`, corretti dopo il commit 92; il prodotto non cambia:

- il pulsante di esportazione dice «solo 0.3.0+» da quando mostra la versione richiesta dal file; il test cercava ancora «solo 0.3.0»;
- «Consegnato» compare sia nel filtro «Esito» sia nella riga del riscatto; il test ora controlla il badge della riga.

## C. Candidata sul Mac Pro (facoltativo)

Non è un requisito per pubblicare. Se lo si fa, solo dopo B5 verde: è lo stesso percorso, su dati sintetici. Non serve pubblicare nulla.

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

Solo con B verde, compreso B4, e `node scripts/check-secrets.mjs --history` pulito. Il collaudo reale viene dopo, nel passo E: fino ad allora le note di rilascio devono dichiararlo non eseguito.

Fino a D4 il pacchetto in `deploy/umbrel/` ha versione 0.4.0 ma immagine 0.3.0: **non va copiato nello store**. Il digest si prende solo dall'esito di D2; il tag `latest` non si usa e non si sposta.

| # | Passo | Note |
|---|---|---|
| D1 | Push su `main` del repository pubblico **[autorizzazione]** | `release-image.yml` pubblica solo da `main`. Prima `git fetch origin`: `origin/main` deve essere un antenato del commit da pubblicare, quindi niente push forzato. Attendere `ci.yml` verde |
| D2 | `release-image.yml`: `version=0.4.0`, `publish=true`, `visibility=public`, `confirm=PUBBLICA PUBBLICA` **[autorizzazione]** | annotare tre digest: indice multi-arch, amd64, arm64. Il tag 0.4.0 non si può sovrascrivere |
| D3 | `verify-public.yml`: `version=0.4.0`, `digest=<indice>`, `check_latest=false` | `latest` resta alla 0.1.0; i valori predefiniti sono vecchi, vanno indicati tutti |
| D4 | Commit di rilascio con il digest **[autorizzazione]** | compose Umbrel, `deploy/docker-compose.yml`, README, GHCR.md, UMBREL_INSTALL.md, INSTALL_MACPRO.md, ROLLBACK.md, note di rilascio, data nel CHANGELOG |
| D5 | Tag `v0.4.0` e GitHub Release **[autorizzazione]** | il tag va sul commit da cui D2 ha costruito l'immagine, come per la 0.3.0 |
| D6 | `umbrel-update.yml`: `from_version=0.3.0`, `candidate_image=ghcr.io/michaelpiu/streamforge:0.4.0@<indice>` | prima dello store: prova l'immagine pubblicata |
| D7 | Copia del pacchetto in `umbrel-store-michaelpiu` **[autorizzazione]** | da un clone nuovo; `diff -r` con `deploy/umbrel/michaelpiu-streamforge/` senza differenze; Twitch First Chat non si tocca |
| D8 | `umbrel-e2e.yml`: `version=0.4.0`, `index_digest=<indice>` | installazione pulita dallo store. Verde: si può passare a E |

**Se qualcosa va storto dopo D7:** `git revert` del commit nello store, che torna a proporre la 0.3.0. Chi ha già aggiornato segue ROLLBACK.md, sezione F. L'immagine su GHCR non si elimina.

## E. Installazione dal Community App Store

La esegue il proprietario sul proprio Umbrel, dopo D8 verde e senza dirette in corso. Recovery key, password e token non si condividono con nessuno e non si incollano in chat o nei report.

### E1. Mettere al sicuro i dati

| # | Cosa | Perché |
|---|---|---|
| 1 | Dashboard → **Sicurezza dati** → **Scarica backup**; il `.sfbak` va conservato **fuori** da Umbrel | è la via di ritorno più completa |
| 2 | Recovery key salvata, stato «confermata» | senza, un `.sfbak` non si apre su un'altra installazione o dopo una rotazione della master key |
| 3 | Copia dei dati ad app ferma, comandi sotto | comprende database, file e `keys/` nello stesso istante |
| 4 | `sudo docker images --digests \| grep streamforge` mostra il digest `sha256:4cf2d7aa…` | l'immagine 0.3.0 è sul server; resta comunque su GHCR |
| 5 | Lettura di [ROLLBACK.md](ROLLBACK.md), sezione F | si torna indietro con l'immagine 0.3.0 **e** i dati di prima, mai con la sola immagine |

```bash
sudo umbreld client apps.stop.mutate --appId michaelpiu-streamforge
```

```bash
sudo install -d -m 700 ~/sf-prima-di-0.4.0 && sudo cp -a ~/umbrel/app-data/michaelpiu-streamforge/data ~/sf-prima-di-0.4.0/ && sudo ls -la ~/sf-prima-di-0.4.0/data
```

```bash
sudo umbreld client apps.start.mutate --appId michaelpiu-streamforge
```

La copia contiene la master key: è leggibile solo da root e non va spostata altrove senza cifrarla. Se `data/restore/` contiene `pending.json` o `finalize.json`, prima di aggiornare riavvia l'app e lascia concludere il ripristino.

### E2. Aggiornare

App Store di Umbrel → il Community App Store già aggiunto (`umbrel-store-michaelpiu`) → StreamForge → **Aggiorna**. Se l'aggiornamento non compare, lo stesso passaggio da terminale:

```bash
sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge
```

Non disinstallare per reinstallare: la disinstallazione **cancella i dati**.

### E3. Controllare e collaudare

```bash
sudo umbreld client apps.state.query --appId michaelpiu-streamforge; sudo docker ps --filter name=michaelpiu-streamforge_web --format '{{.Image}} {{.Status}}'; sudo ls ~/umbrel/app-data/michaelpiu-streamforge/data/backups
```

Attesi: stato `ready`, immagine `ghcr.io/michaelpiu/streamforge:0.4.0@<indice di D2>` `healthy`, un file `pre-migration-*.db`, versione 0.4.0 nella dashboard. Poi le voci **Min** di [REAL_TESTS_PLAN_0.4.0.md](REAL_TESTS_PLAN_0.4.0.md).

Se una voce Min fallisce: [ROLLBACK.md](ROLLBACK.md), sezione F, con i dati di E1.
