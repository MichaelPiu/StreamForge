# Guida operativa: StreamForge 0.1.0 sul Mac Pro 6,1 (umbrelOS, amd64)

> **Stato: NON VERIFICATO sul Mac Pro.**
> - **Già verificati, senza credenziali, su runner Linux amd64 nativi:** l'immagine e tutti i controlli della sezione 4 ([RELEASE_PUBLIC_0.1.0_REPORT.md](RELEASE_PUBLIC_0.1.0_REPORT.md)).
> - **Mai provati su umbrelOS:** i passi che passano per Umbrel (`umbreld client`, cartelle dello store, interfaccia). Sono segnati con **[non verificato]**.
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

Sul Mac Pro, Docker sceglie da solo l'immagine amd64 `sha256:2f2059573d98…7939` dal digest dell'indice fissato nello store. Dopo l'installazione:
- l'app corrisponde al Metodo A (container `michaelpiu-streamforge_web_1`);
- le verifiche delle sezioni 1 (P1–P7) e 4 valgono identiche;
- le sezioni 3A/3B servono solo se lo store non funziona.

Procedura completa e risultati della prova su umbrelOS: [UMBREL_STORE_RELEASE_REPORT.md](UMBREL_STORE_RELEASE_REPORT.md).

## 0. Cosa installerai

| | Valore |
|---|---|
| Immagine | `ghcr.io/michaelpiu/streamforge`, **pubblica**: nessun login e nessuna compilazione |
| Versione | `0.1.0` |
| **Digest linux/amd64 (quello che userai)** | `sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939` |
| Digest dell'indice multi-arch, solo per riferimento | `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` |
| Pacchetto Umbrel, fissato a un commit | `MichaelPiu/StreamForge` @ `e17e78f65dc0ccd6d9768553e6f2a9e5cca861d0`, cartella `deploy/umbrel/michaelpiu-streamforge/` |
| Porta | 3990, **solo in rete locale** |

**Perché il digest amd64:**
- È immutabile: identifica byte per byte l'immagine verificata, e nessuno può cambiarla senza cambiare il digest. Docker controlla il digest a ogni download.
- Il tag `latest` invece può spostarsi: questa guida non lo usa mai.

**Variabili da incollare all'inizio di ogni sessione SSH.** Tutti i comandi della guida le usano:

```bash
AMD64=sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939
IMG=ghcr.io/michaelpiu/streamforge@$AMD64
PKG_COMMIT=e17e78f65dc0ccd6d9768553e6f2a9e5cca861d0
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
| P5 | Memoria (StreamForge usa ~100–200 MB) | `free -h` | almeno 512 MB in `available` |
| P6 | Porta 3990 libera | `sudo ss -ltnp \| grep ':3990 '` | **nessun output** |
| P7 | Registro GHCR raggiungibile | `curl -s -o /dev/null -w '%{http_code}\n' https://ghcr.io/v2/` | `401` (risponde, quindi è raggiungibile) |
| P8 | `umbreld client` disponibile **[non verificato]** | `sudo umbreld client apps.list.query >/dev/null && echo OK` | `OK` |
| P9 | Cartella dello store ufficiale **[non verificato]** | `ls -d ~/umbrel/app-stores/getumbrel-umbrel-apps-github-*` | un percorso |

**P10: scarica e controlla l'immagine amd64** (vale per entrambi i metodi):

```bash
sudo docker pull "$IMG"
sudo docker image inspect "$IMG" --format '{{.Os}}/{{.Architecture}} versione={{index .Config.Labels "org.opencontainers.image.version"}} utente={{.Config.User}}'
```

