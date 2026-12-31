# Guida operativa: StreamForge 0.2.0 sul Mac Pro 6,1 (umbrelOS, amd64)

> **Guida scritta per la 0.2.0.** L'ultima versione pubblicata è la 0.4.0 ([UMBREL_INSTALL.md](UMBREL_INSTALL.md)); per aggiornare dalla 0.3.0 segui [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), sezione E.

> **Stato: NON VERIFICATO sul Mac Pro.**
> - **Già verificati su runner Linux amd64 e arm64 nativi:** l'immagine e i controlli della sezione 4 ([RELEASE_MILESTONE_REPORT.md](RELEASE_MILESTONE_REPORT.md)).
> - **Verificati in umbrelOS 2.0.2 containerizzato (non su hardware reale):** installazione dal Community App Store, aggiornamento 0.1.0 → 0.2.0 con `umbreld client apps.update.mutate` e rollback con la copia pre-migration (sezioni 6–7), riavvii, persistenza.
> - **Mai provati su un Umbrel reale:** l'interfaccia di Umbrel e i passi del Metodo A manuale. Sono segnati con **[non verificato]**.
> - **Twitch, OBS WebSocket, GIPHY e Tenor** sono provati solo contro server simulati: la sezione V7 serve a provarli davvero.
>
> I risultati vanno annotati nella sezione 9.

**Sicurezza durante la prova:**
- Nessun passo richiede di scrivere password, token, recovery key o URL degli overlay in chat o nei comandi: dove serve una password, il terminale la chiede senza mostrarla.
- Nei risultati da inviare, oscura tutto ciò che è segreto.

---

## Metodo consigliato: dal Community App Store

Ora StreamForge è installabile dall'interfaccia di Umbrel, senza SSH:

1. App Store → **⋯** → **Community App Stores**.
2. Incolla `https://github.com/MichaelPiu/umbrel-store-michaelpiu`.
3. **StreamForge** → Install.

Sul Mac Pro, Docker sceglie da solo l'immagine amd64 `sha256:010987c95cef…666d` dal digest dell'indice fissato nello store. Dopo l'installazione:
- l'app corrisponde al Metodo A (container `michaelpiu-streamforge_web_1`);
- le verifiche delle sezioni 1 (P1–P7) e 4 valgono identiche;
- le sezioni 3A/3B servono solo se lo store non funziona.

Procedura completa e risultati della prova su umbrelOS: [UMBREL_STORE_RELEASE_REPORT.md](UMBREL_STORE_RELEASE_REPORT.md).

## 0. Cosa installerai

| | Valore |
|---|---|
| Immagine | `ghcr.io/michaelpiu/streamforge`, **pubblica**: nessun login e nessuna compilazione |
| Versione | `0.2.0` |
| **Digest linux/amd64 (quello che userai)** | `sha256:010987c95cefea26528263ec4b224501a2f5e0d038dd0787a7aa464167ed666d` |
| Digest dell'indice multi-arch, solo per riferimento | `sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006` |
| Pacchetto Umbrel, fissato a un commit | `MichaelPiu/StreamForge` @ `c83ebdafce0cbe704644e6ebd20508945a50e7a3`, cartella `deploy/umbrel/michaelpiu-streamforge/` |
| Porta | 3990, **solo in rete locale** |

**Perché il digest amd64:**
- È immutabile: identifica byte per byte l'immagine verificata, e nessuno può cambiarla senza cambiare il digest. Docker controlla il digest a ogni download.
- Il tag `latest` invece può spostarsi: questa guida non lo usa mai.

**Variabili da incollare all'inizio di ogni sessione SSH.** Tutti i comandi della guida le usano:

```bash
AMD64=sha256:010987c95cefea26528263ec4b224501a2f5e0d038dd0787a7aa464167ed666d
IMG=ghcr.io/michaelpiu/streamforge@$AMD64
PKG_COMMIT=c83ebdafce0cbe704644e6ebd20508945a50e7a3
# Solo per il rollback (sezione 7): la 0.1.0, invariata su GHCR
OLD_AMD64=sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939
OLD_IMG=ghcr.io/michaelpiu/streamforge@$OLD_AMD64
OLD_PKG_COMMIT=e17e78f65dc0ccd6d9768553e6f2a9e5cca861d0
APP=michaelpiu-streamforge
```

