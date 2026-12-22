# Inventario degli oggetti virtuali

> **Stato:** sviluppato per la 0.4.0, **non ancora pubblicato**. La 0.3.0 non lo contiene. Le prove su UmbrelOS, su Docker e con piattaforme di streaming realmente collegate non sono state eseguite: vedi [INVENTORY_FINAL_CAMPAIGN.md](INVENTORY_FINAL_CAMPAIGN.md).

Gli spettatori possono possedere oggetti virtuali (pozioni, chiavi, trofei), ottenerli con i punti o da un'automazione e usarli in chat. Gli oggetti sono **solo virtuali**: non si comprano con denaro, non si vendono e non si riconvertono in punti (D-72).

L'inventario fa parte del modulo facoltativo **Community**, spento finché non lo attivi nella pagina **Moduli**. Le scelte di progetto sono in [DECISIONS.md](DECISIONS.md), D-64–D-79. Nomi, utenti e codici degli esempi sono inventati.

## Per iniziare

1. Attiva **Community** in **Moduli**.
2. In **Community → Inventario** crea un oggetto, per esempio «Pozione».
3. In **Community → Shop** crea un premio che consegna l'oggetto.
4. In **Community → Panoramica** scegli **Installa i comandi**. I comandi arrivano **disattivati**.
5. In **Comandi e timer** attiva `!buy`, `!inv` e `!use`.

## Catalogo

| Campo | Significato |
|---|---|
| Nome | Unico, senza distinguere maiuscole e spazi ripetuti. Non può finire con uno spazio e un numero («Anno 2024»), perché `!use` lo leggerebbe come quantità |
| Durata | Facoltativa. Vale solo per le assegnazioni successive |
| Massimo per utente | 0 = limite generale di 1.000.000 |
| Trasferibile | Spento per impostazione predefinita |

| Stato | Assegnare, acquistare, usare, trasferire | Consultare, revocare |
|---|---|---|
| Attivo | sì | sì |
| Disattivato | no | sì |
| Archiviato | no | sì |

Un oggetto non si elimina: si archivia. L'archiviazione è rifiutata se un premio lo cita. Un oggetto archiviato continua a occupare il suo nome e uno dei 300 posti del catalogo.

## Quantità, lotti e scadenze

- Le unità con la stessa scadenza formano un **lotto**. Lo stesso oggetto può avere più lotti.
- La scadenza è un istante preciso: a quell'ora il lotto **non** è più utilizzabile.
- Si consuma prima ciò che scade prima (FEFO). Le unità senza scadenza si usano per ultime.
- **Posseduti** e **utilizzabili** possono differire, per esempio se l'oggetto è disattivato.
- Nessun timer elimina i lotti scaduti: smettono subito di contare e vengono registrati alla prima modifica di quell'oggetto per quell'utente, oppure all'avvio.

Esempio: 2 pozioni che scadono oggi, 3 che scadono domani e 1 permanente. `!use pozione 4` consuma le 2 di oggi e 2 di domani.

## Assegnare, consumare, revocare

Dal profilo di uno spettatore, in **Community → Spettatori**. Servono un motivo (3–300 caratteri) e una conferma.

| Operazione | Effetto | Fa partire automazioni |
|---|---|---|
| Assegna | Aggiunge da 1 a 10.000 unità. Non è un acquisto: non addebita punti | no |
| Consuma | Usa l'oggetto per conto dell'utente | sì |
| Revoca | Toglie unità come correzione. Vale anche per oggetti disattivati e utenti bloccati | no |

Ogni operazione resta nella **cronologia**, che non si modifica e non si elimina.

### Se la risposta si perde

Se la connessione cade durante una rettifica, la dashboard mostra **Esito incerto**. Scegli **Riprova la stessa richiesta**: se era già stata eseguita, il server restituisce l'esito originale senza ripeterla. La dashboard non riprova da sola.

- La richiesta si conserva nella scheda del browser e sopravvive a un ricaricamento. Si elimina a esito chiarito, al logout o al cambio di account.
- **Abbandonare** la richiesta non annulla un'operazione già registrata. Controlla prima la cronologia.
- «Inventario occupato» significa che non è successo nulla: riprova la stessa richiesta.
- Il motivo è conservato in chiaro nel browser fino al chiarimento: non scriverci dati riservati.

## Premi dello Shop e conferma

Un premio di tipo «oggetti» consegna da 1 a 5 oggetti diversi. L'acquisto avviene solo in chat, in due passaggi:

```text
anna:  !buy scrigno
bot:   @anna «Scrigno» costa 40 punti: Pozione ×2. Non rimborsabile. Conferma entro 2 min: !buy Scrigno conferma EsempioCodice_01
anna:  !buy scrigno conferma EsempioCodice_01
```

- **Prima della conferma non si addebita nulla** e nulla è prenotato: se nel frattempo il premio si esaurisce, la conferma viene rifiutata.
- Il codice è casuale (96 bit), vale 120 secondi e solo per quello spettatore, su quella piattaforma, per quel premio. Una nuova offerta per lo stesso premio annulla la precedente.
- Se prezzo o contenuto cambiano, serve una nuova conferma.
- Addebito, riscatto e consegna avvengono insieme oppure per niente.
- Ripetere una conferma riuscita non compra una seconda volta.
- **Un riavvio di StreamForge annulla le offerte in attesa**, non gli acquisti completati.
- **Dopo la consegna il premio non è rimborsabile.** Per correggere un errore un amministratore può revocare gli oggetti e rettificare i punti, con due operazioni separate. Queste correzioni non restituiscono scorte.

