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
- Riesegui di una simulazione avviava un'esecuzione reale: vedi «Simulazioni ed effetti reali».

**Verificato** con motore, Event Bus e SQLite reali su file temporanei e integrazioni simulate
(`p4-debugger-identity.test.ts`): le due modalità del debugger, chiavi indipendenti, tentativi, ripresa, Riesegui, azioni figlie,
macro, eventi derivati, righe storiche ricostruite, rifiuti di Inventory e CP9. **Garanzia di progetto, non dimostrata
da una prova esaustiva**: che nessun produttore interno futuro scriva `sourcePlatform` da un dato esterno nei tre eventi elencati.

## Simulazioni ed effetti reali (in sviluppo per la 0.4.0)

Regola: **una simulazione resta una simulazione.** Fino alla 0.3.0 la riga di una sessione del debugger non diceva se era
simulata, e Riesegui la accodava con effetti reali. Ora la modalità è del motore e il controllo è nel server.

### Modalità di un'esecuzione

- Le righe del debugger portano l'argomento riservato `__executionMode`, `simulated` o `real`. Il motore lo scrive quando
  crea la riga e di nuovo alla fine, quindi resta anche dopo un errore, un annullamento o un arresto improvviso.
- Vale solo nelle righe del debugger (`debug:`, scritto dal server). Le altre esecuzioni avviate hanno sempre effetti reali.
- Nessun argomento, variabile o sotto-azione la cambia. L'API la espone come campo `mode`, mai tra gli argomenti.
- `mode` può essere anche `unknown`: è calcolato, mai salvato, e non viene mai trattato come reale.

### Righe salvate da versioni precedenti

Nessuna riga viene riscritta e non ci sono migrazioni. Per una sessione del debugger il server confronta tre prove:

| Prova | Che cosa indica |
|---|---|
| argomento `__executionMode` | la modalità scritta dal motore |
| audit `automation.debug_started` o `automation.debug_started_real_effects`, con quell'id esatto | simulata o reale (presente dalla 0.3.0) |
| nodo con esito `simulated` nella traccia | simulata; la sua assenza non prova nulla |

Prove concordi danno la modalità; nessuna prova, o prove in contrasto, danno `unknown`. La data serve solo a usare l'indice
dell'audit (dieci minuti prima e dopo la creazione): conta l'uguaglianza dell'id. L'audit si conserva 180 giorni, la
cronologia 7. Questa classificazione non rende autentici gli altri metadati storici.

### Riesegui

`POST /api/v1/automation/runs/:id/requeue`, risposta `{ runId, mode }`:

| Modalità | Senza corpo | `{ "mode": "simulated" }` |
|---|---|---|
| `real` | nuova esecuzione reale, come prima | 409 `real_run` |
| `simulated` | nuova simulazione | nuova simulazione |
| `unknown` | 409 `unknown_mode`, nulla parte | nuova simulazione |

Ogni altro corpo è 400. La nuova simulazione è una sessione del debugger: fuori dalle code, senza nuovi tentativi, al massimo
tre aperte insieme (409 `too_many`). Anche `engine.requeue()` rifiuta da solo le righe non reali, qualunque sia il chiamante.
Un'esecuzione [sospesa dopo un ripristino](#sospensioni-rispettate) è 409 `restore_hold` in ogni caso, anche per una simulazione.

### Passaggio agli effetti reali

`POST /api/v1/automation/runs/:id/run-real` con corpo `{ "confirm": true }`, letto senza conversioni (`"true"` e `1` sono 400).
Vale per esecuzioni `simulated` o `unknown` già concluse; altrimenti 409 `already_real` o `run_not_finished`, 404 se l'azione
non c'è più. Richiede `automation:run`, come Riesegui: la regola esistente per `/automation/runs` copre già la rotta.

- È una **nuova esecuzione indipendente** (`run_real:<id>`): chiave, catena e scelte casuali nuove.
- Usa gli argomenti ordinari finali dell'originale e la **versione attuale** dell'azione, con i suoi nuovi tentativi. Il
  risultato può quindi essere diverso da quello simulato.
- L'identità segue la regola di Riesegui: amministrativa per una sessione del debugger, non verificata se non è dimostrabile.
  Una sessione del debugger non acquisisce mai un evento, nemmeno se una riga storica ne indica uno.
- Due richieste sono due esecuzioni: il server non le unisce.

### Audit

| Azione | Quando | Se l'audit non si scrive |
|---|---|---|
| `automation.debug_started` | nuova simulazione da Riesegui; dettagli: azione, originale, modalità originale | la simulazione è già partita e la richiesta risponde 500, come per il debugger. Nessun effetto |
| `automation.simulation_run_real` | effetti reali espliciti; target la nuova esecuzione, dettagli: azione, originale, modalità originale, conferma | la riga non viene creata e nulla parte: riga e audit sono nella stessa transazione, prima dell'avvio |
| `automation.restore_hold_blocked` | Riesegui, simulazione o effetti reali chiesti su un'esecuzione [sospesa dopo un ripristino](#sospensioni-rispettate); dettagli: solo l'operazione | la richiesta resta 409 e nulla parte; l'errore è nel log |
| `automation.simulation_held` | vecchia esecuzione sospesa | la sospensione vale comunque; restano cronologia e log |

L'atomicità riguarda la creazione della riga, non l'esito dell'esecuzione. Nessun argomento finisce nell'audit. Riesegui di
un'esecuzione reale resta senza audit, come prima.

### Vecchie simulazioni ancora in coda

Una simulazione rieseguita prima dell'aggiornamento può essere ancora in coda come esecuzione reale. All'avvio, e di nuovo prima
di ogni partenza, il motore segue i legami scritti dal server (`requeue:`, `retry:`, `action:` e la radice della catena). Se
arriva al Riesegui di una sessione simulata o sconosciuta, l'esecuzione **non parte**: diventa «interrotta», con argomenti e
motivo in cronologia, e nulla la riprende. Da lì si può simulare o scegliere gli effetti reali. Il resto della coda prosegue.

- Vale anche per i nuovi tentativi, le azioni accodate e gli eventi derivati, compresi quelli consegnati dopo l'avvio.
- Una già **in corso** all'arresto non riprende, ma resta `real`: era partita davvero e può aver prodotto effetti. Riesegui su di
  essa, come su ogni vecchio Riesegui già eseguito, avvia un'esecuzione reale.
- **Non riconoscibile**: se l'originale non è più in cronologia e nell'audit non c'è il suo avvio, l'esecuzione parte. Lo stesso
  vale per un'azione o un evento derivati se manca l'esecuzione intermedia. Fermare ogni riga senza origine bloccherebbe anche
  automazioni legittime.
- Un'esecuzione sospesa resta in cronologia 7 giorni come le altre, poi ne resta traccia nell'audit.

Non è la protezione prevista per i collegamenti dei Punti Canale, che resta un lavoro separato.

### Limiti della simulazione

- Letture locali, argomenti temporanei, cronologia, traccia e log funzionano; tutto ciò che il catalogo classifica come effetto
  non viene eseguito. La garanzia **dipende da quella classificazione**: un tipo sconosciuto è bloccato, uno dichiarato per errore
  «senza effetti» verrebbe eseguito.
- Un nodo simulato non produce risultati, quindi le condizioni successive possono prendere una strada diversa da quella reale.

### Nella Dashboard

Pagina Automazioni, scheda Cronologia ed esecuzioni di un'azione (`RunReplay.tsx`). La modalità è sempre il campo `mode` del
server: non si deduce da sorgente, argomenti o traccia. Se manca o non è riconosciuta vale «Modalità sconosciuta», mai reale.

| Modalità | Nell'elenco | Azioni nel dettaglio |
|---|---|---|
| Simulata | etichetta | «Riesegui la simulazione», «Esegui con effetti reali…» |
| Modalità sconosciuta | etichetta, spiegata nel dettaglio | «Avvia una simulazione», «Esegui con effetti reali…» |
| Reale | etichetta solo per le sessioni del debugger | «Riesegui» |

- L'etichetta è scritta ed è separata dallo stato: un'esecuzione interrotta non diventa per questo una simulazione.
- «Esegui con effetti reali…» compare solo a esecuzione conclusa. Una simulazione si chiede sempre con `{ "mode": "simulated" }`:
  se per il server la riga è reale, la richiesta viene rifiutata e non eseguita.
- **Conferma**: automazione, id e modalità dell'originale, possibili effetti, argomenti finali, versione attuale, possibili
  differenze. Non mostra gli argomenti. Il focus iniziale è su Annulla ed Esc annulla; nessuna richiesta parte prima della scelta.
- **Richieste duplicate**: una richiesta alla volta per esecuzione. Il blocco è immediato, non dipende dal pulsante disabilitato e
  resta valido se la cronologia si aggiorna o il dettaglio si chiude. «Annulla» di un'esecuzione in corso resta disponibile.
- **Limite**: è una protezione della pagina, **non idempotenza del server**. Un'altra scheda, un altro client o la pagina ricaricata
  possono inviare una seconda richiesta, e il server crea due esecuzioni.
- **Esito**: il messaggio segue la modalità restituita dal server. Per gli errori la Dashboard distingue due casi:
  - **rifiuto riconosciuto**, l'unico in cui scrive «Non è stato avviato nulla»: stato HTTP e codice applicativo devono
    corrispondere esattamente a una coppia della tabella, per quella operazione, e la risposta deve avere un messaggio;
  - **esito incerto**, tutto il resto: codice assente, sconosciuto o con un altro stato, corpo vuoto o malformato, risposta
    incompleta, 500, altri stati, rete assente. Lo stato HTTP da solo non basta, e un 500 può arrivare dopo l'avvio.

  | HTTP | Codici | Operazioni |
  |---|---|---|
  | 400 | `invalid_input` | tutte |
  | 401 | `unauthenticated` | tutte |
  | 403 | `bad_origin`, `csrf`, `forbidden` | tutte |
  | 404 | `not_found`, `module_disabled` | tutte |
  | 404 | `action_missing` | effetti reali |
  | 409 | `real_run` | simulazione |
  | 409 | `unknown_mode`, `simulated_run` | Riesegui reale |
  | 409 | `too_many` | Riesegui reale e simulazione |
  | 409 | `already_real`, `run_not_finished` | effetti reali |
  | 429 | `rate_limited` | tutte |

- **Dopo un esito incerto** va controllata la cronologia prima di ripetere la richiesta. L'avviso resta fino alla richiesta
  successiva o al ricaricamento della pagina, e viene ripetuto nella conferma. Nessun nuovo tentativo, nessuna conversione e nessuna
  richiesta alternativa partono da soli.
- **Limite della classificazione**: vale per le risposte di questo server. Un proxy può rispondere al suo posto: di norma il codice
  non corrisponde e l'esito è incerto, ma una risposta che ne imita la forma non si distingue. Il client condiviso, inoltre, non
  espone il campo `statusCode` del corpo, che quindi non viene confrontato. Un nuovo codice del server resta incerto finché non
  viene verificato e aggiunto.
- **Pulsanti «Prova»**: nella pagina Automazioni il pulsante ha sempre accodato un'esecuzione reale e ora si chiama «Prova con
  effetti reali». Nell'editor visuale «Prova» apre una finestra che simula, salvo scelta esplicita: non è stato modificato.

**Verificato** con API simulate e rendering statico (`run-replay.test.ts`). **Controllo manuale** in un solo browser, con il server
vero e dati temporanei, a 1024 e 375 pixel: etichette, conferma da tastiera, focus iniziale e ripristinato, Esc, clic ravvicinati,
errore di rete simulato, simulazione, Riesegui reale ed effetti reali; a 1024 pixel anche 409 fittizi (codice sconosciuto, corpo vuoto,
`too_many`) e un 403 `csrf` del server. **Da aggiungere alla campagna browser in CI**: gli stessi
passaggi, il giro completo del focus con Tab, i rifiuti 401, 403 e 409 e gli errori 500 nella pagina, la chiusura del dettaglio durante l'invio,
altri browser. L'accessibilità completa, compresi gli screen reader, non è verificata.

### Compatibilità

- **Client precedenti**: la chiamata senza corpo continua a funzionare e `runId` resta nella risposta. Una Dashboard rimasta
  aperta non può trasformare una simulazione in effetti reali: ottiene una simulazione o un errore 409.
- **0.3.0**: le righe si leggono così come sono. Il difetto resta nelle installazioni 0.3.0 non aggiornate.
- **Dashboard**: usa queste rotte senza modifiche al server, vedi «Nella Dashboard».

