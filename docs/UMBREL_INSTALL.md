# Installare StreamForge su Umbrel (immagine privata)

> Stato: **NON VERIFICATO.** Queste istruzioni non sono state eseguite su un Umbrel reale. Vanno provate dal proprietario dell'hardware e i risultati annotati in [UMBREL_TEST.md](UMBREL_TEST.md).

Tempo: circa 20 minuti.

Ti servono:
- l'accesso SSH a Umbrel: utente `umbrel`, con la password di Umbrel;
- un account GitHub con accesso al repository StreamForge;
- l'immagine già pubblicata su GHCR, con il digest (vedi [GHCR.md](GHCR.md)).

## Prima di iniziare: una decisione

Lo store `umbrel-store-michaelpiu` è un repository **pubblico**. Aggiungerci StreamForge rende visibili a tutti il **nome, la descrizione e il file compose** dell'app, ma **non** il codice né l'immagine, che restano privati: chi installasse l'app senza credenziali otterrebbe solo un errore di download. Va deciso se va bene oppure se usare uno store di test separato (vedi il report).

## 1. Crea il token di sola lettura (sul PC)

1. GitHub → foto profilo → **Settings** → **Developer settings** → **Personal access tokens** → **Tokens (classic)** → **Generate new token (classic)**.
2. Compila:
   - Note: `StreamForge Umbrel pull`
   - Expiration: **7 days**
   - Scope: spunta **solo** `read:packages`
3. **Generate token** → copia il token (inizia con `ghp_`). Non salvarlo in nessun file.

## 2. Scarica l'immagine su Umbrel (via SSH)

Dal PC apri il terminale e collegati:

```bash
ssh umbrel@umbrel.local
```

Accedi a GHCR. Il comando chiede il token senza mostrarlo e senza lasciarlo nella cronologia della shell:

```bash
read -rs GHCR_TOKEN && echo "$GHCR_TOKEN" | sudo docker login ghcr.io -u MichaelPiu --password-stdin; unset GHCR_TOKEN
```

Incolla il token e premi Invio. Deve comparire `Login Succeeded`.

Scarica l'immagine **per digest**, usando il valore del riepilogo del workflow:

```bash
sudo docker pull ghcr.io/michaelpiu/streamforge:0.1.0@sha256:<digest>
```

Controlla l'architettura, che deve corrispondere al tuo Umbrel (`aarch64` → `arm64`, `x86_64` → `amd64`):

```bash
uname -m
sudo docker image inspect ghcr.io/michaelpiu/streamforge@sha256:<digest> --format '{{.Architecture}}'
```

## 3. Aggiungi l'app allo store (sul PC)

1. Nel repository `umbrel-store-michaelpiu`, copia la cartella `deploy/umbrel/streamforge/` come `michaelpiu-streamforge/`.
2. In `michaelpiu-streamforge/docker-compose.yml` sostituisci la riga `image:` con quella del workflow:
   ```yaml
   image: ghcr.io/michaelpiu/streamforge:0.1.0@sha256:<digest>
   ```
3. Controlla che nessun file contenga il token: `git grep -n ghp_` non deve trovare nulla.
4. Commit e push.

## 4. Installa dall'interfaccia di Umbrel

1. Umbrel → **App Store** → menu **⋯** → **Community App Stores**. Se lo store MichaelPiu non c'è già, aggiungilo.
2. Apri **StreamForge** → **Install**.
3. Apri l'app. Accedi prima con il login di Umbrel, poi con utente `admin` e la password mostrata da Umbrel.
4. Vai subito in **Sicurezza dati** → genera la **recovery key** → salvala → confermala.

**Se l'installazione fallisce con un errore di download** (`unauthorized`, `denied`, `pull access denied`): Umbrel non ha usato il login del punto 2. Annota il messaggio esatto mostrato da Umbrel e riportalo: è un punto aperto (vedi [GHCR.md](GHCR.md), "Non verificato"). Non rendere pubblica l'immagine per aggirarlo senza approvazione.

## 5. Togli la credenziale da Umbrel

Quando l'app è installata e funziona:

```bash
sudo docker logout ghcr.io
```

L'immagine resta sul disco, quindi i riavvii dell'app non hanno bisogno del token. Serve di nuovo **solo per installare una nuova versione**: in quel caso ripeti i punti 1 e 2.

Infine, su GitHub elimina il token, oppure lascialo scadere da solo.

## 6. Verifiche

Esegui [UMBREL_TEST.md](UMBREL_TEST.md) dal punto 2 e [OBS_TEST.md](OBS_TEST.md) con l'URL dell'overlay di Umbrel.

## In caso di problemi

Vedi [ROLLBACK.md](ROLLBACK.md) per tornare alla versione precedente o disinstallare senza perdere dati.
