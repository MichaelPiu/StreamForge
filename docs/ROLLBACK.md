# Procedura di rollback

> Stato: **parzialmente verificato.** Versioni pubblicate: `0.4.0` (indice `sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454`, dal 2027-01-01), `0.3.0` (indice `sha256:4cf2d7aa7d80c9680932b264eb94061c51cb2cf5fdb73e53d872e14254a535ff`, dal 2026-12-04), `0.2.0` (indice `sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`, dal 2026-11-29) e `0.1.0` (indice `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`, dal 2026-11-28).
>
> **Rollback 0.2.0 → 0.1.0 verificato in umbrelOS 2.0.2 containerizzato** (amd64 e arm64, workflow `umbrel-update.yml`): installazione della 0.1.0 dallo store, aggiornamento con `umbreld`, ritorno al pacchetto 0.1.0 con `apps.update.mutate` (umbreld lo accetta anche se la versione è più bassa), la 0.1.0 si ferma sul database migrato come previsto, ripristino della copia pre-migration (punto B, strada manuale), dati di prima dell'aggiornamento presenti. Comandi pronti per il Mac Pro: [INSTALL_MACPRO.md](INSTALL_MACPRO.md), sezione 7. Il comportamento di StreamForge è verificato da test automatici: il blocco su un database più recente, i ripristini, le copie automatiche. **Non** sono verificati su un Umbrel reale i passi che passano per l'interfaccia di Umbrel e i percorsi delle cartelle su umbrelOS.

