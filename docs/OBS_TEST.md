# Verifica in OBS Studio: checklist manuale

> Stato al termine dello Sprint 1b: **NON VERIFICATO.** OBS Studio non è installato sulla macchina di sviluppo. L'overlay è stato provato in Chromium (browser integrato) e con il client reale nei test automatici, ma **Chromium da solo non costituisce una verifica OBS**: la Browser Source usa CEF, con proprie regole su audio, cache, localStorage, trasparenza e aggiornamento della pagina.

Tempo stimato: 30 minuti. Serve: OBS Studio (annotare versione e sistema operativo), StreamForge in esecuzione (locale, Docker o Umbrel), un secondo dispositivo o finestra per la dashboard.

## Preparazione

1. Avviare StreamForge. In locale: `npm run build && ADMIN_PASSWORD=<password di prova> npm start` (porta 3990).
2. Dashboard → **Overlay** → *Nuovo overlay* → copiare l'URL.
3. OBS → Sorgenti → **+** → *Browser* → nome "StreamForge test":
   - URL: quello copiato, **con `?debug` alla fine** (mostra lo stato della connessione in basso)
   - Larghezza 1920, Altezza 1080
   - ☐ *Spegni la sorgente quando non è visibile*: **disattivato**
   - ☐ *Aggiorna il browser quando la scena diventa attiva*: disattivato
4. Annotare versione di OBS (Aiuto → Informazioni) e sistema operativo.

## Checklist

| # | Azione | Atteso | Esito | Note |
|---|---|---|---|---|
| 1 | Guardare la sorgente | Sfondo trasparente; in basso "… · open" | ☐ | |
| 2 | Dashboard → Eventi → *Evento di test* "follow" | Card animata con etichetta **TEST** entro 1 s, sparisce dopo ~5 s | ☐ | |
| 3 | Inviare "donation" 5 € con messaggio | Importo formattato e messaggio visibili; testo con `<b>` mostrato come testo, non come HTML | ☐ | |
| 4 | Inviare 3 eventi di fila | Mostrati uno alla volta, in ordine, nessuno saltato | ☐ | |
| 5 | **Riavviare StreamForge** (Ctrl+C e `npm start`, oppure `docker restart`, oppure riavvio dell'app su Umbrel) senza toccare OBS | Durante il riavvio "reconnecting"; dopo, "open" da solo entro ~30 s, senza ricaricare la sorgente | ☐ | tempo: |
| 6 | Scollegare la sorgente: *Proprietà* → URL temporaneamente `about:blank` → OK. Inviare 2 eventi dalla dashboard. Rimettere l'URL dell'overlay → OK | I 2 eventi persi vengono mostrati alla riconnessione, e solo quelli | ☐ | |
| 7 | Dopo il punto 6, ricaricare la sorgente (*Aggiorna cache della pagina corrente*) | **Nessun** evento già mostrato viene ripetuto (l'ultimo seq visto è in localStorage di CEF) | ☐ | |
| 8 | Doppio clic rapido su *Invia* | Una sola card (il pulsante si disattiva durante l'invio; la deduplicazione per chiave è provata da `smoke.mjs` e dai test automatici) | ☐ | |
| 9 | Dashboard → Overlay → *Rigenera URL* | In OBS compare "URL revocato: copia il nuovo URL dalla dashboard"; nessun tentativo a raffica (un tentativo al minuto) | ☐ | |
| 10 | Incollare il nuovo URL nella sorgente | Torna "open", gli eventi arrivano | ☐ | |
| 11 | Chiudere OBS, inviare 1 evento, riaprire OBS entro 5 minuti | L'evento perso viene mostrato all'apertura | ☐ | |
| 12 | Lasciare OBS aperto 30 minuti senza eventi | Resta "open" (ping ogni 15 s), nessun errore | ☐ | |
| 13 | OBS → *Statistiche*: utilizzo CPU della sorgente a riposo | Annotare | ☐ | |

Su Umbrel l'URL dell'overlay deve essere raggiungibile da OBS senza login di Umbrel (whitelist dell'app_proxy): è il punto 1 della checklist eseguita con l'URL di Umbrel.

## Limite noto da osservare

Dopo una disconnessione lunga durante un picco, l'overlay riceve **tutti** gli eventi persi (fino a 5 minuti indietro) e li mostra in fila, 5 secondi ciascuno: con molti eventi la coda dura a lungo. È atteso in questo sprint (ADR-031); la politica di visualizzazione appartiene al futuro Alert Engine. Annotare comunque il comportamento.

## Da riportare nel report

Versione di OBS e sistema operativo, esito di ogni riga, tempo di riconnessione del punto 5, screenshot della card (punto 2) e dello stato di debug.
