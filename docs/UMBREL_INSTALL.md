# Installare StreamForge 0.4.0 su Umbrel

> **Hai già la 0.3.0?** Per aggiornare senza perdere i dati segui [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), sezione E. Non disinstallare: cancellerebbe i dati.

> **Modo più semplice: dallo store.** Umbrel → App Store → **⋯** → **Community App Stores** → `https://github.com/MichaelPiu/umbrel-store-michaelpiu` → **StreamForge** → Install. Nessun SSH. Dettagli: [UMBREL_STORE_RELEASE_REPORT.md](UMBREL_STORE_RELEASE_REPORT.md). I metodi qui sotto restano come alternativa manuale.

> **Per il Mac Pro 6,1 usa la guida operativa [INSTALL_MACPRO.md](INSTALL_MACPRO.md):** solo immagine amd64 per digest, prerequisiti, verifiche, aggiornamento, rollback e disinstallazione in un unico percorso. Questo documento resta il riferimento generale per qualsiasi server Umbrel.
>
> **Stato: NON VERIFICATO su un Umbrel reale.** L'immagine è verificata su runner Linux amd64 e arm64; installazione dallo store, aggiornamento dalla 0.1.0 e rollback sono verificati in umbrelOS 2.0.2 containerizzato. I passi su umbrelOS li deve eseguire il proprietario dell'hardware, annotando i risultati in [UMBREL_TEST.md](UMBREL_TEST.md).

## Immagine

Pubblica, nessun login e nessuna compilazione necessari. Docker sceglie da solo l'architettura giusta: su un Mac Pro 6,1 (Intel Xeon) scarica `linux/amd64`.

| | Valore |
|---|---|
| Tag + digest da usare | `ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454` |
| linux/amd64 (Mac Pro 6,1, PC Intel/AMD) | `sha256:cb83d9b2d72c62618dfbeb0b1fd8c77e05611ed8f6610609320e65a7d9b0c127` |
| linux/arm64 (Raspberry Pi 4/5, Umbrel Home ARM) | `sha256:7e5d1ae0a823213af122da1caeb894fdb137bbabaf4931299e0d574b9ef22e4d` |

## Quale metodo usare

| | **Metodo A (consigliato): app Umbrel caricata a mano** | **Metodo B: container Docker semplice** |
|---|---|---|
| Come | Il pacchetto dell'app viene copiato nella cartella dello store di Umbrel sul tuo server e installato con `umbreld`. È la procedura di prova documentata da Umbrel ([umbrel-apps, skill umbrel-test-app](https://github.com/getumbrel/umbrel-apps/tree/master/.agents/skills/umbrel-test-app)) | `docker run` via SSH, fuori dalla gestione di Umbrel |
| Nella home di Umbrel | sì, con icona | no |
| Login di Umbrel davanti alla dashboard | sì | no: solo il login di StreamForge |
| Dati | `~/umbrel/app-data/michaelpiu-streamforge/data`, inclusi nei backup di Umbrel | `~/streamforge/data` |
| Pubblica qualcosa? | no: niente store pubblico, il pacchetto resta solo sul tuo server | no |
| Limiti | aggiornamenti solo a mano (stesso procedimento); un aggiornamento dello store ufficiale potrebbe rimuovere il pacchetto copiato, ma non l'app installata né i suoi dati (**da verificare**) | Umbrel non lo conosce: va gestito con i comandi Docker |

Entrambi i metodi espongono una sola porta (3990), **solo in rete locale**. Non inoltrare la porta 3990 dal router verso Internet.

## Prima di tutto (entrambi i metodi)

Dal Mac o PC con cui gestisci Umbrel:

```bash
ssh umbrel@umbrel.local
```

La password è quella di Umbrel. Se `umbrel.local` non risponde, usa l'indirizzo IP di Umbrel, che trovi nel router o in Umbrel → Impostazioni.

Controlla l'architettura: sul Mac Pro 6,1 deve rispondere `x86_64`.

```bash
uname -m
```

