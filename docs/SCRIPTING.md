# Script nelle automazioni

Sub-action **Script → Esegui script JavaScript** (`core.script`), introdotta con la Platform Completion
(fase 1, in sviluppo per la 0.4.0). Esegue un breve programma JavaScript dentro un'automazione per
calcoli, trasformazioni di testo e logica che i nodi visuali renderebbero scomoda.

## Dove gira il codice

```
processo principale (server)                 processo sandbox (figlio)
┌───────────────────────────┐   IPC (JSON)   ┌───────────────────────────────────────┐
│ motore automazioni         │ ─────────────▶ │ Node 26 con --permission               │
│  - copia args e globali    │                │  lettura: solo la cartella sandbox/    │
│  - applica le scritture    │ ◀───────────── │  niente scrittura, rete, processi,     │
│    ammesse                 │  risultato,    │  worker, addon, WASI; ambiente vuoto   │
│  - watchdog, coda          │  log, richieste│  ┌─────────────────────────────────┐  │
└───────────────────────────┘                │  │ QuickJS (WASM), runtime nuovo   │  │
                                             │  │ per ogni esecuzione             │  │
                                             │  └─────────────────────────────────┘  │
                                             └───────────────────────────────────────┘
```

- Il codice dell'utente **non gira mai nel processo principale**. Gira in QuickJS, che non ha `require`,
  `process`, `fetch`, timer, moduli né TypedArray, dentro un processo figlio che il permission model di
  Node priva di file (salvo la propria cartella), rete, processi figli e variabili d'ambiente.
- Il processo parte al primo script e si ferma dopo 5 minuti di inattività. Lo stato è in
  **Diagnostica → Sandbox degli script**.

## API disponibili nello script

Lo script è il corpo di una funzione: `return` produce il risultato.

| Nome | Descrizione |
|---|---|
| `args` | Argomenti dell'esecuzione (dati dell'evento, argomenti impostati dai nodi precedenti). Copia in sola lettura. |
| `event` | Alias di `args`. |
| `globals` | Solo le variabili globali elencate in **Globali leggibili**. Copia in sola lettura. |
| `action` | `{ id, name }` dell'azione. |
| `sf.setArg(nome, valore)` | Imposta un argomento per i nodi successivi. |
| `sf.setGlobal(nome, valore)` | Scrive una variabile globale; ammesso solo per i nomi in **Globali scrivibili**. |
| `sf.log(...)`, `console.log/info/warn/error(...)` | Righe nel registro dell'esecuzione e nel log del server. |

Il valore restituito viene salvato nell'argomento indicato in **Salva il risultato in** (predefinito
`scriptResult`) e si usa nei nodi successivi come `%scriptResult%` o `%scriptResult.campo%`.

Esempio:

```js
// Globali leggibili: record   ·   Globali scrivibili: record
const bits = Number(args.bits ?? 0);
if (bits > Number(globals.record ?? 0)) {
  sf.setGlobal('record', bits);
  sf.setArg('nuovoRecord', true);
}
return { utente: args.user, bits };
```

### Regole sulle scritture

- Le scritture sono **richieste**: il server le applica soltanto dopo la fine dello script, e solo se
  lo script è terminato senza errori.
- Se lo script chiede di scrivere una globale non elencata in **Globali scrivibili**, l'esecuzione
  fallisce e **nessuna** scrittura viene applicata (né globali né argomenti).
- I nomi validi hanno al massimo 64 caratteri (`A-Z a-z 0-9 _ . -`, non iniziano con una cifra). Le
  variabili interne (`__…`) non si leggono né si scrivono.
- **Globali persistenti** (attivo per impostazione predefinita) decide se le globali scritte
  sopravvivono al riavvio.

### Tipi dei valori

I valori passano come JSON. Argomenti arrivati dall'API HTTP (esecuzione manuale con argomenti) e
globali impostate dalla pagina Variabili sono spesso **testo**, anche quando sembrano numeri: è il
comportamento dell'API della 0.3.0, invariato. Usare `Number(...)` per i calcoli.

## Limiti

| Limite | Valore |
|---|---|
| Lunghezza del codice | 64 KB (verificato al salvataggio) |
| Tempo massimo | 1 s predefinito, configurabile 10 ms – 10 s per nodo; interruzione anche dei cicli infiniti |
| Memoria | 64 MB per il processo sandbox (`SCRIPT_MEMORY_MB`, 24–512); al superamento lo script fallisce e il processo viene ricreato |
| Profondità dello stack | 256 KB |
| Output (risultato, log, valori scritti) | 256 KB |
| Righe di log | 200 per esecuzione |
| Scritture | 100 argomenti e 100 globali per esecuzione |
| Esecuzioni | una alla volta; fino a 50 in coda, le successive falliscono subito |

## Prova, debug e simulazione

In **Prova** e **Debug** (simulazione predefinita) uno script **senza** globali scrivibili viene
eseguito davvero, perché non ha effetti fuori dall'esecuzione; uno script **con** globali scrivibili è
marcato come simulato e non viene eseguito.

## Editor

Nel pannello del nodo: evidenziazione della sintassi, numeri di riga, **Verifica sintassi** (compila
soltanto, non esegue) con la riga dell'errore, e l'elenco delle API. `Tab` inserisce due spazi;
`Esc` e poi `Tab` esce dal campo.

## Errori

Il messaggio dell'esecuzione indica la riga dello script: `Script, riga 3: cannot read property 'x' of null`.
Tipi di errore: sintassi, esecuzione, tempo massimo, memoria (anche stack), output oltre il limite.

## Importazione ed esportazione

- Le azioni con script si esportano e si versionano come le altre.
- **Un file importato che contiene script arriva con le azioni interessate disattivate**: la pagina di
  importazione le elenca. Si attivano dall'editor delle automazioni dopo aver letto il codice.
- L'esportazione per la 0.2.0 le esclude (la 0.2.0 non conosce `core.script`).

## API HTTP

| Metodo e percorso | Accesso | Descrizione |
|---|---|---|
| `POST /api/v1/automation/script/check` `{ code }` | sessione + CSRF, 120/min | Compila senza eseguire: `{ ok, error: { kind, message, line } }` |
| `GET /api/v1/automation/script/status` | sessione | `{ running, pid, starts, kills, runs, queued, memoryMb }` |

## Limitazioni note

- Nessun accesso a rete, file, timer (`setTimeout`), `async` con attese esterne: gli script sono
  calcoli sincroni. Per la rete si usa il nodo **Richiesta HTTP**.
- Niente `ArrayBuffer`/TypedArray (disattivati perché sfuggono al conteggio della memoria di QuickJS).
- Il permission model di Node e QuickJS riducono il rischio, non lo azzerano: una vulnerabilità che
  attraversi QuickJS **e** il permission model **e** il container resta un rischio residuo
  (`SECURITY_PLAN.md` § 8).
- Isolamento verificato con test automatici su macOS (Node 26); la verifica nell'immagine Docker
  AMD64/ARM64 fa parte della campagna di test della 0.4.0.
