# Punti canale Twitch

## Flusso

1. Twitch invia la notifica EventSub `channel.channel_points_custom_reward_redemption.add`
   (WebSocket; nessun URL pubblico necessario).
2. StreamForge la deduplica (id del messaggio) e la salva nell'Event Bus come evento
   `channel_points` con `rewardId`, `rewardTitle`, `rewardCost`, `redemptionId`, testo dello
   spettatore.
3. Il trigger **Riscatto punti canale** (filtri per id o titolo) avvia l'azione collegata.
4. L'azione sceglie GIF e suono (o fa una ricerca con il testo dello spettatore), accoda
   l'effetto, l'overlay lo riproduce, la cronologia registra l'esecuzione.

## Autorizzazioni

Device Code Flow con il Client ID di un'applicazione **Public** registrata dall'utente su
dev.twitch.tv. Permessi usati per i punti canale: `channel:read:redemptions`,
`channel:manage:redemptions` (più quelli di chat e degli altri eventi, elencati nella pagina
Integrazioni).

## Ricompense esistenti e create da StreamForge

- **Esistenti** (create da Twitch o da altri strumenti): si collegano per titolo o id; StreamForge
  le riceve ma **Twitch non permette di cambiarne lo stato**: i riscatti restano da gestire nella
  coda di Twitch.
- **Create da StreamForge** (Effetti interattivi → Punti canale → “Crea su Twitch”, anche con
  testo dello spettatore): marcate “gestita da StreamForge”; con l'opzione attiva, il riscatto
  viene **completato** (FULFILLED) se l'effetto entra in coda e **annullato** (CANCELED, punti
  restituiti) se è rifiutato (cooldown, coda piena, termine bloccato…).
- Sub-action: “Completa/rimborsa riscatto” e “Abilita/pausa ricompensa”.

## Identità e provenienza dei riscatti (in sviluppo per la 0.4.0)

> Basi interne, non presenti nelle versioni pubblicate. I collegamenti tra ricompense e Community si
> possono solo configurare con le API interne: **non sono operativi**, non si possono attivare e quindi non
> consegnano oggetti; non aggiornano Twitch. Decisioni: D-80…D-91 in `DECISIONS.md`.

- **Identità canonica**: `(platform, broadcaster_id, redemption_id)` (D-81).
- **Canale**: alla ricezione, `broadcaster_user_id` della notifica viene salvato nell'evento come
  `broadcasterId`. Se manca o non è un id Twitch valido (solo cifre) il campo si omette; non si usa mai
  al suo posto l'account collegato.
- **Istante del riscatto**: `redeemed_at` della notifica viene salvato com'è in `redeemedAt`, solo se è un
  istante UTC RFC 3339. Se manca si omette; l'ora di ricezione (`occurredAt`) non lo sostituisce mai.
- **Dati autorevoli**: il motore conserva un riferimento all'evento di avvio e
  `engine.provenance(ctx)` rilegge i dati dall'Event Bus.

  | Stato | Significato |
  |---|---|
  | `event` con `redemption` e `broadcasterId` | riscatto autentico, identità canonica completa |
  | `event` con `redemption`, `broadcasterId: null` | riscatto autentico, canale non disponibile |
  | `event` con `redemption: null` | evento originale che non è un riscatto Twitch valido |
  | `derived` | evento prodotto da StreamForge, anche se la catena nasce da un riscatto |
  | `none` | avvio diretto: manuale, API, debugger, premio dello Shop |
  | `unverified` | provenienza non dimostrabile |

  Solo il primo caso può autorizzare una consegna, e solo se l'evento contiene anche l'istante del riscatto.
- **Argomenti informativi**: `%broadcasterId%`, `%rewardId%`, `%redemptionId%` e gli altri servono alle
  automazioni, si possono riscrivere e non provano nulla.
- **Azioni figlie, macro, tentativi, Riesegui e riavvio** conservano l'evento originale. Riesegui di un
  riscatto autentico resta autentico: chi consegnerà dovrà deduplicare per identità canonica (vedi sotto).
- **Cambio account**: un evento ricevuto per un canale resta di quel canale anche se poi se ne collega
  un altro.
- **Eventi precedenti**: senza canale salvato, `broadcasterId` resta `null`. Nessuna ricostruzione.

## Argomenti e metadati del motore (in sviluppo per la 0.4.0)

