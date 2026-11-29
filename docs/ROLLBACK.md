# Procedura di rollback

> Stato: **parzialmente verificato.** Versioni pubblicate: `0.2.0` (indice `sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`, dal 2026-11-29) e `0.1.0` (indice `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`, dal 2026-11-28).
>
> **Rollback 0.2.0 → 0.1.0 verificato in umbrelOS 2.0.2 containerizzato** (amd64 e arm64, workflow `umbrel-update.yml`): installazione della 0.1.0 dallo store, aggiornamento con `umbreld`, ritorno al pacchetto 0.1.0 con `apps.update.mutate` (umbreld lo accetta anche se la versione è più bassa), la 0.1.0 si ferma sul database migrato come previsto, ripristino della copia pre-migration (punto B, strada manuale), dati di prima dell'aggiornamento presenti. Comandi pronti per il Mac Pro: [INSTALL_MACPRO.md](INSTALL_MACPRO.md), sezione 7. Il comportamento di StreamForge è verificato da test automatici: il blocco su un database più recente, i ripristini, le copie automatiche. **Non** sono verificati su un Umbrel reale i passi che passano per l'interfaccia di Umbrel e i percorsi delle cartelle su umbrelOS.

## Regole che rendono possibile il rollback

1. **Le versioni pubblicate non si sovrascrivono.** Il workflow rifiuta un tag già esistente, e il compose usa tag **e digest**. La versione precedente resta su GHCR e si recupera sempre con lo stesso digest. Non eliminare da GHCR una versione finché un'installazione la usa.
2. **Copia automatica prima di ogni migrazione.** Quando una nuova versione modifica il database, prima ne salva una copia in `data/backups/pre-migration-<data>.db` (test: `migrazioni`, in `core.test.ts`).
3. **Una versione vecchia non si avvia su un database aggiornato.** Se dopo un rollback dell'immagine il database contiene migrazioni sconosciute, StreamForge si ferma con un messaggio chiaro invece di scrivere dati incoerenti (test: `rollback: una versione vecchia non si avvia…`, in `core.test.ts`). Per questo al **rollback dell'immagine** va sempre abbinato il **ritorno ai dati di prima** (punto B).
4. **Un ripristino conserva i dati che sostituisce** in `data/backups/pre-restore-<data>/` (test in `backup.test.ts` e `restore-concurrency.test.ts`).

## Installazione manuale su Umbrel

Per il Mac Pro 6,1 i comandi pronti da copiare, con il digest amd64 della 0.1.0, sono in [INSTALL_MACPRO.md](INSTALL_MACPRO.md), sezione 7.

Vale per i due metodi di [UMBREL_INSTALL.md](UMBREL_INSTALL.md). L'immagine è pubblica: riscaricare una versione precedente non richiede credenziali.

| Situazione | Metodo A (app caricata a mano, dati in `~/umbrel/app-data/michaelpiu-streamforge/data`) | Metodo B (container `streamforge`, dati in `~/streamforge/data`) |
|---|---|---|
| Non parte o si comporta male | `sudo umbreld client apps.logs.query --appId michaelpiu-streamforge`, poi `…apps.restart.mutate…` | `sudo docker logs streamforge`, poi `sudo docker restart streamforge` |
| Tornare alla 0.1.0 da una versione successiva | ricopiare il pacchetto della 0.1.0: in A1 usare `git clone https://github.com/MichaelPiu/StreamForge.git streamforge-src && git -C streamforge-src checkout <commit della 0.1.0>` (il commit è nel report [RELEASE_PUBLIC_0.1.0_REPORT.md](RELEASE_PUBLIC_0.1.0_REPORT.md)), poi A2 e `sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge`. umbreld accetta l'"aggiornamento" verso una versione più bassa da `umbreld client` (verificato in umbrelOS containerizzato; dall'interfaccia **non verificato**) | `sudo docker rm -f streamforge`, poi il `docker run` di B2 con il digest della 0.1.0 (senza `SETUP_TOKEN`) |
| La 0.1.0 si rifiuta di partire ("aggiornato da una versione più recente", ADR-033) | prima riporta i dati a com'erano (punto B sotto), poi riavvia | come per il Metodo A, nella cartella `~/streamforge/data` |
| Rimuovere | disinstallazione da Umbrel: **cancella i dati**. Prima scarica un backup | `sudo docker rm -f streamforge`: i dati restano; `sudo rm -rf ~/streamforge` è **irreversibile** |
| Ritirare una versione da GHCR | solo il responsabile: GitHub → Packages → streamforge → versione → Delete. Prima verificare che nessuna installazione la usi: le installazioni fissate per digest non potrebbero più riscaricarla | |