> **0.3.0 → 0.2.0 (R2, D-60):** procedura completa nella sezione [E](#e-rollback-dalla-030-alla-020). Ogni caso dichiarato lì ha un test che lo prova; i casi senza prova sono elencati come tali. La 0.3.0 è pubblicata dal 2026-12-04.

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

1. Dashboard → **Sicurezza dati** → **Scarica backup** (dalla 0.3.0 chiede la password dell'account). Conserva il file `.sfbak` fuori da Umbrel.
2. Controlla di avere la **recovery key** salvata (stato "confermata").
3. Copia la cartella delle chiavi (serve se dopo l'aggiornamento ruoti la master key, sezione E3): dalla cartella `data/`, `sudo cp -a keys backups/keys-prima-di-<versione>`. Contiene la master key: resta nella cartella dati, non copiarla altrove senza cifrarla.
4. Annota il digest attuale: è la riga `image:` di `deploy/umbrel/michaelpiu-streamforge/docker-compose.yml` (Metodo A) o dell'ultimo `docker run` (Metodo B). Le versioni pubblicate sono elencate in [GHCR.md](GHCR.md).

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

- **Prima controlla `restore/`:** se contiene `pending.json` o `finalize.json`, fermati e leggi la sezione [F5](#f5-marker-di-ripristino-nella-cartella-restore).
- **Non tocca le chiavi:** la cartella `keys/` resta com'è, perché la copia pre-migration è cifrata con la stessa master key.
- **Nulla viene cancellato:** il database sostituito resta in `backups/rollback-<ora>/`.

## C. Un ripristino di backup ha dato un risultato sbagliato

Il database e le chiavi in uso prima del ripristino sono in `data/backups/pre-restore-<data>/`.

**Dalla 0.4.0, prima controlla `data/restore/`:** se contiene `pending.json` o `finalize.json` il ripristino non è concluso e questa procedura non va usata (sezione [F5](#f5-marker-di-ripristino-nella-cartella-restore)).

Per tornare indietro:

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

## E. Rollback dalla 0.3.0 alla 0.2.0

> **Vale anche per la 0.2.1**, che ha lo stesso schema della 0.2.0 (10 migrazioni) e la correzione di sicurezza dei pacchetti overlay: è la versione consigliata a cui tornare. Nei passi qui sotto, «0.2.0» vale anche per «0.2.1». Dalla 0.3.0 il download del backup chiede la password dell'account.

Dalla 0.3.0 alla 0.2.0 il database cambia: 8 migrazioni additive (`automation/0003_priority_trace`, `automation/0004_versions_drafts_templates`, `automation/0005_points_ledger`, `community/0001_init`, `core/0010_module_settings`, `creator/0001_init`, `moderation/0001_init`, `soundboard/0001_init`). La 0.2.0 non parte su un database migrato. Chiavi, backup e migrazioni funzionano nella 0.3.0 con lo stesso codice della 0.2.0 (nessuna differenza rispetto al tag `v0.2.0` in `core/security`, `core/backup.ts`, `core/db/migrate.ts`; in `modules/security` cambia solo la richiesta della password per scaricare il backup, non il formato del file né il ripristino).

**Come è provato.**
- **«0.2.0 vera»**: `scripts/upgrade-check.mjs` con la 0.2.0 compilata dal tag. Gira in locale con processi (`upgrade-local.mjs`) e in umbrelOS containerizzato su amd64 e arm64 (`umbrel-update.yml`).
- **«vitest»**: `apps/server/test/r2-rollback.test.ts`, con lo stesso codice di chiavi e backup riavviato sulla stessa cartella dati.

### E1. Prima dell'aggiornamento

I passi di «Prima di ogni aggiornamento», tutti e quattro: backup `.sfbak`, recovery key confermata, copia di `keys/`, digest.

**Integrità del backup.** Il controllo completo del `.sfbak` avviene quando lo carichi in Sicurezza dati → Ripristino: decifratura, `PRAGMA integrity_check`, migrazioni conosciute. La sola intestazione è letta al caricamento; il resto prima di sostituire qualsiasi cosa. Il file in sé non è verificabile senza caricarlo.

### E2. Rollback

1. **Immagine Docker e versione precedente.** Rimetti la 0.2.0 (sezione A o tabella iniziale; digest `sha256:9822d740…5006`). La 0.2.0 si ferma con «Il database è stato aggiornato da una versione più recente» e non modifica il database migrato (0.2.0 vera: impronta del database identica prima e dopo).
2. **Database e migrazioni.** Scegli una delle due strade.

   **a. Copia pre-migration** (sezione B, strada manuale). Il database torna esattamente a prima dell'aggiornamento: stesse 10 migrazioni della 0.2.0, `integrity_check` ok, azioni, trigger, code, esecuzioni in attesa, globali, contatori e punti identici. Provato con la 0.2.0 vera.

   **b. Copia pre-migration mancante o inutilizzabile.**
   - Metti da parte i file `streamforge.db*`, lasciando `keys/` dov'è.
   - Avvia la 0.2.0: parte su un database nuovo e riconosce la stessa master key.
   - Accedi con la password dell'app.
   - Vai in Sicurezza dati → Ripristino, carica il `.sfbak` di E1 e conferma con la password. È riconosciuto come «stessa installazione» e non chiede la recovery key.
   - Il server si riavvia da solo e i dati sono quelli del backup.

   Provato con la 0.2.0 vera e con vitest.
3. **Ripristino del `.sfbak` dopo il rollback (facoltativo).** Anche dopo la strada **a** puoi caricare il `.sfbak` di E1. I dati tornano quelli del momento del backup, e quanto fatto dopo il rollback sparisce. Ciò che sostituisce resta in `backups/pre-restore-<data>/`. Provato con la 0.2.0 vera.
4. **Cartella `keys/` e master key.**
   - Se dopo l'aggiornamento **non** hai ruotato la master key, non toccare nulla.
   - Se l'hai ruotata, vedi E3.
5. **Configurazione cifrata** (token degli overlay, credenziali delle integrazioni): segue la master key. Con le chiavi giuste è leggibile così com'era prima dell'aggiornamento.
6. **Controllo finale del servizio.**
   - `/healthz` risponde `{"status":"ok"}`.
   - Login riuscito.
   - Sicurezza dati: stato «pronto», non «bloccato».
   - Diagnostica: versione `0.2.0`.
   - Overlay in OBS: gli URL sono quelli di prima.

   I primi quattro punti sono provati con la 0.2.0 vera. Gli URL degli overlay sono provati con vitest.

### E3. Master key o recovery key cambiate dopo l'aggiornamento

| Cosa hai fatto sulla 0.3.0 | Dopo la strada **a** | Come recuperare | Provato |
|---|---|---|---|
| Niente sulle chiavi | pronto | — | 0.2.0 vera |
| **Sostituito la recovery key** («Sostituisci») | pronto: stessa master key | in Sicurezza dati la recovery key risulta da rifare: generane una nuova | vitest |
| **Ruotato la master key** («Ruota la master key»), con o senza nuova recovery key | **bloccato** («la master key non corrisponde»). La recovery key **non** sblocca: la sua busta è ormai per la chiave nuova | 1) app ferma; `keys/` attuale messa da parte; la copia di E1 (`backups/keys-prima-di-<versione>`) rimessa come `keys/`; avvio → pronto, segreti leggibili. 2) Senza quella copia: Ripristino del `.sfbak` di E1 con la **recovery key di allora** → pronto, stessa master key di prima, segreti leggibili | vitest |
| Ruotato la master key, **senza** copia di `keys/` e **senza** recovery key nel backup | bloccato; il `.sfbak` risulta non ripristinabile | solo «Scarta i segreti»: gli URL degli overlay cambiano (vanno ricopiati in OBS), le integrazioni vanno ricollegate; eventi, overlay, azioni e account restano | vitest |

### E4. Cosa si perde

- **Tutto ciò che è stato fatto dopo l'aggiornamento non è nella copia pre-migration né nel backup precedente.** Le seguenti assenze sono provate con la 0.2.0 vera:
  - versioni e bozze delle azioni, macro, template utente;
  - moderazione (regole, livelli di fiducia, registro);
  - registro dei punti, Community, Soundboard;
  - Creator Tools;
  - azioni importate o modificate.
- **Per non perdere le automazioni create sulla 0.3.0**, prima del rollback esportale «per la 0.2.0» (Import / Export → Automazioni). Restano fuori, ed elencate, quelle che la 0.2.0 eseguirebbe in modo diverso; vedi CHANGELOG, R1. La 0.2.0 vera rifiuta per intero l'esportazione completa (versione 2) senza scrivere nulla, e importa quella per la 0.2.0 con le azioni identiche.
- **Overlay creati sulla 0.3.0**: esportali come `.sf-overlay` e reimportali nella 0.2.0. Le funzioni M5 vanno perse, come dichiarato all'esportazione. Provato con la 0.2.0 vera.

### E5. Non provato (da sapere)

- **Cartella `data/files/`** (file letti e scritti dalle azioni):
  - non è nel `.sfbak` (il backup contiene il solo database);
  - il rollback non la tocca;
  - nessun test la copre.
- **Token di Twitch rinnovati sulla 0.3.0**: dopo la strada **a** torna il token di prima dell'aggiornamento, che Twitch potrebbe aver già invalidato. In quel caso ricollega Twitch. Non provato: nessun account Twitch reale nei test.
- **Interfaccia di Umbrel per il ritorno alla versione precedente**: come in sezione A, verificata solo da `umbreld client`.
- **Mac Pro reale**: nessuna prova. Le prove sono in umbrelOS containerizzato e in locale.

## F. Rollback dalla 0.4.0 alla 0.3.0

> La 0.4.0 è pubblicata dal 2027-01-01. Comandi pronti per Umbrel: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), sezione E4. «0.3.0 vera» indica il codice del tag `v0.3.0` eseguito in locale su un database temporaneo. «umbrelOS in container» indica l'immagine 0.3.0 pubblicata, dentro umbrelOS 2.0.2 in CI (amd64 e arm64), **non** un Umbrel reale.

**Regola:** servono l'immagine 0.3.0 **e** i dati di prima dell'aggiornamento. Cambiare solo l'immagine non basta: la 0.4.0 aggiunge sette migrazioni e la 0.3.0 si rifiuta di avviarsi, anche con Community spento.

### F1. Prima dell'aggiornamento
Come in E1: scarica un `.sfbak`, verifica di avere la recovery key e copia `keys/`.

### F2. Dopo l'aggiornamento, per tornare indietro
1. Esporta ciò che vuoi conservare. Le automazioni che usano l'inventario richiedono la 0.4.0 e non si possono importare nella 0.3.0.
2. Ferma l'app. Se `data/restore/` contiene `pending.json` o `finalize.json`, **non proseguire** (F5). Altrimenti rimetti l'immagine 0.3.0 con il suo digest (sezione A).
3. Rimetti la copia `backups/pre-migration-<data>.db` creata dall'aggiornamento (sezione B, strada manuale), oppure ripristina il `.sfbak` di F1.
4. Avvia e controlla come in E2, punto 6; la versione mostrata deve essere `0.3.0`.

| Caso | Provato |
|---|---|
| Aggiornamento: punti, registro, premi, riscatti, profili, overlay e account identici; copia pre-migration presente | 0.3.0 vera |
| La 0.3.0 si ferma su un database 0.4.0 e non lo modifica | 0.3.0 vera |
| La 0.3.0 riparte dalla copia pre-migration con i dati di prima | 0.3.0 vera |
| Ritorno alla 0.3.0 con il `.sfbak` precedente, dopo la copia pre-migration o su un database nuovo con la stessa `keys/` | 0.3.0 vera |
| Master key ruotata dopo l'aggiornamento (E3): con la copia pre-migration i segreti risultano bloccati; il `.sfbak` di F1 con la recovery key di allora li riporta a «pronto» | 0.3.0 vera |
| Un `.sfbak` della 0.4.0 e un'automazione con script sono rifiutati dalla 0.3.0, senza scrivere nulla | 0.3.0 vera |
| `.sfbak` della 0.3.0 ripristinato sulla 0.4.0: dati identici, chiavi API e webhook revocati | 0.3.0 vera |
| Aggiornamento diretto 0.2.0 → 0.4.0 e ritorno alla 0.2.0 (sezione E) | 0.2.0 vera |
| Aggiornamento, riavvio, ritorno alla 0.3.0 con la copia pre-migration e con il `.sfbak`, anche su un database nuovo con la stessa `keys/` | umbrelOS in container |
| Rollback dall'interfaccia di Umbrel; Mac Pro e hardware reale | **no** |

Prove ripetibili: `SF_OLD_VERSION=0.3.0 SF_BASE_SERVER_DIR=<build del tag v0.3.0>/apps/server node scripts/upgrade-local.mjs`, anche con `SF_ROTATE=1`.

### F3. Cosa si perde
Tutto ciò che è stato fatto dopo l'aggiornamento, compresi catalogo, inventari, cronologia e acquisti di oggetti. Anche i punti tornano quelli della copia: chi ha comprato oggetti riavrà i punti spesi e non avrà gli oggetti.

### F4. Vietato
Non cancellare righe da `schema_migrations` per far partire la 0.3.0: addebiterebbe i premi «oggetti» senza consegnarli e, salvandoli, ne perderebbe la configurazione.

### F5. Marker di ripristino nella cartella `restore/`

Dalla 0.4.0 un ripristino si conclude in due tempi: `pending.json` indica un backup da applicare, `finalize.json` un backup applicato a cui mancano
le revoche di sessioni e dispositivi Bridge, oppure solo la rimozione del file. Con l'app ferma, controlla la cartella **prima di ogni downgrade**.

- **Le versioni precedenti non riconoscono `finalize.json`:** lo ignorano, senza avvisare e senza applicare le revoche mancanti.
- **Se una versione precedente si avvia, il ripristino non è per questo concluso.** Di norma la 0.3.0 rifiuta un database della 0.4.0 (D-74, invariata).
  Un backup della 0.3.0 appena ripristinato e non ancora migrato, però, ha uno schema che la 0.3.0 accetta: partirebbe con le vecchie sessioni e i
  vecchi dispositivi ancora validi.
- **Se c'è un marker, rimanda il downgrade:** riavvia la stessa versione che ha preparato il ripristino e lascia che lo concluda. Prosegui solo quando
  l'app è partita e i due file non ci sono più.
- **Rimettere a mano un altro database** (sezioni B e C) con un marker presente può bloccare l'avvio: il marker appartiene a un altro ripristino.
- **Un marker danneggiato o incoerente blocca l'avvio di proposito.** Non è un guasto da aggirare.
- **Non eliminare, svuotare o modificare i marker.** Il server partirebbe senza le protezioni.
- **Non esiste ancora una procedura amministrativa validata** per un marker danneggiato o che non corrisponde. In quel caso tieni l'app ferma e conserva
  l'intera cartella `data/`.

Questi punti derivano dal codice e dai test della 0.4.0 in sviluppo. L'avvio della 0.3.0 con un `finalize.json` presente non è stato provato.

## Cosa NON fare

- Non cancellare `data/keys/`: senza master key, e senza recovery key, i segreti cifrati non sono recuperabili.
- Non eliminare i file nella cartella `data/restore/` per far partire l'app: vedi [F5](#f5-marker-di-ripristino-nella-cartella-restore).
- Non copiare un database di un'altra installazione senza le sue chiavi: usa il ripristino da `.sfbak`.
