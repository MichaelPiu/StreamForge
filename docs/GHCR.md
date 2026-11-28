# Immagine Docker privata su GHCR

> Stato: **0.1.0 pubblicata, privata** (2026-11-28), su autorizzazione del responsabile del progetto.

## Versioni pubblicate

| Tag | Commit | Run | Digest dell'indice (da usare nel compose) |
|---|---|---|---|
| `0.1.0` | `f5aaf4b` | [46185621844](https://github.com/MichaelPiu/StreamForge/actions/runs/46185621844) | `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` |

| Architettura | Digest dell'immagine | Dimensione |
|---|---|---|
| linux/amd64 | `sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939` | 193 MiB |
| linux/arm64 | `sha256:e4ca6d1c905e528dc8f7c9aa4f1a0e819d015cd7e4360fdb84779370cf0778f8` | 194 MiB |

- **Pacchetto:** `ghcr.io/michaelpiu/streamforge`. Pagina, visibile solo al proprietario: https://github.com/users/MichaelPiu/packages/container/package/streamforge (senza login risponde 404).
- **Riservatezza verificata due volte:**
  - dal workflow: lettura anonima del manifest → HTTP 401;
  - dal Mac di sviluppo, senza credenziali: token anonimo → 401, manifest del tag, dell'indice e delle due immagini → 401.
- **Non verificato direttamente:** l'impostazione "Private" nella pagina del pacchetto. Il token di `gh` sul Mac non ha lo scope `read:packages`. Il comportamento osservato (401 anonimo, 404 sulla pagina pubblica) è quello di un pacchetto privato.
- **Nessuna credenziale nell'immagine**, verificato da `container-test.sh` sull'immagine **pubblicata**, scaricata per digest, su entrambe le architetture:
  - nessun file `.key`, `.env`, `.db`, `.sfbak` o `.pem` (a parte i certificati CA di sistema);
  - nessuna variabile d'ambiente sensibile;
  - utente 1000;
  - smoke test, persistenza dopo `docker restart` e dopo SIGKILL, arresto pulito.

## Cosa viene pubblicato e dove

- Immagine: `ghcr.io/michaelpiu/streamforge:<versione>`, un indice multi-arch con `linux/amd64` e `linux/arm64`, costruito su runner nativi senza emulazione.
- Visibilità: **privata**.
  - Secondo la documentazione GitHub, un pacchetto nuovo nasce privato.
  - L'etichetta `org.opencontainers.image.source` collega il pacchetto al repository privato `MichaelPiu/StreamForge`, da cui eredita gli accessi.
  - Il workflow lo **verifica**: dopo il push chiede il manifest senza credenziali e **fallisce** se la lettura anonima riesce.
- Codice sorgente: non viene pubblicato. L'immagine contiene il server compilato, le interfacce compilate, LICENSE e THIRD_PARTY_NOTICES, mentre i sorgenti TypeScript restano fuori.

## Come si pubblica (solo il responsabile)

Percorso: GitHub → repository StreamForge → **Actions** → **Immagine Docker (GHCR privato)** → **Run workflow**.

| Campo | Prova (predefinito) | Pubblicazione |
|---|---|---|
| version | `0.1.0` (uguale a package.json) | `0.1.0` |
| publish | ☐ | ☑ |
| confirm | vuoto | `PUBBLICA PRIVATA` |

**Prova** (publish non spuntato): build nativa amd64 e arm64 e `container-test.sh` completo, senza alcun accesso a GHCR.

**Pubblicazione**, in quest'ordine:
1. La stessa prova.
2. Push delle due immagini per digest.
3. Creazione dell'indice con il tag di versione. Se il tag esiste già si ferma: **le versioni pubblicate non si sovrascrivono**.
4. Verifica che le piattaforme siano proprio `linux/amd64,linux/arm64`.
5. Verifica di riservatezza.
6. Pull per digest e nuovo `container-test.sh` su entrambe le architetture.

Il riepilogo del job riporta la riga da copiare nel compose di Umbrel:

```
image: ghcr.io/michaelpiu/streamforge:0.1.0@sha256:<digest>
```

Per ritirare una versione: GitHub → profilo → Packages → streamforge → versione → Delete. È un'operazione distruttiva e la fa solo il responsabile.

## Credenziali e permessi minimi

### In CI: nessuna credenziale salvata

| Job | Permessi del `GITHUB_TOKEN` | Perché |
|---|---|---|
| validate | `contents: read` | legge package.json |
| build | `contents: read`, `packages: write` | push per digest, **solo** se publish = true |
| publish | `packages: write` | crea l'indice con il tag |
| verify | `contents: read`, `packages: read` | pull dell'immagine pubblicata |

- **Il token:** il `GITHUB_TOKEN` è creato da GitHub per ogni job e scade alla fine del job. Non c'è nessun PAT e nessun segreto del repository.
- **Permessi:** a livello di workflow sono vuoti (`permissions: {}`), quindi ogni job ha solo quelli elencati sopra.
- **Avvio:** il workflow parte solo a mano, da `main`, e solo chi ha accesso in scrittura al repository può avviarlo. Non parte su push né su pull request.
- **Controllo del repository:** `persist-credentials: false` nel checkout, quindi il token non resta nella configurazione git del runner.
- **Approvazione obbligatoria:** un "environment" con revisori obbligatori non è disponibile per i repository privati sul piano GitHub attuale. La conferma testuale `PUBBLICA PRIVATA` ne fa le veci.

### Su Umbrel: una credenziale di sola lettura, temporanea

Umbrel deve scaricare un'immagine privata, quindi gli serve una credenziale. Il permesso minimo è:

- **Token classico** (Personal access token (classic)) con **solo** lo scope `read:packages`. Nessun altro scope: niente `repo`, niente `write:packages`.
- **Perché classico:** la documentazione di GitHub Packages indica che l'autenticazione al registro supporta solo token classici. Al momento della creazione conviene ricontrollare se GitHub ha aggiunto il supporto ai token fine-grained: sarebbero preferibili, perché si possono limitare a un solo pacchetto.
- **Scadenza:** breve, ad esempio 7 giorni per il test.
- **Nota:** "StreamForge Umbrel pull".

Regole:
1. Il token **non va mai** scritto in un file del repository StreamForge, del repository dello store (che è **pubblico**), in `docker-compose.yml` o in `umbrel-app.yml`.
2. Si inserisce solo sul server Umbrel, digitandolo una volta con `docker login --password-stdin` (procedura in [UMBREL_INSTALL.md](UMBREL_INSTALL.md)).
3. Docker lo salva in `/root/.docker/config.json` **codificato in base64, non cifrato**: chi ha accesso root a Umbrel può leggerlo. Per questo è di sola lettura e a scadenza breve, e si esegue `docker logout ghcr.io` appena l'immagine è scaricata.
4. Se il token finisce dove non deve: GitHub → Settings → Developer settings → Personal access tokens → **Delete**. Con il solo `read:packages`, il danno massimo è la lettura delle immagini dei tuoi pacchetti.

## Non verificato

- **Pubblicazione reale su GHCR:** non è stata fatta, perché manca l'autorizzazione.
- **Pull da Umbrel di un'immagine privata:** non provato, perché non ho accesso a un server Umbrel.
- **Come autentica i pull umbreld:** non ho trovato documentazione. La procedura in [UMBREL_INSTALL.md](UMBREL_INSTALL.md) scarica l'immagine prima dell'installazione proprio per non dipendere da questo dettaglio.