Controlla che la porta 3990 sia libera. Il comando non deve stampare nulla:

```bash
sudo ss -ltnp | grep ':3990 '
```

Scarica l'immagine. Non serve nessun login e il comando deve terminare con `Status: Downloaded…`:

```bash
sudo docker pull ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454
```

Verifica l'architettura scaricata, che sul Mac Pro deve essere `amd64`:

```bash
sudo docker image inspect ghcr.io/michaelpiu/streamforge@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454 --format '{{.Architecture}}'
```

## Metodo A: app Umbrel caricata a mano (consigliato)

### A1. Scarica il pacchetto dell'app sul server Umbrel

Sempre via SSH:

```bash
cd ~ && rm -rf streamforge-src && git clone --depth 1 https://github.com/MichaelPiu/StreamForge.git streamforge-src
ls streamforge-src/deploy/umbrel/michaelpiu-streamforge
```

Devi vedere `data`, `docker-compose.yml` e `umbrel-app.yml`.

Se `git` non è disponibile, scarica l'archivio:

```bash
cd ~ && rm -rf streamforge-src && mkdir streamforge-src && curl -fsSL https://github.com/MichaelPiu/StreamForge/archive/refs/heads/main.tar.gz | tar -xz -C streamforge-src --strip-components=1
```

### A2. Copialo nella cartella dello store di Umbrel

Trova la cartella dello store ufficiale. Il nome finisce con un codice che cambia da server a server:

```bash
ls ~/umbrel/app-stores/
```

Cerca la riga che inizia con `getumbrel-umbrel-apps-github-`, poi copia il pacchetto lì dentro:

```bash
STORE=$(ls -d ~/umbrel/app-stores/getumbrel-umbrel-apps-github-* | head -1) && echo "$STORE"
rsync -a --delete --exclude=".gitkeep" ~/streamforge-src/deploy/umbrel/michaelpiu-streamforge/ "$STORE/michaelpiu-streamforge/"
mkdir -p "$STORE/michaelpiu-streamforge/data"
```

Controlla che Umbrel veda l'app. Il comando deve stampare almeno una riga con `michaelpiu-streamforge`:

```bash
sudo umbreld client appStore.registry.query | grep -o 'michaelpiu-streamforge' | head -1
```

### A3. Installa

```bash
sudo umbreld client apps.install.mutate --appId michaelpiu-streamforge
sudo umbreld client apps.state.query --appId michaelpiu-streamforge
```

Ripeti il secondo comando finché lo stato è `ready`, in genere entro un minuto.

### A4. Apri l'app

1. Nella home di Umbrel compare **StreamForge** con l'icona Scintilla. Aprila.
2. Umbrel mostra utente (`admin`) e password: accedi con quelli.
3. Vai subito in **Sicurezza dati** → **Genera la recovery key** → salvala → **conferma**.
4. Sempre in **Sicurezza dati** → **Scarica backup**, e conserva il file fuori da Umbrel.

L'indirizzo diretto è `http://umbrel.local:3990`. L'URL dell'overlay per OBS (`http://umbrel.local:3990/overlay/…`) funziona senza il login di Umbrel; la dashboard invece no.

### A5. Comandi utili

```bash
sudo umbreld client apps.restart.mutate --appId michaelpiu-streamforge   # riavvio
sudo umbreld client apps.logs.query --appId michaelpiu-streamforge       # log
sudo umbreld client apps.stop.mutate --appId michaelpiu-streamforge      # stop
sudo umbreld client apps.start.mutate --appId michaelpiu-streamforge     # start
```