Atteso: `linux/amd64 versione=0.1.0 utente=node`.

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
sudo sed -i "s#image: ghcr.io/michaelpiu/streamforge:0.1.0@sha256:[0-9a-f]\{64\}#image: ghcr.io/michaelpiu/streamforge:0.1.0@$AMD64#" "$STORE/$APP/docker-compose.yml"
grep -n 'image: ghcr' "$STORE/$APP/docker-compose.yml"
```

Atteso: una riga che termina con `@sha256:2f2059573d98…7939`.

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

Atteso: `PRONTA`, poi l'immagine che termina con `@sha256:2f2059573d98…7939` e `stato=healthy`.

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

Atteso: l'immagine che termina con `@sha256:2f2059573d98…7939` e `stato=healthy`. Subito dopo l'avvio può risultare `starting`: riprova dopo 20 s.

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
- una riga "StreamForge in ascolto" con `"version":"0.1.0"`.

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

1. Dashboard → **Overlay** → crea un overlay → **Copia** l'URL.
2. Sul Mac, apri l'URL in una finestra privata aggiungendo `?debug` in fondo. Atteso: pagina trasparente con lo stato **open** in basso.
3. Dashboard → **Evento di test** → **Invia evento di test**. Atteso: l'alert compare nella finestra dell'overlay entro un secondo.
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

## 6. Aggiornare a una versione futura

Oggi l'unica versione è la 0.1.0. Quando ne uscirà una nuova, il suo **digest amd64** sarà in [GHCR.md](GHCR.md). Nei comandi sotto, `<NUOVO_DIGEST_AMD64>` e `<NUOVA_VERSIONE>` sono segnaposti da sostituire.

**Prima di aggiornare:**
1. Dashboard → Sicurezza dati → **Scarica backup**. Questo backup, fatto con la 0.1.0, è quello che userai per un eventuale rollback.
2. Controlla che la recovery key risulti "confermata".
3. Annota il digest in uso: `sudo docker inspect "$C" --format '{{.Config.Image}}'`.

**Metodo B:**

```bash
NEW=ghcr.io/michaelpiu/streamforge@<NUOVO_DIGEST_AMD64>
sudo docker pull "$NEW"
sudo docker rm -f streamforge
sudo docker run -d --name streamforge --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge/data:/data "$NEW"
```

Il `SETUP_TOKEN` non serve più: l'account esiste già. Dopo l'aggiornamento ripeti V1, V3 e V4.

**Metodo A [non verificato]:**
1. Ripeti A1 con il commit della nuova versione (indicato nel suo report).
2. Ripeti A2 con il nuovo digest amd64 al posto di `$AMD64`.
3. Esegui:
   ```bash
   sudo umbreld client apps.update.mutate --appId $APP
   ```
4. Ripeti V1, V3 e V4.

---

## 7. Rollback alla 0.1.0 tramite digest immutabile

La 0.1.0 resta su GHCR e non verrà mai sovrascritta: il digest `sha256:2f2059573d98…7939` scarica sempre la stessa immagine, senza credenziali.

**Cosa può succedere:** se la versione più recente ha già aggiornato il database, la 0.1.0 si rifiuta di partire con il messaggio "Il database è stato aggiornato da una versione più recente". È una protezione voluta (ADR-033): non scrive dati incoerenti. In quel caso, insieme all'immagine vanno riportati indietro anche i **dati** (passo R2).

### R1. Metodo B

```bash
sudo docker rm -f streamforge
sudo docker run -d --name streamforge --restart unless-stopped --init \
  --user 1000:1000 --stop-timeout 10 -p 3990:3990 \
  -v ~/streamforge/data:/data "$IMG"