Il nome del container dipende dal metodo (sezione 2). Dopo averlo scelto, incolla **una** di queste due righe:

```bash
C=michaelpiu-streamforge_web_1   # Metodo A
```

```bash
C=streamforge                    # Metodo B
```

---

## 1. Verifica dei prerequisiti

Dal Mac con cui gestisci Umbrel:

```bash
ssh umbrel@umbrel.local
```

La password è quella di Umbrel. Se `umbrel.local` non risponde, usa l'IP di Umbrel (lo trovi nel router o in Umbrel → Impostazioni). Poi incolla le variabili della sezione 0.

| # | Controllo | Comando | Atteso |
|---|---|---|---|
| P1 | Architettura del Mac Pro | `uname -m` | `x86_64` |
| P2 | Versione di umbrelOS | Umbrel → **Impostazioni** (in basso), oppure `grep PRETTY_NAME /etc/os-release` | annotala |
| P3 | Docker attivo, architettura | `sudo docker version --format 'server {{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'` | `server … linux/amd64` |
| P4 | Spazio libero (servono ~200 MB per l'immagine, più i dati) | `df -h ~` | almeno 2 GB liberi in `Avail` |
| P5 | Memoria (StreamForge usa ~140–200 MB) | `free -h` | almeno 512 MB in `available` |
| P6 | Porta 3990 libera | `sudo ss -ltnp \| grep ':3990 '` | **nessun output** |
| P7 | Registro GHCR raggiungibile | `curl -s -o /dev/null -w '%{http_code}\n' https://ghcr.io/v2/` | `401` (risponde, quindi è raggiungibile) |
| P8 | `umbreld client` disponibile **[non verificato]** | `sudo umbreld client apps.list.query >/dev/null && echo OK` | `OK` |
| P9 | Cartella dello store ufficiale **[non verificato]** | `ls -d ~/umbrel/app-stores/getumbrel-umbrel-apps-github-*` | un percorso |

**P10: scarica e controlla l'immagine amd64** (vale per entrambi i metodi):

```bash
sudo docker pull "$IMG"
sudo docker image inspect "$IMG" --format '{{.Os}}/{{.Architecture}} versione={{index .Config.Labels "org.opencontainers.image.version"}} utente={{.Config.User}}'
```

Atteso: `linux/amd64 versione=0.2.0 utente=node`.

**Se un controllo fallisce, fermati** e annota il comando e l'output esatto. Eccezione: se falliscono solo P8 o P9, passa al Metodo B.

---

## 2. Quale metodo

| Esito di P8 e P9 | Metodo | Perché |
|---|---|---|
| entrambi OK | **A: app Umbrel caricata a mano (consigliato)** | StreamForge compare nella home di Umbrel con l'icona. Il login di Umbrel protegge la dashboard. I dati stanno in `~/umbrel/app-data/michaelpiu-streamforge/data` e rientrano nei backup di Umbrel. Avvio, arresto e log passano da Umbrel |
| uno dei due fallisce | **B: container Docker semplice** | Usa solo `docker run`: sono gli stessi passi verificati in CI. Umbrel però non lo conosce: niente icona né login di Umbrel, e dati in `~/streamforge/data` |

Il Metodo A è il più adatto a un uso stabile su Umbrel. Il Metodo B è quello con i passi già verificati.

I due metodi **non** vanno usati insieme: occupano la stessa porta.

---

## 3A. Installazione con il Metodo A

### A1. Scarica il pacchetto (versione fissata)

```bash
rm -rf ~/streamforge-src && mkdir ~/streamforge-src
curl -fsSL "https://github.com/MichaelPiu/StreamForge/archive/$PKG_COMMIT.tar.gz" | tar -xz -C ~/streamforge-src --strip-components=1
ls ~/streamforge-src/deploy/umbrel/$APP
```

Atteso: `data  docker-compose.yml  umbrel-app.yml`.

### A2. Copia il pacchetto nello store e fissa l'immagine amd64 **[non verificato]**

```bash
STORE=$(ls -d ~/umbrel/app-stores/getumbrel-umbrel-apps-github-* | head -1) && echo "$STORE"
sudo rsync -a --delete --exclude=.gitkeep ~/streamforge-src/deploy/umbrel/$APP/ "$STORE/$APP/"
sudo mkdir -p "$STORE/$APP/data"
sudo sed -i "s#image: ghcr.io/michaelpiu/streamforge:0.2.0@sha256:[0-9a-f]\{64\}#image: ghcr.io/michaelpiu/streamforge:0.2.0@$AMD64#" "$STORE/$APP/docker-compose.yml"
grep -n 'image: ghcr' "$STORE/$APP/docker-compose.yml"
```

Atteso: una riga che termina con `@sha256:010987c95cef…666d`.

Il pacchetto pubblicato usa il digest dell'indice multi-arch, che su questo server porterebbe comunque all'immagine amd64. La sostituzione rende esplicito che userai solo l'immagine amd64 verificata.

```bash
sudo umbreld client appStore.registry.query | grep -c "$APP"
```

Atteso: un numero maggiore di 0.

### A3. Installa e attendi lo stato `ready` **[non verificato]**

```bash
sudo umbreld client apps.install.mutate --appId $APP
for i in $(seq 1 60); do sudo umbreld client apps.state.query --appId $APP | grep -q ready && { echo PRONTA; break; }; sleep 5; done
sudo docker inspect "$C" --format '{{.Config.Image}}  stato={{.State.Health.Status}}'
```

Atteso: `PRONTA`, poi l'immagine che termina con `@sha256:010987c95cef…666d` e `stato=healthy`.

### A4. Primo accesso

1. Nella home di Umbrel apri **StreamForge** (icona Scintilla).
2. Umbrel mostra utente (`admin`) e password dell'app: accedi con quelli.
3. **Sicurezza dati** → **Genera la recovery key** → salvala fuori da Umbrel (password manager o carta) → **conferma**.
4. **Sicurezza dati** → **Scarica backup** → conserva il `.sfbak` fuori da Umbrel, **non** nello stesso posto della recovery key.

Prosegui con la sezione 4.

---

## 3B. Installazione con il Metodo B

```bash
mkdir -p ~/streamforge/data && sudo chown 1000:1000 ~/streamforge/data && sudo chmod 700 ~/streamforge/data
SETUP_TOKEN=$(openssl rand -hex 16); echo "Codice di configurazione (solo per te, non condividerlo): $SETUP_TOKEN"
sudo docker run -d --name streamforge --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge/data:/data -e SETUP_TOKEN="$SETUP_TOKEN" \
  "$IMG"
sleep 20; sudo docker inspect "$C" --format '{{.Config.Image}}  stato={{.State.Health.Status}}'
```

Atteso: l'immagine che termina con `@sha256:010987c95cef…666d` e `stato=healthy`. Subito dopo l'avvio può risultare `starting`: riprova dopo 20 s.

**Primo accesso:**
1. Apri `http://umbrel.local:3990` dal Mac.
2. Crea l'account amministratore inserendo il codice di configurazione. Il codice serve solo questa volta.
3. **Sicurezza dati**: genera, salva e conferma la recovery key → **Scarica backup**.

---

## 4. Verifiche dopo l'installazione (entrambi i metodi)

### V1. Container e log di avvio

```bash
sudo docker inspect "$C" --format 'stato={{.State.Health.Status}} riavvii={{.RestartCount}} utente={{.Config.User}}'
sudo docker logs "$C" 2>&1 | grep 'in ascolto'
```

Atteso:
- `stato=healthy riavvii=0 utente=1000:1000`;
- una riga "StreamForge in ascolto" con `"version":"0.2.0"`.

### V2. Dashboard

| Controllo | Atteso |
|---|---|
| Apri la dashboard (A: dalla home di Umbrel; B: `http://umbrel.local:3990`) | login, poi la pagina principale |
| Pagina **Diagnostica** | Processo e Risorse con valori reali, Dati con il database, Log recenti |
| Solo Metodo A: in una **finestra privata** del browser apri `http://umbrel.local:3990/` | chiede il login di **Umbrel** |
| In una finestra privata apri `http://umbrel.local:3990/api/v1/events` | login di Umbrel (A) o errore 401 (B): **mai** dati |

### V3. WebSocket ed evento end-to-end (automatico)

Lo script di prova è già dentro l'immagine. La password viene chiesta senza mostrarla e non finisce nella cronologia della shell:

```bash
read -r -p 'Utente StreamForge (Metodo A: admin): ' SF_USERNAME; export SF_USERNAME
read -rs -p 'Password StreamForge: ' SF_PASSWORD; echo; export SF_PASSWORD
sudo --preserve-env=SF_USERNAME,SF_PASSWORD docker exec -e SF_USERNAME -e SF_PASSWORD "$C" node smoke.mjs
```

Atteso:
- righe `✓` per health check, login, overlay creato, pagina overlay, **overlay collegato via WebSocket**, evento arrivato in N ms, deduplicazione e pulizia;
- infine `Smoke test superato`.

Lo script cancella l'overlay di prova; nell'elenco degli eventi resta un evento "SmokeTest" segnato come test.

Se compare un errore relativo a `--preserve-env`, annotalo. In alternativa esegui da root: `sudo -s`, poi ripeti le tre righe senza `sudo`.

### V4. WebSocket nel browser (come farà OBS)

1. Dashboard → **URL Browser Source** → crea un overlay → **Copia** l'URL.
2. Sul Mac, apri l'URL in una finestra privata aggiungendo `?debug` in fondo. Atteso: pagina trasparente con lo stato **open** in basso.
3. Dashboard (pagina principale) o **Eventi** → **Invia evento di test**. Atteso: l'alert compare nella finestra dell'overlay entro un secondo.
4. Ricarica la dashboard e invia un altro evento. Poi chiudi e riapri la finestra dell'overlay. Atteso: l'overlay si ricollega da solo.

Poi prosegui con [OBS_TEST.md](OBS_TEST.md).

### V5. Persistenza dopo il riavvio

Il file di stato va in `/data`, così sopravvive anche se Umbrel ricrea il container. Nella stessa sessione di V3, con le variabili `SF_…` ancora impostate:

```bash
sudo --preserve-env=SF_USERNAME,SF_PASSWORD docker exec -e SF_USERNAME -e SF_PASSWORD "$C" node persistence-check.mjs write /data/sf-check.json
```

Riavvia, con **un** solo comando a seconda del metodo:

```bash
sudo umbreld client apps.restart.mutate --appId $APP   # Metodo A [non verificato]
```

```bash
sudo docker restart -t 10 streamforge                   # Metodo B
```

Poi verifica:

```bash
sleep 15
sudo --preserve-env=SF_USERNAME,SF_PASSWORD docker exec -e SF_USERNAME -e SF_PASSWORD "$C" node persistence-check.mjs verify /data/sf-check.json
```

Atteso: `Verifica di persistenza superata` (eventi presenti, recuperato solo l'evento perso, deduplicazione persistente).

**Facoltativo ma consigliato:** ripeti `write`, riavvia l'intero server con `sudo reboot`, poi riconnettiti, reincolla le variabili e le due righe `read`, ed esegui `verify`. Alla fine elimina il file di stato e la password dalla sessione:

```bash
sudo docker exec "$C" rm -f /data/sf-check.json
unset SF_PASSWORD SF_USERNAME
```

### V6. Log e arresto pulito

```bash
sudo docker logs --tail 50 "$C"
sudo umbreld client apps.logs.query --appId $APP | tail -50   # solo Metodo A [non verificato]
sudo docker stats --no-stream "$C"
```

- Nei log non devono comparire password, token o URL completi degli overlay: vengono oscurati prima della scrittura.
- Da `docker stats` annota RAM e CPU a riposo.

Arresto pulito (solo Metodo B: con il Metodo A usa `apps.stop.mutate`/`apps.start.mutate` **[non verificato]**):

```bash
sudo docker stop -t 10 streamforge && sudo docker logs --tail 1 streamforge && sudo docker start streamforge
```

Atteso: l'ultima riga è "Arresto completato".

### V7. Novità della 0.2.0 (prove reali)

Queste funzioni sono provate solo con test automatici e server simulati: il loro esito sul Mac Pro è la prima prova reale. Annota ciascun esito nella sezione 9.

| Prova | Come | Atteso |
|---|---|---|
| Overlay Studio in OBS | **Libreria overlay** → un template → **Usa** → **Salva** → **URL OBS** → Browser Source 1920×1080 in OBS → **Invia a OBS** dall'editor | l'alert compare in OBS come nell'anteprima |
| Effetti in OBS | **Overlay Studio** → nuovo overlay, Tipo "Interactive GIF & Sound" → copia l'URL in una Browser Source di OBS → **Effetti interattivi** → **Prova** su un effetto | animazione e suono in OBS (in OBS abilita "Controlla l'audio tramite OBS" se vuoi sentirlo nel mixer) |
| OBS WebSocket | in OBS: Strumenti → Impostazioni server WebSocket → abilita (porta 4455, password); in StreamForge: **Integrazioni** → OBS Studio → IP del PC con OBS, porta, password → salva | stato "connected" e versione di OBS; un'azione "Cambia scena" in **Automazioni** cambia la scena |
| Twitch | **Integrazioni** → Twitch: segui le istruzioni per registrare un'applicazione "Public", incolla il Client ID, **Collega**, autorizza su `twitch.tv/activate` dal browser | account collegato; un follow o un messaggio in chat compare in **Eventi** e in **Chat** |
| GIPHY | **Effetti interattivi** → scheda Provider → chiave API GIPHY (beta: 100 richieste/ora) → Salva → cerca una GIF | risultati con "Powered By GIPHY" |

Non incollare in chat il Client ID, le chiavi o le password: annota solo l'esito.

---

## 5. Comandi di tutti i giorni

| Azione | Metodo A **[non verificato]** | Metodo B |
|---|---|---|
| Stato | `sudo umbreld client apps.state.query --appId $APP` | `sudo docker ps --filter name=streamforge` |
| Avvio | `sudo umbreld client apps.start.mutate --appId $APP` | `sudo docker start streamforge` |
| Arresto | `sudo umbreld client apps.stop.mutate --appId $APP` | `sudo docker stop -t 10 streamforge` |
| Riavvio | `sudo umbreld client apps.restart.mutate --appId $APP` | `sudo docker restart -t 10 streamforge` |
| Log | `sudo umbreld client apps.logs.query --appId $APP` | `sudo docker logs --tail 100 streamforge` |
| Backup | Dashboard → Sicurezza dati → Scarica backup | uguale |

---

## 6. Aggiornare dalla 0.1.0 alla 0.2.0

Serve solo se sul Mac Pro è già installata la 0.1.0. Per una nuova installazione basta la sezione 3.

**Prima di aggiornare:**
1. Dashboard → Sicurezza dati → **Scarica backup**. Questo backup, fatto con la 0.1.0, è quello che userai per un eventuale rollback.
2. Controlla che la recovery key risulti "confermata".
3. Annota il digest in uso: `sudo docker inspect "$C" --format '{{.Config.Image}}'`.

Al primo avvio la 0.2.0 aggiorna il database. Prima di farlo salva una copia in `data/backups/pre-migration-<data>.db`, che serve al rollback.

**Installata dal Community App Store:** Umbrel mostra l'aggiornamento di StreamForge nell'App Store; clic su **Update**. Da SSH, in alternativa:

```bash
sudo umbreld client apps.update.mutate --appId $APP
```

Questo è il percorso provato in umbrelOS containerizzato (`umbrel-update.yml`): aggiornamento in circa 12 secondi, dati della 0.1.0 presenti, eventi persi recuperati senza duplicati.

**Metodo A manuale [non verificato]:** ripeti A1 e A2 con le variabili della sezione 0, poi `sudo umbreld client apps.update.mutate --appId $APP`.

**Metodo B:**

```bash
sudo docker pull "$IMG"
sudo docker rm -f streamforge
sudo docker run -d --name streamforge --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge/data:/data "$IMG"
```

Il `SETUP_TOKEN` non serve più: l'account esiste già.

**Dopo l'aggiornamento:**
- ripeti V1, V3 e V4;
- controlla che la copia ci sia: `sudo ls ~/umbrel/app-data/$APP/data/backups/` (Metodo B: `~/streamforge/data/backups/`) deve contenere `pre-migration-…db`.

---

## 7. Rollback dalla 0.2.0 alla 0.1.0

La 0.1.0 resta su GHCR e non verrà mai sovrascritta: il digest `sha256:2f2059573d98…7939` (`$OLD_AMD64`) scarica sempre la stessa immagine, senza credenziali.

**Attenzione:**
- Il rollback riporta i dati a **com'erano prima dell'aggiornamento**: tutto quello che hai creato con la 0.2.0 si perde (overlay dello Studio, automazioni, effetti, collegamenti a Twitch e OBS).
- Un backup `.sfbak` fatto con la 0.2.0 non si ripristina sulla 0.1.0.
- La 0.1.0 **si rifiuta di partire** su un database aggiornato dalla 0.2.0, con il messaggio "Il database è stato aggiornato da una versione più recente". È una protezione voluta (ADR-033): non scrive dati incoerenti. Per questo, insieme all'immagine, vanno riportati indietro anche i **dati** (passo R2).

La sequenza qui sotto (R1 → R2 → avvio) è quella provata in umbrelOS containerizzato su amd64 e arm64. L'interfaccia di Umbrel non è stata provata.

### R1. Installata dal Community App Store o con il Metodo A

Rimetti nella copia locale dello store il pacchetto della 0.1.0, poi chiedi l'aggiornamento: umbreld accetta anche una versione più bassa (provato con `umbreld client`).

```bash
STORE=$(dirname "$(ls -d ~/umbrel/app-stores/*/$APP | head -1)") && echo "$STORE"
rm -rf ~/streamforge-old && mkdir ~/streamforge-old
curl -fsSL "https://github.com/MichaelPiu/StreamForge/archive/$OLD_PKG_COMMIT.tar.gz" | tar -xz -C ~/streamforge-old --strip-components=1
sudo rsync -a --delete --exclude=.gitkeep ~/streamforge-old/deploy/umbrel/$APP/ "$STORE/$APP/"
sudo mkdir -p "$STORE/$APP/data"
grep -n 'image: ghcr\|^version' "$STORE/$APP/docker-compose.yml" "$STORE/$APP/umbrel-app.yml"
sudo umbreld client apps.update.mutate --appId $APP
sleep 45; sudo docker logs --tail 5 "$C" 2>&1
```

Atteso:
- l'immagine `streamforge:0.1.0@sha256:65ebdae9…6170` e `version: "0.1.0"`;
- nei log, "Il database è stato aggiornato da una versione più recente": è normale, prosegui con R2 usando `D=~/umbrel/app-data/$APP/data`.

**Nota:** lo store viene riletto periodicamente da Umbrel e tornerà a proporre la 0.2.0 come aggiornamento. Non aggiornare finché non hai deciso di tornare alla 0.2.0.

### R1. Metodo B

```bash
sudo docker rm -f streamforge
sudo docker run -d --name streamforge --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge/data:/data "$OLD_IMG"
sleep 20; sudo docker logs --tail 5 streamforge
```

Atteso: "Il database è stato aggiornato da una versione più recente". Prosegui con R2 usando `D=~/streamforge/data`.

### R2. Riportare i dati a prima dell'aggiornamento

A ogni migrazione StreamForge salva automaticamente una copia del database in `backups/pre-migration-<data>.db`. La procedura **non cancella nulla**: il database sostituito viene spostato in `backups/rollback-<ora>/`.

Ferma l'app:
- dallo store o con il Metodo A: `sudo umbreld client apps.stop.mutate --appId $APP`;
- con il Metodo B: `sudo docker stop -t 10 streamforge`.

Poi elenca le copie:

```bash
sudo ls -1 "$D/backups/" | grep pre-migration
```

Scegli la copia **più recente**, cioè quella creata dall'aggiornamento alla 0.2.0, e mettila nella variabile:

```bash
PRE=pre-migration-<data>.db
```

```bash
ASIDE="$D/backups/rollback-$(date +%s)"; sudo mkdir -p "$ASIDE"
for f in streamforge.db streamforge.db-wal streamforge.db-shm; do [ -e "$D/$f" ] && sudo mv "$D/$f" "$ASIDE/"; done
sudo cp "$D/backups/$PRE" "$D/streamforge.db"
sudo chown 1000:1000 "$D/streamforge.db" && sudo chmod 600 "$D/streamforge.db"
```

Non toccare la cartella `keys/`: la copia è cifrata con la stessa master key.

Riavvia l'app:
- dallo store o con il Metodo A: `sudo umbreld client apps.start.mutate --appId $APP`;
- con il Metodo B: `sudo docker start streamforge`.

Poi ripeti V1 (atteso `"version":"0.1.0"`) e V3.

**Se qualcosa non torna,** la strada più sicura usa solo funzioni di StreamForge verificate dai test:
1. disinstalla l'app (sezione 8). Questo **cancella** i dati: serve il `.sfbak` fatto con la 0.1.0 **prima** dell'aggiornamento;
2. reinstalla la 0.1.0 (A1–A4 con `OLD_PKG_COMMIT` e `OLD_AMD64`);
3. Sicurezza dati → **Ripristino** → quel `.sfbak` → password del backup e **recovery key** (la master key è nuova) → **Ripristina e riavvia**.

Dettagli e altri casi: [ROLLBACK.md](ROLLBACK.md).

---

## 8. Disinstallare

Prima: **Scarica backup** e verifica di avere la recovery key. Con questi due puoi reinstallare e ripristinare tutto, anche su un altro server.

**Metodo A:** dalla home di Umbrel, clic destro (o pressione prolungata) su StreamForge → **Uninstall**. La disinstallazione **cancella** la cartella dati dell'app. Poi rimuovi il pacchetto copiato e l'immagine:

```bash
STORE=$(ls -d ~/umbrel/app-stores/getumbrel-umbrel-apps-github-* | head -1)
sudo rm -rf "$STORE/$APP" ~/streamforge-src
sudo docker image rm "$IMG"
```

**Metodo B:**

```bash
sudo docker rm -f streamforge
sudo docker image rm "$IMG"
```

I dati restano in `~/streamforge/data`. Cancellali solo se sei sicuro: è **irreversibile**.

```bash
sudo rm -rf ~/streamforge
```

---

## 9. Cosa riportare (senza segreti)

Copia la tabella, compilala e inviala. **Non** includere password, codice di configurazione, recovery key, URL completi degli overlay o file `.sfbak`.

| Voce | Risultato |
|---|---|
| Versione umbrelOS (P2) | |
| P1, P3–P7 | OK / output in caso di errore |
| P8, P9 | OK / output esatto dell'errore |
| P10 (`linux/amd64 versione=0.2.0 utente=node`) | |
| Metodo usato (A o B) e motivo | |
| A2–A3 o B: esito e tempo fino a `healthy` | |
| V1: riga "in ascolto" (con `version`) | |
| V2: dashboard, Diagnostica, accesso senza login bloccato | |
| V3: output di `smoke.mjs` (ms dell'evento) | |
| V4: overlay nel browser, evento visibile, riconnessione | |
| V5: `verify` dopo il riavvio dell'app / dopo `sudo reboot` | |
| V6: RAM e CPU a riposo, "Arresto completato" | |
| V7: Studio in OBS, effetti in OBS, OBS WebSocket, Twitch, GIPHY (esito di ciascuno) | |
| Errori: comando + output (ultime 50 righe di log) | |

Se qualcosa fallisce, non tentare soluzioni a caso: annota il comando e l'output esatto e fermati. L'app e i dati restano dove sono.
