# M4 — Community e Soundboard sul Mac di sviluppo (Apple M2 Pro, arm64)

Sorgenti del commit 86e8468 (il commit finale 7b23725 cambia solo la rotta di riproduzione della soundboard web, non misurata qui), server compilato da quei sorgenti, Node v26.13.1, macOS. Stessi parametri del workflow perf-compare.yml (10.000 messaggi di 2.000 utenti). Il Mac Pro reale con umbrelOS non è misurato.

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 3 ripetizioni; arm64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.1545 <sub>0.1534–0.1595</sub> | 0.2473 <sub>0.2470–0.2622</sub> | 1.5737 <sub>1.5670–1.6153</sub> | 6.56 <sub>6.49–6.88</sub> | 6418 |
| Acquisto nello shop | 0.0915 <sub>0.0914–0.0957</sub> | 0.1437 <sub>0.1430–0.1491</sub> | 1.3131 <sub>1.3022–1.3401</sub> | 1.89 <sub>1.83–1.91</sub> | 8645 |
| Giocata ai dadi (punti virtuali) | 0.0451 <sub>0.0450–0.0473</sub> | 0.0722 <sub>0.0713–0.0776</sub> | 0.1676 <sub>0.1540–0.2088</sub> | 2.44 <sub>2.34–2.55</sub> | 16031 |
| Suono della soundboard: controlli + consegna + ack | 0.0846 <sub>0.0808–0.0865</sub> | 0.1106 <sub>0.1094–0.1139</sub> | 0.1329 <sub>0.1307–0.1341</sub> | 1.99 <sub>1.98–2.10</sub> | 11029 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 173.9 <sub>173.0–189.5</sub> | 27.0 <sub>26.9–27.1</sub> | 0.4 <sub>0.4–0.4</sub> |
| Community e Soundboard accesi | 178.6 <sub>164.0–178.9</sub> | 28.0 <sub>27.8–28.0</sub> | 0.4 <sub>0.3–0.4</sub> |

## Coda della latenza e checkpoint del WAL (esperimento, non una modifica)

Stesso script, 2 ripetizioni per configurazione, misura del riposo saltata. L'unica differenza è `PRAGMA wal_autocheckpoint = 0` sul database del benchmark (copia temporanea dello script, poi cancellata; il codice dell'app non è cambiato).

| Configurazione | Messaggio di chat p50 / p99 / max (ms) | Acquisto nello shop p99 (ms) |
|---|---|---|
| Predefinita (checkpoint automatico ogni 1.000 pagine) | 0.160 / 1.749 / 7.17 · 0.158 / 1.584 / 6.74 | 1.398 · 1.361 |
| Checkpoint automatico disattivato | 0.202 / 0.651 / 6.68 · 0.199 / 0.458 / 7.00 | 0.320 · 0.240 |

Lettura: sul Mac la coda (p99) dipende soprattutto dal checkpoint del WAL, che SQLite esegue in modo sincrono nella transazione che supera la soglia. Sui runner CI (p99 8,7–10 ms) la causa più probabile è la stessa con un disco più lento, ma **lì l'esperimento non è stato fatto**.