Regola: **gli argomenti descrivono, il motore autorizza.** Chi ha avviato un'esecuzione, da quale evento nasce, la chiave
che impedisce di ripetere un'operazione e la posizione nella catena sono metadati del motore. Nessun argomento li può
fornire o cambiare.

| Metadato | Da dove viene | Si conserva in |
|---|---|---|
| identità | evento di avvio, avvio diretto o esecuzione di origine | tentativi, ripresa, Riesegui, azioni figlie, eventi derivati |
| evento di avvio | riferimento scritto dal motore, riletto dall'Event Bus | tentativi, ripresa, Riesegui, azioni figlie |
| chiave di idempotenza | id del primo tentativo | tentativi e ripresa; Riesegui e azioni accodate ne hanno una nuova |
| catena causale | motore | tentativi, ripresa, azioni figlie, eventi derivati; Riesegui ne inizia una nuova |

Azioni in linea, macro, condizioni e rami paralleli condividono i metadati dell'esecuzione che li contiene.

### Debugger

Gli argomenti del debugger arrivano dal client. Come per l'avvio manuale e l'API, all'ingresso si scartano le chiavi che
iniziano con `__`, sia nella riga salvata sia nell'esecuzione. Prima la riga era pulita, ma l'esecuzione usava ancora
identità e chiave di idempotenza inviate dal client.

- Un'esecuzione del debugger è sempre un avvio diretto **amministrativo**, senza evento, con una propria chiave.
- Il filtro vale solo a quell'ingresso: le variabili `__…` create dentro un'automazione e le righe salvate non cambiano.
- Simulazione ed effetti reali, permessi richiesti e argomenti ordinari restano quelli di prima.
- Le operazioni amministrative legittime (Inventory, riscatti con `%rewardId%` e `%redemptionId%`) funzionano come prima.

### Evento autorevole ed `eventId`

L'evento usato per decidere è solo quello del riferimento del motore. L'argomento `%eventId%` è **informativo**: resta
visibile nella cronologia, ma `community.chat_use` e `community.chat_inv` non lo usano mai. Un avvio diretto non ha quindi
un evento, nemmeno se l'argomento ne indica uno vero.

### Piattaforma dell'identità

L'identità di uno spettatore è `piattaforma:login`, con la piattaforma assegnata dal server all'evento. Il campo
`sourcePlatform` conta solo negli eventi interni che il server ricava da un messaggio di chat: `command`,
`command_cooldown` e `moderation_match`. Non basta che la piattaforma sia `system`. Un evento personalizzato dell'API con un
utente vale `custom:login`, qualunque piattaforma dichiari; l'argomento `%platform%` resta informativo.

### Esecuzioni già salvate

Nessuna riga viene riscritta e non ci sono migrazioni.

| Riga creata da | Comportamento |
|---|---|
| 0.3.0 | non contiene questi metadati. Nata da un evento: identità e provenienza non verificabili. Avvio manuale o API: amministrativo |
| versioni di sviluppo della 0.4.0 | l'identità salvata si conserva. Senza riferimento all'evento, `eventId` non lo sostituisce: `chat_use` e `chat_inv` rifiutano |
| versione attuale | metadati scritti solo dal motore |

**Limiti residui**

- Una riga di sviluppo può contenere un'identità ricevuta dal client del debugger, o ricavata da `sourcePlatform` di un evento
  dell'API. Non si può distinguere con certezza da una legittima: Riesegui la conserva. Le versioni pubblicate non ne creano.
- `%userLogin%`, `%platform%` e simili restano scrivibili per progetto: le sotto-azioni che assegnano punti od oggetti a un
  utente scelto li usano come destinatario, non come prova di chi agisce.
- **Riesegui di una simulazione avvia un'esecuzione reale.** La riga non registra che era una simulazione. È un problema
  separato, **non corretto**. Requisito: una simulazione non deve diventare un'esecuzione con effetti reali senza una scelta esplicita.

**Verificato** con motore, Event Bus e SQLite reali su file temporanei e integrazioni simulate
(`p4-debugger-identity.test.ts`): le due modalità del debugger, chiavi indipendenti, tentativi, ripresa, Riesegui, azioni figlie,
macro, eventi derivati, righe storiche ricostruite, rifiuti di Inventory e CP9. **Garanzia di progetto, non dimostrata
da una prova esaustiva**: che nessun produttore interno futuro scriva `sourcePlatform` da un dato esterno nei tre eventi elencati.

