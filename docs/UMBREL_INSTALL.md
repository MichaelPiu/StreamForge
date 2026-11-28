# Installare StreamForge 0.1.0 su Umbrel (immagine privata)

> **Stato: NON VERIFICATO.** Nessuno ha ancora eseguito queste istruzioni su un Umbrel reale. Le deve eseguire il proprietario dell'hardware, annotando i risultati in [UMBREL_TEST.md](UMBREL_TEST.md).

## Immagine da installare

Pubblicata il 2026-11-28, privata. Dettagli in [GHCR.md](GHCR.md).

```
ghcr.io/michaelpiu/streamforge:0.1.0@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170
```

## Strada autorizzata ora: prova via SSH, fuori dallo store

L'inserimento nello **store pubblico** Umbrel **non è autorizzato**. Per la prova si avvia quindi il container direttamente sul server Umbrel via SSH: l'app non compare nel launcher di Umbrel e non passa per l'app_proxy.

**Cosa verifica:**
- l'immagine sull'hardware reale (architettura, RAM, disco);
- dashboard, persistenza e WebSocket;
- OBS in LAN.

**Cosa NON verifica:**
- l'installazione dallo store;
- il login di Umbrel davanti all'app e la whitelist dell'app_proxy.

Queste due parti restano da fare quando lo store sarà autorizzato (sezione "Più avanti" in fondo).

Tempo: circa 20 minuti.

Ti servono:
- l'accesso SSH a Umbrel: utente `umbrel`, con la password di Umbrel;
- l'account GitHub `MichaelPiu`, per creare il token.

### 1. Crea un token temporaneo di sola lettura (sul PC)

1. GitHub → foto profilo → **Settings** → **Developer settings** → **Personal access tokens** → **Tokens (classic)** → **Generate new token (classic)**.
2. Compila:
   - Note: `StreamForge Umbrel pull`
   - Expiration: **7 days**
   - Scope: spunta **solo** `read:packages`. Nient'altro: niente `repo`, niente `write:packages`.
3. **Generate token**, poi copia il token (inizia con `ghp_`). Non salvarlo in nessun file.

### 2. Scarica l'immagine su Umbrel e togli subito il token

```bash
ssh umbrel@umbrel.local
```

Accedi a GHCR. Il comando chiede il token senza mostrarlo e senza lasciarlo nella cronologia:

```bash
read -rs GHCR_TOKEN && echo "$GHCR_TOKEN" | sudo docker login ghcr.io -u MichaelPiu --password-stdin; unset GHCR_TOKEN
```

Incolla il token e premi Invio: deve comparire `Login Succeeded`. Poi scarica l'immagine:

```bash
sudo docker pull ghcr.io/michaelpiu/streamforge:0.1.0@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170
```

Subito dopo togli il token da Umbrel:

```bash
sudo docker logout ghcr.io
```

Controlla l'architettura. Deve corrispondere: `aarch64` → `arm64`, `x86_64` → `amd64`.

```bash
uname -m
sudo docker image inspect ghcr.io/michaelpiu/streamforge@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170 --format '{{.Architecture}}'
```

Su GitHub puoi eliminare il token, oppure lasciarlo scadere: non serve più, perché l'immagine resta sul disco.

### 3. Avvia StreamForge

Controlla che la porta 3990 sia libera. Il comando non deve stampare nulla:

```bash
sudo ss -ltnp | grep ':3990 '
```

Crea la cartella dati. È di proprietà dell'utente 1000, lo stesso del container:

```bash
mkdir -p ~/streamforge-test/data && sudo chown 1000:1000 ~/streamforge-test/data && sudo chmod 700 ~/streamforge-test/data
```

Scegli una password di amministratore. Il comando la chiede senza mostrarla e serve solo al primo avvio:

```bash
read -rs SF_PW && sudo docker run -d --name streamforge-test --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge-test/data:/data -e ADMIN_PASSWORD="$SF_PW" \
  ghcr.io/michaelpiu/streamforge:0.1.0@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170; unset SF_PW
```

Controlla che sia partito. Entro 30 s deve risultare `healthy` e il log deve dire "StreamForge in ascolto":

```bash
sudo docker ps --filter name=streamforge-test
sudo docker logs streamforge-test
```

Nota sulla password: resta visibile nella configurazione del container (`docker inspect`), quindi la può leggere solo chi ha accesso root a Umbrel. Dopo il primo avvio non viene più letta, perché l'account esiste già.

### 4. Primo accesso

1. Da un PC in LAN apri `http://umbrel.local:3990`. Se non funziona, usa l'indirizzo IP di Umbrel.
2. Accedi con `admin` e la password scelta.
3. Vai subito in **Sicurezza dati** → **Genera la recovery key** → salvala → **conferma**.
4. Vai in **Sicurezza dati** → **Scarica backup** e conserva il file fuori da Umbrel.

### 5. Verifiche

Esegui le verifiche e annota i risultati:

- **[UMBREL_TEST.md](UMBREL_TEST.md):** usa il nome `streamforge-test` al posto di `michaelpiu-streamforge_web_1`, e `~/streamforge-test/data` come cartella dati. Salta i punti che riguardano app_proxy e login di Umbrel (punti 3 e 5): vanno rifatti con lo store.
- **[OBS_TEST.md](OBS_TEST.md):** usa l'URL dell'overlay mostrato dalla dashboard (`http://umbrel.local:3990/overlay/…`).

### 6. Fermare o togliere la prova

```bash
sudo docker stop streamforge-test        # ferma (i dati restano)
sudo docker start streamforge-test       # riavvia
sudo docker rm -f streamforge-test       # rimuove il container (i dati in ~/streamforge-test restano)
```

Per tornare a una versione precedente, o in caso di problemi, vedi [ROLLBACK.md](ROLLBACK.md).

## Più avanti: installazione dallo store (NON autorizzata ora)

Quando lo store sarà autorizzato, la procedura è:
1. copiare `deploy/umbrel/streamforge/` nello store come `michaelpiu-streamforge/`, dove la riga `image:` ha già il digest;
2. eseguire `git grep -n ghp_`, che non deve trovare nulla;
3. commit, push e installazione dallo store.

Il token serve al momento dell'installazione: ripeti i punti 1–2 senza il `docker logout` finale, installa, poi esegui il logout.

**Non verificato:** se umbreld usa il login di Docker per scaricare le immagini. Se l'installazione fallisce con `unauthorized` o `denied`, annota il messaggio esatto e non rendere pubblica l'immagine per aggirarlo.
