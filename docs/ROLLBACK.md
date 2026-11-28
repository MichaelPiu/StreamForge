# Procedura di rollback

> Stato: **parzialmente verificato.** Prima versione pubblicata: `0.1.0` (indice `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`). Il comportamento di StreamForge è verificato da test automatici: il blocco su un database più recente, i ripristini, le copie automatiche. **Non** sono verificati su un Umbrel reale i passi che passano per l'interfaccia di Umbrel e i percorsi delle cartelle su umbrelOS.

## Regole che rendono possibile il rollback

1. **Le versioni pubblicate non si sovrascrivono.** Il workflow rifiuta un tag già esistente, e il compose usa tag **e digest**. La versione precedente resta su GHCR e si recupera sempre con lo stesso digest. Non eliminare da GHCR una versione finché un'installazione la usa.
2. **Copia automatica prima di ogni migrazione.** Quando una nuova versione modifica il database, prima ne salva una copia in `data/backups/pre-migration-<data>.db` (test: `migrazioni`, in `core.test.ts`).
3. **Una versione vecchia non si avvia su un database aggiornato.** Se dopo un rollback dell'immagine il database contiene migrazioni sconosciute, StreamForge si ferma con un messaggio chiaro invece di scrivere dati incoerenti (test: `rollback: una versione vecchia non si avvia…`, in `core.test.ts`). Per questo al **rollback dell'immagine** va sempre abbinato il **ritorno ai dati di prima** (punto B).
4. **Un ripristino conserva i dati che sostituisce** in `data/backups/pre-restore-<data>/` (test in `backup.test.ts` e `restore-concurrency.test.ts`).

## Installazione di prova via SSH (0.1.0, fuori dallo store)

Vale per il container `streamforge-test` di [UMBREL_INSTALL.md](UMBREL_INSTALL.md). I dati stanno in `~/streamforge-test/data` e **non** vengono toccati da nessuno dei comandi sotto.

| Situazione | Cosa fare |
|---|---|
| Il container non parte o si comporta male | `sudo docker logs streamforge-test`, poi `sudo docker restart streamforge-test` |
| Tornare indietro da una versione successiva alla 0.1.0 | `sudo docker rm -f streamforge-test`, poi rilanciare il `docker run` del punto 3 con il digest della 0.1.0 (`sha256:65ebdae9…6170`), che resta disponibile perché le versioni non si sovrascrivono. Se la versione nuova aveva già aggiornato il database, la 0.1.0 si rifiuta di partire (ADR-033): prima ripristina i dati (punto B sotto, cartella `~/streamforge-test/data`) |
| Rimuovere la prova | `sudo docker rm -f streamforge-test`. I dati restano; per eliminarli, dopo aver scaricato un backup: `sudo rm -rf ~/streamforge-test` (**irreversibile**) |
| Liberare spazio | `sudo docker image rm ghcr.io/michaelpiu/streamforge@sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`. Per riscaricarla serve di nuovo il token di sola lettura |
| Ritirare la versione da GHCR | solo il responsabile: GitHub → Packages → streamforge → versione → Delete. Prima verificare che nessuna installazione la usi |

## Prima di ogni aggiornamento (2 minuti)

1. Dashboard → **Sicurezza dati** → **Scarica backup**. Conserva il file `.sfbak` fuori da Umbrel.
2. Controlla di avere la **recovery key** salvata (stato "confermata").
3. Annota il digest attuale: è la riga `image:` di `michaelpiu-streamforge/docker-compose.yml` nello store, che resta comunque nella cronologia git.

## A. La nuova versione non parte o non funziona: torna all'immagine precedente

Nello store `umbrel-store-michaelpiu`:

```bash
git log --oneline -- michaelpiu-streamforge/   # trova il commit dell'aggiornamento
git revert <commit>                             # rimette image e version precedenti
git push
```

Su Umbrel il rollback passa dall'interfaccia: lo store mostra la versione precedente. **NON VERIFICATO:** non è certo che Umbrel proponga un "aggiornamento" verso una versione più bassa. Se non lo fa, l'alternativa sicura è:
1. pubblicare la stessa immagine precedente (stesso digest) con un numero di versione più alto nel solo `umbrel-app.yml` (es. `0.1.2` che punta al digest di `0.1.0`);
2. aggiornare l'app da Umbrel.

Se l'immagine precedente non c'è più sul server, il pull richiede di nuovo il token di sola lettura ([UMBREL_INSTALL.md](UMBREL_INSTALL.md), punti 1, 2 e 5).

## B. Tornare ai dati di prima dell'aggiornamento

Serve se la nuova versione ha già modificato il database: la versione vecchia si rifiuta di partire, e nei log compare "Il database è stato aggiornato da una versione più recente".

**Strada consigliata, dalla dashboard:**
1. Avvia la versione che funziona.
2. Vai in Sicurezza dati → **Ripristino** → carica il `.sfbak` fatto prima dell'aggiornamento → conferma.

Questa strada non funziona finché la versione vecchia non parte: in quel caso usa la strada manuale.

**Strada manuale, via SSH, se la dashboard non parte:**

```bash
# 1. Ferma l'app da Umbrel (oppure: sudo docker stop michaelpiu-streamforge_web_1)
cd ~/umbrel/app-data/michaelpiu-streamforge/data        # percorso su umbrelOS: NON VERIFICATO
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
- Non rendere pubblica l'immagine per risolvere un problema di download senza approvazione.