La dashboard non acquista per conto degli spettatori: per regalare un oggetto usa **Assegna**.

## Comandi di chat

| Comando | Cosa fa | Attesa per utente |
|---|---|---|
| `!inv` | Elenca gli oggetti utilizzabili di chi scrive | 10 s |
| `!use <nome> [quantità]` | Consuma da 1 a 100 unità, 1 se non indicato | 5 s |
| `!buy <premio>` | Mostra l'offerta, o riscatta un premio tradizionale | — |

- Le risposte non superano **200 caratteri**. `!inv` riassume con «+N altri». Un'offerta non viene mai accorciata: se non ci sta, è rifiutata. Usa nomi brevi per premi e oggetti.
- Ognuno agisce solo sul proprio inventario. Lo stesso nome su Twitch, YouTube e Kick corrisponde a tre inventari distinti.

## Automazioni

| Azione | Risultato negli argomenti |
|---|---|
| Assegna oggetto (`community.give_item`) | `itemOk`, `itemDuplicate`, `itemError`, `itemQuantity`, `inventoryItemName` |
| Consuma oggetto (`community.use_item`) | `useOk`, `useDuplicate`, `useError`, `itemQuantity` |
| Trasferisci oggetto (`community.transfer_item`) | `itemTransferOk`, `itemTransferDuplicate`, `itemTransferError` |
| Leggi inventario (`community.get_inventory`) | `<prefisso>Text`, `<prefisso>Count`, `<prefisso>N`, `<prefisso>NQuantity` |
| Controlla possesso (`community.has_item`) | `hasItem`, `itemQuantity` |

`community.chat_inv` e `community.chat_use` servono ai comandi `!inv` e `!use`: leggono il mittente dal messaggio originale, non da un parametro.

**Trigger «Oggetto dell'inventario usato»** (`community_item_used`), con filtro facoltativo per oggetto. Parte solo per un consumo riuscito: mai per assegnazioni, acquisti, revoche, trasferimenti o scadenze. Fornisce `userKey`, `sourcePlatform`, `itemId`, `usedItemName`, `usedQuantity`, `usedRemaining` e `usedOpId`. Nelle azioni collegate indica l'utente con `%userKey%` (per esempio `twitch:anna`), così la piattaforma è quella giusta.

**Trasferimenti:** esistono solo come azione. Richiedono un oggetto trasferibile, stessa piattaforma, un destinatario già noto e al massimo 100 unità. La scadenza dei lotti si conserva. In un'azione che gli spettatori possono avviare, lascia come mittente chi ha scritto: un mittente preso dal testo permetterebbe di spostare gli oggetti di altri.

Le azioni che usano l'inventario si esportano con versione minima **0.4.0**; la 0.3.0 non le importa.

## Permessi

| Ruolo | Consultare | Catalogo e premi | Rettifiche |
|---|---|---|---|
| Proprietario, amministratore | sì | sì | sì |
| Moderatore | sì | no | no |

I moderatori possono consegnare o rimborsare i riscatti tradizionali in attesa. Il controllo è nel server; la dashboard nasconde soltanto i comandi non permessi.

## API interne

Riservate alla dashboard: richiedono la sessione e, per le modifiche, il token CSRF. Non fanno parte dell'API esterna e possono cambiare.

| Rotta | Permesso |
|---|---|
| `GET /api/v1/community/inventory-items` | `community:read` |
| `PUT /api/v1/community/inventory-items/:id` (`new` per creare) · `DELETE` (archivia) | `community:write` |
| `GET /api/v1/community/profiles/:user/inventory` | `community:read` |
| `GET /api/v1/community/profiles/:user/inventory/:itemId/lots` | `community:read` |
| `POST /api/v1/community/profiles/:user/inventory/adjust` | `community:adjust` |
| `GET /api/v1/community/inventory/moves` | `community:read` |

**Idempotenza:** ogni rettifica porta un `requestId`. Ripetere la stessa richiesta restituisce l'esito originale con `duplicate: true`; lo stesso `requestId` con parametri diversi, o da un altro operatore, dà `conflict` senza effetti. Anche consumi in chat, acquisti e azioni delle automazioni hanno una chiave, generata dal server.

La **creazione** di un oggetto non ha una chiave: se la risposta si perde, ricarica il catalogo prima di riprovare. Il nome unico impedisce comunque un doppione.

## Backup e ritorno alla 0.3.0

- Il backup `.sfbak` comprende catalogo, lotti, cronologia, riscatti ed esiti già registrati. Le offerte in attesa non ci sono.
- La 0.3.0 **non si avvia** su un database della 0.4.0. Per tornare indietro servono l'immagine precedente e i dati di prima dell'aggiornamento: [ROLLBACK.md](ROLLBACK.md), sezione F. Prima di aggiornare scarica un backup.

## Limiti noti

- Se StreamForge si ferma nell'istante tra un consumo e la pubblicazione del suo evento, l'automazione collegata può non partire. Il consumo resta registrato.
- Riportando indietro l'orologio del server, i lotti scaduti ma non ancora registrati tornano utilizzabili.
- Le pagine di un elenco lunghissimo di lotti sono lette in momenti diversi e possono riflettere modifiche intermedie.
- Due schede dello stesso amministratore non sono del tutto isolate per le rettifiche da chiarire.
- Chiudere con la X la finestra di un oggetto o di un premio scarta le modifiche senza avviso.
- Non c'è un portale per gli spettatori.
- Lettori di schermo e browser diversi da quello integrato usato nello sviluppo non sono stati provati.
