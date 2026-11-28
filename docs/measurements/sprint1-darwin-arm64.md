# Misure Sprint 1 — macOS arm64 (Apple M2 Pro, Node v26.13.1)

Comando: `npm run build && node scripts/measure.mjs` (server compilato, processo separato, 1 overlay collegato via WebSocket, log a livello `warn`).

| Metrica | Esecuzione 1 | Esecuzione 2 | Obiettivo (da verificare su Umbrel) |
|---|---|---|---|
| RSS a riposo (dopo 30 s) | 129,4 MB | 129,1 MB | ≤ 180 MB |
| CPU media a riposo (30 s) | 0,3 % | 0,2 % | ≤ 3 % su Pi 5 |
| Latenza evento → overlay p50 | 5,5 ms | 5,5 ms | — |
| Latenza evento → overlay p95 | 7,9 ms | 7,8 ms | ≤ 500 ms |
| Latenza evento → overlay p99 / max | 9,4 / 39,6 ms | 8,9 / 9,2 ms | — |
| Raffica 300 eventi: tutti consegnati in | 147 ms (≈ 2.036 ev/s) | 148 ms (≈ 2.028 ev/s) | — |
| RSS di picco durante la raffica | 150,2 MB | 118,9 MB | ≤ 300 MB |

La latenza è misurata dalla richiesta HTTP dell'evento di test alla ricezione del messaggio sul WebSocket dell'overlay. Comprende la validazione, la scrittura transazionale su SQLite (evento più riga di consegna), il dispatcher, la scrittura del messaggio overlay numerato e l'invio. Non comprende il rendering nel browser di OBS.

## Limiti di queste misure

- **Non sono misure su Umbrel.** Mac M2 Pro e Raspberry Pi 4/5 hanno prestazioni molto diverse. Sono un riferimento per confronti tra versioni, non la prova degli obiettivi.
- Su macOS l'RSS di Node include librerie di sistema condivise e di solito risulta più alto che su Linux. Il dato significativo su Umbrel va preso con `docker stats`, che il workflow CI stampa per amd64 e arm64.
- Rete locale (loopback): in LAN reale va aggiunta la latenza di rete tra Umbrel e il PC con OBS.