**Verificato** con server, motore, audit e SQLite reali su file temporanei e integrazioni simulate
(`p4-execution-mode.test.ts`), con righe storiche ricostruite nella forma della 0.3.0. **Garanzie di progetto, non dimostrate**:
un database reale aggiornato dalla 0.3.0 e la classificazione corretta di ogni sotto-azione futura.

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
| `rejected` | rifiuto certo: `disabled`, `not_found`, `limit`, `blocked` | definitivo per il percorso automatico; un operatore può [recuperarlo](#recupero-amministrativo) |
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

I campi remoti e l'intenzione di aggiornare Twitch sono descritti in «Intenzione remota e riconciliazione». Su una
riga `delivered`, `errorCode` può contenere un codice `remote_…`; su una riga `rejected` resta sempre il motivo locale.

### Sotto-azione `community.channel_reward`

Nessun parametro. Un esito negativo si legge dagli argomenti e non fa fallire il nodo; un errore imprevisto
lo fa fallire e nulla è stato scritto. Richiede la 0.4.0 anche nei file esportati. Quando la esegue il wrapper
legittimo di un collegamento può anche aggiornare o rileggere il riscatto su Twitch: vedi «Percorso operativo».
Gli argomenti descrivono sempre e solo l'esito locale.

| `%channelRewardStatus%` | Significato | `%channelRewardError%` |
|---|---|---|
| `delivered` | consegna eseguita ora | vuoto |
| `started` | azione collegata accodata ora | vuoto |
| `already_started` | avvio già registrato: nessun altro avvio, e non dice com'è finita | vuoto |
| `already_delivered` | consegna già registrata, nessun movimento | vuoto |
| `not_applicable` | nessun collegamento attivo per questo riscatto, o esito non mostrabile | `no_link`, `action_link`, `link_disabled`, `link_archived`, `before_activation`, `blocked`, `remote_canceled`, `restore_hold`, `wrapper_reserved` |
| `rejected` | rifiuto definitivo | motivo del rifiuto |
| `temporary` | da ripetere | `busy`, `twitch_unavailable` (riscatto registrato), `database_busy` (nessuna scrittura) |
| `configuration_error` | richiesta non valida: riscatto in attesa, da riconciliare | `invalid` |
| `conflict` | dati incoerenti, da riconciliare | `redemption_mismatch`, `snapshot_invalid`, `operation_mismatch`, `operation_missing`, `operation_unexpected`, `unexpected_state` |
| `unverified` | provenienza insufficiente | `no_event`, `derived`, `unverified`, `not_redemption`, `test_event`, `missing_broadcaster`, `missing_timestamp`, `invalid_identity` |

`%channelRewardItem%` e `%channelRewardQuantity%` hanno un valore solo con `delivered` e `already_delivered`. `not_applicable`
con `blocked` è uno spettatore bloccato **dopo** la consegna: l'esito salvato non si mostra (D-73).
Con `restore_hold` il riscatto o il suo collegamento è [sospeso dopo un ripristino](#consegna-sospensioni): non dice se fosse già stato consegnato.

**Nuovi tentativi (Step 4.6.2d).** Solo con `temporary` il wrapper generato fallisce di proposito e usa i tentativi già esistenti delle
automazioni: 5 in tutto, con attese di 5, 10, 20 e 40 secondi. Mai per gli altri esiti. Se li esaurisce, il riscatto resta `received` e
nulla lo riprende da solo: serve Riesegui. In un'azione dell'utente i tentativi li decide l'utente.

### Consultare il registro

`GET /api/v1/community/channel-rewards/redemptions` — permesso `community:read`, sola lettura, nessuna
chiamata a Twitch.

| Parametro | Valore |
|---|---|
| `linkId` | solo i riscatti di quel collegamento, anche archiviato |
| `status` | `received`, `delivered`, `rejected`, `started` |
| `limit` | da 1 a 200, predefinito 50 |
| `before` | `nextBefore` della pagina precedente |
| `details` | `true` aggiunge a ogni riga `remote` (ultimo stato di Twitch conosciuto, che può essere vecchio, e aggiornamento in attesa) e `held` (sospeso dopo un ripristino) |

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

- Provato solo con un server Twitch simulato.
- **Ripristino di un backup (D-93).** Il registro può essere più vecchio delle consegne già fatte: collegamenti spenti, riscatti aperti,
  esecuzioni e consegne pertinenti sospesi prima che le code ripartano; registro conservato; nessuna revoca di oggetti e nessuna chiamata a Twitch
  automatiche. L'assenza di una riga non prova nulla. Vedi [finalizzazione](#ripristino-di-un-backup-finalizzazione-durevole-in-sviluppo-per-la-040),
  [sospensioni](#sospensioni-dopo-un-ripristino-in-sviluppo-per-la-040) e [recupero](#recupero-amministrativo).
- **Sostituzione manuale di `streamforge.db`: StreamForge non può accorgersene** e nessuna protezione automatica
  scatterà. Proposta di procedura, **mai provata**: ad app ferma, mettere da parte il database con i suoi file
  `-wal` e `-shm`, copiare quello vecchio e, prima di riavviare, spegnere i collegamenti e riconciliare le
  esecuzioni e le consegne rimaste in coda.

## Intenzione remota e riconciliazione (in sviluppo per la 0.4.0)

> Lo usa solo la sotto-azione `community.channel_reward` eseguita dal wrapper legittimo di un collegamento
> [attivato esplicitamente](#attivazione-collegamenti), con le opzioni automatiche accese (di norma spente). Nessuna rotta, ascoltatore o timer. Provato solo con un server Twitch simulato.

### Ciclo dell'intenzione

`remote_pending` dice che cosa StreamForge vuole chiedere a Twitch: `FULFILLED` dopo una consegna, `CANCELED` dopo un
rifiuto certo. Nasce **solo** nella scrittura che porta il riscatto da `received` a `delivered` o `rejected`, e solo se:

- la configurazione fissata all'acquisizione **e** quella attuale prevedono `autoFulfill` o `autoCancel` (R2);
- il collegamento è acceso, non archiviato e riguarda lo stesso canale e la stessa ricompensa;
- non si conosce già uno stato finale su Twitch.

Non nasce per: esiti temporanei, errori di configurazione, conflitti, provenienza insufficiente, eventi di prova,
collegamenti a un'azione e simulazioni. Nemmeno per una consegna **riconosciuta** da un'operazione già presente: Twitch
potrebbe aver già ricevuto un aggiornamento.

Un riscatto esce da `received` una volta sola, quindi ha al massimo un'intenzione in tutta la sua vita (S1). Chiuderla non
ne permette un'altra: né duplicati, nuovi tentativi, Riesegui o modifiche al collegamento, né la riapertura del database.
`remote_pending` vuoto **non** prova che non sia mai stato tentato un aggiornamento.

| `remote_status` | Consegna locale (R3) |
|---|---|
| `canceled`, o intenzione `CANCELED` | bloccata: `not_applicable` con `remote_canceled` |
| `fulfilled` | permessa, senza chiedere aggiornamenti |
| `unknown`, `unfulfilled` | permessa |

Uno stato finale già presente nella notifica autentica del riscatto si registra all'acquisizione.

### Transazioni e autorizzazione al primo invio

1. Una transazione SQLite contiene consegna o rifiuto, esito locale e intenzione. Nessuna rete al suo interno.
2. Solo a transazione **esterna** confermata, chi ha creato l'intenzione riceve l'autorizzazione al primo invio: un
   oggetto in memoria, valido una volta, che non si può copiare né serializzare. Dentro una transazione altrui non si rilascia.
3. L'aggiornamento avviene fuori da ogni transazione.
4. Una seconda transazione, breve, salva l'esito partendo dallo stato registrato in quel momento.

Un'intenzione letta dal database **non autorizza nulla**. Chi può usare l'autorizzazione è descritto in «Percorso operativo».

### Controlli prima dell'invio

Si ripetono all'inizio, dopo la verifica della gestibilità e subito prima di **ogni** richiesta: intenzione ancora aperta,
nessuno stato finale, esito locale confermato dall'inventario, configurazione fissata e attuale, controllo D-86. La
ricompensa deve risultare gestibile (R5). Se il controllo D-86 (vedi «Conflitti prima dell'invio») non sa rispondere o trova
un conflitto, non si invia. Una richiesta già partita non si può richiamare.

### Esiti (S2, S3)

| Esito | Intenzione | Stato remoto |
|---|---|---|
| confermato | chiusa | quello confermato |
| non inviato, 429, 401 finale | aperta | invariato |
| 400 o 403 riconosciuti | chiusa | invariato: chiusa non vuol dire confermata |
| 404 | una sola lettura esatta, poi come la riconciliazione | solo se letto |
| timeout, rete, 5xx, risposta incoerente | aperta | invariato |

Nessun esito fa ripartire un aggiornamento. L'unico secondo invio è quello interno al connettore dopo un 401 riconosciuto.
`remote_observed_at` cambia solo con uno stato letto o confermato, mai per un errore o un tentativo.

### Riconciliazione

Rilegge un riscatto con l'intenzione aperta, anche dopo un riavvio. **Legge soltanto** (R6): non ottiene mai
un'autorizzazione all'invio. Nessun ciclo automatico la avvia: succede solo se il wrapper legittimo rielabora il riscatto (E8).

| Letto | Effetto |
|---|---|
| stato voluto | registrato, intenzione chiusa |
| stato finale opposto | registrato, intenzione chiusa, `remote_opposite`: nessuna correzione dell'inventario |
| `UNFULFILLED` | registrato, intenzione aperta |
| 404, errore, risposta incoerente, sessione cambiata | nulla si deduce, intenzione aperta |

Uno stato finale non cambia più, in qualunque ordine arrivino le risposte e qualunque ora segni l'orologio: un `UNFULFILLED`
in ritardo si ignora; un secondo stato finale diverso è un'anomalia (`remote_contradiction`), e resta il primo.

### Errori e audit (R4)

`errorCode` riceve un codice `remote_…` solo su riscatti `delivered`; non sostituisce il motivo di un rifiuto né
un'incoerenza locale. L'audit usa `community.channel_reward_intent_created` e
`community.channel_reward_remote_<esito>`: trattenuto, confermato, rifiutato, incerto, letto, opposto. Ogni voce dice se
l'intenzione è aperta o chiusa e se l'esito è stato salvato; nessun token e nessun testo ricevuto da Twitch. Una voce non
scritta non annulla l'esito e non provoca un altro invio.

### Dopo un arresto

| Momento | Al riavvio |
|---|---|
| prima della conferma dell'esito locale | nulla è stato scritto: si riparte da capo |
| dopo la conferma, prima dell'invio | intenzione aperta, nessun invio automatico |
| durante la richiesta, o prima di salvare la risposta | intenzione aperta: Twitch può averla applicata, la lettura lo chiarisce |

In nessun caso si ripete la consegna, si ricrea l'intenzione o parte un nuovo aggiornamento automatico.

### Limiti

- Nessuna garanzia di una sola applicazione su Twitch. Una lettura non dice **chi** ha cambiato lo stato.
- Un'intenzione rimasta aperta senza invio attende un operatore, che può [verificarla o chiuderla](#recupero-amministrativo).
- Uno stato opposto o contraddittorio si segnala, non si corregge: nessuna revoca di oggetti, nessun rifiuto riaperto.
- Lo schema conserva un solo stato remoto: di una contraddizione resta il primo, l'altro è solo nell'audit.
- Dopo un ripristino vale **D-93**. Ripristinare il database non riporta
  indietro Twitch: un'intenzione ripristinata non va considerata valida.

## Percorso operativo: consegna, primo invio e rilettura (in sviluppo per la 0.4.0)

> Step 4.6.2c.2d.3 e 4.6.2d, decisioni E7 ed E8. Provato con motore, inventario, connettore e SQLite reali e un server Twitch simulato, mai con
> Twitch vero. Come si accende un collegamento: [attivazione](#attivazione-collegamenti).

### Che cosa fa la sotto-azione

1. Ricava la provenienza dal riferimento riservato dell'esecuzione, mai dagli argomenti.
2. Consegna o rifiuta, e salva l'eventuale intenzione, in una sola transazione. Gli argomenti di esito si scrivono qui e non cambiano più.
3. Se **questa** elaborazione ha creato l'intenzione, controlla di essere il wrapper legittimo e prova il primo e unico invio (E7).
4. Se invece trova una consegna o un rifiuto già registrati, con l'intenzione aperta, il wrapper legittimo rilegge il riscatto una volta (E8).

Il nodo attende la fine dell'operazione su Twitch, quindi l'esecuzione dura di più. Un errore remoto non fa fallire il nodo, non cambia gli
argomenti e non tocca l'inventario: si trova nel registro (`remote_status`, `errorCode`) e nell'audit.

### Il wrapper legittimo (E7)

Tutte le condizioni devono valere insieme:

- l'azione che il motore **sta eseguendo** è quella indicata da `link.actionId`, come azione principale dell'esecuzione;
- la sua definizione in memoria **e** quella salvata adesso hanno la stessa forma, una di queste due: quella **operativa**, generata dall'attivazione
  (5 tentativi; consegna, poi un errore voluto solo con `temporary`), o la sola consegna con un tentativo. In entrambe: azione normale, si ferma al primo
  errore, nessuna scelta casuale, nessun ramo parallelo, non parte con la coda in pausa, nodo di consegna acceso e senza parametri né figli;
- l'azione salvata è accesa e ha un solo trigger, acceso, sui punti canale di Twitch e su quella ricompensa, senza altri filtri;
- il collegamento è all'inventario, acceso, non archiviato e riguarda lo stesso canale e la stessa ricompensa del riscatto autentico;
- i moduli Community e Twitch sono attivi, e l'esecuzione non è stata annullata o fermata.

Nome, gruppo, coda, priorità, cooldown, disposizione, durata massima e attesa tra i tentativi si possono cambiare. Il wrapper accodato da un'altra azione vale come
gli altri: conta l'azione eseguita. Se invece un'altra azione lo chiama **in linea** («Esegui azione» con attesa), l'esecuzione appartiene a quella
e non può aggiornare Twitch.

Il contenuto provvisorio (un nodo che fallisce), presente finché il collegamento non viene attivato, non ha questa forma. La forma generata e quella
riconosciuta nascono dalla stessa funzione (`buildOperationalWrapper`): non possono divergere.

### Consegna da un'altra automazione

Un'azione dell'utente con la stessa sotto-azione non può aggiornare Twitch. Che cosa fa dipende da chi altro può farlo.

- **Il wrapper operativo può occuparsene** (opzione automatica accesa, wrapper salvato intatto e acceso, senza cooldown, riscatto non concluso): non consegna e
  non scrive nulla, esito `not_applicable` / `wrapper_reserved`. La consegna spetta al wrapper, che conserva così l'unica autorizzazione. Se il wrapper non
  arriva a eseguirla (coda in pausa, coda piena), il riscatto aspetta: Riesegui sul wrapper.
- **Negli altri casi consegna come prima** (D-81): stesso servizio, stessa chiave, una sola consegna.

In questo secondo caso, con un'opzione automatica accesa, se arriva prima del wrapper crea lei l'intenzione e la sua autorizzazione va persa:
non passa al wrapper, non si ricrea, e il wrapper può soltanto rileggere. Il riscatto resta quindi in sospeso su Twitch, con l'intenzione aperta,
finché qualcuno non lo conclude. Succede solo con un wrapper alterato, spento, con cooldown o senza nuovi tentativi.

### Vita dell'autorizzazione

Nasce a transazione confermata, vive solo in memoria nell'elaborazione che ha creato l'intenzione e si consuma al primo uso, qualunque cosa
accada dopo. Non sopravvive alla fine del nodo, a un riavvio, a un nuovo tentativo o a Riesegui. Un riscatto rimasto `received` è diverso:
non ha ancora un'intenzione, quindi chi lo conclude crea la prima.

### Controlli ripetuti

Identità del wrapper, collegamento, moduli ed esecuzione si ricontrollano, senza memoria, all'inizio, prima di avviare l'aggiornamento e subito
prima di **ogni** richiesta, compresa la seconda dopo un 401. D-86 si ripete negli stessi punti e usa l'evento autentico di **quella** esecuzione:
due riscatti elaborati insieme non condividono nulla. Se un controllo fallisce l'aggiornamento non parte e l'intenzione resta aperta.

| Cambia durante l'attesa | Effetto |
|---|---|
| collegamento spento o archiviato, opzione automatica spenta, wrapper o trigger modificati, nuovo conflitto D-86 | nessun nuovo invio |
| modulo Community o Twitch disattivato, anche prima del riavvio che segue | nessun nuovo invio |
| account scollegato o sostituito, nuova sessione dello stesso account | nessun nuovo invio: le operazioni restano legate alla sessione iniziale |

Una richiesta già partita non si annulla: se la risposta arriva, si registra. D-86 ferma gli aggiornamenti, non le riletture; una [sospensione dopo un ripristino](#consegna-sospensioni) (D-93) ferma entrambi.

### Rilettura (E8)

Una sola lettura esatta per elaborazione, solo dal wrapper legittimo e solo con un'intenzione aperta; mai un aggiornamento, nemmeno se Twitch
risponde `UNFULFILLED`. Con uno spettatore bloccato dopo la consegna l'esito resta nascosto e non si legge. Due esecuzioni dello stesso riscatto
possono convivere: una aggiorna, l'altra al più legge.

### Tempo scaduto, annullamento e arresto

- Prima dell'invio: nessuna richiesta di modifica. La consegna resta. L'audit riporta `withheld`, il motivo preciso è nel log.
- Dopo l'invio: la risposta certa si registra anche se l'esecuzione è scaduta o annullata; non ne seguono altre richieste di modifica. Se la
  risposta è un 404 può seguire la sola lettura prevista.
- Arresto del server: da quel momento nessun nuovo invio. Una risposta arrivata entro i 5 secondi concessi alle automazioni si registra; oltre,
  l'intenzione resta aperta e l'esecuzione risulta interrotta.
- Al riavvio nulla si rilegge e nulla si invia da solo.
- **Twitch non ancora collegato.** Le automazioni ripartono prima del connettore. Se è previsto un aggiornamento automatico, il wrapper operativo non consegna
  subito: registra il riscatto, risponde `temporary` / `twitch_unavailable` e riprova. All'ultimo tentativo (circa 75 secondi in tutto) consegna comunque,
  perché l'oggetto spetta allo spettatore: l'aggiornamento può allora non partire e l'intenzione resta aperta. Con un accesso mancante (`needs_auth`) o il modulo spento non si aspetta.

### Fine improvvisa e recupero: che cosa è verificato

Prove in `p4-channel-rewards-crash-recovery.test.ts` (Step 4.6.2c.2e). **StreamForge intero** (bus, motore, Community, inventario, D-86, connettore
Twitch, SQLite in WAL) gira in un processo Node figlio, terminato con `SIGKILL`; un altro processo riapre lo stesso database. Twitch è simulato in un
processo diverso, quindi il suo stato e il conteggio delle richieste sopravvivono all'arresto. Tra i due si controlla solo una copia dei file: è il
nuovo StreamForge a recuperare il WAL. Fa eccezione l'operazione già riconosciuta, descritta sotto: lì il test modifica l'originale.
Nel figlio alcuni metodi sono avvolti per fermarsi nel punto voluto; collegamenti e wrapper sono accesi solo nel database di prova.

| Arresto | Subito dopo | Dopo il riavvio, senza interventi |
|---|---|---|
| evento salvato, esecuzione non ancora creata | nessuna consegna | il bus riprende l'evento: **prima** elaborazione, una consegna, al massimo un aggiornamento |
| esecuzione avviata, prima della transazione | nessuna consegna | esecuzione interrotta, nulla di nuovo |
| dentro la transazione: dopo registro, saldo, operazione, movimento, stato e intenzione, o subito prima del COMMIT | nessuna traccia, nemmeno con pagine non confermate già nel WAL | come sopra |
| dopo il COMMIT; durante verifica del token o gestibilità; durante il rinnovo dopo un 401 e prima del secondo invio | una consegna, intenzione aperta | invariato, nessuna richiesta |
| richiesta ricevuta da Twitch, applicata o no; risposta arrivata e non registrata | una consegna, intenzione aperta | invariato, nessuna richiesta |
| esito registrato, prima dell'audit o della fine dell'esecuzione | intenzione chiusa | resta chiusa, nessuna rilettura |
| durante una rilettura | intenzione com'era | invariato |
| esecuzione ancora in coda | nessuna consegna | una consegna; aggiornamento trattenuto e **mai** inviato dopo la connessione |
| annullamento già confermato all'utente | richiesta conservata | nessun nuovo tentativo, anche se l'azione ne prevede |

Cinque recuperi diversi, da non confondere:

- **prima elaborazione di un riscatto mai acquisito:** automatica se manca ancora l'esecuzione o se è in coda, altrimenti con Riesegui. Crea consegna,
  intenzione e autorizzazione; D-86 vale come sempre;
- **riscatto già acquisito:** la consegna è riconosciuta (`already_delivered`), nessuna operazione o movimento in più;
- **intenzione già salvata:** nessuna nuova autorizzazione, solo la rilettura E8;
- **Riesegui:** è una richiesta esplicita e segue le due regole precedenti;
- **esecuzione in coda:** riparte da sola, prima che Twitch sia pronto.

**Inventario.** Per ogni riscatto consegnato: una riga nel registro, un'operazione, un movimento, saldo di uno. Per ogni rifiuto: nessuna operazione. In ogni
prova `integrity_check`, `foreign_key_check` e la verifica dell'inventario riescono sui file lasciati dal processo terminato.

**Intenzioni.** Nascono solo con l'esito locale. Nessuna con l'opzione automatica spenta, con un impedimento temporaneo o con un'operazione già
riconosciuta. Quest'ultimo stato è costruito a mano: la transazione unica impedisce a un arresto di produrlo.

**E8 dopo il riavvio.** Una lettura al massimo per Riesegui, mai un aggiornamento.

| Situazione | Lettura | Intenzione |
|---|---|---|
| stato voluto | una, poi più nessuna | chiusa |
| stato opposto | una, poi più nessuna | chiusa e segnalata, inventario intatto |
| `UNFULFILLED`, 404, risposta non conclusiva | una | aperta |
| collegamento spento, wrapper alterato, altro account, sessione non valida | nessuna | aperta |

**Riscatti contemporanei.** Più riscatti interrotti in momenti diversi conservano ognuno il proprio stato, e rielaborarne uno non tocca gli altri. La stessa
notifica ripetuta, prima o dopo l'arresto, non consegna e non aggiorna di nuovo.

**I due limiti osservati con il wrapper a un solo tentativo.** Queste prove usano quello, scritto nel database: con il wrapper operativo sono
risolti come descritto in «Consegna da un'altra automazione» e «Tempo scaduto, annullamento e arresto».

- *Un'altra automazione consegna prima del wrapper.* L'oggetto arriva una volta, ma l'aggiornamento automatico non parte più: il wrapper può solo leggere,
  anche dopo un riavvio. Il riscatto resta in sospeso su Twitch finché qualcuno non interviene.
- *Recupero prima di Twitch.* Un'esecuzione già **in coda** riparte prima del connettore: consegna, aggiornamento trattenuto, intenzione aperta. Un
  **evento** non ancora diventato esecuzione riparte insieme al connettore, e l'ordine non è garantito: nelle prove l'aggiornamento è sempre
  partito, ma potrebbe essere trattenuto. In entrambi i casi è al massimo uno.

**Quattro arresti diversi:**

| Tipo | Stato |
|---|---|
| arresto ordinario | verificato in `p4-channel-rewards-operational.test.ts` |
| `SIGKILL` del processo | verificato qui |
| mancanza di corrente | **non verificata**: dipende anche da sistema operativo, filesystem e disco |
| ripristino di un backup | protetto per ciò che il backup contiene ([protocollo 5](#ripristino-di-un-backup-finalizzazione-durevole-in-sviluppo-per-la-040)); il resto passa dal [recupero amministrativo](#recupero-amministrativo). Un riavvio riapre l'ultimo stato, un ripristino ne riporta uno vecchio |

**Audit.** Registro, operazione d'inventario e intenzione sono lo stato operativo e si salvano nella stessa transazione. La voce di audit è solo una traccia
e si scrive **dopo** il COMMIT: un arresto in quell'istante può lasciarla mancante per sempre. Il recupero non la legge: senza quella voce non ripartono
né la consegna né un aggiornamento, e non viene ricostruita.

**Limiti di queste prove.**

- Twitch è simulato, e nessuna prova è stata fatta su UmbrelOS reale.
- Il limite locale di richieste al minuto viene azzerato tra le elaborazioni di prova: queste prove non verificano la limitazione delle richieste, né quella
  locale né quella di Twitch.
- L'impedimento temporaneo è provato con `busy`. `database_busy` non è stato combinato con un `SIGKILL`.

Non è una garanzia di una sola applicazione su Twitch: se la risposta si perde, StreamForge non sa se la richiesta è stata applicata finché non rilegge.

<a id="dashboard-channel-points"></a>
### Nella Dashboard: Community → Channel Points

- **Collegamenti.** Si sceglie la ricompensa letta da Twitch e un oggetto dell'inventario (quantità, durata) oppure un'azione. **Salvare non attiva**: «Attiva» è un comando a parte, che ripete le verifiche.
  Se altre automazioni o funzioni usano la stessa ricompensa, la finestra le elenca e chiede una conferma; se nel frattempo l'elenco cambia, la conferma va ridata.
- **Aggiornamenti su Twitch.** Spenti all'inizio, si possono accendere solo se Twitch conferma che la ricompensa è gestibile da questa applicazione.
- **Automazione generata.** Se è stata eliminata o modificata si vede qui e si usa «Ripara», che la ricrea spenta.
- **Registro.** Esito locale e stato su Twitch sono due etichette distinte. «Consegnato» non dice nulla di Twitch; «Azione avviata» non dice che l'azione è riuscita.

| Etichetta | Significato |
|---|---|
| Consegnato | l'oggetto è nell'inventario di StreamForge |
| Già consegnato | nelle esecuzioni: la stessa notifica è arrivata di nuovo, nessuna seconda consegna |
| Rifiutato | nessuna consegna, con il motivo |
| Azione avviata | l'azione scelta è partita; l'esito è nella sua cronologia |
| Errore temporaneo | consegna non conclusa, per esempio per il database occupato |
| Configurazione non valida | collegamento o oggetto da correggere |
| Sospeso dopo ripristino | fermo finché un amministratore non lo esamina |
| Aggiornamento remoto pendente | Twitch non è stato ancora aggiornato |
| Esito remoto incerto | la richiesta è partita e la risposta manca: si verifica con una lettura, oppure si rinuncia |

I collegamenti e il registro non si aggiornano da soli a ogni evento, perché l'elenco interroga Twitch: si usa «Aggiorna».

<a id="importazione-wrapper"></a>
### Importare automazioni con un'automazione generata

Un file importato in modalità «unisci» **non tocca** le automazioni generate dai collegamenti di questa installazione né i loro trigger: le salta e l'importazione le elenca. Vale anche se l'automazione era stata eliminata:
si ricrea solo con «Ripara». Importata come copia diventa un'azione comune, senza autorità sui riscatti.

*Difetto corretto nella 0.4.0 in sviluppo:* prima un file poteva sovrascrivere l'automazione generata o ricrearne una eliminata, aggirando «Ripara».

<a id="widget-overlay"></a>
### Negli overlay

I widget «Ultimi riscatti», «Saldo punti» e «Oggetti ricevuti» mostrano solo nome visualizzato, titolo, oggetti, esito locale e ora. Restano fuori id, login, motivi, messaggi, stato su Twitch, sospensioni e riscatti di utenti bloccati.
Vedi [OVERLAY_STUDIO.md](OVERLAY_STUDIO.md).

<a id="attivazione-collegamenti"></a>
### Attivare, disattivare e riparare un collegamento (Step 4.6.2d)

Un collegamento nasce spento. Salvarlo, importare automazioni o ripristinare un backup non lo accende **mai**: `enabled: true` in creazione o modifica resta
rifiutato (`activation_unavailable`). Servono richieste a parte, con permesso `community:write`; ognuna lascia una voce di audit.

| Richiesta su `/api/v1/community/channel-rewards/:id` | Effetto |
|---|---|
| `POST …/activate` `{ confirmConflicts? }` | rifà le verifiche, mette il wrapper operativo al posto del provvisorio **intatto**, accende tutto; `activeSince` = adesso |
| `POST …/deactivate` `{}` | spegne collegamento, wrapper e trigger. Funziona anche senza Twitch. Riscatti e intenzioni già registrati restano com'erano |
| `POST …/repair` `{ replaceModified? }` | rigenera, **spento**, un wrapper eliminato o modificato. Se è modificato serve `replaceModified: true`; il contenuto precedente resta tra le versioni dell'azione |

Verifiche dell'attivazione, in una sola transazione dopo aver letto Twitch. Se una fallisce non cambia nulla.

| Controllo | Errore |
|---|---|
| nessuna sospensione da ripristino (D-93) | `restore_hold` |
| account collegato, ed è quello del collegamento | `account_missing`, `account_mismatch` |
| ricompensa letta adesso nel canale | `reward_unverifiable`, `reward_unavailable` |
| oggetto e quantità, o azione scelta, ancora validi | come alla creazione |
| wrapper riconosciuto | `wrapper_missing`, `wrapper_modified` |
| azione scelta non già attiva sulla stessa ricompensa | come alla creazione |
| conflitti con altre automazioni | `coexistence_confirmation_required` |
| con un'opzione automatica accesa: ricompensa gestibile e nessun conflitto, nemmeno confermato (D-86) | come alla creazione |

- **La conferma dei conflitti vale per ciò che si è visto.** Si rimanda il `conflictsKey` letto nello stato del collegamento: se nel frattempo compare un altro
  conflitto non vale più.
- **I riscatti precedenti restano esclusi**, anche se Twitch li notifica di nuovo: `before_activation`. Vale a ogni nuova attivazione.
- **Un wrapper modificato non si sovrascrive mai da solo.** Il collegamento risulta `wrapper_modified`; consegna secondo ciò che contiene, senza autorità su Twitch.
- Attivare un collegamento già attivo e intatto non cambia nulla. Se è acceso ma il suo wrapper è stato spento a mano, è una nuova attivazione.
- Un collegamento attivo si può modificare: vale dai riscatti successivi e `activeSince` non cambia.

### Collegamenti a un'azione (D-84)

Il wrapper è lo stesso. Registra il riscatto come `started`, con `runId`, **nella stessa transazione** che mette in coda l'azione scelta: insieme o niente.

- **Al massimo un avvio automatico per riscatto.** Duplicati, Riesegui del wrapper e riavvii trovano `already_started`. Un'altra automazione non può avviarla (`action_link`).
- **Nessuna promessa sugli effetti.** `started` dice che l'avvio è registrato, non che l'azione sia riuscita. I tentativi configurati **nell'azione** restano suoi e
  possono ripeterne gli effetti. Un esito incerto si guarda nella cronologia e lo decide un amministratore.
- Azione spenta o eliminata al momento del riscatto: `rejected` / `action_unavailable`, definitivo.
- L'azione scelta non viene mai modificata. Su Twitch non si completa e non si annulla nulla.
- **Dopo un ripristino** l'esecuzione avviata, se nel backup non era conclusa, resta sospesa come quelle dei riscatti, qualunque cosa faccia l'azione, con i suoi nuovi
  tentativi: può essere già avvenuta dopo il backup.

### Riscatti sospesi e wrapper operativi (G5)

Decisione definitiva: un riscatto sospeso riceve sempre `restore_hold`, anche se risulta già consegnato. Il wrapper finisce lì: dopo la consegna non contiene altri
effetti, quindi né `restore_hold` né `already_delivered` ne autorizzano. `already_delivered` non è un permesso a proseguire: chi lo usa in un'azione propria per
far partire altri effetti li ripete a ogni duplicato. Nessun esito precedente ricrea un'autorizzazione verso Twitch.

### Verificato (Step 4.6.2d)

`p4-channel-rewards-activation.test.ts`: solo API ed Event Bus, con motore, inventario, connettore, backup e SQLite reali e Twitch simulato. Copre creazione,
modifica, attivazione, disattivazione, riparazione, conflitti, consegna, rifiuto, attesa di Twitch, duplicati, riscatti contemporanei, esito remoto incerto, cambio di sessione
e di account, avvio di azioni, ripristino di un backup vero e nuova attivazione. Con `SIGKILL`: durante l'attivazione e l'avvio di un'azione, prima e dopo il COMMIT.

## Conflitti prima dell'invio: controllo D-86 (in sviluppo per la 0.4.0)

> Collegato al percorso operativo (Step 4.6.2c.2d.3): vale per i collegamenti attivi con un'opzione automatica accesa.

Subito prima di un aggiornamento chiede: tra ciò che si può analizzare adesso, qualcun altro può aggiornare questo riscatto?

| Risposta | Significato | Invio |
|---|---|---|
| `clear` | nessun conflitto rilevato | permesso, se passano gli altri controlli |
| `conflict` | un'automazione o un'esecuzione può aggiornare proprio questo riscatto | no |
| `unknown` | qualcosa non si può stabilire, un limite è superato o una lettura è fallita | no |

**`clear` non è un'esclusiva.** Il controllo è sincrono, sola lettura e senza cache: legge di nuovo tutto a ogni chiamata, e
va ripetuto prima di ogni invio. Restituisce fino a 20 motivi (codice, azione, esecuzione), prima i conflitti, e quanti ne ha omessi.

### Decisioni

| | Approvato | Stato |
|---|---|---|
| E1 | un'azione senza trigger conta solo se raggiungibile o già in esecuzione | realizzato |
| E2 | all'invio si esclude un percorso solo se provenienza autentica e CP9 impediscono davvero l'aggiornamento | realizzato |
| E3 | il titolo è quello dell'evento autentico salvato | realizzato |
| E4 | avvii diretti: stesso riscatto conflitto, ogni altro caso `unknown` | realizzato |
| E5 | esecuzione in corso con definizione non verificabile: `unknown` | realizzato, con la prova di E10 |
| E6 | si seguono le azioni disattivate che il motore può eseguire o riattivare | realizzato |
| E7 | solo il wrapper coerente del collegamento può usare l'autorizzazione | realizzato, vedi «Percorso operativo» |
| E8 | una sola lettura nel rielaborare un'intenzione aperta, mai un nuovo invio | realizzato, vedi «Percorso operativo» |
| E9 | un solo metodo di lettura circoscritto nell'archivio delle automazioni | realizzato; esteso per E10 al solo ordine delle modifiche, in memoria |
| E10 | la stabilità di una definizione si prova con l'ordine delle modifiche, mai con date e orologi | realizzato |

### Definizioni

L'analisi è quella già usata nella configurazione dei collegamenti: trigger per id, per titolo o senza filtro, condizioni con
tutti i rami, macro, azioni in linea e accodate. Riferimenti dinamici, script, richieste di rete, eventi personalizzati e
sotto-azioni sconosciute danno `unknown`. Due differenze **solo all'invio**:

- il titolo si confronta con quello dell'evento salvato, con le stesse regole del motore. Un titolo cambiato dopo su Twitch o
  negli argomenti non conta; se manca, o se l'evento non corrisponde al riscatto, la risposta è `unknown`;
- le automazioni avviate da altri tipi di evento del catalogo non si segnalano: CP9 rifiuta il loro aggiornamento. Un tipo di
  trigger fuori dal catalogo resta `unknown`.

Uno script o una richiesta di rete in un'automazione di un **altro** evento, finché è ferma, non si segnala (nemmeno nella
configurazione): potrebbe partire in qualunque momento e rendere `unknown` quasi ogni installazione. Appena è in coda o in corso, invece, conta.

Il wrapper di un collegamento **non ha eccezioni**: quello legittimo non contiene «Completa/rimborsa riscatto» e risulta
compatibile, uno modificato si analizza come ogni altra azione. I collegamenti di Effetti e Soundboard con «gestisci il
riscatto» risultano in conflitto; senza, compatibili.

**Azioni disattivate (E6).** Un trigger non le avvia, ma «Esegui azione» **senza attesa** le esegue comunque: ora si seguono.
Con attesa il motore le salta: contano solo se qualcosa può riattivarle con «Abilita/disabilita azione». Se lo fa la stessa catena è
un conflitto; se lo fa un'altra automazione, o un riferimento dinamico, è incerto. **La correzione vale anche nella
configurazione dei collegamenti**: qualche conflitto prima invisibile ora compare. È voluto; nessuna automazione viene modificata.

### Esecuzioni vive

Si considerano quelle in coda (anche ritardate per un nuovo tentativo o in una coda in pausa) e quelle in corso. Quelle concluse
o interrotte no: un'interrotta non riprende, il riavvio ne crea eventualmente una nuova, visibile.

| Esecuzione che può arrivare a «Completa/rimborsa riscatto» | Risposta |
|---|---|
| evento autentico, stesso canale e stesso riscatto | `conflict` |
| evento autentico diverso (altro riscatto, comando, evento derivato) | nessun conflitto: CP9 la limita o la rifiuta |
| avvio diretto o debugger reale con l'id di questo riscatto | `conflict` |
| avvio diretto o debugger reale, ogni altro caso | `unknown`: gli argomenti possono cambiare durante l'esecuzione |
| provenienza non verificabile | `unknown` |
| simulazione del debugger provata dal server | ignorata |
| modalità sconosciuta | trattata come reale |

Script, richieste di rete e riferimenti dinamici danno `unknown` **anche** in un'esecuzione di un altro riscatto: CP9 limita la
sotto-azione, non ciò che fanno loro. In coda vale la definizione salvata, che è quella che il motore userà, anche se l'azione è
stata spenta; se è stata eliminata l'esecuzione fallisce prima di ogni effetto e si ignora.

**Definizione in uso (E5).** Quella di un'esecuzione in corso è solo nella memoria del motore. Si considera uguale a quella
salvata solo se è provato che, da quando l'esecuzione è partita, né l'azione né alcuna di quelle che nomina sono state scritte o
eliminate. Contano macro, figlie a ogni livello e azioni disattivate; un riferimento per nome non si può seguire e dà `unknown`,
come quelli dinamici. In ogni altro caso la risposta è `unknown`.

### Ordine delle modifiche (E10)

La prima versione confrontava la data dell'ultima modifica con quella di avvio. Non bastava: se l'orologio tornava indietro,
un'azione veniva modificata (o eliminata e ricreata) e poi l'orologio recuperava, senza un controllo nel mezzo, la modifica
sembrava precedente all'avvio. Il controllo rispondeva `clear` mentre il motore usava ancora la definizione che aggiornava il
riscatto. **Date, margini e orologi non sono più usati come prova.**

L'archivio delle automazioni tiene ora in memoria un contatore che cresce a ogni scrittura o eliminazione di un'azione, e annota
quale valore aveva quando ogni esecuzione è partita.

| Momento | Effetto |
|---|---|
| avvio dell'archivio | nessuna annotazione: le azioni già presenti non ne hanno bisogno, le esecuzioni sì |
| scrittura, eliminazione, ricreazione, ripristino | valore nuovo, anche se il contenuto è identico; si annota **prima** di scrivere |
| scrittura fallita o annullata da un rollback | il valore resta: si perde una prova, non se ne crea una |
| esecuzione in coda | nessuna annotazione: userà la definizione salvata al momento dell'avvio |
| esecuzione che parte, debugger compreso | annotata dopo che la riga è stata scritta; un secondo avvio della stessa riga non la rinnova |
| avvio dentro una transazione | non annotata: ciò che il motore legge potrebbe essere annullato |
| conclusione, errore, annullamento | annotazione rimossa |
| nuovo tentativo | è un'esecuzione nuova, con una prova nuova |
| riavvio | non si ricostruisce nulla; le esecuzioni rimaste in corso diventano interrotte |

Senza annotazione l'esecuzione è `unknown`. Il contatore non autorizza nulla e serve solo a questo controllo; database, code ed
esecuzioni restano come prima.

**Perché è una prova.** Verificato nel codice e con il motore reale:

- il motore annota l'avvio e solo **dopo** legge la definizione, sempre dal database e senza copie in memoria. Macro e azioni
  figlie si leggono quando vengono chiamate, quindi ancora dopo, anche nei rami paralleli, nei nuovi tentativi e nel debugger. Una
  modifica tra annotazione e lettura dà un dubbio in più, mai uno in meno;
- tutte le scritture delle azioni passano da due metodi dell'archivio: editor, importazione, ripristino di versioni, eliminazione
  di una coda, attivazione e disattivazione, protezione dai cicli, Effetti, Soundboard e collegamenti Channel Points;
- il server crea una sola istanza dell'archivio. Il ripristino di un backup avviene all'avvio, prima di aprire il database.

**Assunzione.** Un programma esterno che scrive nel file del database, o una futura seconda istanza dell'archivio, non verrebbe
visto. Oggi nel server non esistono.

**Memoria.** Al massimo 1.000 esecuzioni annotate e 5.000 azioni modificate (circa 650 KiB in tutto). Un'esecuzione oltre il
primo limite non è annotata; oltre il secondo si perdono le prove di quelle in corso. In entrambi i casi la risposta è `unknown`, e
le esecuzioni successive hanno prove nuove. Le azioni modificate si ricordano solo finché qualcosa è in corso. Nessun timer.

### Limiti e prestazioni

| Limite | Valore | Perché |
|---|---|---|
| nodi esaminati | 50.000 | già in uso; condiviso da definizioni ed esecuzioni |
| azioni, trigger | 5.000, 10.000 | contati prima di leggerli |
| testo delle definizioni | 16 MiB | interpretarlo costa più che visitarlo: si misura prima |
| esecuzioni vive pertinenti | 500 | approvato; quelle in coda innocue non si contano |
| esecuzioni vive scorse | 20.000 | il doppio della capienza di una coda; la cronologia non si scorre |
| code diverse nella cronologia | 1.000 | una ricerca nell'indice per ciascuna |

Superarne uno dà `unknown`, mai un risultato parziale. Le letture usano gli indici esistenti.

Misure **sintetiche** su un Mac (Apple M2 Pro, Node 26.13.1, 30 ripetizioni, SQLite su disco), non una garanzia per Umbrel:

| Caso | Mediana | Massimo |
|---|---|---|
| 100 azioni da 20 nodi | 1,3 ms | 3,0 ms |
| 500 azioni da 20 nodi | 6,8 ms | 7,8 ms |
| 2.000 azioni da 20 nodi | 38 ms | 43 ms |
| 2.600 azioni da 20 nodi (oltre il limite dei nodi) | 48 ms | 53 ms |
| 100 azioni e 200.000 esecuzioni concluse | 1,2 ms | 1,8 ms |
| come sopra, con 9.500 in coda innocue e 500 pertinenti | 7,4 ms | 8,5 ms |
| 4.000 azioni e macro in ciclo | 9,2 ms | 11 ms |

Durante il controllo il server non fa altro, e per ogni invio si ripete almeno tre volte.

Con E10, stesse condizioni: 500 azioni da 20 nodi e 200 esecuzioni in corso annotate, 7,5 ms di mediana (massimo 8,3). Il
tracciamento non cambia in modo misurabile il salvataggio di un'azione e aggiunge circa 1 µs a ogni esecuzione (database in memoria).

### Che cosa resta possibile

- Tra il controllo e la richiesta, e mentre la richiesta è in viaggio, può partire un'altra esecuzione o un amministratore può
  avviare un'azione. Il controllo riduce la finestra, non la elimina.
- Un'esecuzione già conclusa può aver lasciato una richiesta in viaggio verso Twitch (per esempio dopo un tempo scaduto).
- Non si vedono il pannello di Twitch, altre applicazioni, altre installazioni di StreamForge, né i moduli che aggiornassero
  riscatti senza passare dalle automazioni.
- Un trigger o un'azione spenti e non richiamati non contano: se vengono riaccesi, lo vede il controllo successivo.
- Dopo un ripristino il controllo non distingue le esecuzioni ripristinate: lo fa **D-93**, con le sospensioni.

### Difetti del motore, non corretti

Sono precedenti a questo lavoro e vanno decisi a parte.

**Azioni disattivate.** «Esegui azione» senza attesa accoda ed esegue anche un'azione **disattivata**, e un'azione spenta dopo l'accodamento parte lo
stesso: il motore controlla lo stato solo per i trigger e per le chiamate in linea. Riguarda tutte le automazioni. Il controllo ne
tiene conto; il comportamento del motore resta invariato.

**Coda bloccante ricreata.** Eliminando una coda bloccante con un'esecuzione in corso e ricreandola con lo stesso identificativo,
le due esecuzioni possono procedere insieme.

**«Esci dal ciclo» e «Prossima iterazione» in un gruppo parallelo** sono ignorati: il ciclo continua.

**Annullamento in sequenza.** Se si annulla un'azione mentre un nodo non interrompibile sta per fallire da solo, la riga risulta
`failed` con l'errore del nodo, non `cancelled`. Il nuovo tentativo automatico, invece, non parte più: né subito (P13) né dopo un riavvio (P14).

**Debugger all'arresto del server.** L'arresto annulla le sessioni ma non attende quelle ferme su un nodo non interrompibile: la riga resta
`running`, il motore prova a scriverla a database chiuso e al riavvio diventa `interrupted`. Nessun nodo nuovo parte.

**«Annullata» nella Dashboard** può comparire anche se l'esecuzione era già conclusa: la pagina non guarda l'esito restituito dall'API.

Il difetto dei rami paralleli è invece corretto: vedi la sezione seguente. È corretta anche la **ripresa di un'esecuzione ritardata**: se la scadenza cade tra la ricerca in coda e il
calcolo della prossima sveglia, il motore ricontrolla una volta e la fa partire, senza verifiche periodiche.

## Rami paralleli: quando un'esecuzione è davvero finita (in sviluppo per la 0.4.0)

> La validazione e il commit di questa correzione sono **prerequisiti dello Step 4.6.2c.2d.3** (integrazione operativa del
> controllo D-86), non soltanto dell'attivazione dei collegamenti.

### Il difetto corretto

In un'azione o in un gruppo con nodi in parallelo, l'esecuzione si chiudeva appena **un** ramo terminava prima degli altri, in due casi:

- un ramo **falliva**: riga `failed`;
- un ramo eseguiva **«Interrompi azione»** (`logic.break`): riga `done`.

Gli altri rami continuavano, anche con «Completa/rimborsa riscatto». La riga era già conclusa, quindi il controllo D-86 poteva
rispondere `clear`, la coda si liberava, un nuovo tentativo partiva mentre il precedente agiva ancora, e l'arresto non li attendeva. Un
evento prodotto da un ramo rimasto indietro perdeva l'origine: ripartiva come amministrativo, a inizio catena, fuori dalla protezione dai cicli.

### Regole

| | Regola |
|---|---|
| P1 | l'esecuzione si conclude solo quando sono conclusi tutti i suoi rami |
| P2 | `logic.break` ferma gli altri rami del blocco e li attende; interrompe l'azione, la macro o la figlia che lo contiene |
| P3 | il primo errore, in ordine di tempo, decide l'esito |
| P4 | gli errori successivi restano nel log e nella traccia |
| P5 | nei rami fermati non parte nessun nodo nuovo; quello già avviato si attende |
| P6 | il segnale di arresto è del solo blocco parallelo: «Prova», macro e rami esterni seguono le proprie regole |
| P7 | un nodo non interrompibile si attende fino al suo limite, anche oltre il tempo massimo dell'azione |
| P8 | il posto nella coda si libera solo alla conclusione effettiva |
| P9 | un nuovo tentativo si crea solo dopo l'ultimo ramo del precedente |
| P10 | la prova dell'ordine delle modifiche (E10) dura quanto l'esecuzione |
| P11 | all'arresto del server i rami si fermano e si attendono entro i cinque secondi già previsti |
| P12 | nel debugger è visibile una pausa alla volta; gli altri rami attendono il turno |
| P13 | l'arresto di un ramo, l'annullamento dell'utente e il tempo scaduto sono motivi distinti |
| P14 | l'annullamento dell'utente è registrato su disco prima di essere confermato, e vale anche dopo un riavvio |
| P15 | decide solo l'esito della registrazione: un errore nel ripristinare la configurazione di SQLite non la invalida |

L'invariante per D-86: un'esecuzione non diventa conclusa mentre un suo ramo può ancora avviare nodi o ha lavoro locale non finito. Il
controllo, E10 e CP9 non sono stati modificati e non esistono eccezioni per i collegamenti. Per tutta la durata effettiva restano validi
identità, provenienza, catena, radice, chiavi di idempotenza, contatori e decisioni casuali.

### Arresto cooperativo

Si interrompono davvero «Attendi», le richieste web e Discord. Le richieste a Twitch, YouTube, OBS e Bridge e gli script finiscono
da soli, entro i loro limiti. Nel log un ramo fermato compare con `■`, un errore con `✗`. «Continua dopo un errore» non ferma nessun ramo.

Se più motivi si sovrappongono prima della conclusione:

| Prima | Poi | Esito | Nuovo tentativo automatico |
|---|---|---|---|
| errore o `logic.break` | annullamento dell'utente | `cancelled` | no |
| errore o `logic.break` | tempo scaduto | `failed`, «Timeout» | secondo la politica dell'azione |
| tempo scaduto | annullamento dell'utente | `failed`, «Timeout» | no |
| annullamento dell'utente | errore del nodo in corso | `cancelled` | no |
| errore | arresto degli altri rami | `failed`, errore originale | secondo la politica dell'azione |

L'errore originale resta sempre nel log. Se dopo l'annullamento tutti i nodi già avviati riescono e non ne restano altri, la riga è `done`,
come già accade in sequenza.

### Annullamento durevole (P14)

**Il difetto.** L'annullamento era ricordato solo in memoria. Se il server si fermava prima della fine del nodo in corso, la riga restava
`running`; al riavvio diventava `interrupted` e, se l'azione prevedeva altri tentativi, ne partiva uno nuovo.

| | Arresto ordinario | Fine improvvisa del processo (`SIGKILL`) |
|---|---|---|
| in sequenza | difetto preesistente | difetto preesistente |
| in parallelo | **regressione** di questa correzione, trovata prima del commit: attendendo tutti i rami, la riga resta `running` più a lungo | difetto preesistente |

**L'ordine.** Quando l'utente annulla un'esecuzione in corso, il motore:

1. scrive `__cancelRequested` negli argomenti della riga, senza toccare gli altri, e attende il disco;
2. ferma il lavoro in modo cooperativo;
3. conferma;
4. chiude la riga solo quando il lavoro locale è finito. Fino ad allora l'esecuzione resta `running` e visibile al controllo D-86.

| Il server si ferma | Al riavvio |
|---|---|
| prima della registrazione | nessuna conferma è stata data: vale la ripresa ordinaria |
| dopo la registrazione, anche senza conferma | `interrupted`, nessun nuovo tentativo |
| dopo la conferma o durante la conclusione | `interrupted`, nessun nuovo tentativo |
| a riga conclusa | l'esito resta quello registrato |

**La configurazione di SQLite.** Di norma la connessione usa `synchronous = NORMAL`. Per questa sola scrittura, e per l'annullamento di
un'esecuzione in coda, il motore passa a `synchronous = FULL` e subito dopo ripristina il livello di prima, senza che altro possa inserirsi nel
mezzo. Se il livello è già `FULL` o `EXTRA` per scelta dell'applicazione, non lo tocca.

**Registrazione e ripristino sono due esiti distinti (P15).** Conta solo il primo:

| `FULL` | Scrittura | Ripristino | Risultato |
|---|---|---|---|
| riuscito | riuscita | riuscito | annullamento accettato |
| fallito | non eseguita | tentato | errore di `FULL` |
| riuscito | fallita | riuscito | errore della scrittura |
| riuscito | riuscita | **fallito** | annullamento accettato, con avviso |
| riuscito | fallita | fallito | errore della scrittura, con un secondo avviso |

Prima di P15 il quarto caso rispondeva con un errore senza fermare l'esecuzione: se poi il nodo in corso falliva, la richiesta già registrata
andava persa e partiva un nuovo tentativo.

Dopo un ripristino fallito la connessione resta a `FULL`: scritture più lente, garanzie non inferiori. Il motore ricorda il livello da
ripristinare e ci riprova al successivo annullamento, senza timer né ripetizioni automatiche; un riavvio riparte comunque da `NORMAL`. Il
ricordo si perde se nel frattempo il livello è cambiato; un `FULL` impostato di nuovo a mano dopo il guasto non sarebbe invece distinguibile,
ma l'applicazione non lo fa in nessun punto.

**Diagnostica.** Ogni guasto produce un avviso nei log del processo, con l'id dell'esecuzione e l'errore di SQLite, mai gli argomenti:
`SF_CANCEL_SYNC_FULL`, `SF_CANCEL_WRITE`, `SF_CANCEL_RESTORE_AFTER_WRITE`, `SF_CANCEL_RESTORE_AFTER_FAILURE`. Sono avvisi di Node sullo
standard error: non compaiono nella pagina Diagnostica. Un guasto della diagnostica non cambia l'esito.

**Se la registrazione non riesce** la richiesta non è accettata: l'API risponde con un errore, l'esecuzione prosegue e si può riprovare.
Lo stesso vale per una richiesta fatta dentro una transazione aperta, che un rollback toglierebbe, e per le esecuzioni ancora in coda.

**Che cosa non è un annullamento dell'utente.** Il tempo scaduto, l'arresto degli altri rami, l'arresto del server e la fine improvvisa del
processo non scrivono la chiave: resta la politica dell'azione. Le sessioni del debugger non la scrivono perché non si ripetono mai, e l'arresto
del server le annulla con lo stesso comando.

**La chiave è del motore.** Non si imposta né si toglie da argomenti, eventi, API, debugger, macro o nodi, e non compare nelle API.
«Riesegui», i nuovi tentativi e le azioni accodate partono senza. Resta nella riga conclusa, come prova.

**Compatibilità.** Nessuna migrazione. Le righe senza la chiave si riprendono come prima. Un annullamento chiesto con una versione precedente e non
concluso prima dell'aggiornamento non è riconoscibile: può ancora dare un nuovo tentativo.

### Debugger

Con due rami in pausa la seconda sostituiva la prima, che non riceveva più comandi: la sessione poteva restare aperta fino al riavvio.
Ora ogni comando agisce sulla pausa visibile; poi tocca al ramo successivo, se deve ancora fermarsi. «Ferma», il limite di pausa e la fine
del blocco liberano tutte le pause interessate. L'API e la Dashboard non cambiano.

### Differenze dalla 0.3.0

- I rami ancora attivi dopo un errore o un'interruzione **non proseguono più**. Chi vuole che finiscano usa «Continua dopo un errore».
- Un'esecuzione può restare `running` più a lungo, e con lei una coda bloccante; durata e fine comprendono l'ultimo ramo.
- «Prova» in un ramo non toglie più «Continua dopo un errore» agli altri.
- Dopo un annullamento confermato all'utente non parte un nuovo tentativo automatico di quell'esecuzione, in sequenza o in parallelo, nemmeno
  se il server si riavvia prima della conclusione (P14). «Riesegui» resta possibile.
- Schema, API, automazioni salvate e azioni in sequenza restano compatibili.

### Limiti

- Fermare un ramo non revoca un effetto già inviato. Dopo un tempo scaduto o un'interruzione, l'esito remoto può essere ignoto: la fine
  dell'attesa non dice che cosa ha fatto il servizio, e D-86 non può stabilirlo.
- L'annullamento durevole riguarda i nuovi tentativi, non gli effetti remoti: una richiesta già inviata può compiersi. La garanzia è provata
  terminando davvero il processo (`SIGKILL`), che non equivale a una mancanza di corrente: lì dipende anche da filesystem e disco, e non è
  stata provata. I guasti di SQLite della tabella P15 sono simulati, su motore e database veri.
- Un nodo che non terminasse mai terrebbe occupato il posto in coda, come già in sequenza.
- Se l'arresto supera i cinque secondi la riga non viene chiusa ad arte: al riavvio diventa `interrupted`. Una richiesta già partita può
  comunque compiersi. Lo stesso vale per un arresto improvviso.
- «Riesegui» su un'esecuzione reale resta una richiesta esplicita, possibile anche mentre l'originale è in corso: crea un'esecuzione distinta.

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
3. ricontrolla che account e token non siano cambiati nell'attesa;
4. controlla che il riscatto non sia [sospeso dopo un ripristino](#cp9-sospensioni) e invia subito, con quello stesso token.

Il passo 2 resta necessario anche ora che account e token si salvano insieme: un'installazione precedente può averli
già incoerenti nel database. Un token scaduto si rinnova una volta e si verifica di nuovo. Se la verifica non riesce, l'aggiornamento non
parte. Nessun secondo invio usa credenziali non verificate di nuovo, né salta il controllo della sospensione.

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
- Questa sotto-azione non registra le richieste incerte: l'intenzione persistente riguarda solo i collegamenti di
  Community.
- L'analisi dei conflitti (D-86) non garantisce l'assenza di altri aggiornamenti. Nella configurazione dei collegamenti non
  vede le azioni senza trigger né le esecuzioni vive; il controllo prima dell'invio le vede.
- Tre protezioni distinte: **CP9** decide quale riscatto e quale account; **`remote_pending`** conserva
  le richieste incerte dei collegamenti (inerte finché non si possono attivare); **D-93** ferma
  le esecuzioni ripristinate in Automation e, qui, ogni aggiornamento di un [riscatto sospeso](#cp9-sospensioni).
- **CP9 da solo non è la protezione dopo un ripristino (D-93).** Le sue regole dicono *quale* riscatto e *quale* account. Se sia ancora
  opportuno aggiornarlo lo dice soltanto la sospensione, che copre i riscatti aperti trovati nel registro durante la finalizzazione: un riscatto
  concluso prima del backup, o mai registrato da un collegamento, non è sospeso e si può aggiornare di nuovo.

## Ripristino di un backup: finalizzazione durevole (in sviluppo per la 0.4.0)

> **D-93 è realizzata**, con i [limiti dichiarati](#limiti-d93). Dopo un ripristino, prima che parta qualunque modulo, avvengono
> sempre: revoca di sessioni, dispositivi Bridge, chiavi API esterne e webhook in entrata, spegnimento dei collegamenti, [sospensioni](#sospensioni-dopo-un-ripristino-in-sviluppo-per-la-040)
> di riscatti, esecuzioni, derivate e consegne, contrassegno di ciò che riparte con limiti, audit. Automation, l'Event Bus, CP9, la consegna, E7 ed E8
> [le rispettano](#sospensioni-rispettate). Il resto è un [atto amministrativo](#recupero-amministrativo). Un collegamento sospeso non si attiva finché non viene rilasciato.

### Il difetto corretto

`pending.json` veniva tolto prima delle revoche, e l'avvio successivo non sapeva più del ripristino. Un arresto o un errore in quell'intervallo
lasciava valide per sempre le vecchie sessioni e i dispositivi Bridge del backup, senza audit. Inoltre le revoche e l'audit erano tre scritture separate.

### Marker

Nella cartella `restore/` dei dati. Dall'inizio dell'applicazione alla finalizzazione confermata ne esiste sempre almeno uno.

| File | Significato | Contenuto |
|---|---|---|
| `pending.json` | ripristino preparato, da applicare | come prima, più identità; può contenere la master key d'origine |
| `finalize.json` | ripristino applicato, da finalizzare | `v`, `restoreId`, `stagedAt`, `backupCreatedAt`, `preRestoreDir`, `migrations`, `binding`; **nessuna chiave** |

- `restoreId` è casuale (UUID), non deriva dall'orologio: due ripristini dello stesso backup sono operazioni diverse.
- `binding` è uno SHA-256 che lega l'identità al database: migrazioni del backup con checksum e data, id della master key, numero e ultimo id
  dell'audit. Non cambia con le migrazioni applicate dopo. È un'impronta di **metadati, non un'identità
  univoca del database**. Verificato: due copie con dati applicativi diversi, o con una voce di audit riscritta, ma con gli stessi metadati risultano
  uguali. Distingue invece una voce di audit in più o in meno, un'altra master key e una migrazione diversa. Due backup scaricati in momenti diversi
  dalla stessa installazione risultano diversi, perché ogni download aggiunge una voce di audit. Uno scambio non rilevato richiede di sostituire i
  file a mano; anche allora la finalizzazione revoca sessioni e Bridge del database presente. L'integrità del contenuto è verificata alla preparazione.
- Un `pending.json` preparato da una versione precedente non ha identità: al primo avvio la riceve e la salva prima di toccare qualunque altro file.

### Ordine

1. Lettura e controllo dei marker; verifica che il database preparato sia quello di `pending.json`. Nessun file è ancora cambiato.
2. Vecchi file in `backups/pre-restore-*`, database installato, chiavi.
3. Sincronizzazione delle cartelle, scrittura di `finalize.json` (temporaneo, fsync, rename, fsync della cartella).
4. Rimozione di `pending.json` e fsync della cartella.
5. Apertura del database, verifica che corrisponda al marker, migrazioni, `keys.open()`.
6. **Finalizzazione**, pulizia dei temporanei, sincronizzazione di `restore/` e `keys/`, infine rimozione di `finalize.json`.
7. [Controllo obbligatorio delle sospensioni](#controllo-obbligatorio-allavvio), a ogni avvio, anche senza un ripristino.
8. Solo ora `host.init()`, connettori, motore Automation, bus e integrazioni.

Non dipende dal modulo Community, da Twitch né dallo stato di blocco delle chiavi. Senza marker l'avvio è quello di sempre.

### Finalizzazione

Una sola transazione con `synchronous = FULL`, in quest'ordine: revoca delle sessioni, revoca dei dispositivi Bridge, riga in
`restore_finalizations` (le sospensioni vi fanno riferimento), sospensione e spegnimento dei collegamenti, sospensione dei riscatti,
delle esecuzioni, delle loro derivate e delle consegne, contrassegni, revoca delle chiavi API esterne e dei webhook in entrata, audit `backup.restored`. Il marker si toglie solo dopo aver riletto la riga di finalizzazione.

- **Idempotenza.** Un `restoreId` già registrato non ripete revoche, sospensioni né audit: resta da togliere il marker. Si guarda la registrazione, mai l'audit.
- **Protocollo.** Dice che cosa ha scritto la transazione, non che cosa controlla il codice in esecuzione: i controlli di consegna, CP9, E7 ed E8 non sono
  attestati da questa riga.

  | `protocol` | Protezioni applicate |
  |---|---|
  | 1 | revoca di sessioni e dispositivi Bridge, con audit |
  | 2 | protocollo 1, più collegamenti spenti e sospesi e riscatti aperti sospesi |
  | 3 | protocollo 2, più esecuzioni pertinenti fermate e sospese, consegne pertinenti ad Automation `dead` e sospese |
  | 4 | protocollo 3, più [derivate delle sospese](#derivate-g12), anche concluse, e [contrassegno](#contrassegno-f4) di esecuzioni pertinenti in coda, timer a scatto singolo accesi, scatti in attesa |
  | 5 (attuale) | protocollo 4, più revoca di [tutte le chiavi API esterne](#chiavi-api-ripristinate) e di [tutti i webhook in entrata](#webhook-ripristinati) ripristinati |

  Le righe con protocollo da 1 a 4 restano come sono: nessuna conversione e nessuna sospensione retroattiva. Con un marker residuo la riga vale solo se il suo `protocol` è
  **esattamente** quello della versione in uso: altrimenti l'avvio è bloccato, senza convertire o riscrivere la riga, senza nuove revoche né audit e
  con il marker conservato.
- **Errore prima o durante il commit:** tutto annullato, marker conservato, avvio bloccato; il prossimo avvio ripete da capo.
- **Errore dopo il commit:** la finalizzazione vale. Se il livello di SQLite non torna a `NORMAL` si resta a `FULL`; se il marker non si toglie si
  parte con un avviso e ci riprova il prossimo avvio. Finché quel marker esiste non si può preparare un altro ripristino.
  Il riavvio non tocca sessioni e dispositivi creati dopo la finalizzazione. Se la registrazione manca, o ha un'altra impronta, l'avvio è bloccato.

**Compatibilità.**

| Situazione | Esito |
|---|---|
| backup precedente a `core/0011`, compreso lo schema 0.3.0 | migrazioni, poi finalizzazione con protocollo 5 |
| backup che contiene righe storiche con protocollo da 1 a 4 | conservate; il nuovo ripristino ha la sua riga con protocollo 5, e le sospensioni già attive bastano a riconoscere le derivate |
| ripristino preparato da una versione precedente e non finalizzato | finalizzato con protocollo 5 |
| marker residuo e riga di quel ripristino con protocollo 5 | si riprende la pulizia, senza ripetere nulla |
| marker residuo e riga di quel ripristino con protocollo da 1 a 4, successivo o sconosciuto | **avvio bloccato**, nulla cambia |
| righe con protocollo da 1 a 4 senza marker | avvio normale, nessuna azione retroattiva |

Il quinto caso riguarda chi aggiorna mentre `finalize.json` di un ripristino già finalizzato da una versione di sviluppo non si è ancora potuto togliere (i protocolli
da 1 a 4 non sono mai stati pubblicati). Non si completa da sé perché, a marker presente, quel server può aver già lavorato. **Non eliminare il marker a mano.**

1. Fermare StreamForge e copiare tutta la cartella dei dati.
2. Avviare la **stessa versione** che ha finalizzato il ripristino, finché conclude la pulizia: il marker lo toglie lei, senza ripetere nulla.
3. Quando `restore/finalize.json` non c'è più, aggiornare.

Se quella versione non è più disponibile, ripristinare di nuovo il backup originale in una cartella dei dati nuova. La procedura dà una pulizia conclusa, **non**
le protezioni del protocollo 5: quelle le ha solo un ripristino finalizzato con il 5. Il passo 2 e il passo 3 sono provati nella suite con la versione corrente e una
riga riportata al protocollo 3; non con un'immagine di sviluppo precedente.

### Controllo obbligatorio all'avvio

Dopo le migrazioni e l'eventuale finalizzazione, e prima di qualunque modulo, StreamForge verifica che `restore_holds` e `restore_finalizations` esistano con le colonne previste, che
ci sia l'indice `restore_holds_active` e che le sospensioni si leggano. Altrimenti si ferma con `holds_unavailable`: nessuna coda, consegna o integrazione parte e
il database non cambia. «Tabella assente» vale «nessuna sospensione» solo per un bus creato da solo, fuori da `buildApp`.

### Marker non validi

Avvio bloccato con `RestoreSafetyError`, senza modificare i file e senza citarne il contenuto, se un marker è vuoto, danneggiato, illeggibile, di
versione sconosciuta o con campi mancanti o in più (`finalize.json`); se i due marker sono di operazioni diverse; se il database manca o non è
quello del marker. Nessun identificativo viene inventato.

**Per un marker danneggiato o di un altro database non esiste una procedura di recupero** oltre a un nuovo ripristino del backup in una cartella dei dati nuova. Nel frattempo non eliminare i file in `restore/`:
senza marker il server partirebbe con le protezioni non applicate. Vale anche per il ritorno manuale ai dati di `backups/pre-restore-*`: con un
`finalize.json` ancora presente il database vecchio non corrisponde e l'avvio resta bloccato.

### Durabilità

- Prima della finalizzazione un errore vero di scrittura o sincronizzazione (I/O, spazio, permessi) blocca l'avvio **anche se si presenta una volta
  sola**: ogni file e ogni cartella toccati (`restore/`, cartella dei dati, `keys/`, `backups/`, `backups/pre-restore-*`) passano solo dal controllo
  severo, senza una sincronizzazione precedente che ignori l'errore. I marker restano e l'avvio seguente riprende. Gli errori di disco sono stati simulati.
- Dopo un errore su una rinomina già avvenuta, il nuovo tentativo sincronizza di nuovo la cartella ma non ripete la rinomina: che un filesystem renda
  persistente al secondo tentativo ciò che ha rifiutato al primo dipende dal filesystem.
- La preparazione usa la stessa scrittura severa: se fallisce, la richiesta è rifiutata e i file preparati vengono tolti.
- Se il filesystem non prevede la sincronizzazione delle cartelle (`EINVAL`, `ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`; su Windows anche `EPERM`, `EISDIR`,
  `EACCES`) si prosegue con un avviso: lì, dopo una mancanza di corrente, la presenza del marker non è garantita.
  Vale solo per la sincronizzazione: una cartella che non si apre è un errore (tranne che su Windows, dove non è prevista già l'apertura).
- `fsyncDir` di `keys.ts` non è cambiata: chi la usa altrove continua a ignorare gli errori.
- `SIGKILL` è verificato; la **mancanza di corrente non lo è**, su nessun filesystem.

### Sostituire un ripristino preparato

Prepararne un altro prima del riavvio **sostituisce** quello preparato e non ancora applicato. Il vecchio marker si toglie prima di installare il nuovo
database, così non possono mai trovarsi insieme. La sostituzione **non è atomica** rispetto alla preparazione precedente:

- se la nuova preparazione fallisce, o il processo si ferma, dopo aver tolto il vecchio marker, può non restare **nessun** ripristino preparato;
- il database attivo non cambia: il server continua, o riparte, con i dati in uso;
- l'operatore deve preparare di nuovo il backup desiderato. L'errore restituito non dice che anche la preparazione precedente è decaduta.

Un ripristino **già applicato**, con `finalize.json` ancora presente, non può essere sostituito: la richiesta è rifiutata.

### File temporanei

Un arresto può lasciare temporanei con la master key o i dati del backup (permessi `0600`). Si eliminano solo i nomi esatti qui sotto, senza leggerli,
in due momenti diversi:

- **Temporanei dei marker, anche prima della finalizzazione** (eccezione approvata): `pending.json.tmp-<pid>` e `finalize.json.tmp-<pid>` in `restore/`.
  Sono scritture interrotte che il recupero non legge mai, e quello di `pending.json` può contenere la master key: si tolgono mentre il ripristino
  viene applicato, senza aspettare. Se ne resta uno, ci riprova la pulizia finale.
- **Tutti gli altri, solo a finalizzazione confermata** e prima di togliere `finalize.json`: `pending.db.tmp`, `pending.db.tmp-wal`, `pending.db.tmp-shm` e
  `pending.db.tmp.tmp-<pid>` in `restore/`; `master.key.tmp-<pid>` e `recovery.json.tmp-<pid>` in `keys/`.

**La pulizia finale è conclusa solo quando `restore/` e `keys/` sono sincronizzate**, anche se non c'era nulla da eliminare. Un avvio precedente può
aver tolto un file senza riuscire a sincronizzare la cartella: che il file non ci sia più non dice se l'eliminazione sia su disco. Per questo ogni avvio
con il marker ripete le due sincronizzazioni, e il marker si toglie solo dopo.

Restano, con un avviso che riporta solo il nome: collegamenti simbolici, cartelle e file di un processo ancora attivo. Tutti gli altri file non
vengono toccati, compresi `upload.sfbak` (il file cifrato caricato dall'utente) e i file di rotazione delle chiavi.

**Se la pulizia non riesce** (eliminazione o sincronizzazione fallita, cartella che non si apre, processo attivo) la finalizzazione resta valida: il server parte con un avviso,
`finalize.json` resta e il prossimo avvio riprova senza ripetere revoche né audit; sessioni e Bridge creati nel frattempo restano validi. Lo stesso dopo un arresto a metà pulizia. Intanto non si può preparare un
altro ripristino. I collegamenti e le cartelle non fanno ritentare: non sono riconoscibili come nostri.

Limiti: è una normale eliminazione, non una cancellazione sicura dal supporto. Il PID è un indizio: se è stato riassegnato a un altro processo, il file resta
e si riprova. Senza un ripristino da finalizzare non si pulisce nulla.

### Verificato

`restore-safety.test.ts`, con StreamForge intero in un processo figlio e dati temporanei:

- i punti di arresto con `SIGKILL` reale, da prima dell'applicazione a dopo la rimozione del marker finale, più arresti in sequenza e riavvii ripetuti;
- marker vuoti, danneggiati, alterati, incompatibili, database scambiato o mancante: file invariati e nessun modulo avviato;
- riga di finalizzazione con protocollo precedente, successivo, sconosciuto o non numerico: bloccato, nulla cambia; con quello corrente, una sessione e un dispositivo
  Bridge creati dopo la finalizzazione restano validi;
- errore di sincronizzazione isolato e persistente in ognuna delle cinque cartelle, cartella che non si apre, errore dopo il commit;
- `SIGKILL` reale durante la scrittura di `master.key` e `recovery.json`, durante la pulizia e durante la sostituzione di un ripristino già preparato.
  Gli altri temporanei (compresi quelli di `pending.db.tmp`) sono provati con file sintetici, che non equivalgono a un arresto reale;
- pulizia finale, in ordine e per entrambe le cartelle: con e senza temporanei, errore isolato dopo un'eliminazione, errore che persiste a ogni riavvio,
  cartella che non si apre, `SIGKILL` reale tra eliminazione e sincronizzazione. Gli errori di sincronizzazione sono simulati;
- gli arresti in sequenza sullo stesso ripristino e sulla stessa cartella sono divisi in cinque test da eseguire in ordine: due arresti ciascuno nei primi
  tre, poi il primo avvio completo e due riavvii. Punti, database e controlli sono gli stessi del test unico precedente, che superava i 20 secondi;
- errori di disco simulati; errori SQL e `COMMIT` rifiutato veri, prodotti da trigger e vincoli nel database di prova;
- backup con lo schema della 0.3.0, `pending.json` del formato precedente, migrazione fallita, stesso backup ripristinato due volte, Community
  acceso e spento, nessun Twitch raggiungibile.

Risultato con il protocollo 3: 125 test superati in 34 secondi (media del Mac tra 4 e 9). In un'esecuzione precedente, con media tra 34 e 47,
due test avevano superato i 20 secondi, senza altri tipi di errore. Ogni test avvia più processi, quindi la durata dipende dal carico: con il Mac molto carico
(media 100) una esecuzione ha superato i 20 secondi in 44 test, senza altri tipi di errore; a codice invariato e carico minore sono passati tutti.

In più, una volta e fuori dalla suite: backup creato dal codice server della 0.3.0, preparato sia da quella versione sia dalla nuova. Non provato su UmbrelOS reale.

### Limiti

- La sostituzione manuale di `streamforge.db` senza marker resta invisibile.
- Se, con `finalize.json` ancora presente, si avvia un'immagine precedente, quella versione lo ignora e parte senza revoche (sempre che accetti lo schema: D-74).
- Se dopo una mancanza di corrente `pending.json` ricompare a finalizzazione avvenuta, l'avvio si blocca: le revoche restano valide, ma manca la procedura
  di recupero.

<a id="chiavi-api-ripristinate"></a>

### Chiavi API esterne

Il backup riporta la tabella `api_keys` com'era: una chiave revocata o eliminata dopo il backup tornerebbe valida, e il backup non può saperlo. La finalizzazione le revoca
quindi **tutte**, nella stessa transazione delle altre revoche e prima che il server accetti richieste.

- Le chiavi già revocate conservano la loro data. Nome, permessi e riga restano, per sapere quali rigenerare.
- Nell'audit entra solo il conteggio `apiKeysRevoked`: mai nomi, id o hash.
- Vanno rigenerate a mano e sostituite nei programmi che le usano ([EXTERNAL_API.md](EXTERNAL_API.md)). Quelle create dopo la finalizzazione restano valide ai riavvii.
- Un ripristino concluso con un protocollo precedente non si riapre: le sue chiavi restano com'erano.
- Le credenziali delle piattaforme (OAuth) non si revocano.

<a id="webhook-ripristinati"></a>

### Webhook in entrata

L'indirizzo di un webhook è la sua credenziale, e uno eliminato dopo il backup tornerebbe valido. La stessa transazione li revoca quindi **tutti**, prima che parta qualunque modulo.

- La riga resta, spenta e con «revocato» al posto delle ultime cifre, per sapere quali ricreare. L'impronta dell'indirizzo è sostituita: riaccendere la riga non lo rende di nuovo valido.
- **Dopo un ripristino l'amministratore deve creare di nuovo i webhook** in «Plugin e API», aggiornare l'indirizzo nei servizi esterni ed eliminare le righe revocate. Le azioni collegate restano com'erano: se il loro trigger
  indica un «Id webhook», va sostituito con quello nuovo.
- Nell'audit entra solo `webhooksRevoked`. Quelli creati dopo la finalizzazione restano validi. I ripristini già conclusi non si riaprono. I webhook in uscita non sono toccati.

## Sospensioni dopo un ripristino (in sviluppo per la 0.4.0)

> Dal protocollo 4 in poi. Le sospensioni le rispettano [Automation, l'Event Bus](#sospensioni-rispettate), [CP9](#cp9-sospensioni) e
> [consegna, E7 ed E8](#consegna-sospensioni). I collegamenti restano non attivabili.

Un backup riporta collegamenti accesi e riscatti a metà che nel frattempo possono essere stati conclusi. Durante la finalizzazione,
`channel-rewards-restore.ts` spegne i collegamenti e registra in `restore_holds` ciò che era aperto. Solo SQL sincrono: nessuna richiesta a Twitch,
nessuna consegna, nessun oggetto dato o tolto. Vale anche con Community spento e Twitch non configurato, per tutti i canali presenti nel database. Il Core
non conosce le tabelle di Community: riceve una funzione da `app.ts`.

### Collegamenti

| Stato nel backup | Sospensione | Riga del collegamento |
|---|---|---|
| acceso, Inventory o ad azione | sì, `link_active` | `enabled = 0`, `active_since` vuoto |
| spento, ma con `active_since` | sì, `link_active` | `active_since` vuoto |
| mai attivato | no | invariata |
| archiviato | no | invariata |
| wrapper mancante o modificato, configurazione non più valida | come sopra, secondo lo stato | come sopra; **nessuna riparazione** |
| già sospeso e spento | resta l'originale | invariata |
| già sospeso ma di nuovo acceso, o con `active_since` | resta l'originale, **nessuna seconda sospensione** | spento di nuovo; anomalia contata nell'audit |

Cambia anche `updated_at`. Tutto il resto (ID, reward, canale, oggetto o azione, quantità, durata, `auto_fulfill`, `auto_cancel`, wrapper, trigger) resta
com'era. `previous` conserva `enabled`, `activeSince` e `updatedAt`.

### Riscatti

La riga del riscatto **non cambia mai**: la sospensione esiste solo in `restore_holds`. Si sospende se lo stato locale è `received` o `started`, o se c'è
un'intenzione remota (`remote_pending`). Il motivo segue questa precedenza:

| Motivo | Quando |
|---|---|
| `incoherent` | intenzione remota che non corrisponde all'esito locale (`delivered` con `FULFILLED`, `rejected` con `CANCELED`), o con uno stato finale già osservato |
| `remote_pending` | intenzione remota coerente |
| `received`, `started` | nessuna intenzione remota, elaborazione locale non conclusa |

`delivered` e `rejected` senza intenzione non si riaprono. Sulle 48 combinazioni di stato locale, intenzione e stato remoto: 40 sospese, di cui 28 incoerenti,
e 8 no. Molte non dovrebbero esistere: si registrano, non si correggono. `previous` conserva stato locale, stato remoto, intenzione, data
dell'osservazione, codice d'errore e `updatedAt`.

### Esecuzioni

`channel-rewards-restore-runs.ts`. Motore e bus riprendono all'avvio solo ciò che trovano in coda o in corso: fermarlo prima di `host.init()` basta, senza
modificare né l'uno né l'altro. Si sospende un'esecuzione `queued` o `running` se valgono **entrambe** le condizioni.

**1. Provenienza pertinente**, con le stesse regole di CP9 (riferimento all'evento scritto dal server, evento riletto dal bus, identità coerente):

| Origine | Pertinente |
|---|---|
| riscatto Twitch autentico, non di prova, con il canale; anche tentativi, azioni accodate e Riesegui | sì |
| avvio amministrativo da Dashboard o API; sessione del debugger reale o di modalità sconosciuta | sì |
| riscatto senza canale, evento di prova, altra piattaforma o altro tipo, evento derivato, provenienza non verificabile, premio del negozio | no: CP9 e la consegna lo rifiutano |
| simulazione verificata | no: non ha effetti e non riparte |

**2. Effetti possibili**, con la stessa analisi di D-86 (`reach`), estesa qui a `community.channel_reward`:

| L'azione, con macro e azioni chiamate | In coda | In corso |
|---|---|---|
| consegna o aggiorna un riscatto | sospesa | sospesa |
| non si può escludere: script, rete, evento personalizzato, acquisto dal negozio, riferimento dinamico, per nome o mancante, azione eliminata, definizione malformata, analisi troppo lunga | sospesa, `_unknown` | sospesa, `_unknown` |
| nessuna delle due | **riparte** | sospesa, `_unknown`: la definizione che stava usando non è dimostrabile |

L'analisi legge le definizioni salvate e non prova l'assenza di ogni effetto esterno. Tetti: 50.000 nodi per azione e 2 milioni in tutto; superarli porta alla
sospensione, non a un errore. Un errore SQL o di scrittura, invece, annulla tutta la finalizzazione. Le definizioni si leggono una volta sola e l'esito resta in
memoria solo durante la finalizzazione.

Cambiano solo `status` (`interrupted`), `finished_at` ed `error`, che conserva anche l'errore precedente. Argomenti, registro, traccia, tentativo e date restano:
un annullamento richiesto prima del backup resta leggibile e distinto dalla sospensione. Le esecuzioni già concluse non si riaprono e, se non sono derivate, non si sospendono.

Un'esecuzione reale sospesa prima di partire compare con modalità «sconosciuta»: Riesegui, simulazione ed Esegui davvero la rifiutano (`restore_hold`). La modalità determinabile prima della
sospensione è in `previous`: serve a chi esamina il caso, **non autorizza** a eseguire effetti reali.

Una vecchia riesecuzione di una simulazione, ancora in coda, si sospende: solo una sessione del debugger dimostrabilmente simulata è esclusa. `previous` ne
riporta comunque la modalità d'origine.

<a id="derivate-g12"></a>

### Derivate di un'esecuzione sospesa (G12)

Ripetere un'esecuzione è lo stesso lavoro. Se almeno una è sospesa, da questo ripristino o da uno precedente, si sospendono con **una riga propria** anche le sue derivate, vive o
concluse: così la protezione non dipende dagli anelli intermedi, che la cronologia può eliminare. Contano solo legami scritti dal server.

| Motivo | Quando |
|---|---|
| `run_derived` | Riesegui, nuovo tentativo, simulazione o Esegui davvero, a qualunque distanza da una sospesa |
| `run_attempt` | altro tentativo dello stesso lavoro, anche precedente (E4-5) |
| `run_derived_unknown` | il legame si interrompe, manca o è in contrasto, e nulla prova che non porti a una sospesa |

- **Prova contraria.** Chi ripete un'esecuzione non ne cambia mai l'azione: se nessuna sospesa ha la stessa azione, non è una derivata. Se nasce da un evento, basta un evento d'avvio diverso.
  La sola coincidenza di azione o famiglia non diventa mai `run_derived`.
- **Simulazioni (E4-12).** Una sessione del debugger ricorda nella propria riga che cosa ripete (`__replayOf`, scritto solo dal server). Senza quel legame
  decide l'audit, che dice anche quando non ripete nulla; se manca o è in contrasto, resta indeterminata (E4-6).
- **Restano fuori** gli avvii indipendenti, l'originale di un Riesegui sospeso (G2) e le azioni accodate (`action:`).
- Una sessione simulata ancora aperta e senza alcuna prova non si sospende: riceve il contrassegno, e all'avvio si chiude e non si può ripetere.
- Di una conclusa cambia solo `restore_holds`: riga, esito e registro restano identici. Resta in cronologia finché la sospensione è attiva.
- Se la riga di una sospesa non esiste più, la sua azione non si conosce: ogni legame interrotto resta indeterminato. Oltre 500.000 derivate non si calcola nulla e si sospendono tutte.

<a id="contrassegno-f4"></a>

### Ciò che riparte con limiti (F4)

Il contrassegno `__restored` è una restrizione riservata al motore: chi lo porta esegue i nodi ordinari, ma si ferma e resta sospeso (`run_blocked`) prima di un nodo che consegna o
aggiorna un riscatto, o che può farlo in modo non verificabile (script, rete, evento personalizzato, acquisto, OBS diretto, Bridge). Si trasmette a ciò che l'esecuzione produce. Lo ricevono:

| Elemento | Perché |
|---|---|
| esecuzione pertinente lasciata in coda | la sua azione può cambiare prima che parta |
| timer **a scatto singolo** acceso | può essere già scattato dopo il backup: riparte, ma non ripete lavoro sensibile |
| scatto di timer o pianificazione non ancora consegnato, e ciò che ha già accodato | può essere già stato elaborato |

Un contrassegno già presente si conserva e riceve il nuovo ripristino (al massimo 16); uno illeggibile o di un'altra versione, o già presente su uno scatto, resta com'è e limita comunque.

**Timer periodici e pianificazioni non sono limitati**: i loro scatti successivi sono lavoro nuovo, e una pianificazione scatta solo nel minuto corrente. Spegnere e riaccendere un timer dalla
Dashboard è una scelta dell'amministratore e lo libera.

**F4 non è una protezione causale universale (E4-26).** La restrizione segue solo i legami che StreamForge conosce con certezza. Un evento esterno autentico, provocato
indirettamente da un'esecuzione limitata ma non riconducibile a lei, è un fatto nuovo e parte libero. Non può però fingersi un riscatto, un amministratore o un'altra provenienza, e i
riscatti e i collegamenti sospesi restano protetti da CP9, consegna, E7 ed E8.

### Consegne

| Consegna | Esito |
|---|---|
| `pending` (anche futura) o `processing` di un riscatto autentico e completo, verso `automation.engine` | `dead` e sospesa, **qualunque** azione avvierebbe |
| `done` o già `dead` | invariata, nessuna sospensione |
| altri eventi, riscatti incompleti, di prova o derivati | riparte |
| verso Community, Creator e overlay | riparte: non consegnano né aggiornano riscatti |
| già sospesa, ma di nuovo aperta | fermata ancora, anche se il suo evento oggi non sembrerebbe pertinente |

Quindi anche gli effetti innocui di quel riscatto, come un suono, non partono. I tentativi già fatti restano, l'errore precedente segue il motivo. L'evento e la riga non si
eliminano. Nella Dashboard queste consegne compaiono tra quelle in errore, con «Riprova»: la richiesta è rifiutata (`restore_hold`).

**Gli altri effetti locali non sono esclusi.** Se la consegna a Community era ancora aperta nel backup, riparte e può assegnare i punti Loyalty ordinari configurati per
un riscatto (predefinito: zero). D-93 non garantisce l'assenza di ogni effetto locale dopo un ripristino.

### Cronologia

La pulizia dopo 7 giorni non elimina un'esecuzione con una sospensione **attiva**; dopo il rilascio torna la regola ordinaria. Lo stesso vale per le derivate, che hanno la propria sospensione. Le altre esecuzioni collegate non
sono protette: se vengono eliminate, una sospesa mai partita resta «sconosciuta», mai reale. Finché non è rilasciata, la riga resta.
Gli eventi e le consegne `dead` non vengono eliminati dalla pulizia del bus, che non cambia.

### Identità e idempotenza

- Collegamento: il suo ID. Esecuzione: il suo ID. Consegna: `<ID evento>:<subscriber>`.
- Motivi: `run_redemption` e `run_direct`, con il suffisso `_unknown` se gli effetti non sono certi; `run_derived`, `run_derived_unknown` e `run_attempt`; `run_blocked` e gli altri scritti dal motore; `run_restriction`, scritto dal rilascio di una restrizione senza sospensione; `delivery_redemption`. `previous` conserva per le esecuzioni stato,
  tentativo, `notBefore`, `startedAt`, modalità e `cancelRequested`; per le consegne stato, tentativi, `nextAttemptAt` e `updatedAt`. Mai gli argomenti.
- Riscatto: `twitch:<broadcaster_id>:<redemption_id>`, la stessa identità di inventario e audit (D-81). Non dipende dal
  collegamento e separa i canali.
- Una sola sospensione **attiva** per elemento: se c'è già, conserva ripristino, motivo, data e valori originali, anche se la riga è cambiata dopo.
  Prevale sulla classificazione corrente: un'esecuzione o una consegna già sospesa e di nuovo aperta si ferma comunque.
- Se la sospensione era stata rilasciata e l'elemento è di nuovo da sospendere, ne nasce una nuova con il nuovo `restoreId`; quella rilasciata resta.
- Se il database contiene già più sospensioni attive per lo stesso elemento, si conservano tutte, senza consolidarle. Per
  collegamenti e riscatti `duplicateActiveHolds` dice quanti sono; per esecuzioni e consegne l'elemento conta una volta tra le già attive e
  una tra le anomalie (`runAnomalies`, `deliveryAnomalies`), anche se è già fermo: in quel caso la sua riga non cambia.
- `runAnomalies` e `deliveryAnomalies` uniscono di proposito due cause, elemento di nuovo aperto e più sospensioni attive: chi le ha entrambe conta una volta. Il numero
  non dice quale; il dettaglio resta nelle righe di `restore_holds`. Le sospensioni rilasciate non contano. Contano invece quelle doppie di un elemento che non esiste
  più, o di una consegna a un altro subscriber: si conservano, senza alcun recupero o pulizia.
- Un valore che non entra nei limiti di `restore_holds` è un errore: finalizzazione annullata e avvio bloccato, mai un troncamento. Con i limiti
  attuali di ID e codici d'errore non può accadere; per le esecuzioni è provato con un ID artificiale troppo lungo.

### Audit

Un solo `backup.restored` per ripristino, senza voci per riga, ID di riscatti o utenti:

| Campo | Conteggio |
|---|---|
| `linksHeld`, `redemptionsHeld` | sospensioni nuove |
| `linksDisabled` | collegamenti passati da acceso a spento, compresi quelli già sospesi |
| `linkAnomalies` | collegamenti già sospesi ma di nuovo accesi o con `active_since` |
| `redemptionAnomalies` | riscatti incoerenti tra le sospensioni nuove |
| `holdsAlreadyActive` | collegamenti e riscatti che avevano già una sospensione attiva |
| `duplicateActiveHolds` | tra questi, quelli con più di una sospensione attiva |
| `runsHeld`, `deliveriesHeld` | sospensioni nuove di esecuzioni e consegne |
| `runsIndeterminate` | tra le nuove, le esecuzioni di cui non si può stabilire che cosa raggiungano |
| `runHoldsAlreadyActive`, `deliveryHoldsAlreadyActive` | esecuzioni e consegne che avevano già una sospensione attiva |
| `runAnomalies`, `deliveryAnomalies` | tra queste, quelle di nuovo in coda o in corso (fermate ancora, senza una seconda sospensione) o con più di una sospensione attiva; ognuna conta una volta |
| `runsUnchanged`, `deliveriesUnchanged` | esecuzioni e consegne ad Automation lasciate ripartire, comprese quelle con il contrassegno |
| `runsDerivedHeld` | sospensioni nuove di derivate e di altri tentativi; non sono in `runsHeld` |
| `runsDerivedIndeterminate` | tra queste, quelle con un legame non dimostrabile |
| `runsRestricted`, `runsAlreadyRestricted` | esecuzioni lasciate al motore con un contrassegno nuovo, o che ne avevano già uno |
| `timersRestricted`, `timerEventsRestricted` | timer a scatto singolo e scatti in attesa che ora lo portano |
| `apiKeysRevoked`, `webhooksRevoked` | chiavi API esterne e webhook in entrata revocati ora |

I primi sette conteggi riguardano solo collegamenti e riscatti, come nel protocollo 2.

<a id="sospensioni-rispettate"></a>

### Chi rispetta le sospensioni (Step 4.6.2c.3.4b, .3.4c e .3.4d)

`core/restore-holds.ts` risponde a una sola domanda: questo elemento ha una sospensione non rilasciata? È sincrono, non scrive, non conserva risposte e usa
l'indice `restore_holds_active`. Un errore di lettura si propaga: non vale mai «non sospeso», e non diventa un falso `restore_hold`.

| Percorso | Elemento sospeso | Sospensioni illeggibili |
|---|---|---|
| Riesegui, simulazione, Esegui davvero (rotte e motore) | 409 `restore_hold` prima di creare righe o sessioni | errore 500, nulla parte |
| esecuzione di nuovo in coda | torna `interrupted` prima di partire, senza occupare la coda; le altre proseguono | la coda non avvia nulla fino alla prossima occasione ordinaria, senza timer; le righe non cambiano |
| esecuzione di nuovo in corso, trovata al riavvio | torna ferma, nessun nuovo tentativo | resta interrotta, nessun nuovo tentativo, **neanche se era ordinaria** |
| nuovo tentativo dopo un errore | non si crea | non si crea, **neanche se era ordinaria** |
| Riprova su una consegna | 409 `restore_hold`, riga identica | errore 500, riga identica |
| `twitch.redemption_status` su un riscatto sospeso ([CP9](#cp9-sospensioni)) | la sotto-azione fallisce con `restore_hold`, nessun aggiornamento parte | fallisce con un errore diverso, nessun aggiornamento parte |
| `community.channel_reward` su un riscatto sospeso, o di un collegamento sospeso ([consegna](#consegna-sospensioni)) | `not_applicable` con `restore_hold`, nessuna scrittura; il nodo non fallisce | il nodo fallisce, nessuna scrittura |
| primo invio automatico (E7) | trattenuto con `restore_hold`, intenzione aperta | trattenuto con `check_failed`, intenzione aperta |
| rilettura automatica (E8) | nessuna lettura e nessuna scrittura | nessuna lettura, intenzione aperta |
| consegna di nuovo in attesa o in corso | torna `dead` con gli stessi tentativi e la stessa scadenza; gli altri sottoscrittori proseguono | nulla si consegna; il bus ci riprova dopo 5 secondi, come per ogni errore del database |

- **Ordine dei controlli.** Sessione, permessi, corpo e 404 vengono prima e non cambiano; `restore_hold` precede gli altri 409. Nessuna attesa separa il controllo
  dalla creazione della riga. Le sospensioni nascono solo nella finalizzazione, prima che parta qualunque modulo.
- **Un id nuovo non basta.** Una riesecuzione (`requeue:`), un nuovo tentativo (`retry:`) o un passaggio agli effetti reali (`run_real:`) di un'esecuzione sospesa vale
  come lei, a qualunque distanza finché le esecuzioni intermedie sono in cronologia. Il legame è `source`, scritto dal server, mai un argomento. Una derivata trovata in coda si ferma senza ricevere una
  sospensione propria: rilasciata l'originale, può essere rieseguita.
- **Che cosa non si propaga.** Un'azione accodata (`action:`) e gli eventi prodotti da un'esecuzione sospesa sono lavoro distinto: contano solo le loro sospensioni.
  Una sessione del debugger ricorda da quale esecuzione è nata; per quelle create prima di questa versione vale solo ciò che ha stabilito la finalizzazione. Nulla si deduce dagli
  argomenti dell'utente.
- **Il legame si perde con la cronologia.** La pulizia all'avvio conserva l'esecuzione sospesa, ma elimina dopo 7 giorni le sue derivate concluse. Le derivate dirette restano sempre
  riconoscibili; una di secondo grado o oltre, già presente nel backup, no: rifiutata oggi, può tornare rieseguibile **con effetti reali** quando l'anello
  intermedio viene eliminato. Non riguarda solo le vecchie versioni: basta rieseguire un'esecuzione ancora in coda, rieseguire la copia e ripristinare un backup preso allora.
  Dopo il ripristino, invece, da una sospesa riconosciuta non nascono altre derivate. I collegamenti Channel Points non ne dipendono:
  un riscatto precedente alla nuova attivazione è comunque rifiutato (`before_activation`). Il limite resta per le altre azioni.
- **Lo schema non può mancare in silenzio.** Una migrazione che fallisce ferma l'avvio. Se la tabella manca benché la migrazione risulti applicata, l'avvio si ferma prima che parta il
  bus. Il bus controlla una volta per avvio solo se la tabella esiste; se poi diventa illeggibile è un errore, mai «nessuna sospensione».
- **Dopo un guasto di lettura.** Gli effetti restano fermi, a scapito della disponibilità. Tornata leggibile la tabella, il bus riprende da solo; una coda riprende
  alla prima occasione ordinaria (una nuova esecuzione, la fine di un'altra, il salvataggio di una coda) o al riavvio. Restano invece ferme le esecuzioni ordinarie
  rimaste senza nuovo tentativo, comprese quelle interrotte da un avvio non riuscito: vanno cercate tra «fallite» e «interrotte» e rieseguite a mano, se opportuno.
- **Restano possibili** gli avvii indipendenti: eseguire di nuovo l'azione, o aprire il debugger sull'azione, non richiama un'esecuzione sospesa. Su un riscatto
  sospeso li fermano comunque CP9, la consegna, E7 ed E8.
- **Audit.** Una richiesta bloccata lascia una voce: `automation.restore_hold_blocked` (dettagli: solo l'operazione) o `events.restore_hold_blocked`; mai argomenti o
  contenuto dell'evento. Se non si scrive, la richiesta resta bloccata e l'errore è nel log. Gli arresti automatici non hanno audit: sono nella
  cronologia, nel motivo della riga e nel log. Il motivo scritto dalla finalizzazione si conserva; un altro errore resta in coda al nuovo.
- **Dashboard.** Eventi e il pannello Riesegui dicono «Sospeso dopo ripristino», che nulla è partito e dove esaminarlo; non è un esito incerto.

<a id="cp9-sospensioni"></a>

#### Aggiornamento di un riscatto sospeso (CP9, Step 4.6.2c.3.4c)

Un riscatto con una sospensione attiva non riceve aggiornamenti da `twitch.redemption_status`, chiunque lo chieda: evento autentico, dashboard, API,
debugger con effetti reali, azione figlia, macro, nuovo tentativo o Riesegui. Il controllo si aggiunge alle regole CP9, che restano le stesse e vengono prima.

- **Dove.** Nel connettore, subito prima di ogni invio e quindi anche del secondo dopo un 401: dopo che Twitch ha confermato di chi è il token, e senza
  attese prima della richiesta. La verifica del token avviene quindi anche per un riscatto sospeso; l'aggiornamento no. Nessuna memoria tra una richiesta e l'altra.
- **Quale riscatto.** `twitch:<canale>:<riscatto>`, la stessa identità scritta dalla finalizzazione, con il canale dell'account verificato e l'id autorizzato da
  CP9; mai gli argomenti, se l'azione nasce da un evento. Un amministratore può scrivere l'id a mano: vale anche la sospensione della forma minuscola e
  senza spazi ai lati, perché non è verificato se Twitch accetti quelle varianti. Altre forme non si riconoscono.
- **Collegamento sospeso (G4).** Non blocca i riscatti liberi della stessa ricompensa: nessun blocco per ricompensa.
- **Motivi distinti.** Sospeso: «…sospeso dopo il ripristino di un backup (restore_hold)». Lettura non riuscita: «…impossibile verificare le sospensioni…», con
  l'errore di SQLite. Provenienza, account, sessione e risposte di Twitch conservano i propri messaggi. Dopo un 401 la prima richiesta era partita: il
  blocco riguarda la seconda.
- **Tentativi.** Nessuno nuovo. Quelli già previsti dall'azione (`maxAttempts`) si consumano e falliscono allo stesso modo, ognuno con la sua verifica del
  token; con «continua in caso di errore» l'azione prosegue, e gli altri suoi effetti avvengono. Rilasciata la sospensione, nulla riparte da solo.
- **Diagnostica.** Cronologia (con l'origine dell'avvio), traccia del nodo e log del motore. **Nessuna voce di audit**: `automation.restore_hold_blocked` riguarda le
  richieste su un'esecuzione sospesa, non un'azione che fallisce mentre è in corso.
- **Non riguarda** le operazioni interne sui riscatti usate da E7 ed E8, che hanno [un controllo proprio](#consegna-sospensioni), né le altre azioni Twitch.
- **Costo**, su un Mac con altro lavoro in corso (media 6–7), 20.000 letture per caso: mediana 1,2–1,6 µs per lettura con 0, 1.000 e 100.000 sospensioni attive (2,3–2,7 µs
  se l'id contiene maiuscole, perché le letture sono due), sull'indice `restore_holds_active`. L'intero percorso nel connettore, con un Twitch locale simulato, resta a circa 0,14 ms,
  3–4 µs in più di prima; con Twitch vero pesa la rete. Non sono misure su ARM64 con UmbrelOS.

<a id="consegna-sospensioni"></a>

#### Consegna, primo invio e rilettura di un riscatto sospeso (Step 4.6.2c.3.4d)

Conta la sospensione attiva del **riscatto** oppure del **collegamento** da cui dipende: quello registrato con il riscatto o, se il riscatto è nuovo, quello attuale
della ricompensa. Le identità sono quelle scritte dalla finalizzazione. Provenienza e corrispondenza con il riscatto registrato si verificano prima, come sempre.

- **Consegna.** Il controllo è in `ChannelRewardDelivery`, dentro la transazione e prima di ogni scrittura: vale per tutti i percorsi. Il riscatto non si acquisisce,
  non si consegna, non si annota e non genera intenzioni, qualunque sia il suo stato. L'esito è `not_applicable` con `restore_hold`: **non è un rifiuto**, quindi non può
  portare a un annullamento su Twitch. Stato locale, stato remoto, intenzione ed `error_code` restano com'erano, anche se incoerenti.
- **Già consegnato (G5).** Anche un riscatto sospeso e dimostrabilmente già consegnato riceve `restore_hold`, non `already_delivered`. La sola lettura sarebbe possibile, ma
  `already_delivered` riempie anche oggetto e quantità, e un'azione dell'utente può farne dipendere altri effetti. Scelta confermata con i wrapper operativi (Step 4.6.2d).
- **Collegamento sospeso (G4).** Ferma ciò che usa la sua autorità, compreso il riconoscimento di una consegna precedente. Non ferma un aggiornamento CP9
  indipendente su un riscatto libero della stessa ricompensa. Riaccendere il collegamento **non** è un rilascio. Un collegamento nuovo per la stessa ricompensa non eredita la
  sospensione: vale solo per i riscatti nuovi, mentre quelli già registrati restano legati al vecchio.
- **Primo invio (E7).** Si ricontrolla negli stessi punti degli altri controlli, compreso subito prima di ogni invio e del secondo dopo un 401. L'autorizzazione si consuma e non si
  ricrea; sul riscatto non si annota nulla. Resta la voce di audit già prevista per ogni invio trattenuto, con motivo `restore_hold`.
- **Risposta a una richiesta già partita.** Si registra anche se nel frattempo l'elemento risulta sospeso: è un fatto avvenuto, non un nuovo invio. Dopo un 404, invece, la rilettura
  sarebbe una richiesta nuova: non parte, e resta `remote_not_found` con l'intenzione aperta. Oggi il caso è solo teorico, perché le sospensioni nascono prima dell'avvio dei moduli.
- **Rilettura (E8, G6).** Nessuna lettura, nessuna scrittura e nessuna voce di audit; l'intenzione resta aperta per il [recupero amministrativo](#recupero-amministrativo), che è un'operazione distinta.
- **Tentativi e «continua in caso di errore».** `restore_hold` non fa fallire il nodo: nessun tentativo si consuma e i nodi successivi proseguono, come per ogni altro esito
  negativo. **Un effetto da concedere solo a consegna avvenuta va legato a `%channelRewardStatus%`.** Con le sospensioni illeggibili il nodo invece fallisce: valgono i tentativi già
  previsti e, con «continua», il resto dell'azione prosegue senza consegna. Un database occupato resta `temporary` con `database_busy`.
- **Diagnostica.** Argomenti dell'esecuzione, traccia e cronologia. **Nessuna voce di audit nuova**: la politica comune è in .3.4f.
- **Non copre** i riscatti conclusi prima del backup o assenti dal registro (politica provvisoria), né le modifiche manuali dell'inventario.
- **Costo**, su un Mac molto carico (media 20), quindi indicativo: le due letture del controllo richiedono in mediana 2,3–2,8 µs con 0, 1.000 e 100.000 sospensioni attive, sull'indice
  `restore_holds_active` e senza memoria. La consegna intera nel servizio resta a circa 0,2 ms, 1–3 µs in più di prima; una consegna ripetuta a circa 0,03 ms. Non sono misure su ARM64 con UmbrelOS.

### Prestazioni

Misure sull'implementazione definitiva: una esecuzione per riga, 100 collegamenti accesi, transazione intera con sospensioni e rimozione del marker, su un Mac carico
(media tra 51 e 68). Non sono misure su ARM64 con UmbrelOS né su dischi lenti.

| Riscatti nel registro | Aperti | Durata | WAL |
|---|---|---|---|
| 1.000 | 1% / 100% | 26 / 65 ms | 0,1 / 0,5 MB |
| 10.000 | 1% / 100% | 45 / 575 ms | 0,1 / 4,7 MB |
| 100.000 | 1% / 100% | 160 ms / 9,0 s | 0,5 / 48 MB |

La memoria residente del processo cresce di 2–4 MB in tutti i casi. L'ultimo caso è estremo: l'avvio aspetta, perché la finalizzazione non si divide. Un
secondo ripristino con le sospensioni già attive ha richiesto al massimo 0,3 s. Nessun indice o migrazione in più.

Esecuzioni e consegne, prima dell'ultima modifica ai conteggi delle anomalie: tre misure per riga (minima–massima), sullo stesso Mac con media tra 6 e 8, senza collegamenti né riscatti; stessi
limiti di validità. «Sospese»: esecuzioni, di cui indeterminate, più consegne.

| Cronologia | In coda | Consegne aperte | Azioni / macro | Sospese | Durata | WAL | Memoria |
|---|---|---|---|---|---|---|---|
| 1.000 | 100 | 100 | 50 / 50 | 68 (34) + 100 | 17–22 ms | 0,4 MB | 3–4 MB |
| 10.000 | 100 | 100 | 50 / 50 | 68 (34) + 100 | 21–26 ms | 0,4 MB | 3–4 MB |
| 100.000 | 100 | 100 | 50 / 50 | 68 (34) + 100 | 27–31 ms | 0,4 MB | 4 MB |
| 100.000 | 10.000 | 10.000 | 1.000 / 50 | 6.670 (3.330) + 10.000 | 0,9–1,0 s | 30 MB | 50–52 MB |
| 1.000 | 50.000 | 0 | 5.000 / 50 | 33.340 (16.670) | 2,2–2,8 s | 113 MB | 117–130 MB |
| 1.000 | 0 | 50.000 | 50 / 50 | 50.000 consegne | 1,8–2,1 s | 35 MB | 80–81 MB |
| 1.000 | 5.000 | 0 | 5.000 / 2.000 | 3.334 (1.667) | 0,4–0,5 s | 11 MB | 90–91 MB |

«Memoria» è l'aumento osservato della memoria residente. Un secondo ripristino, con le sospensioni già attive, ha richiesto al massimo 0,24 s.

Conteggi delle anomalie: una lettura aggregata per tipo sull'indice `restore_holds_active`, nessuna lettura in più per elemento. Codice definitivo, cinque misure per riga
alternate a quelle del codice precedente («Prima»), 1.000 azioni, Mac molto carico (media 20–28): durate non confrontabili con la tabella sopra. I due intervalli si
sovrappongono in ogni caso: nessun rallentamento attribuibile alla modifica.

| In coda | Consegne aperte | Sospensioni attive già presenti | Anomalie | Prima | Definitivo | WAL | Memoria |
|---|---|---|---|---|---|---|---|
| 10.000 | 10.000 | 0 | 0 | 0,7–2,5 s | 0,8–2,3 s | 30 MB | 15–40 MB |
| 50.000 | 0 | 0 | 0 | 2,0–8,5 s | 2,5–6,0 s | 114 MB | 64–107 MB |
| 0 | 50.000 | 0 | 0 | 2,4–6,4 s | 2,2–5,9 s | 35 MB | 49–81 MB |
| 0 | 0 | 120.000: tre per ognuno di 40.000 elementi fermi | 40.000 | 57–121 ms | 56–121 ms | < 0,1 MB | 4–6 MB |
| 0 | 10.000 | 40.000: due per ognuno di 20.000 elementi, metà di nuovo aperti | 20.000 | 109–167 ms | 110–175 ms | 3 MB | 8–11 MB |

Derivate (G12), codice definitivo, **una** misura per riga su un Mac, non su ARM64 né UmbrelOS; tempo della sola parte Automation della finalizzazione:

| Cronologia | Sospese | Derivate concluse | Tempo | WAL | Memoria |
|---|---|---|---|---|---|
| 100.000 | 0 | 0 | 17 ms | 0 | 0 |
| 100.000 | 100 | 1.000 | 68 ms | 0,5 MB | < 1 MB |
| 100.000 | 1.000 | 50.000 | 1,6 s | 19 MB | 79 MB |
| 0 | 1 | 20.000 in catena | 0,3 s | 7 MB | 17 MB |

### Verificato

- `restore-genealogy.test.ts` (36 test): derivate, simulazioni con e senza prove, anelli eliminati, retention, ripristini successivi, contrassegni, timer e scatti, controllo all'avvio con
  tabella assente, incompleta o illeggibile, sveglia dei nuovi tentativi; in parte con il server intero. 20 alterazioni volute del codice nuovo, in una copia esterna: tutte rilevate.
- Protocollo corrente in `restore-safety.test.ts`: `SIGKILL` reale in cinque punti prima del commit e dopo il commit, backup con una sospensione del protocollo 3, marker residuo incompatibile.
- Una volta, fuori dalla suite: backup creato e preparato dal codice vero della **0.3.0** e della versione di sviluppo con il protocollo 3, ripristinato dal codice nuovo, riavviato, e poi preparato e
  ripristinato di nuovo. Stesso esito nelle due origini; `integrity_check` e `foreign_key_check` senza errori. Dati sintetici, nessuna prova su UmbrelOS.
- `channel-rewards-restore.test.ts` (35 test): SQLite vero con lo schema completo e la finalizzazione vera, senza avviare i moduli. Matrici dei collegamenti e delle 48
  combinazioni, identità, sospensioni preesistenti, rilasciate e doppie, 10.000 riscatti; errori SQL veri in ogni fase e `COMMIT` rifiutato, con confronto di
  **tutte** le tabelle; inventario, punti, azioni, trigger e riscatti invariati; nessuna chiamata di rete.
- `restore-safety.test.ts`: `SIGKILL` reale dopo la riga di finalizzazione, tra sospensione e spegnimento dei collegamenti, tra collegamenti e riscatti, tra
  riscatti e audit, tra audit e commit (nulla resta) e dopo il commit (tutto resta, senza duplicati; dispositivi e collegamenti successivi intatti).
  Gli arresti cadono tra un'istruzione SQL e l'altra. Un'interruzione a metà dell'unica istruzione che sospende i riscatti è provata con un errore SQL vero,
  non con `SIGKILL`.
- 13 alterazioni volute del codice per collegamenti e riscatti, in una copia esterna: tutte rilevate, nessuna per tempo scaduto.
- `channel-rewards-restore-runs.test.ts` (54 test): stati, 22 origini e 20 definizioni, in coda e in corso; debugger, simulazioni, consegne per stato e subscriber,
  sospensioni preesistenti, rilasciate e doppie con la matrice delle anomalie, definizioni malformate, tetti dell'analisi, cronologia, 5.000 esecuzioni e 5.000 consegne; errori SQL veri a metà di ogni fase e `COMMIT` rifiutato, con
  confronto di tutte le tabelle. StreamForge vero, avviato due volte dopo la finalizzazione: le sospese restano ferme, le ordinarie si concludono.
- `restore-safety.test.ts`, per esecuzioni e consegne: `SIGKILL` reale in sette punti prima del commit (nulla resta, comprese revoche e sospensioni di collegamenti e riscatti) e dopo
  il commit (tutto resta). Una prova attraversa il percorso completo: un server crea il backup e prepara il ripristino dalle API, un secondo processo muore a metà delle
  consegne, un terzo conclude, un quarto trova la coda riaperta e le consegne scadute e non riprende nulla di sospeso. I dati iniziali sono sintetici.
- 53 alterazioni distinte e volute del codice per esecuzioni e consegne, in copie esterne e in campagne successive: tutte rilevate, nessuna per tempo scaduto. Un'altra non cambia il
  comportamento, perché un secondo controllo dà lo stesso esito: non si conta tra quelle rilevate.

- Sospensioni rispettate: `restore-holds.test.ts` (lettura), `eventbus-restore-holds.test.ts` (bus da solo e server intero) e `automation-restore-holds.test.ts` (server intero,
  richieste, code, tentativi, riavvio e una finalizzazione vera fino ai rifiuti delle API). SQLite e server veri, dati sintetici, errori SQL veri.
  24 alterazioni volute del codice, in una copia esterna: tutte rilevate da un confronto, nessuna solo per tempo scaduto.
- CP9: `twitch-redemption-restore-holds.test.ts` (16 test), con server, motore, bus e SQLite veri e un Twitch **simulato** che conta le richieste ricevute; sospensioni sintetiche e,
  in una prova, scritte dalla finalizzazione vera prima del riavvio. Altre 22 alterazioni volute, tutte rilevate da un confronto. Non è la validazione completa di D-93 (.3.5).
- Consegna, E7 ed E8: `channel-rewards-restore-holds.test.ts` (23 test), con server, motore, bus, Community, inventario e SQLite veri e un Twitch **simulato**. Le 48 combinazioni di stato
  locale, intenzione e stato remoto, ognuna con collegamento, riscatto o entrambi sospesi, si confrontano con le tabelle intere e con le richieste ricevute. Una prova usa la finalizzazione vera e due avvii.
  Altre 27 alterazioni volute, tutte rilevate da un confronto. Le sospensioni che compaiono durante un'attesa sono inserite dalla prova. Non è la validazione completa di D-93 (.3.5).

<a id="limiti-d93"></a>

### Limiti

- Un avvio nuovo e indipendente non è fermato dalla sospensione di un'**esecuzione**. Se riguarda un riscatto o un collegamento sospeso lo fermano consegna, CP9, E7 ed E8; gli
  altri effetti dell'azione avvengono.
- **Database già finalizzati con un protocollo precedente.** Nessuna conversione né sospensione o revoca retroattiva: vale solo ciò che fu applicato allora. Per avere le protezioni del
  protocollo 5 serve un nuovo ripristino. Riguarda solo versioni di sviluppo.
- **Riesecuzione di un'esecuzione conclusa prima del backup.** Non è sospesa e si può rieseguire: può ripetere effetti ordinari già avvenuti. La consegna
  di un riscatto già consegnato resta una sola, per la chiave dell'operazione conservata nel backup.
- <a id="limite-provvisorio-f4"></a>**Azione modificata prima che parta (F4).** Coperta dal [contrassegno](#contrassegno-f4). Un'esecuzione che **non** nasce da un riscatto, da un avvio amministrativo o da
  uno scatto non lo riceve: non ha l'autorità di toccare un riscatto, ma se nel frattempo la sua azione cambia esegue la versione nuova.
- **Timer a scatto singolo:** riparte per l'intervallo intero e può ripetere effetti ordinari, come un messaggio in chat. Un'azione che usa rete o script si ferma e resta sospesa.
- Chi usa script o richieste di rete vedrà sospese più esecuzioni, anche innocue.
- I wrapper ad azione hanno bisogno di protezioni proprie: spegnere il collegamento non spegne azione e trigger.
- F4 non è una protezione causale universale. Un evento esterno autentico che non si può collegare a nulla vale come fatto nuovo; una pianificazione periodica produce scatti nuovi.
- Tornare a una versione precedente richiede la sua immagine **e** il backup precedente alle migrazioni.
- `SIGKILL` non equivale a una mancanza di corrente, che non è verificata.

## Recupero amministrativo dopo un ripristino (in sviluppo per la 0.4.0)

<a id="recupero-amministrativo"></a>

> Dashboard: **Sistema → Recupero dopo ripristino**, oppure API. Un elemento alla volta: non esiste un comando che rilasci tutto.

**Rilasciare non è autorizzare a eseguire di nuovo.** Il rilascio toglie una sospensione e nient'altro: il collegamento resta spento, l'esecuzione interrotta, la consegna in errore,
il riscatto com'era. Nulla parte e nessuna richiesta va a Twitch, né subito né dopo. Per il resto serve un'altra richiesta esplicita.

### Sospensioni

| Rotta (`/api/v1/recovery`) | Effetto | Permessi |
|---|---|---|
| `GET /restores` | ripristini finalizzati, con sospensioni attive e rilasciate | `community:read` |
| `GET /links`, `/redemptions`, `/runs`, `/deliveries` | elenco, con `state`, `restoreId`, `before`, `limit` | `community:read`; `automation:read` per le esecuzioni; `events:read` per le consegne |
| `GET /<tipo>/:id` | motivo, valori prima della sospensione, stato locale attuale, altre sospensioni attive | come l'elenco |
| `POST /<tipo>/:id/release` `{ reason }` | rilascia **quella** sospensione | `community:adjust`; in più `automation:run` per le esecuzioni, `events:write` per le consegne |
| `GET /runs/restricted` | esecuzioni bloccate dal solo [contrassegno](#contrassegno-f4), senza una sospensione attiva | `automation:read` |
| `POST /runs/restricted/:id/release` `{ restoreId, reason }` | rilascia la restrizione di **quel** ripristino | `community:adjust` e `automation:run` |

- `reason` è obbligatoria, da 3 a 500 caratteri. Rilascio e audit (`restore.hold_released`, `restore.restriction_released`) sono una sola transazione. La motivazione sta solo nell'audit,
  che si conserva 180 giorni; data e autore del rilascio restano in `restore_holds`.
- Un secondo rilascio riceve `already_released`. Le sospensioni di altri ripristini sullo stesso elemento restano attive e la risposta le elenca in `otherActive`.
- **Esecuzione rilasciata.** Riceve o conserva il contrassegno: si può rieseguire, ma le ripetizioni restano soggette a F4 e non raggiungono i nodi vietati. Se risulta ancora in coda o in corso il
  rilascio è rifiutato (`run_not_finished`).
- **Restrizione persistente.** Cade solo quando ogni ripristino del contrassegno è stato rilasciato per quell'esecuzione. Un contrassegno incompleto, malformato o di una versione sconosciuta non si
  rilascia (`restriction_unreadable`): si può avviare l'azione da capo. Se il ripristino non risulta nel database il rilascio è rifiutato (`restore_unknown`).
- **Consegna rilasciata.** Si può ripetere dalla cronologia eventi. Se è un riscatto, le azioni partono con il contrassegno: gli effetti sul riscatto passano solo dal recupero qui sotto.
- Un ripristino successivo valuta di nuovo tutto: può sospendere ancora ciò che era stato rilasciato.

### Riscatti

Sotto `/api/v1/recovery/redemptions`, tutte `POST` con `community:adjust`, al massimo 60 al minuto. Richiedono Community attivo e, per leggere Twitch, l'account del canale collegato.

| Rotta | Corpo | Effetto |
|---|---|---|
| `/inspect` | `linkId`, `redemptionId` | legge Twitch adesso, anche se il riscatto è sospeso (G6), e dice se si può recuperare, che cosa lo impedisce e che cosa va confermato. Non cambia il registro |
| `/recover` | `linkId`, `redemptionId`, `reason`, `acknowledge` | verifica di nuovo su Twitch, poi consegna l'oggetto |
| `/reconcile` | `broadcasterId`, `redemptionId` | verifica con una sola lettura un aggiornamento dall'esito incerto |
| `/close-intent` | `broadcasterId`, `redemptionId`, `reason` | rinuncia a quell'aggiornamento, che su Twitch può essere stato applicato (`remote_abandoned`) |

- **Nessuna rotta modifica Twitch.** Il recupero non annulla riscatti, non restituisce punti, non revoca oggetti, non avvia azioni e non ripubblica l'evento. Completare il riscatto su Twitch resta all'operatore.
- **Una sola consegna in questo database.** La chiave dell'operazione è la stessa del percorso automatico (D-81), qualunque dei due arrivi prima. Acquisizione, consegna, esito e audit sono una transazione:
  i controlli si ripetono dopo la lettura di Twitch, e un errore non lascia un riscatto a metà.
- **Conferme.** `acknowledge` dev'essere esattamente l'elenco che risulta in quel momento, altrimenti `confirmation_required`: `duplicate_delivery_possible` (può essere già stato consegnato dopo il backup: recuperarlo può consegnarlo **due volte**),
  `remote_fulfilled` (su Twitch risulta già completato), `previously_rejected` (qui era stato rifiutato).
- **Non si recupera** un riscatto sospeso, annullato su Twitch, con un aggiornamento incerto aperto, con dati diversi da quelli registrati, di un altro collegamento o di un collegamento ad azione, né quando
  Twitch non è leggibile o l'inventario contiene già un'operazione per quel riscatto.

<a id="riscatti-assenti"></a>

### Riscatti assenti dal backup (A7)

Un ripristino cancella la storia successiva al backup: **l'assenza dal registro non prova che il riscatto non sia stato consegnato**. Quindi:

- nessun recupero automatico, e nessuna acquisizione basata solo sull'orologio locale. Con i collegamenti spenti non entra nulla da sé e, dopo una riattivazione, ciò che è stato riscattato prima è rifiutato
  (`before_activation`);
- il recupero è individuale, verificato su Twitch in quel momento, e chiede sempre `duplicate_delivery_possible`;
- il collegamento deve risultare attivo prima di un ripristino, e lo dice solo la sua sospensione (`link_never_active`); il riscatto dev'essere successivo a quell'attivazione. Un collegamento sostitutivo non eredita questa storia;
- un riscatto successivo alla riattivazione è **nuovo**: lo gestisce il percorso ordinario e qui è rifiutato (`not_historical`). Nell'audit un recupero ha `wasRegistered: false` se il riscatto era assente;
- se l'oggetto era già stato consegnato e usato dopo il backup, un recupero confermato lo consegna di nuovo. **StreamForge non promette una sola consegna attraverso un ripristino** che ha cancellato la storia.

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
  aggiornamento dello stato, account e token: `p4-redemption-status.test.ts`, `p4-twitch-redemptions.test.ts`;
  intenzione remota, riconciliazione, guasti e arresti: `p4-channel-rewards-remote.test.ts`. I guasti SQL sono simulati; la
  riapertura del database è reale; quattro arresti sono un processo terminato con SIGKILL, che al posto del connettore usa
  un trasporto ridotto verso il server simulato;
  percorso operativo della sotto-azione (E7, E8), attese, concorrenza e arresto: `p4-channel-rewards-operational.test.ts`, con chiusura
  e riapertura ordinate del server e nessun processo terminato con SIGKILL;
  lo stesso percorso con il server intero terminato con SIGKILL e riaperto da un altro processo: `p4-channel-rewards-crash-recovery.test.ts`;
  identità, evento e idempotenza del debugger e delle esecuzioni: `p4-debugger-identity.test.ts`;
  simulazioni, Riesegui ed effetti reali: `p4-execution-mode.test.ts`, nella Dashboard `run-replay.test.ts`;
  rami paralleli, annullamento anche dopo un riavvio, code, debugger e arresto: `automation-parallel-lifecycle.test.ts` (trasporti simulati);
  sessioni OAuth, rinnovi, guasti di salvataggio ed EventSub: `p4-twitch-oauth-session.test.ts`;
  transazioni dello store: `integration-config-store.test.ts`;
  finalizzazione di un ripristino, con SIGKILL: `restore-safety.test.ts`; sospensioni di collegamenti e riscatti: `channel-rewards-restore.test.ts`;
  sospensioni di esecuzioni e consegne: `channel-rewards-restore-runs.test.ts`; loro rispetto in Automation e nell'Event Bus: `restore-holds.test.ts`,
  `automation-restore-holds.test.ts`, `eventbus-restore-holds.test.ts`; in CP9: `twitch-redemption-restore-holds.test.ts`;
  in consegna, E7 ed E8: `channel-rewards-restore-holds.test.ts`; rilascio, recupero dei riscatti, ruoli e arresti: `restore-recovery.test.ts`;
  attivazione, database occupato e importazione: `p4-channel-rewards-activation.test.ts`; Dashboard con le rotte reali e stato degli overlay:
  `p4-channel-rewards-dashboard.test.ts`; testi e permessi delle pagine (rendering statico): `channel-rewards.test.ts`; widget: `community-widgets.test.ts`.
- **Preparati e non eseguiti:** le prove nel browser di clic, doppio clic e layout (`tests/browser/dashboard.spec.ts`, `render.spec.ts`), destinate alla CI.
- **Non verificato con un account Twitch reale.**