## Prima di ogni aggiornamento (2 minuti)

1. Dashboard → **Sicurezza dati** → **Scarica backup**. Conserva il file `.sfbak` fuori da Umbrel.
2. Controlla di avere la **recovery key** salvata (stato "confermata").
3. Annota il digest attuale: è la riga `image:` di `deploy/umbrel/michaelpiu-streamforge/docker-compose.yml` (Metodo A) o dell'ultimo `docker run` (Metodo B). Le versioni pubblicate sono elencate in [GHCR.md](GHCR.md).

## A. Installazione dal Community App Store: torna all'immagine precedente

Nel repository dello store:

```bash
git log --oneline -- michaelpiu-streamforge/   # trova il commit dell'aggiornamento
git revert <commit>                             # rimette image e version precedenti
git push
```

Su Umbrel il rollback passa dall'interfaccia: lo store mostra la versione precedente. **NON VERIFICATO dall'interfaccia:** non è certo che Umbrel proponga un "aggiornamento" verso una versione più bassa; da `umbreld client apps.update.mutate` funziona (verificato in umbrelOS containerizzato). Se non lo fa, l'alternativa sicura è:
1. pubblicare la stessa immagine precedente (stesso digest) con un numero di versione più alto nel solo `umbrel-app.yml` (es. `0.1.2` che punta al digest di `0.1.0`);
2. aggiornare l'app da Umbrel.

Se l'immagine precedente non c'è più sul server, Umbrel la riscarica senza credenziali: l'immagine è pubblica.

## B. Tornare ai dati di prima dell'aggiornamento

Serve se la nuova versione ha già modificato il database: la versione vecchia si rifiuta di partire, e nei log compare "Il database è stato aggiornato da una versione più recente".

**Strada consigliata, dalla dashboard:**
1. Avvia la versione che funziona.
2. Vai in Sicurezza dati → **Ripristino** → carica il `.sfbak` fatto prima dell'aggiornamento → conferma.

Questa strada non funziona finché la versione vecchia non parte: in quel caso usa la strada manuale.

**Strada manuale, via SSH, se la dashboard non parte:**

```bash
# 1. Ferma l'app (Metodo A: sudo umbreld client apps.stop.mutate --appId michaelpiu-streamforge; Metodo B: sudo docker stop streamforge)
cd ~/umbrel/app-data/michaelpiu-streamforge/data        # Metodo A (percorso su umbrelOS: NON VERIFICATO); Metodo B: cd ~/streamforge/data
ls backups/                                             # scegli il pre-migration-<data>.db giusto
ASIDE=backups/rollback-$(date +%s); sudo mkdir -p "$ASIDE"
sudo mv streamforge.db streamforge.db-wal streamforge.db-shm "$ASIDE"/ 2>/dev/null
sudo cp backups/pre-migration-<data>.db streamforge.db
sudo chown 1000:1000 streamforge.db && sudo chmod 600 streamforge.db
# 2. Avvia l'app con l'immagine precedente
```

- **Non tocca le chiavi:** la cartella `keys/` resta com'è, perché la copia pre-migration è cifrata con la stessa master key.
- **Nulla viene cancellato:** il database sostituito resta in `backups/rollback-<ora>/`.

## C. Un ripristino di backup ha dato un risultato sbagliato

Il database e le chiavi in uso prima del ripristino sono in `data/backups/pre-restore-<data>/`. Per tornare indietro:

```bash
# App ferma. Dalla cartella data/:
mkdir -p backups/undo-restore
sudo mv streamforge.db* backups/undo-restore/
sudo cp backups/pre-restore-<data>/streamforge.db* .
# Solo se il ripristino veniva da un'ALTRA installazione (in pre-restore c'è master.key):
sudo cp backups/pre-restore-<data>/master.key keys/master.key
sudo cp backups/pre-restore-<data>/recovery.json keys/recovery.json 2>/dev/null
sudo chown -R 1000:1000 . && sudo chmod 600 streamforge.db* keys/*
```

Al riavvio tutte le sessioni vanno rifatte. Gli URL degli overlay tornano quelli di prima del ripristino.

## D. Disinstallazione

**Attenzione:** disinstallare l'app da Umbrel cancella la sua cartella dati, cioè eventi, overlay, chiavi e copie automatiche. Prima di disinstallare scarica un backup `.sfbak` e verifica di avere la recovery key: con questi due si reinstalla e si ripristina tutto, anche su un altro server.

## Cosa NON fare

- Non cancellare `data/keys/`: senza master key, e senza recovery key, i segreti cifrati non sono recuperabili.
- Non copiare un database di un'altra installazione senza le sue chiavi: usa il ripristino da `.sfbak`.
