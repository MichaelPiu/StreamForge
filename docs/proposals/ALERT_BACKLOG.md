# Proposta: eventi arretrati nell'Alert Engine

> Stato: **proposta, non implementata** (Sprint 1b, punto 9 della revisione). Riguarda il futuro Alert Engine. Lo Sprint 2 non è iniziato.

## Il problema oggi

**Consegna: corretta.** Dopo una disconnessione l'overlay riceve **tutti** i messaggi persi nella finestra di replay (5 minuti, fino a 20.000 messaggi; ADR-031). Nessun evento si perde: verificato con 1.000 eventi persi recuperati in 17–48 ms.

**Visualizzazione: il punto debole.** L'overlay mostra ogni evento in fila per 5 secondi (`DISPLAY_MS`). Esempi:

| Situazione | Eventi in coda | Tempo per mostrarli |
|---|---|---|
| OBS chiuso 2 minuti durante un raid con 60 follow | 60 | 5 minuti di follow "vecchi" sullo schermo |
| Una gift bomb da 100 sub | 100 | più di 8 minuti |
| Il caso misurato | 1.000 | 83 minuti |

I nuovi eventi, comprese le donazioni, arrivano in fondo alla coda.

## Principi

1. **Consegna e presentazione restano separate.** L'Event Bus e il protocollo overlay continuano a garantire che ogni evento arrivi e sia salvato. Decidere *come e se* mostrarlo è compito dell'Alert Engine. Nessun evento viene mai cancellato: al massimo non viene mostrato, e resta visibile e rimostrabile dalla dashboard.
2. **Il denaro non sparisce in silenzio.** Donazioni, bits, Super Chat e abbonamenti pagati sono sempre mostrati, anche se in ritardo. Non scadono mai senza azione esplicita dello streamer.
3. **Si decide sul server, non nell'overlay.** Più sorgenti OBS con lo stesso overlay, o una sorgente ricaricata, devono vedere la stessa sequenza. La coda di presentazione vive nel database, accanto a `overlay_messages`.
4. **Configurabile, con un default sensato**: preset "Bilanciato".

## Proposta

### 1. Priorità per tipo di evento

| Priorità | Esempi | Comportamento in arretrato |
|---|---|---|
| P1 denaro | donazione, bits, Super Chat, membership pagata | sempre mostrato, uno per uno; non scade |
| P2 supporto | sub, resub, gift sub, raid, membership | mostrato se fresco, altrimenti raggruppato |
| P3 attenzione | follow, like | mostrato se fresco, altrimenti riassunto |

La tabella è modificabile per tipo nelle impostazioni dell'overlay.

### 2. Freschezza (età massima)

Ogni tipo ha un'**età massima** di visualizzazione, misurata da `occurredAt`. Default proposti: P3 60 s, P2 5 min, P1 nessuna. Un evento più vecchio non viene mostrato come alert singolo: entra in un riepilogo o nel registro "non mostrati", con il motivo.

### 3. Limiti della coda e recupero accelerato

Per ogni overlay valgono:
- **durata massima della coda**: proposta 2 minuti di alert in attesa;
- **lunghezza massima**: proposta 30 alert.

Superato un limite, in quest'ordine:
1. **Riepiloghi**:
   - i P3 arretrati diventano una card unica ("+37 follow mentre eri offline");
   - i P2 dello stesso tipo e della stessa persona si raggruppano ("Mario ha regalato 50 sub", usando l'id della gift bomb fornito dalla piattaforma quando c'è).
2. **Durata ridotta**: mentre la coda è oltre soglia, gli alert durano meno (5 s → 2,5 s), mai sotto un minimo leggibile.
3. **Precedenza**: un nuovo P1 passa davanti ai P2 e P3 in attesa, mai davanti ad altri P1, per rispettare l'ordine delle donazioni.

### 4. Raggruppamento anche in tempo reale

Le stesse regole valgono senza disconnessioni: una gift bomb da 100 arriva come 100 eventi in pochi secondi. Una finestra di raggruppamento breve (proposta 1,5 s per lo stesso autore e tipo) produce una card unica. L'evento originale resta comunque intatto nell'event log.

### 5. Indicazione "in ritardo"

Gli alert mostrati dopo una riconnessione portano `replayed: true` e l'età. Il tema dell'overlay può mostrare un'etichetta discreta ("2 min fa"), mentre uno streamer che non la vuole la disattiva.

### 6. Controllo dalla dashboard

Pannello "Coda alert" per ogni overlay:
- quanti alert sono in attesa e il tempo stimato;
- pausa e ripresa, salta l'alert corrente, svuota la coda con conferma (i P1 vanno confermati uno per uno);
- **registro dei non mostrati** con il motivo (scaduto, riassunto, saltato) e il pulsante **Mostra ora**;
- preset:

| Preset | Comportamento |
|---|---|
| **Mostra tutto** | comportamento attuale |
| **Bilanciato** (default) | le regole sopra |
| **Solo nuovi** | dopo una disconnessione solo P1 e un riepilogo |

### 7. Modello dati e protocollo (schizzo)

- **Nuova tabella `alert_queue`**: overlay, alert, eventi sorgente, priorità, stato (`queued`, `showing`, `shown`, `summarized`, `expired`, `skipped`), motivo, tempi.
  - È derivata dagli `overlay_messages`, quindi ricostruibile.
  - La decisione è registrata, così si può sempre spiegare perché un evento non è comparso.
- **Protocollo overlay v2**:
  - il server invia **alert** (singoli o riepiloghi, con durata suggerita) invece di eventi grezzi;
  - l'overlay conferma quando un alert finisce (`shown`), così la coda è condivisa fra più sorgenti e sopravvive al ricaricamento;
  - il server resta compatibile con la v1 per gli overlay già configurati.
- **Nessuna modifica** a Event Bus, deduplicazione e replay, che restano la base verificata.

## Criteri di accettazione (per quando sarà implementata)

- **Nessun evento P1 perso o scaduto in automatico:** simulazione con 1.000 eventi misti in arretrato. Ogni P1 è mostrato esattamente una volta, nell'ordine originale.
- **Coda sotto il limite:** dopo una riconnessione con 1.000 eventi in arretrato, la coda torna sotto i 2 minuti entro 2 minuti.
- **Due sorgenti OBS:** con lo stesso overlay vedono la stessa sequenza. Il ricaricamento di una sorgente non ripete gli alert già mostrati.
- **Tutto tracciato:** ogni evento non mostrato compare nel registro con il motivo, e "Mostra ora" funziona.
- **Prestazioni:** il calcolo della coda non peggiora il p95 a ritmo costante (oggi ≤ 7 ms) di oltre 5 ms.

## Domande per il responsabile

1. I default di freschezza (P3 60 s, P2 5 min, P1 mai) vanno bene?
2. Il preset predefinito deve essere "Bilanciato" o "Mostra tutto", che è il più prevedibile ma rischia code lunghe?
3. Il raggruppamento in tempo reale delle gift bomb va abilitato di default?
4. Le donazioni sotto una soglia (es. < 1 €) si possono trattare come P2?