sleep 20; sudo docker inspect streamforge --format '{{.Config.Image}} stato={{.State.Health.Status}}'; sudo docker logs --tail 20 streamforge
```

- Atteso: digest `…2f2059573d98…7939`, `healthy`, log con `"version":"0.1.0"`.
- Se il log dice "aggiornato da una versione più recente", esegui R2 con `D=~/streamforge/data`, poi `sudo docker restart streamforge`.

### R1. Metodo A **[non verificato]**

Umbrel avvia l'app dalla copia installata in `~/umbrel/app-data/$APP`. Prova 1: rimetti lì il digest della 0.1.0.

```bash
sudo umbreld client apps.stop.mutate --appId $APP
sudo sed -i "s#image: ghcr.io/michaelpiu/streamforge:[^ ]*#image: ghcr.io/michaelpiu/streamforge:0.1.0@$AMD64#" ~/umbrel/app-data/$APP/docker-compose.yml
grep -n 'image: ghcr' ~/umbrel/app-data/$APP/docker-compose.yml
sudo umbreld client apps.start.mutate --appId $APP
sleep 20; sudo docker inspect "$C" --format '{{.Config.Image}} stato={{.State.Health.Status}}'
```

- Atteso: digest `…2f2059573d98…7939` e `healthy`.
- Se il log dice "aggiornato da una versione più recente", esegui R2 con `D=~/umbrel/app-data/$APP/data`, poi `sudo umbreld client apps.restart.mutate --appId $APP`.
- Ricopia anche il pacchetto 0.1.0 nello store (A1 e A2 con `PKG_COMMIT` della sezione 0), così Umbrel non proporrà l'aggiornamento come già installato.

**Prova 2, la strada più sicura**, se la Prova 1 non funziona. Usa solo funzioni di StreamForge verificate dai test:
1. Disinstalla l'app da Umbrel (sezione 8). Questo **cancella** i dati, quindi serve il backup `.sfbak` fatto **prima** dell'aggiornamento.
2. Reinstalla la 0.1.0 con A1–A4.
3. Dashboard → Sicurezza dati → **Ripristino** → il `.sfbak` fatto prima dell'aggiornamento → password del backup e **recovery key** (dopo la reinstallazione la master key è nuova) → **Ripristina e riavvia**.

### R2. Riportare i dati a prima dell'aggiornamento (solo se la 0.1.0 rifiuta il database)

A ogni migrazione StreamForge salva automaticamente una copia del database in `backups/pre-migration-<data>.db`. La procedura **non cancella nulla**: il database sostituito viene spostato in `backups/rollback-<ora>/`.

Imposta `D` come indicato in R1, ferma l'app, poi:

```bash
sudo ls -1 "$D/backups/" | grep pre-migration
```

Scegli la copia **più recente** e mettila nella variabile:

```bash
PRE=pre-migration-<data>.db
```

```bash
ASIDE="$D/backups/rollback-$(date +%s)"; sudo mkdir -p "$ASIDE"
for f in streamforge.db streamforge.db-wal streamforge.db-shm; do [ -e "$D/$f" ] && sudo mv "$D/$f" "$ASIDE/"; done
sudo cp "$D/backups/$PRE" "$D/streamforge.db"
sudo chown 1000:1000 "$D/streamforge.db" && sudo chmod 600 "$D/streamforge.db"
```

Non toccare la cartella `keys/`. Riavvia e ripeti V1 e V3.

**In alternativa,** se la 0.1.0 è già avviata: Sicurezza dati → **Ripristino** con il `.sfbak` fatto prima dell'aggiornamento.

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
| P10 (`linux/amd64 versione=0.1.0 utente=node`) | |
| Metodo usato (A o B) e motivo | |
| A2–A3 o B: esito e tempo fino a `healthy` | |
| V1: riga "in ascolto" (con `version`) | |
| V2: dashboard, Diagnostica, accesso senza login bloccato | |
| V3: output di `smoke.mjs` (ms dell'evento) | |
| V4: overlay nel browser, evento visibile, riconnessione | |
| V5: `verify` dopo il riavvio dell'app / dopo `sudo reboot` | |
| V6: RAM e CPU a riposo, "Arresto completato" | |
| Errori: comando + output (ultime 50 righe di log) | |

Se qualcosa fallisce, non tentare soluzioni a caso: annota il comando e l'output esatto e fermati. L'app e i dati restano dove sono.
