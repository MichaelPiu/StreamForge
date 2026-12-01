# M3 — moderazione, Mac (Apple M2 Pro, arm64, Node 26.13.1), commit a28e495

Comando: `node --expose-gc scripts/measure-moderation.mjs 10000 2000 20,100,200,500,1000`, 5 ripetizioni, tabella con `scripts/moderation-table.mjs`. 500 e 1.000 regole sono configurazioni di stress del motore: l'API ne accetta al massimo 200.

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0025 <sub>0.0025–0.0027</sub> | 0.0075 | 0.0118 | 0.1 | 1.8 | 290403 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0165 <sub>0.0163–0.0168</sub> | 0.0990 | 0.1627 | 2.7 | 13.6 | 25524 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0136 <sub>0.0135–0.0140</sub> | 0.0903 | 0.1324 | 2.5 | 0.6 | 30276 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0358 <sub>0.0352–0.0363</sub> | 0.1459 | 0.2960 | 3.5 | 32.2 | 15033 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0343 <sub>0.0340–0.0351</sub> | 0.1472 | 0.2876 | 3.6 | 1.9 | 15944 | 2980 | 15012 | 2580 | 0 |
| 200 regole in osservazione | 0.0606 <sub>0.0602–0.0615</sub> | 0.2117 | 0.4817 | 4.5 | 35.7 | 9926 | 2980 | 19880 | 0 | 0 |
| 200 regole applicate | 0.0611 <sub>0.0603–0.0613</sub> | 0.2258 | 0.4876 | 4.4 | 63.2 | 9313 | 2980 | 22460 | 2580 | 0 |
| 500 regole in osservazione | 0.1408 <sub>0.1392–0.1438</sub> | 0.4365 | 1.0984 | 5.9 | 166.2 | 4311 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.1421 <sub>0.1405–0.1442</sub> | 0.4493 | 1.0967 | 6.3 | 164.6 | 4231 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.2812 <sub>0.2787–0.2850</sub> | 1.2088 | 2.8932 | 8.1 | 340.4 | 2161 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.2816 <sub>0.2810–0.2862</sub> | 1.1673 | 2.5802 | 9.8 | 334.9 | 2149 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0106 | 0.0168 |
| simboli | 200 | 200 | 0.0643 | 0.1065 |
| falso positivo (parole simili) | 600 | 0 | 0.0151 | 0.0226 |
| emoji e non latino | 500 | 0 | 0.0143 | 0.0224 |
| raffica stesso utente | 1000 | 980 | 0.0710 | 0.1033 |
| maiuscole | 300 | 300 | 0.0654 | 0.0927 |
| parola vietata leet | 100 | 100 | 0.0506 | 0.0834 |
| normale lungo | 400 | 300 | 0.1102 | 0.1570 |
| link consentito | 300 | 0 | 0.0132 | 0.0190 |
| emote | 200 | 200 | 0.0645 | 0.0979 |
| link offuscato | 100 | 100 | 0.0625 | 0.0941 |
| parola vietata | 200 | 200 | 0.0487 | 0.0733 |
| menzioni | 200 | 200 | 0.0489 | 0.0736 |
| regex | 100 | 100 | 0.0394 | 0.0697 |
| link vietato | 200 | 200 | 0.0635 | 0.0920 |
| parola vietata spaziata | 100 | 100 | 0.0512 | 0.0751 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.2270 | 0.3134 |
| simboli | 200 | 200 | 0.6771 | 2.9991 |
| falso positivo (parole simili) | 600 | 0 | 0.3280 | 0.3680 |
| emoji e non latino | 500 | 0 | 0.3674 | 0.5513 |
| raffica stesso utente | 1000 | 980 | 0.4243 | 0.5628 |
| maiuscole | 300 | 300 | 0.7377 | 2.9840 |
| parola vietata leet | 100 | 100 | 0.2537 | 0.3178 |
| normale lungo | 400 | 300 | 1.7685 | 2.2977 |
| link consentito | 300 | 0 | 0.2855 | 0.3857 |
| emote | 200 | 200 | 0.5213 | 0.7797 |
| link offuscato | 100 | 100 | 0.7454 | 3.1588 |
| parola vietata | 200 | 200 | 0.2472 | 0.3022 |
| menzioni | 200 | 200 | 0.4590 | 0.5780 |
| regex | 100 | 100 | 0.2104 | 0.2795 |
| link vietato | 200 | 200 | 0.6989 | 3.0295 |
| parola vietata spaziata | 100 | 100 | 0.2791 | 0.3377 |
