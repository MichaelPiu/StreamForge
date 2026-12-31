# StreamForge 0.4.0 — note di rilascio

> **Candidata, non pubblicata.** Non esistono ancora un tag `v0.4.0` né un'immagine GHCR 0.4.0: l'ultima versione installabile dallo store è la 0.3.0.
> - Funzioni bloccate dal 2026-12-30 (D-95), base: commit `fd87e82`.
> - Dettaglio delle modifiche: [CHANGELOG](../CHANGELOG.md).
> - Percorso fino alla pubblicazione: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md).

## In breve

- **Automazioni:** script JavaScript in una sandbox isolata; tentativi ripetuti senza doppi accrediti.
- **Community:** inventario virtuale, Shop con oggetti, comandi `!buy`, `!inv`, `!use`; punti per il tempo di permanenza e moltiplicatori.
- **Channel Points Twitch:** una ricompensa consegna un oggetto o avvia un'azione.
- **Recupero:** pagina per controllare e rilasciare ciò che un ripristino ha sospeso.
- **Desktop Bridge** per il PC e **plugin Stream Deck**, distribuiti a parte rispetto all'immagine Docker.
- **Overlay:** widget per ultimi riscatti, saldo punti e oggetti ricevuti.

Dopo l'aggiornamento restano spenti Community (se lo era), i collegamenti Channel Points e i nuovi comandi: li attivi tu.

## Prima di aggiornare

1. Scarica un backup `.sfbak` e conservalo fuori da Umbrel.
2. Controlla di avere la recovery key.
3. Copia `keys/` ([ROLLBACK.md](ROLLBACK.md), «Prima di ogni aggiornamento»).

L'aggiornamento applica sette migrazioni (quindici partendo dalla 0.2.0) e salva prima una copia in `data/backups/pre-migration-*.db`. **Per tornare alla 0.3.0 servono i dati di prima dell'aggiornamento:** la 0.3.0 non si avvia sul database della 0.4.0 ([ROLLBACK.md](ROLLBACK.md), sezione F).

## Comportamenti cambiati

- **Ripristinare un backup revoca** sessioni, dispositivi Bridge, tutte le chiavi API e tutti i webhook in entrata. Dopo un ripristino vanno creati di nuovo e aggiornati nei programmi che li usano. **Aggiornare, invece, non revoca nulla.**
- Il ripristino spegne i collegamenti Channel Points e sospende il lavoro legato ai riscatti. Le altre esecuzioni in coda ripartono con limitazioni. Si gestisce tutto da **Recupero**.
- Rieseguire una simulazione produce un'altra simulazione, salvo richiesta esplicita di effetti reali.
- Un'automazione può cambiare lo stato di un riscatto Twitch solo se è quello che l'ha avviata.
- La voce nel browser chiede il consenso a ogni accensione.

## Compatibilità

| Caso | Esito |
|---|---|
| Automazioni e overlay della 0.3.0 nella 0.4.0 | restano validi |
| Automazioni con script, inventario o Channel Points nella 0.3.0 | rifiutate per intero, senza scritture |
| Backup della 0.3.0 nella 0.4.0 | ripristinabile, con le revoche descritte sopra |
| Backup della 0.4.0 nella 0.3.0 | rifiutato |

## Stato delle verifiche

| Verifica | Stato |
|---|---|
| Test automatici del server, della dashboard e del plugin, con servizi simulati | eseguiti in locale (macOS ARM64) |
| Aggiornamento 0.3.0 → 0.4.0 e 0.2.0 → 0.4.0, rollback, `.sfbak` | eseguiti in locale con il codice vero dei due tag, su dati sintetici e senza Docker |
| Immagini Docker linux/amd64 e linux/arm64 | costruite e provate in CI: avvio, persistenza, riavvio, arresto |
| umbrelOS 2.0.2 **in container**, amd64 e arm64: aggiornamento dalla 0.3.0, riavvio, rollback, `.sfbak` | superato in CI su dati sintetici |
| Test nel browser (Playwright) e immagini di riferimento dei tre widget nuovi | **non eseguiti** |
| umbrelOS su hardware reale (Mac Pro) | **non eseguito** |
| Twitch, YouTube, OBS, Desktop Bridge e Stream Deck reali | **non eseguiti** ([REAL_TESTS_PLAN_0.4.0.md](REAL_TESTS_PLAN_0.4.0.md)) |

## Limiti noti e rinvii

Nel [CHANGELOG](../CHANGELOG.md), sezioni «Limiti noti» e «Rinviato alla 0.4.1».
