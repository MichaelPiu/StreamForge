# M5 — Creator Tools sul Mac di sviluppo (macOS arm64)

Macchina di sviluppo del proprietario (Apple M2 Pro, 12 core), **non il Mac Pro 6,1** e non umbrelOS: numeri indicativi. Codice al commit `efa480d` (stesso codice del server dei commit successivi). Script `scripts/measure-creator.mjs 10000 2000 20`, 3 ripetizioni, tabella con `scripts/creator-table.mjs`.

Classe di prova: test automatici con processi reali (server compilato) e SQLite reale; eventi di piattaforma simulati.

**Creator Tools** (measure-creator.mjs; 10000 eventi di 2000 utenti, uno ogni 20 ms simulati, 20 obiettivi; mediana di 3 ripetizioni; arm64, Node v26.13.1)

| Per evento (ms) | checkpoint WAL | p50 | p95 | p99 | max | eventi > 1 ms |
|---|---|---:|---:|---:|---:|---:|
| Totale | predefinito | 0.0518 <sub>0.0516–0.0520</sub> | 0.0773 <sub>0.0768–0.0776</sub> | 0.1368 <sub>0.1284–0.1447</sub> | 1.65 <sub>1.64–1.72</sub> | 33 |
| Elaborazione | predefinito | 0.0056 <sub>0.0056–0.0057</sub> | 0.0089 <sub>0.0083–0.0090</sub> | 0.0196 <sub>0.0186–0.0196</sub> | 0.37 <sub>0.37–0.39</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | predefinito | 0.0461 <sub>0.0458–0.0462</sub> | 0.0695 <sub>0.0692–0.0695</sub> | 0.1046 <sub>0.1040–0.1071</sub> | 1.64 <sub>1.63–1.71</sub> | 32 |
|   di cui BEGIN/COMMIT | predefinito | 0.0335 <sub>0.0335–0.0338</sub> | 0.0546 <sub>0.0543–0.0551</sub> | 0.0859 <sub>0.0846–0.0908</sub> | 1.63 <sub>1.62–1.69</sub> | 28 |
| Totale | disattivato | 0.0725 <sub>0.0724–0.0725</sub> | 0.1137 <sub>0.1082–0.1356</sub> | 0.2125 <sub>0.1669–0.2258</sub> | 1.03 <sub>1.01–2.02</sub> | 2 |
| Elaborazione | disattivato | 0.0060 <sub>0.0059–0.0060</sub> | 0.0084 <sub>0.0083–0.0093</sub> | 0.0140 <sub>0.0137–0.0141</sub> | 0.88 <sub>0.43–1.33</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | disattivato | 0.0661 <sub>0.0660–0.0662</sub> | 0.1060 <sub>0.1012–0.1282</sub> | 0.2033 <sub>0.1550–0.2116</sub> | 1.00 <sub>0.95–2.01</sub> | 2 |
|   di cui BEGIN/COMMIT | disattivato | 0.0533 <sub>0.0530–0.0534</sub> | 0.0910 <sub>0.0857–0.1143</sub> | 0.1891 <sub>0.1397–0.1891</sub> | 0.99 <sub>0.94–2.00</sub> | 0 |

Checkpoint esplicito a fine giro (WAL non riportato): predefinito 1.24 <sub>0.91–1.33</sub> ms, disattivato 3.34 <sub>3.22–4.08</sub> ms.
Stato per gli overlay (p50 ms): tutto dal database 11.103 <sub>11.014–11.108</sub>; dopo un evento di supporto 0.119 <sub>0.118–0.122</sub>; senza cambiamenti 0.091 <sub>0.089–0.092</sub>.

| Server a riposo | RSS MB | CPU % | compiti dello Scheduler del modulo |
|---|---:|---:|---|
| Creator spento (predefinito) | 171.6 <sub>171.4–171.9</sub> | 0.30 <sub>0.30–0.30</sub> | nessuno |
| Creator acceso | 172.3 <sub>165.0–172.8</sub> | 0.30 <sub>0.30–0.30</sub> | supporters-retention |
| Differenza (acceso − spento) | 0.9 <sub>-6.6–0.9</sub> | | |
