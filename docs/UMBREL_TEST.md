# Verifica su Umbrel OS: procedura manuale

> Stato al termine dello Sprint 1b: **NON VERIFICATO.** Nessun accesso a un server Umbrel durante lo sprint. L'immagine Docker è verificata su amd64 e arm64 in CI, ma questo **non** dimostra la compatibilità con Umbrel (app_proxy, permessi del volume, login di Umbrel). Ogni punto qui sotto va eseguito e annotato prima di dichiarare l'installazione verificata.

Tempo stimato: 45 minuti. Serve: accesso SSH al server Umbrel, il repository `umbrel-store-michaelpiu`, un PC in LAN con OBS (per il punto 9 vedi anche [OBS_TEST.md](OBS_TEST.md)).

## 0. Prerequisito: l'immagine pubblica

`ghcr.io/michaelpiu/streamforge:0.1.0@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` è pubblica: nessun token, nessuna compilazione. Installazione: [UMBREL_INSTALL.md](UMBREL_INSTALL.md).

- **Metodo A** (app caricata a mano, con app_proxy e login di Umbrel): valgono tutti i punti di questo documento, con i nomi indicati.
- **Metodo B** (container semplice): usa `streamforge` al posto di `michaelpiu-streamforge_web_1` e `~/streamforge/data` come cartella dati; salta i punti 3 e 5 (app_proxy e login di Umbrel).

## 1. Pacchetto dell'app (controllo statico, prima di copiarlo nello store)

| Punto | Atteso | Esito |
|---|---|---|
| `umbrel-app.yml`: `manifestVersion: 1`, `id: michaelpiu-streamforge`, `port: 3990` | Uguali allo schema di `michaelpiu-twitch-first-chat`, che funziona sullo stesso store | ☐ |
| `storage.dataRoot: data` e cartella `data/.gitkeep` nel pacchetto | Presenti (aggiunte nello Sprint 1b dopo il confronto con twitch-first-chat) | ☐ |
| `icon` | URL di `assets/icon.svg` (Scintilla), raggiungibile senza login | ☐ |
| `docker-compose.yml`: `APP_HOST: michaelpiu-streamforge_web_1`, `APP_PORT: 3990` | Il nome container deve corrispondere a `<id>_web_1` | ☐ |
| `PROXY_AUTH_WHITELIST: "/overlay/*,/overlay-assets/*,/ws/overlay"` | Solo le rotte dell'overlay sono senza login di Umbrel | ☐ |
| `image:` con digest | Sì, dopo il punto 0 | ☐ |

## 2. Installazione

1. Installazione: [UMBREL_INSTALL.md](UMBREL_INSTALL.md), Metodo A (pacchetto `deploy/umbrel/michaelpiu-streamforge/` caricato a mano). Lo store pubblico non è autorizzato.
2. Umbrel → App Store → store MichaelPiu → StreamForge → Installa.
3. Annotare: versione di umbrelOS (Impostazioni → Informazioni), architettura (`uname -m` via SSH), tempo di installazione.

| Controllo | Comando / azione | Atteso | Esito |
|---|---|---|---|
| Container avviato | `docker ps --filter name=michaelpiu-streamforge` | `web_1` e `app_proxy_1` "Up", web "(healthy)" entro 30 s | ☐ |
| Utente | `docker exec michaelpiu-streamforge_web_1 id` | `uid=1000` | ☐ |
| Architettura | `docker exec michaelpiu-streamforge_web_1 node -p process.arch` | `arm64` (Pi/ARM) o `x64` | ☐ |
| Volume scrivibile | `ls -la ~/umbrel/app-data/michaelpiu-streamforge/data` | `streamforge.db`, `keys/` di proprietà 1000; `keys/master.key` con permessi 600 | ☐ |
| Log puliti | `docker logs michaelpiu-streamforge_web_1` | "StreamForge in ascolto", nessun errore | ☐ |

## 3. Accesso alla dashboard e reverse proxy

