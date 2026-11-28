# Misure Sprint 1b

Comando: `npm run build && node scripts/measure.mjs` (server compilato in un processo separato, heap limitato a 192 MB come nell'immagine Docker, un overlay collegato con la classe `OverlayConnection` usata in OBS, log a livello `warn`). Il generatore di carico gira **sulla stessa macchina** del server. Dati grezzi: `sprint1b-darwin-arm64.json`, `sprint1b-linux-amd64.json`, `sprint1b-linux-arm64.json`.

| Ambiente | CPU | Node |
|---|---|---|
| macOS arm64 (sviluppo) | Apple M2 Pro, 12 core, 16 GB | 26.13.1 |
| Linux amd64 (runner GitHub `ubuntu-24.04`, CI run 46180231043) | Intel Xeon Platinum 8573C, 2 vCPU, 8 GB | 26.13.1 |
| Linux arm64 (runner GitHub `ubuntu-24.04-arm`, stesso run) | Arm, 2 vCPU, 8 GB | 26.13.1 |

## Riposo e latenza a ritmo costante

| Metrica | macOS arm64 | Linux amd64 | Linux arm64 |
|---|---|---|---|
| RSS del processo a riposo (30 s, 1 overlay) | 130,7 MB | 124,5 MB | 121,2 MB |
| **RAM del container a riposo** (`docker stats`, prova del container) | — | **54,7 MiB** | **53,7 MiB** |
| CPU media a riposo | 0,2 % | 0,1 % | 0,2 % |
| Latenza evento → overlay, 20 eventi/s: p50 / p95 / p99 / max | 4,2 / 7,0 / 7,7 / 11,4 ms | 1,8 / 3,1 / 50,1 / 74 ms | 1,7 / 3,3 / 26,9 / 73,1 ms |

L'RSS del processo comprende le pagine del binario di Node e delle librerie condivise; `docker stats` riporta la memoria del cgroup al netto della cache dei file. Per Umbrel il dato da confrontare con l'obiettivo è quello del container.

## Raffiche (32 richieste in parallelo)

Latenza = dall'invio della richiesta HTTP alla ricezione sull'overlay, quindi comprende anche l'attesa in coda della richiesta.

| Eventi | Ambiente | Tutti consegnati in | Eventi/s | Latenza p50 / p95 / p99 | RSS di picco | CPU del server | Nessuna perdita |
|---|---|---|---|---|---|---|---|
| 100 | macOS | 56 ms | 1.773 | 26 / 52 / 52 ms | 118 MB | 106 % | ✅ |
| 100 | Linux amd64 | 253 ms | 396 | 173 / 196 / 235 ms | 126 MB | 51 % | ✅ |
| 100 | Linux arm64 | 185 ms | 539 | 98 / 154 / 158 ms | 123 MB | 65 % | ✅ |
| 300 | macOS | 117 ms | 2.574 | 57 / 74 / 76 ms | 141 MB | 120 % | ✅ |
| 300 | Linux amd64 | 526 ms | 570 | 239 / 341 / 360 ms | 142 MB | 67 % | ✅ |
| 300 | Linux arm64 | 493 ms | 608 | 244 / 319 / 320 ms | 136 MB | 67 % | ✅ |
| 1.000 | macOS | 287 ms | 3.486 | 132 / 153 / 158 ms | 149 MB | 119 % | ✅ |
| 1.000 | Linux amd64 | 1,43 s | 700 | 683 / 861 / 880 ms | 159 MB | 55 % | ✅ |
| 1.000 | Linux arm64 | 1,37 s | 730 | 649 / 763 / 779 ms | 153 MB | 65 % | ✅ |
| 5.000 | macOS | 1,29 s | 3.881 | 627 / 652 / 655 ms | 183 MB | 106 % | ✅ |
| 5.000 | Linux amd64 | 6,70 s | 746 | 2.995 / 3.661 / 3.726 ms | 192 MB | 53 % | ✅ |
| 5.000 | Linux arm64 | 6,53 s | 765 | 3.122 / 3.445 / 3.482 ms | 185 MB | 63 % | ✅ |

"Nessuna perdita" è verificato leggendo direttamente il database dopo ogni raffica: numero di eventi uguale a quelli inviati, zero messaggi overlay duplicati, zero consegne non completate (la coda torna a zero), e ogni evento ricevuto dall'overlay. Totale per esecuzione: 7.600 eventi.

## Riavvio, riconnessione, recupero

| Metrica | macOS | Linux amd64 | Linux arm64 |
|---|---|---|---|
| Arresto pulito (SIGTERM → uscita) | 26 ms | 51 ms | 37 ms |
| Avvio → health check OK | 347 ms | 385 ms | 451 ms |
| Overlay riconnesso, dal server pronto | 173 ms | 1.156 ms | 91 ms |
| 1.000 eventi persi durante la disconnessione: tutti recuperati in | 17 ms | 40 ms | 48 ms |
| Eventi recuperati / duplicati | 1.000 / 0 | 1.000 / 0 | 1.000 / 0 |
| RSS dopo le raffiche / dopo il riavvio | 183 / 173 MB | 192 / 140 MB | 185 / 144 MB |

Il tempo di riconnessione dipende dal backoff del client (0,5–30 s con jitter): se il server torna disponibile subito dopo un tentativo fallito, il client aspetta il tentativo successivo. Nella prova del container (`docker restart`, CI) l'overlay si è sempre ricollegato e ha recuperato solo l'evento perso.

## Lettura dei risultati

- **Obiettivo RAM a riposo 180 MB**: rispettato con ampio margine nel container (≈ 54 MiB su amd64 e arm64). Sotto carico estremo (5.000 eventi in pochi secondi) l'RSS del processo arriva a ≈ 190 MB e scende solo dopo un riavvio: V8 non restituisce subito al sistema la memoria dell'heap cresciuto. Da verificare su Umbrel con `docker stats`.
- **Obiettivo latenza p95 500 ms**: rispettato a ritmo costante (p95 ≤ 7 ms ovunque) e con raffiche fino a 300 eventi (p95 ≤ 341 ms). **Non rispettato** con raffiche da 1.000 eventi in su sui runner Linux da 2 vCPU (p95 0,76–3,7 s): gli eventi restano in coda, nessuno si perde, ma arrivano in ritardo.
- **Throughput su Linux ≈ 400–770 eventi/s contro ≈ 3.900 su macOS**, con la CPU del server sotto il 70 %: il collo di bottiglia non è il calcolo del server. Ipotesi da verificare (non confermate): generatore di carico sulla stessa macchina con 2 vCPU, latenza del disco dei runner, accettazione delle richieste HTTP (il tempo di "accettazione" della raffica è quasi pari al tempo totale). Per confronto, eventi reali di Twitch, YouTube o Kick arrivano tipicamente a decine al secondo anche nei picchi (raid, gift bomb); una raffica di 1.000 eventi in un secondo non è uno scenario realistico per un solo canale, ma è il caso limite che il supervisore ha chiesto di misurare.
- **I runner GitHub sono macchine condivise e rumorose**: i valori servono come ordine di grandezza (le due esecuzioni dello stesso giorno differiscono fino al 30 %). La misura che conta per gli obiettivi è quella su un Umbrel reale ([UMBREL_TEST.md](../UMBREL_TEST.md), punto 8).
