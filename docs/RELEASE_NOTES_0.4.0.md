# StreamForge 0.4.0 — note di rilascio

> **Pubblicata il 2027-01-01.**
> - Codice: tag `v0.4.0` (commit `ba0fc05`), da cui è costruita l'immagine.
> - Immagine: `ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454` (linux/amd64, linux/arm64).
> - Pacchetto Umbrel con questo digest e documenti aggiornati: commit successivo su `main`, «chore(release): finalize StreamForge 0.4.0 distribution». Non cambia il codice dell'applicazione.
> - Dettaglio delle modifiche: [CHANGELOG](../CHANGELOG.md).

## In breve

- **Automazioni:** script JavaScript in una sandbox isolata; tentativi ripetuti senza doppi accrediti.
- **Community:** inventario virtuale, Shop con oggetti, comandi `!buy`, `!inv`, `!use`; punti per il tempo di permanenza e moltiplicatori.
- **Channel Points Twitch:** una ricompensa consegna un oggetto o avvia un'azione.
- **Recupero:** pagina per controllare e rilasciare ciò che un ripristino ha sospeso.
- **Desktop Bridge** per il PC e **plugin Stream Deck**, distribuiti a parte rispetto all'immagine Docker.
- **Overlay:** widget per ultimi riscatti, saldo punti e oggetti ricevuti.

Dopo l'aggiornamento restano spenti Community (se lo era), i collegamenti Channel Points e i nuovi comandi: li attivi tu.

## Prima di aggiornare: backup obbligatorio

1. Scarica un backup `.sfbak` e conservalo fuori da Umbrel.
2. Controlla di avere la recovery key, con stato «confermata».
3. Ad app ferma, copia la cartella dei dati con `keys/`: comandi in [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), sezione E.

L'aggiornamento applica sette migrazioni (quindici partendo dalla 0.2.0) e salva prima una copia in `data/backups/pre-migration-*.db`.

## Aggiornare

- **Umbrel:** App Store → il Community App Store già aggiunto → StreamForge → **Aggiorna**. Non disinstallare: la disinstallazione **cancella i dati**. Passo per passo: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), sezione E.
- **Docker:** sostituisci il riferimento dell'immagine con quello indicato sopra, conservando lo stesso volume dei dati.

## Tornare alla 0.3.0

Servono l'immagine 0.3.0 **e** i dati di prima dell'aggiornamento: la 0.3.0 non si avvia sul database della 0.4.0. Tutto ciò che è stato fatto dopo l'aggiornamento va perso. Procedura: [ROLLBACK.md](ROLLBACK.md), sezione F; comandi per Umbrel: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), sezione E4.

## Modifiche incompatibili e comportamenti cambiati

- **Ripristinare un backup revoca** sessioni, dispositivi Bridge, tutte le chiavi API e tutti i webhook in entrata. Dopo un ripristino vanno creati di nuovo e aggiornati nei programmi che li usano. **Aggiornare, invece, non revoca nulla.**
- Il ripristino spegne i collegamenti Channel Points e sospende il lavoro legato ai riscatti. Le altre esecuzioni in coda ripartono con limitazioni. Si gestisce tutto da **Recupero**.
- Rieseguire una simulazione produce un'altra simulazione, salvo richiesta esplicita di effetti reali.
- Un'automazione può cambiare lo stato di un riscatto Twitch solo se è quello che l'ha avviata.
- La voce nel browser chiede il consenso a ogni accensione.

| Caso | Esito |
|---|---|
| Automazioni e overlay della 0.3.0 nella 0.4.0 | restano validi |
| Automazioni con script, inventario o Channel Points nella 0.3.0 | rifiutate per intero, senza scritture |
| Backup della 0.3.0 nella 0.4.0 | ripristinabile, con le revoche descritte sopra |
| Backup della 0.4.0 nella 0.3.0 | rifiutato |

## Stato delle verifiche

Sul commit `ba0fc05`, con servizi simulati e dati sintetici.

| Verifica | Esito |
|---|---|
| Test automatici su Node 26.13.1 e 26.0.0 | 3046 su 3046 con ciascuna versione |
| Test nel browser (Playwright) con confronto visivo, amd64 e arm64 | 20 su 20 per architettura |
| Soak di 10 minuti, amd64 e arm64 | 12.000 eventi su 12.000 per architettura, nessun duplicato, nessuna consegna sospesa |
| Immagine pubblicata, amd64 e arm64 | avvio, persistenza, riavvio, arresto brutale e pulito, utente non root, nessun segreto nell'immagine |
| umbrelOS 2.0.2 **in container**, amd64 e arm64: aggiornamento dalla 0.3.0, riavvio, rollback, `.sfbak` | superato |
| umbrelOS su hardware reale | **non eseguito** |
| Twitch, YouTube, OBS, Desktop Bridge e Stream Deck reali | **non eseguiti** ([REAL_TESTS_PLAN_0.4.0.md](REAL_TESTS_PLAN_0.4.0.md)) |

## Limiti noti

- Un'automazione che contiene solo uno script si esporta con l'indicazione «richiede 0.3.0» invece di 0.4.0. La 0.3.0 rifiuta comunque l'intero file senza scrivere nulla.
- Nell'elenco dei riscatti i testi molto lunghi sono abbreviati con i puntini.
- Il trigger «file modificato» è elencato ma nessun componente lo produce.
- Nessuna garanzia di consegna unica attraverso un ripristino che cancella la storia successiva, né di rimborso automatico dei Channel Points.
- Il plugin Stream Deck non è nel Marketplace.

## Rinviato alla 0.4.1

MIDI completo, comandi vocali, motore vocale locale, StreamElements, Streamlabs, bot Discord, API esterna per il Loyalty, altre pagine dedicate. Kick in entrata richiede un URL pubblico.