**Se A2 o A3 non funzionano** (per esempio `umbreld client` non esiste sulla tua versione di umbrelOS, o l'app non compare nel registro): annota il messaggio esatto e usa il Metodo B.

## Metodo B: container Docker semplice

### B1. Crea la cartella dati

È di proprietà dell'utente 1000, lo stesso del container:

```bash
mkdir -p ~/streamforge/data && sudo chown 1000:1000 ~/streamforge/data && sudo chmod 700 ~/streamforge/data
```

### B2. Avvia

Il codice di configurazione impedisce a chiunque altro nella rete di creare l'account amministratore prima di te:

```bash
SETUP_TOKEN=$(openssl rand -hex 16); echo "Codice di configurazione: $SETUP_TOKEN"
sudo docker run -d --name streamforge --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge/data:/data -e SETUP_TOKEN="$SETUP_TOKEN" \
  ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454
```

Annota il codice stampato.

Controlla che sia partito. Entro 30 s deve risultare `(healthy)` e il log deve dire "StreamForge in ascolto":

```bash
sudo docker ps --filter name=streamforge
sudo docker logs streamforge
```

### B3. Primo accesso

1. Apri `http://umbrel.local:3990`, oppure l'IP di Umbrel con `:3990`.
2. Crea l'account amministratore inserendo il **codice di configurazione** stampato in B2. Il codice serve solo questa volta.
3. Vai in **Sicurezza dati** → genera, salva e conferma la **recovery key** → **Scarica backup**.

### B4. Comandi utili

```bash
sudo docker restart streamforge     # riavvio (i dati restano)
sudo docker logs --tail 50 streamforge
sudo docker stop streamforge        # stop
sudo docker start streamforge       # start
```

## Backup e ripristino (entrambi i metodi)

- **Backup:** Dashboard → **Sicurezza dati** → **Scarica backup** (dalla 0.3.0 conferma con la password dell'account). Il file `.sfbak` è cifrato: tienilo insieme alla recovery key, ma **non** nello stesso posto.
- **Ripristino:** Dashboard → **Sicurezza dati** → **Ripristino** → scegli il file → password, più la recovery key se il backup viene da un'altra installazione → **Ripristina e riavvia**. Dopo il ripristino valgono gli account e le password del backup.
- **Metodo A:** anche il backup di sistema di Umbrel include la cartella dati, master key compresa.

## Aggiornare a una versione futura

Ogni versione ha un nuovo tag e un nuovo digest; le precedenti restano disponibili (la 0.1.0: `sha256:65ebdae9…6170`). Aggiornamento dalla 0.1.0 e rollback, con i comandi: [INSTALL_MACPRO.md](INSTALL_MACPRO.md), sezioni 6 e 7. **Prima di ogni aggiornamento scarica un backup.**

- **Metodo A:** ripeti A1 e A2 con il nuovo pacchetto, poi:
  ```bash
  sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge
  ```
- **Metodo B:**
  ```bash
  sudo docker rm -f streamforge
  ```
  poi rilancia il `docker run` di B2 con il nuovo `tag@digest`. Il `SETUP_TOKEN` non serve più: l'account esiste già.

Se qualcosa va storto: [ROLLBACK.md](ROLLBACK.md).

## Disinstallare

Prima scarica un backup e verifica di avere la recovery key.

**Metodo A:** dalla home di Umbrel, tieni premuto o fai clic destro su StreamForge → **Uninstall**.

- La disinstallazione **cancella** la cartella dati dell'app.
- Per togliere anche il pacchetto copiato: `rm -rf "$STORE/michaelpiu-streamforge" ~/streamforge-src`.

**Metodo B:**

```bash
sudo docker rm -f streamforge
sudo docker image rm ghcr.io/michaelpiu/streamforge@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454
```

I dati restano in `~/streamforge/data` finché non li cancelli: `sudo rm -rf ~/streamforge` è **irreversibile**.

## Verifiche da fare sull'hardware

- **[UMBREL_TEST.md](UMBREL_TEST.md):**
  - con il Metodo A i nomi sono quelli del documento (`michaelpiu-streamforge_web_1`);
  - con il Metodo B usa `streamforge` come nome del container e `~/streamforge/data` come cartella dati, e salta i punti su app_proxy e login di Umbrel.
- **[OBS_TEST.md](OBS_TEST.md):** usa l'URL dell'overlay mostrato dalla dashboard.