## Consegna all'inventario e registro (in sviluppo per la 0.4.0)

> Il meccanismo esiste ma **resta inerte**: consegna solo per un collegamento attivo, e nessuna API permette
> di attivarne uno (`enabled: true` è rifiutato). I wrapper generati restano provvisori: spenti, e se accesi
> a mano falliscono senza consegnare.

### Acquisizione

Tutti i percorsi passano da `ChannelRewardDelivery`. Quello operativo è la sotto-azione
`community.channel_reward`, con `engine.provenance(ctx)`; esiste anche un ingresso da un evento del bus
(`fromEvent`), oggi usato solo dai test: nessun ascoltatore è collegato.

Un riscatto nuovo si registra solo se: la provenienza è autentica e completa, l'evento non è di prova, esiste
un collegamento all'inventario non archiviato per **quello stesso canale e quella stessa ricompensa**, il
collegamento è attivo e il riscatto non è precedente ad `active_since` (l'istante esatto è compreso).
`active_since` è l'orologio di StreamForge, `redeemedAt` quello di Twitch: uno scarto tra i due orologi
sposta il confine di altrettanto.

### Una sola consegna

- Il registro ha una riga per identità canonica. La chiave dell'inventario è
  `cprw:<piattaforma>:<canale>:<riscatto>` (al massimo 113 caratteri su 200, mai troncata): non dipende da
  collegamento, azione, nodo o esecuzione. La deduplicazione del bus per `sourceId` non cambia.
- Notifiche doppie, nodi o azioni diversi, nuovi tentativi, Riesegui, riavvio, modifica, archiviazione e
  ricreazione del collegamento portano quindi alla stessa consegna.
- Trovare la chiave non basta: si confrontano tipo, autore, riferimento, spettatore, oggetto, quantità,
  durata e movimenti. Se coincidono la consegna è riconosciuta; altrimenti è un conflitto, senza altre
  consegne e senza correzioni.

### Configurazione applicata

All'acquisizione la riga fissa collegamento, ricompensa e, in `applied`, tipo, oggetto, quantità, durata e
opzioni. Non cambia più. Non contiene testo dello spettatore, token o risposte di Twitch.

**Durata (D-92).** All'acquisizione si fissa la durata **effettiva**: quella del collegamento se indicata,
altrimenti quella del catalogo in quel momento. Attenzione a `expiresInSec: null`:

- nel **collegamento** significa «durata del catalogo»;
- in **`applied`** significa solo «senza scadenza».

La scadenza parte dalla **consegna riuscita**: un tentativo fallito non consuma la durata. Si calcola una
volta e resta nell'operazione. Le modifiche successive a catalogo o collegamento non cambiano nulla.

Per questo `InventoryService.grant()` distingue tre richieste: durata omessa (TTL attuale del catalogo, come
sempre), numero di secondi, `null` (senza scadenza qualunque sia il catalogo). `null` è ammesso solo per i
servizi interni: `community.give_item`, chat e API non lo possono chiedere. Ha un'impronta propria; quelle
delle richieste già esistenti non cambiano, quindi le operazioni storiche restano riconoscibili.

### Atomicità

Riga del registro, operazione, movimento, saldo e passaggio a `delivered` stanno in una sola transazione
SQLite; l'assegnazione dell'inventario vi partecipa con un savepoint. Un errore imprevisto annulla tutto,
acquisizione compresa.

### Stati locali

| Stato | Significato | Passaggi |
|---|---|---|
| `received` | registrato, non consegnato (`errorCode`: `busy`, `configuration_error` o un'incoerenza) | a `delivered` o `rejected` |
| `delivered` | consegnato, con `op_id` | definitivo |
| `rejected` | rifiuto certo: `disabled`, `not_found`, `limit`, `blocked` | definitivo; il recupero manuale non esiste ancora |
| `started` | riservato ai collegamenti a un'azione | non usato |

Se il collegamento viene spento o archiviato, un riscatto `received` resta fermo: nessuna ripresa automatica.

Gli errori restano separati (D-92):

- **rifiuto definitivo**: l'inventario dice no allo spettatore; la riga diventa `rejected`;
- **condizione temporanea**: si può ripetere;
- **errore di configurazione**: la richiesta non è valida (es. scadenza oltre il massimo). Non è un rifiuto
  dello spettatore: la riga resta `received`;
- **conflitto di integrità**: registro e inventario non coincidono. Nessuna correzione e nessuna revoca;
- **errore inatteso**: annulla tutto e fa fallire il nodo.

Stato salvato e risposta al chiamante sono distinti: se lo spettatore viene bloccato dopo la consegna, la riga
resta `delivered`, ma al chiamante l'esito non si mostra.

I campi remoti restano `unknown` e senza intenzioni: StreamForge non ha chiesto né visto nulla.

### Sotto-azione `community.channel_reward`

Nessun parametro. Un esito negativo si legge dagli argomenti e non fa fallire il nodo; un errore imprevisto
lo fa fallire e nulla è stato scritto. Richiede la 0.4.0 anche nei file esportati.

| `%channelRewardStatus%` | Significato | `%channelRewardError%` |
|---|---|---|
| `delivered` | consegna eseguita ora | vuoto |
| `already_delivered` | consegna già registrata, nessun movimento | vuoto |
| `not_applicable` | nessun collegamento attivo per questo riscatto, o esito non mostrabile | `no_link`, `action_link`, `link_disabled`, `link_archived`, `before_activation`, `blocked` |
| `rejected` | rifiuto definitivo | motivo del rifiuto |
| `temporary` | da ripetere | `busy` (riscatto registrato), `database_busy` (nessuna scrittura) |
| `configuration_error` | richiesta non valida: riscatto in attesa, da riconciliare | `invalid` |
| `conflict` | dati incoerenti, da riconciliare | `redemption_mismatch`, `snapshot_invalid`, `operation_mismatch`, `operation_missing`, `operation_unexpected`, `unexpected_state` |
| `unverified` | provenienza insufficiente | `no_event`, `derived`, `unverified`, `not_redemption`, `test_event`, `missing_broadcaster`, `missing_timestamp`, `invalid_identity` |

`%channelRewardItem%` e `%channelRewardQuantity%` hanno un valore solo con i primi due esiti. `not_applicable`
con `blocked` è uno spettatore bloccato **dopo** la consegna: l'esito salvato non si mostra (D-73).

**Nuovi tentativi: non ancora realizzati.** Oggi con `temporary` l'esecuzione termina senza consegna e nessuno
la ripete. Indirizzo approvato per i wrapper (Step 4.6.2d): solo con `temporary` il wrapper fallirà di proposito
e userà i tentativi già esistenti delle automazioni, 5 in tutto, con attese di 5, 10, 20 e 40 secondi. Mai per
`configuration_error`, `conflict`, `rejected` o `unverified`. Esauriti i tentativi, nessun aggiornamento su Twitch.

### Consultare il registro

`GET /api/v1/community/channel-rewards/redemptions` — permesso `community:read`, sola lettura, nessuna
chiamata a Twitch.

| Parametro | Valore |
|---|---|
| `linkId` | solo i riscatti di quel collegamento, anche archiviato |
| `status` | `received`, `delivered`, `rejected`, `started` |
| `limit` | da 1 a 200, predefinito 50 |
| `before` | `nextBefore` della pagina precedente |

```json
{
  "redemptions": [{
    "platform": "twitch", "broadcasterId": "1001", "redemptionId": "…", "rewardId": "…", "linkId": "…",
    "user": "twitch:ada", "redeemedAt": 1797760800123,
    "applied": { "kind": "inventory", "itemId": "…", "quantity": 1, "expiresInSec": null, "targetActionId": null },
    "status": "delivered", "operationId": "…", "errorCode": null, "createdAt": 1797760801000, "updatedAt": 1797760801000
  }],
  "nextBefore": null
}
```

Ordine: dal più recente, poi per canale e riscatto (totale, senza doppioni tra le pagine). Istanti in
millisecondi UTC. Senza `linkId` la lettura scorre l'intero registro.

### Limiti attuali

- Non esistono: attivazione, wrapper operativi, avvio delle azioni collegate, aggiornamenti su Twitch chiesti
  da Community, recupero manuale, interfaccia nella dashboard.
- **Ripristino di un backup: protezione non ancora realizzata.** Il registro può essere più vecchio delle
  consegne già fatte, e code ed eventi sospesi ripartono. Requisiti approvati (D-93), da realizzare **prima** di
  permettere l'attivazione: collegamenti spenti prima che le code ripartano; riscatti sospesi fermi fino a una
  riconciliazione amministrativa, senza affidarsi solo ad `active_since`; registro conservato; nessuna revoca e
  nessuna chiamata a Twitch automatiche; riattivazione esplicita con un nuovo `active_since`. L'assenza di una
  riga non prova nulla sullo stato in Twitch. Il protocollo tecnico è da definire e verificare.
- **Sostituzione manuale di `streamforge.db`: StreamForge non può accorgersene** e nessuna protezione automatica
  scatterà. Proposta di procedura, **mai provata**: ad app ferma, mettere da parte il database con i suoi file
  `-wal` e `-shm`, copiare quello vecchio e, prima di riavviare, spegnere i collegamenti e riconciliare le
  esecuzioni e le consegne rimaste in coda.

## Aggiornamento dello stato su Twitch: «Completa/rimborsa riscatto» (in sviluppo per la 0.4.0)

Riguarda la sotto-azione `twitch.redemption_status`, l'unico punto di StreamForge che cambia lo stato di un
riscatto su Twitch. La usano le automazioni degli utenti e le azioni generate da Effetti e Soundboard con
«gestita da StreamForge». Il parametro resta uno, `status`: `FULFILLED` (predefinito) o `CANCELED`.

### Quale riscatto si aggiorna (CP9)

| Avvio dell'esecuzione | Identificativi usati |
|---|---|
| riscatto Twitch autentico con canale | solo quelli dell'evento salvato: canale, ricompensa, riscatto |
| riscatto senza canale (evento storico), incompleto, di prova o di un'altra piattaforma | nessuno: errore |
| evento prodotto da StreamForge, anche se nasce da un riscatto | nessuno: errore |
| provenienza non verificabile | nessuno: errore |
| avvio diretto amministrativo: dashboard, API autenticata, debugger con effetti reali | `%rewardId%` e `%redemptionId%`, sull'account collegato |
| premio dello Shop (avvio diretto di uno spettatore) | nessuno: errore |
| ogni altro evento, anche autentico: comando di chat (moderatori compresi), timer, webhook, evento personalizzato, follow… | nessuno: errore |

**Autentico non vuol dire autorizzato.** Sapere che un comando o un webhook è arrivato davvero non dimostra che chi
l'ha provocato possa modificare un riscatto. Sono ammessi solo due contesti: il riscatto che ha avviato
l'esecuzione e l'avvio diretto di un amministratore; le azioni figlie ereditano quello di partenza e non ne
acquistano altri. Nessuna opzione riattiva il comportamento precedente.

- L'autorità amministrativa richiede insieme un avvio diretto e un'identità amministrativa, letti dal contesto
  riservato del motore; mai argomenti come `actor`, `platform` o `userLogin`. L'assenza di un evento non basta.
- Avviare un'azione richiede `automation:run` nella dashboard (anche il ruolo Moderatore della **dashboard** ce
  l'ha; non è il moderatore della chat) o `actions:run` per una chiave API. Con la stessa chiave, **pubblicare un
  evento** che avvia l'azione non è un avvio amministrativo.
- Debugger: in simulazione (predefinita) nessuna richiesta; con effetti reali vale come avvio amministrativo.
- `community.buy` scrive un proprio `%redemptionId%` (quello dello Shop). Prima della correzione quel valore
  finiva nella richiesta a Twitch; ora non ha effetto.
- Azioni in linea o accodate, macro, nuovi tentativi, Riesegui e riavvio usano sempre il riscatto originale.
- Un rifiuto fa fallire il nodo con il motivo e non invia l'aggiornamento.

### Quale account lo aggiorna

Il canale del riscatto deve essere quello dell'account collegato; l'account corrente non lo sostituisce mai.
Prima di ogni aggiornamento il connettore:

1. confronta il canale con l'account salvato (se è diverso o scollegato, nessuna richiesta);
2. chiede a Twitch (`/oauth2/validate`, già in uso) a chi appartiene il token e se può gestire i riscatti;
3. ricontrolla che account e token non siano cambiati nell'attesa e invia subito, con quello stesso token.

Il passo 2 resta necessario anche ora che account e token si salvano insieme: un'installazione precedente può averli
già incoerenti nel database. Un token scaduto si rinnova una volta e si verifica di nuovo. Se la verifica non riesce, l'aggiornamento non
parte. Nessun secondo invio usa credenziali non verificate di nuovo.

Costo: una richiesta in più per ogni aggiornamento, senza memoria tra una e l'altra. `/oauth2/validate` sta su un
host diverso da Helix: nel limite interno di StreamForge (120 richieste al minuto per host) conta a parte, insieme
a rinnovi e controlli periodici. Raffiche oltre quel limite falliscono senza aggiornare. I limiti applicati da
Twitch a questo indirizzo non sono stati verificati.

### Parametro `status`

| Valore salvato nell'azione | Dalla 0.2.0 alla 0.3.0 | Ora |
|---|---|---|
| omesso | completa | completa (predefinito `FULFILLED`) |
| `FULFILLED` | completa | completa |
| `CANCELED` | annulla e restituisce i punti | annulla e restituisce i punti |
| ogni altro valore: `canceled`, `CANCELLED`, spazi in più, testo vuoto, `null`, numeri, booleani, oggetti, liste, `%variabile%` | **completa** | **errore, nessuna richiesta a Twitch** |

**Perché.** Un errore di battitura in un annullamento completava il riscatto: lo spettatore perdeva i punti proprio
quando si voleva restituirli. Il confronto è esatto: nessuna conversione di maiuscole o spazi, nessuna opzione per
tornare al comportamento precedente. Il predefinito vale solo se il parametro manca.

- **Errore**: il nodo fallisce prima di ogni richiesta, anche di verifica del token; il motivo, con il valore
  trovato, è nella cronologia. Tentativi, «continua in caso di errore» e Riesegui funzionano come per ogni altro
  nodo: ripetere non serve finché non si corregge il valore.
- **Variabili**: in questo parametro non si sono mai sostituite e non si sostituiscono. `%stato%` è un errore anche se
  la variabile vale `CANCELED`. Per scegliere durante l'esecuzione: una condizione con le due sotto-azioni nei rami,
  come nelle azioni generate da Effetti e Soundboard, che usano solo valori validi.
- **Autorizzazioni**: uno stato valido non ne aggiunge. Valgono le regole CP9 qui sopra.
- **Al salvataggio**: un oggetto o una lista come `status` fa rifiutare tutta l'operazione con un errore, a ogni
  livello di annidamento: creazione, modifica, duplicazione, ripristino di una versione, template e import (l'intero
  file). Prima questi valori venivano scartati e il parametro risultava omesso, cioè «completa». Per le altre
  sotto-azioni la pulizia dei parametri non cambia. I valori semplici errati si salvano, e danno errore in esecuzione.
  Le bozze dell'editor non si controllano: non si eseguono, e il controllo avviene quando si salva l'azione.
- **Nel connettore**: un secondo controllo accetta solo i due valori esatti, prima di ogni richiesta. Lì un valore
  mancante è un errore: il predefinito appartiene alla sotto-azione.
- **Azioni già salvate**: non vengono modificate. Quelle con un valore non valido, oggetti e liste compresi,
  smettono di completare il riscatto e danno errore. Le configurazioni con `status` omesso o valido non cambiano.
- **Valori già persi**: se una versione precedente ha scartato un oggetto o una lista durante un salvataggio, nel
  database resta un parametro omesso. Non si può distinguere da uno mai scritto: l'azione completa il riscatto. Va
  controllata a mano, se era stata creata da API o da un file.
- **Limite, simulazione**: il debugger in simulazione non esegue la sotto-azione, quindi non segnala il valore errato.
- **Limite, editor** (dedotto dal codice, non verificato nel browser): un testo non valido può apparire come
  «Completato». Per correggerlo, scegliere l'altra voce, poi quella voluta, e salvare. Requisito per lo Step 4.6.4:
  distinguere a vista un valore non valido da `FULFILLED`, spiegare il problema con un avviso, permettere una
  correzione esplicita e non presentare mai un valore non valido come configurazione valida.

Il controllo dello stato non cambia le regole CP9 né la gestione del collegamento Twitch descritta più avanti.

### Differenze dalla 0.3.0

- Riscrivere `%rewardId%` o `%redemptionId%` non cambia più il riscatto aggiornato, quando l'azione nasce da un riscatto.
- Non si aggiorna più da: comandi, timer, webhook, eventi personalizzati e ogni evento che non sia il riscatto; eventi derivati (es. «effetto riprodotto»), premi dello Shop, eventi di prova, riscatti
  ricevuti prima della 0.4.0 (senza canale) ed esecuzioni storiche non verificabili, anche se rieseguite.
- Non si aggiorna più un riscatto di un canale diverso da quello collegato.
- Uno `status` esplicito diverso da `FULFILLED` e `CANCELED` è un errore; prima completava il riscatto.
- **Automazioni da rivedere:** chi salva gli id di un riscatto e lo completa in seguito con un comando di chat, un
  timer, un webhook o un pulsante che pubblica un evento riceverà un errore nella cronologia. Alternative: aggiornare
  nell'azione avviata dal riscatto, oppure avviare l'azione direttamente dalla dashboard o dall'API. La
  riconciliazione amministrativa (D-88) non esiste ancora.

### Limiti

- **Nessuna garanzia di una sola richiesta**: nuovi tentativi e Riesegui possono ripetere l'aggiornamento dello
  stesso riscatto. Dopo un timeout l'esito su Twitch resta ignoto e non viene registrato.
- La gestione persistente delle richieste incerte e gli aggiornamenti automatici di Community non esistono
  (Step 4.6.2c.2).
- L'analisi dei conflitti (D-86) non garantisce l'assenza di altri aggiornamenti: non vede le azioni senza trigger
  avviabili da un amministratore né le esecuzioni già in coda.
- Tre protezioni distinte: **CP9** decide quale riscatto e quale account; **`remote_pending`** (Step 4.6.2c.2)
  registrerà richieste e risultati incerti; **D-93** fermerà le esecuzioni ripristinate. Solo la prima esiste.
- **CP9 non è la protezione dopo un ripristino (D-93).** Un'esecuzione ripristinata da un backup ha una
  provenienza autentica: può ripetere l'aggiornamento del proprio riscatto. CP9 garantisce *quale* riscatto e
  *quale* account, non *se* sia ancora opportuno aggiornarlo.

## Collegamento Twitch: sessioni, rinnovi e disconnessione (in sviluppo per la 0.4.0)

Vale per tutte le funzioni Twitch, non solo per i punti canale. Nessun nuovo permesso, nessuna migrazione, nessun
nuovo accesso richiesto.

### Il difetto corretto

Fino alla 0.3.0 token e nome dell'account si salvavano in momenti diversi, e un rinnovo non controllava se nel
frattempo il collegamento fosse cambiato. Con Twitch simulato sono stati riprodotti: token del vecchio account
rimessi dopo un cambio o una disconnessione, nuova autorizzazione sovrascritta, account vecchio con token nuovo dopo
un collegamento fallito, disconnessione annullata da un collegamento in corso, rinnovi simultanei che si
invalidavano a vicenda, richieste per un canale ripetute con le credenziali di un altro.

### Tre cicli di vita distinti

- **Sessione OAuth**: l'autorizzazione attiva. Esiste solo in memoria; ogni richiesta conserva quella da cui è partita.
- **Tentativo di collegamento**: un codice in attesa di autorizzazione. Non tocca la sessione finché non riesce.
- **Connessione EventSub**: WebSocket, sottoscrizioni e timer. Una riconnessione tecnica non cambia la sessione.

| Situazione | Sessione OAuth | Tentativo | EventSub |
|---|---|---|---|
| collegamento riuscito | nuova, dopo il salvataggio | concluso | riparte |
| collegamento fallito, negato, scaduto | invariata | concluso | invariato |
| nuovo codice richiesto | invariata | il precedente è superato, anche se la nuova richiesta fallisce | invariato |
| disconnessione riuscita | chiusa | annullato | chiuso |
| Client ID diverso | chiusa: account e token tolti | annullato | chiuso |
| stesso Client ID salvato di nuovo | invariata | invariato | invariato |
| disconnessione o cambio di Client ID non salvati | invariata | invariato | invariato, errore a chi l'ha chiesto |
| riconnessione EventSub | invariata | invariato | nuova connessione |
| arresto | conservata nel database | annullato | chiuso |
| riavvio | riparte dai dati salvati | nessuno | riparte |

### Salvataggio in un'unica transazione

`IntegrationConfigStore.transaction(fn)` rende atomiche più scritture su impostazioni e segreti: tutte o nessuna.
La funzione passata è **sincrona**: niente attese né richieste di rete. Una funzione `async` è rifiutata senza
eseguirla; se restituisce una Promise la transazione è annullata, e il codice rimasto in corso non può più scrivere
nello store. YouTube e OBS non la usano e salvano come prima.

- **Collegamento**: il profilo si legge con il token nuovo, prima di salvare; si ricontrolla il tentativo e si
  salvano insieme account e token. Se qualcosa fallisce resta la sessione precedente, compresi i token che ha
  rinnovato nel frattempo. Il codice però è consumato: serve un nuovo collegamento.
- **Disconnessione e Client ID**: se il salvataggio fallisce non risultano riusciti, e nulla viene revocato.
- **Limite**: la transazione è locale. Se Twitch ha già rinnovato i token e il salvataggio fallisce, o la risposta si
  perde, i token rimasti nel database possono non valere più: le azioni danno errore e occorre ricollegare Twitch.

### Rinnovo e richieste

- Un solo rinnovo alla volta per sessione, condiviso da chi ne ha bisogno: stesso risultato o stesso errore per
  tutti. Dopo un errore se ne può tentare un altro. Nessuna ripetizione automatica in più.
- Dopo un 401 la richiesta si ripete al massimo una volta e solo con un token della **stessa** sessione. Se il
  collegamento è cambiato, anche tra due passaggi della stessa azione, termina con un errore.
- Una richiesta già ricevuta da Twitch non si può annullare: il suo esito viene comunque riportato.
- Dopo l'arresto non si avviano rinnovi. Uno già inviato si salva se la sessione è ancora valida, perché il token di
  rinnovo precedente può essere già consumato; se il database è ormai chiuso, va perso.

### Token arrivati tardi e revoca

I risultati di sessioni o tentativi superati si scartano: i relativi token non si salvano e StreamForge non li revoca,
perché non è dimostrato che revocarli lasci intatte le altre autorizzazioni dello stesso account. La loro validità
residua presso Twitch non è stata verificata, e non si garantisce che i token di rinnovo scadano da soli.
La disconnessione revoca, come prima, il solo token attivo, ora dopo il salvataggio e senza attendere l'esito. Il
cambio di Client ID non revoca nulla. L'utente può togliere l'accesso all'applicazione dalle impostazioni di Twitch.

### EventSub

- Dopo arresto, disconnessione o cambio account, la connessione precedente non può più pubblicare eventi, cambiare
  lo stato, riconnettersi, creare sottoscrizioni o segnalare un'autorizzazione scaduta.
- Durante un `session_reconnect` gli eventi si accettano da entrambe le connessioni, come prima: le sottoscrizioni
  non si ricreano e la deduplicazione per id del messaggio non cambia.
- Gli eventi già pubblicati prima di un cambio account restano, con canale e data originali; CP9 impedisce di
  aggiornarne il riscatto con l'account nuovo.

### Installazioni esistenti

Le credenziali salvate dalla 0.3.0 si usano così come sono. Se account e token erano già incoerenti, StreamForge non
prova a indovinare l'abbinamento e non lo segnala all'avvio: l'aggiornamento dei riscatti è bloccato da CP9, le altre
azioni possono ricevere errori da Twitch. **Rimedio:** Integrazioni → Twitch → Scollega, poi collega di nuovo.

Cambiare il Client ID ora scollega Twitch: prima restavano token che la nuova applicazione non poteva usare.

## Verificato e non verificato

- Test automatici con un **server Twitch simulato** (Device Code Flow, sottoscrizioni EventSub,
  notifiche duplicate, chat, aggiornamento dello stato del riscatto): `integrations.test.ts`,
  `effects.test.ts`; provenienza e canale: `p4-event-provenance.test.ts`;
  consegna, atomicità e registro: `p4-channel-rewards-delivery.test.ts`, `p4-channel-rewards-api.test.ts`;
  aggiornamento dello stato, account e token: `p4-redemption-status.test.ts`;
  identità, evento e idempotenza del debugger e delle esecuzioni: `p4-debugger-identity.test.ts`;
  sessioni OAuth, rinnovi, guasti di salvataggio ed EventSub: `p4-twitch-oauth-session.test.ts`;
  transazioni dello store: `integration-config-store.test.ts`.
- **Non verificato con un account Twitch reale.**
