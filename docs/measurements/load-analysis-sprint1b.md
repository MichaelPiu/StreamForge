# Analisi dei picchi di latenza su Linux (Sprint 1b, revisione)

**Richiesta:**
- analizzare il p95 su Linux con 1.000 e 5.000 eventi e con carichi progressivi;
- verificare SQLite, Event Bus e WebSocket sotto carico.

**Strumenti** (nuovi, in `scripts/diag/`):
- `preload.mjs` misura il server dall'interno senza modificarne il codice:
  - utilizzo e ritardo dell'event loop;
  - tempo e numero delle chiamate SQLite, con quelle oltre 20 ms;
  - durata HTTP lato server;
  - byte in coda nei WebSocket.
- `load-diag.mjs` genera carico a ritmo fisso e a raffiche, e scompone la latenza in:
  - **risposta HTTP**, cioè evento salvato;
  - **consegna**, dal salvataggio alla ricezione dell'overlay, misurata sia dal client sia dal database.
- `profile-summary.mjs` riassume il profilo CPU del server.

**Esecuzione:** workflow manuale "Diagnosi sotto carico", run [46183165998](https://github.com/MichaelPiu/StreamForge/actions/runs/46183165998), commit `460b9cc`. Runner GitHub nativi a 2 vCPU, amd64 e arm64, in tre varianti:

| Variante | Cartella dati | CPU |
|---|---|---|
| disk | disco del runner (ext4), con profilo CPU | condivise |
| tmpfs | `/dev/shm`, in RAM | condivise |
| pinned | disco | server sulla CPU 0, generatore di carico sulla CPU 1 |

Dati grezzi in [diag-sprint1b/](diag-sprint1b/).

**Attenzione al rumore:**
- i tre job amd64 sono capitati su CPU diverse (Xeon 6975P, EPYC 7763, EPYC 9V45), quindi i confronti di throughput **fra varianti** valgono come ordine di grandezza;
- i confronti **all'interno di un job** (HTTP rispetto a consegna, chiamate lente presenti o assenti) sono le prove più solide.

## Risultato in breve

1. **Il ritardo nelle raffiche è coda di consegna, non HTTP né WebSocket.**
   - In tutte le sei esecuzioni la risposta HTTP resta veloce: p95 23–55 ms anche con 5.000 eventi.
   - Quasi tutta la latenza sta fra "evento salvato" e "ricevuto dall'overlay".
   - Il ritardo misurato dal database (`overlay_messages.created_at − events.received_at`) coincide con quello misurato dal client: gli eventi aspettano **nella tabella `event_deliveries`**, dove il dispatcher dell'Event Bus li consegna uno alla volta.
2. **Il server è saturo, non inattivo.**
   - Durante le raffiche l'event loop è occupato al 97–100 % (ELU 0,97–1,00) in tutte le varianti.
   - La "CPU sotto il 70 %" del report precedente era fuorviante. Su disco il processo resta fermo dentro chiamate SQLite **sincrone** che aspettano l'I/O, e il tempo di attesa non conta come CPU. Su tmpfs la CPU sale al 93–98 %.
3. **SQLite occupa il 54–62 % del tempo di lavoro del server** (profilo CPU). Ogni evento costa **15–17 chiamate SQLite e 5 transazioni di scrittura**:
   - salvataggio dell'evento;
   - "processing";
   - messaggio overlay;
   - "done";
   - conferma dell'overlay.
4. **Sul disco dei runner molte scritture SQLite si bloccano per circa 20–25 ms**, a volte fino a 668 ms (un COMMIT su arm64). Il conteggio (sottostima: si registrano al massimo 50 chiamate lente per fase):

   | Variante | Chiamate SQLite > 20 ms |
   |---|---|
   | amd64 disk | ≥ 106 |
   | arm64 disk | ≥ 149 |
   | arm64 pinned | ≥ 225 |
   | tmpfs (entrambe le architetture) | 1 (l'apertura del database) |

   Poiché node:sqlite è sincrono, ogni blocco ferma **tutto** il server, comprese le risposte HTTP: da qui i picchi di p95 anche a ritmi bassi su arm64 disk, 79,6 ms a 50 eventi/s. La causa è l'I/O del disco virtuale dei runner, che la configurazione WAL + `synchronous=NORMAL` non evita: le scritture nel WAL restano chiamate di sistema bloccanti.
5. **WebSocket: nessuna coda.** `bufferedAmount` è sempre 0 al momento di ogni invio: l'overlay riceve alla velocità con cui il server consegna.
6. **Il generatore di carico conta poco.** Spostarlo su un'altra CPU (variante pinned) non migliora né amd64 né arm64. Usa il 40–80 % di una CPU, ma non è la causa principale. Ipotesi del report precedente: **respinta**.
7. **Nessuna perdita e nessuna coda illimitata in memoria.**
   - 18.000–31.000 eventi per esecuzione, tutti consegnati;
   - zero duplicati, zero consegne non completate;
   - la coda sta nel database, non in RAM: heap usato al massimo 57 MB.

## Capacità misurata (eventi/s consegnati)

Ritmo fisso per 4 s per passo; la latenza è misurata dall'istante **previsto** di invio, quindi senza coordinated omission.

| Ritmo richiesto | amd64 disk | amd64 tmpfs | amd64 pinned | arm64 disk | arm64 tmpfs | arm64 pinned |
|---|---|---|---|---|---|---|
| 50/s, p95 | 2,9 ms | 3,0 ms | 4,5 ms | **79,6 ms** | 3,9 ms | 5,9 ms |
| 200/s, p95 | 1,5 ms | 1,2 ms | 3,4 ms | 13,2 ms | 2,0 ms | 22,0 ms |
| 400/s, p95 | 2,0 ms | 1,2 ms | 4,6 ms | 20,3 ms | 2,1 ms | 33,4 ms |
| 800/s, p95 | 10,9 ms | 6,6 ms | 35,0 ms | 148,7 ms | 12,2 ms | **saturo** (485/s, p95 2,7 s) |
| 1.600/s, p95 | saturo (939/s) | 33,1 ms | saturo (1.048/s) | saturo (735/s) | saturo (1.184/s) | saturo (703/s) |
| 3.200/s | saturo (1.230/s) | saturo (2.279/s) | saturo (1.047/s) | — | saturo (1.252/s) | — |

"Saturo": il ritmo richiesto supera la capacità, quindi la coda cresce per tutta la durata del passo e la latenza diventa di secondi.

**Soglia di saturazione:**

| Ambiente | Eventi/s |
|---|---|
| amd64 disk | ~900–1.000 |
| amd64 tmpfs | ~2.300 |
| arm64 disk | 500–800 |
| arm64 tmpfs | ~1.200 |

Sotto la soglia il p95 resta sotto i 35 ms ovunque, tranne arm64 su disco, dove i blocchi dell'I/O lo portano a 13–150 ms.

## Raffiche (32 richieste in parallelo, come measure.mjs)

| | amd64 disk | amd64 tmpfs | amd64 pinned | arm64 disk | arm64 tmpfs | arm64 pinned |
|---|---|---|---|---|---|---|
| 1.000: accettati/s · consegnati/s | 2.275 · 1.685 | 2.928 · 2.397 | 1.782 · 1.127 | 1.433 · 810 | 2.239 · 1.384 | 1.209 · 721 |
| 1.000: p95 totale · HTTP · consegna | 398 · 26 · 385 ms | 258 · 33 · 248 ms | 477 · 36 · 460 ms | 666 · 43 · 648 ms | 411 · 25 · 398 ms | 758 · 55 · 733 ms |
| 5.000: p95 totale · HTTP · consegna | 2.076 · 27 · 2.053 ms | 1.179 · 23 · 1.169 ms | 2.293 · 37 · 2.258 ms | 4.156 · 45 · 4.141 ms | 2.208 · 27 · 2.195 ms | 3.702 · 53 · 3.678 ms |

**Lettura:**
- Una raffica di N eventi arriva più in fretta di quanto il dispatcher li consegni: la HTTP accetta 1.200–2.900 eventi/s, la consegna ne smaltisce 700–2.400.
- L'ultimo evento aspetta quindi circa N ÷ capacità di consegna: per 1.000 eventi 0,4–1,4 s, per 5.000 1,2–7 s.
- Il p95 sopra i 500 ms con raffiche da 1.000 è aritmetica delle code, non un'anomalia.
- **tmpfs dimezza circa la latenza delle raffiche**, perché toglie i blocchi di I/O, ma non la elimina: resta il limite di CPU del dispatcher.

## Cause, in ordine di peso

1. **Dispatcher a un evento per volta, con 3 scritture separate per consegna** (`event_deliveries` → processing, `overlay_messages` → insert, `event_deliveries` → done), più la conferma dell'overlay. Ogni scrittura è una transazione SQLite a sé, e ogni consegna aspetta un giro dell'event loop (`setImmediate`). È il limite principale della capacità di consegna, su ogni macchina.
2. **I/O sincrono di SQLite sul disco virtuale**: blocchi da circa 20 ms che fermano tutto il processo. Pesa di più su arm64 e spiega il p95 alto anche a ritmi bassi in quelle esecuzioni. Va misurato su un Umbrel reale, che usa NVMe, SSD o una scheda SD con caratteristiche diverse.
3. **CPU per evento fuori da SQLite**: Fastify, helmet, validazione, sessione, ws e JSON valgono insieme meno di un quarto del tempo di lavoro (profilo: Fastify 4–5 %, core di Node 10–13 %, codice StreamForge 5–7 %). La risposta HTTP resta veloce anche sotto saturazione, quindi non è il collo di bottiglia.

## Correzioni possibili (proposte, NON implementate: richiedono approvazione)

| # | Intervento | Effetto atteso | Rischio |
|---|---|---|---|
| P1 | **Consegna a lotti:** il dispatcher prende fino a N consegne pronte per sottoscrittore e le segna "processing" e "done" in **una** transazione per lotto; i messaggi overlay del lotto in una sola transazione | da 4 a circa 2 transazioni per lotto invece che per evento; stima 3–5× sulla capacità di consegna, da misurare | medio: tocca il cuore dell'Event Bus; garanzie at-least-once e ordine da riprovare con tutti i test |
| P2 | **Conferme dell'overlay cumulative**: ack del seq più alto, al massimo ogni 250 ms, `UPDATE … WHERE seq <= ?` | −1 transazione per evento | basso: cambia il protocollo in modo compatibile |
| P3 | Coda di presentazione dell'Alert Engine ([proposta](../proposals/ALERT_BACKLOG.md)) | non accelera la consegna, ma rende innocui gli arretrati sullo schermo | — |
| P4 | `PRAGMA wal_autocheckpoint` e dimensione della cache regolati e misurati su Umbrel | meno blocchi lunghi (il COMMIT da 668 ms) | basso |
| P5 | SQLite in un worker thread (accesso asincrono) | i blocchi di I/O non fermano più HTTP e WebSocket | alto: cambia il modello "un solo processo, operazioni sincrone e atomiche" (ADR-004) |

Raccomandazione: **P2 subito dopo l'approvazione**, perché è semplice e sicura. **P1 con un ADR** e un benchmark prima e dopo. P5 solo se le misure su Umbrel mostrano blocchi di I/O frequenti.

## Rispetto all'uso reale

- **Il carico reale è molto più basso:** gli eventi di Twitch, YouTube e Kick arrivano a decine al secondo anche nei picchi (raid, gift bomb da 100). Qui la capacità sostenuta è di 500–2.300 eventi/s, e sotto i 400 eventi/s il p95 è sotto i 35 ms ovunque tranne arm64 su disco.
- **L'obiettivo di 500 ms è rispettato** per tutti i ritmi sostenuti sotto la soglia di saturazione e per le raffiche fino a qualche centinaio di eventi.
- **Le raffiche da 1.000–5.000 eventi istantanei** restano sopra i 500 ms: per abbassarle serve P1. In ogni caso sullo schermo vanno gestite dall'Alert Engine, perché 1.000 alert da 5 s fanno 83 minuti.

## Stato

| Requisito | Stato |
|---|---|
| Analisi del p95 su Linux (1.000, 5.000, carichi progressivi) | **VERIFIED** su runner GitHub amd64/arm64; NOT VERIFIED su hardware Umbrel |
| Comportamento di SQLite, Event Bus e WebSocket sotto carico | **VERIFIED**: misurati separatamente; nessuna perdita, nessuna coda in memoria, collo di bottiglia individuato |
| Obiettivo p95 ≤ 500 ms con raffiche ≥ 1.000 | **FAILED** (invariato): causa individuata, correzioni proposte |