| Controllo | Atteso | Esito |
|---|---|---|
| Aprire l'app dal launcher di Umbrel | Prima il login di Umbrel, poi quello di StreamForge | ☐ |
| Login con `admin` e la password mostrata da Umbrel | Dashboard aperta | ☐ |
| Indicatore "Live collegato" in basso a sinistra | Verde: il WebSocket `/ws/admin` passa attraverso app_proxy | ☐ |
| Creare un overlay | Nessun errore 403 "Origine non ammessa". **Se compare**: l'app_proxy riscrive `Host` senza `X-Forwarded-Host`; annotare gli header ricevuti (`LOG_LEVEL=debug`) e aprire un'issue | ☐ |
| URL dell'overlay mostrato | Inizia con l'indirizzo con cui si apre la dashboard (es. `http://umbrel.local:3990/overlay/events/…`) | ☐ |

## 4. Recovery key e backup su Umbrel

| Controllo | Atteso | Esito |
|---|---|---|
| Sicurezza dati → Genera la recovery key → salva → conferma | Stato "confermata" | ☐ |
| Scarica backup | File `.sfbak` scaricato attraverso app_proxy | ☐ |
| Ripristino dello stesso file (Sicurezza dati → Ripristino) | Riavvio automatico, nuovo login richiesto, dati presenti | ☐ |
| Caricamento di un backup grande (> 10 MB, se disponibile) | Nessun limite di dimensione imposto da app_proxy; altrimenti annotare il limite | ☐ |

## 5. Overlay senza login di Umbrel (whitelist)

Da un altro dispositivo in LAN, **in una finestra privata** (senza sessione Umbrel):

| Controllo | Atteso | Esito |
|---|---|---|
| Aprire l'URL dell'overlay con `?debug` | Pagina trasparente, stato "open" in basso | ☐ |
| Aprire `http://umbrel.local:3990/` | Richiede il login di Umbrel (la dashboard **non** è nella whitelist) | ☐ |
| Aprire `http://umbrel.local:3990/api/v1/events` | Login di Umbrel o 401, mai dati | ☐ |

## 6. Prova end-to-end dentro il container

Le API sono dietro il login di Umbrel, quindi la prova automatica si esegue via SSH. La password viene chiesta senza mostrarla e non va scritta nel comando:

```bash
C=michaelpiu-streamforge_web_1
read -r -p 'Utente StreamForge: ' SF_USERNAME; export SF_USERNAME
read -rs -p 'Password StreamForge: ' SF_PASSWORD; echo; export SF_PASSWORD
sudo --preserve-env=SF_USERNAME,SF_PASSWORD docker exec -e SF_USERNAME -e SF_PASSWORD "$C" node smoke.mjs
sudo --preserve-env=SF_USERNAME,SF_PASSWORD docker exec -e SF_USERNAME -e SF_PASSWORD "$C" node persistence-check.mjs write /data/sf-check.json
```

Il file di stato sta in `/data`, così sopravvive anche se il container viene ricreato.

## 7. Riavvio del container e persistenza

```bash
sudo docker restart "$C"
sudo --preserve-env=SF_USERNAME,SF_PASSWORD docker exec -e SF_USERNAME -e SF_PASSWORD "$C" node persistence-check.mjs verify /data/sf-check.json
```

Atteso: "Verifica di persistenza superata" (eventi presenti, solo l'evento perso recuperato, deduplicazione persistente). Ripetere con un riavvio dell'app dalla UI di Umbrel e con un riavvio dell'intero server, rieseguendo ogni volta `write` prima del riavvio. Alla fine:

```bash
sudo docker exec "$C" rm -f /data/sf-check.json; unset SF_PASSWORD SF_USERNAME
```

## 8. Arresto pulito e risorse

| Controllo | Comando | Atteso | Esito |
|---|---|---|---|
| Arresto | `docker stop michaelpiu-streamforge_web_1; docker logs --tail 5 michaelpiu-streamforge_web_1` | "Arresto completato" entro 10 s | ☐ |
| RAM/CPU a riposo | `docker stats --no-stream michaelpiu-streamforge_web_1` dopo 5 minuti di inattività con un overlay collegato | Annotare (obiettivo indicativo 180 MB) | ☐ |
| RAM dopo una raffica | 300 eventi di test dalla dashboard o con `measure.mjs` dal PC (con un tunnel SSH alla porta del container) | Annotare | ☐ |

## 9. OBS

Eseguire [OBS_TEST.md](OBS_TEST.md) usando l'URL dell'overlay di Umbrel.

## Da riportare nel report

Versione umbrelOS, hardware e architettura, esito di ogni riga, output di `smoke.mjs` e `persistence-check.mjs`, valori di `docker stats`, eventuali errori con i log.
