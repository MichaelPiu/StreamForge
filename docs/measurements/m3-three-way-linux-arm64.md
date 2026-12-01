# M3 — confronto a tre 0.2.0 / M1 (e25fdc1) / commit a28e495, Linux arm64

Workflow perf-compare.yml, run 46645926628 (runner GitHub nativo arm64). Stesso runner, stessi script, 5 ripetizioni per build, ordine ruotato. Colonna «m3» = commit a28e495. 500 e 1.000 regole: configurazioni di stress del motore, non accettate dall'API (massimo 200).

CPU: unknown · arm64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m3 | Δ m3 vs v020 | Δ m3 vs m1 |
|---|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 145 <sub>138–145</sub> | 151 <sub>151–151</sub> | 152 <sub>152–153</sub> | +5.2% | +1.1% |
| CPU a riposo (%) | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.2</sub> | +0.0% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.5 <sub>2.4–2.5</sub> | 2.5 <sub>2.5–2.6</sub> | 2.6 <sub>2.6–2.6</sub> | +4.0% | +4.0% |
| Latenza a 20 eventi/s, p95 (ms) | 3.4 <sub>3.2–3.5</sub> | 3.5 <sub>3.5–3.7</sub> | 3.4 <sub>3.3–3.4</sub> | +0.0% | -2.9% |
| Raffica 100: eventi/s | 566 <sub>554–582</sub> | 551 <sub>438–590</sub> | 548 <sub>535–552</sub> | -3.2% | -0.5% |
| Raffica 300: eventi/s | 653 <sub>647–665</sub> | 646 <sub>613–648</sub> | 622 <sub>611–629</sub> | -4.7% | -3.7% |
| Raffica 1000: eventi/s | 715 <sub>636–725</sub> | 697 <sub>681–702</sub> | 686 <sub>625–691</sub> | -4.1% | -1.6% |
| Raffica 5000: eventi/s | 741 <sub>736–747</sub> | 733 <sub>726–747</sub> | 732 <sub>711–740</sub> | -1.2% | -0.1% |
| Raffica 100: latenza p95 (ms) | 149 <sub>139–167</sub> | 165 <sub>159–208</sub> | 173 <sub>171–175</sub> | +16.3% | +4.8% |
| Raffica 300: latenza p95 (ms) | 265 <sub>256–273</sub> | 273 <sub>269–287</sub> | 286 <sub>285–295</sub> | +8.1% | +4.7% |
| Raffica 1000: latenza p95 (ms) | 729 <sub>708–870</sub> | 737 <sub>733–750</sub> | 747 <sub>743–890</sub> | +2.5% | +1.4% |
| Raffica 5000: latenza p95 (ms) | 3366 <sub>3358–3418</sub> | 3434 <sub>3324–3487</sub> | 3383 <sub>3373–3531</sub> | +0.5% | -1.5% |
| Raffica 100: RAM di picco (MB) | 148 <sub>140–148</sub> | 152 <sub>152–153</sub> | 129 <sub>129–130</sub> | -12.5% | -15.1% |
| Raffica 300: RAM di picco (MB) | 161 <sub>160–162</sub> | 165 <sub>164–165</sub> | 145 <sub>144–145</sub> | -10.0% | -11.9% |
| Raffica 1000: RAM di picco (MB) | 173 <sub>171–176</sub> | 186 <sub>184–189</sub> | 164 <sub>163–165</sub> | -4.9% | -11.8% |
| Raffica 5000: RAM di picco (MB) | 196 <sub>195–198</sub> | 198 <sub>197–202</sub> | 199 <sub>197–203</sub> | +1.4% | +0.3% |
| RAM dopo le raffiche (MB) | 195 <sub>192–195</sub> | 197 <sub>196–200</sub> | 199 <sub>197–203</sub> | +2.1% | +0.8% |
| Recupero di 1000 eventi persi (ms) | 28.0 <sub>27.0–31.0</sub> | 29.0 <sub>27.0–31.0</sub> | 28.0 <sub>27.0–31.0</sub> | +0.0% | -3.4% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m3 | Δ m3 vs v020 | Δ m3 vs m1 |
|---|---:|---:|---:|---:|---:|
| Esecuzioni/s | 397 <sub>386–402</sub> | 392 <sub>379–401</sub> | 378 <sub>342–379</sub> | -4.9% | -3.5% |
| Tempo totale per 1000 esecuzioni (ms) | 2517 <sub>2487–2588</sub> | 2553 <sub>2492–2641</sub> | 2647 <sub>2637–2926</sub> | +5.2% | +3.7% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 145 <sub>144–145</sub> | 150 <sub>150–150</sub> | 153 <sub>152–153</sub> | +5.5% | +1.5% |
| RAM di picco sotto carico (MB) | 185 <sub>184–186</sub> | 189 <sub>187–191</sub> | 193 <sub>189–195</sub> | +4.4% | +2.2% |
| RAM dopo il carico (MB) | 185 <sub>184–186</sub> | 189 <sub>187–191</sub> | 194 <sub>189–195</sub> | +4.5% | +2.3% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0034 <sub>0.0034–0.0035</sub> | 0.0101 | 0.0223 | 0.1 | 2.7 | 201147 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0323 <sub>0.0321–0.0347</sub> | 0.1728 | 0.2570 | 14.3 | 13.0 | 11900 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0313 <sub>0.0309–0.0321</sub> | 0.1860 | 0.2534 | 14.3 | 0.9 | 11512 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0743 <sub>0.0726–0.0782</sub> | 0.2610 | 0.5271 | 15.3 | 45.2 | 6774 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0786 <sub>0.0756–0.0805</sub> | 0.2949 | 0.5493 | 15.7 | 2.7 | 6383 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.3039 <sub>0.3011–0.3056</sub> | 0.9117 | 1.8806 | 18.2 | 248.9 | 2034 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.3062 <sub>0.3042–0.3070</sub> | 0.9193 | 1.8795 | 18.9 | 243.8 | 1996 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.6029 <sub>0.5855–0.6118</sub> | 2.1077 | 3.9484 | 22.2 | 499.9 | 1061 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.5993 <sub>0.5874–0.6316</sub> | 2.0717 | 3.9135 | 25.3 | 498.3 | 1051 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0239 | 0.0446 |
| simboli | 200 | 200 | 0.1497 | 0.2036 |
| falso positivo (parole simili) | 600 | 0 | 0.0282 | 0.0442 |
| emoji e non latino | 500 | 0 | 0.0312 | 0.0485 |
| raffica stesso utente | 1000 | 980 | 0.1480 | 0.2152 |
| maiuscole | 300 | 300 | 0.1296 | 0.1872 |
| parola vietata leet | 100 | 100 | 0.1208 | 0.1698 |
| normale lungo | 400 | 300 | 0.2083 | 0.2800 |
| link consentito | 300 | 0 | 0.0265 | 0.0411 |
| emote | 200 | 200 | 0.1271 | 0.1847 |
| link offuscato | 100 | 100 | 0.1324 | 0.1910 |
| parola vietata | 200 | 200 | 0.1078 | 0.1639 |
| menzioni | 200 | 200 | 0.1068 | 0.1577 |
| regex | 100 | 100 | 0.0789 | 0.1237 |
| link vietato | 200 | 200 | 0.1334 | 0.1907 |
| parola vietata spaziata | 100 | 100 | 0.1113 | 0.1712 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.4968 | 0.6457 |
| simboli | 200 | 200 | 1.2364 | 2.2195 |
| falso positivo (parole simili) | 600 | 0 | 0.6768 | 0.7247 |
| emoji e non latino | 500 | 0 | 1.0031 | 1.0650 |
| raffica stesso utente | 1000 | 980 | 0.8581 | 1.3449 |
| maiuscole | 300 | 300 | 1.3533 | 3.9863 |
| parola vietata leet | 100 | 100 | 0.6200 | 0.8973 |
| normale lungo | 400 | 300 | 3.0662 | 4.0197 |
| link consentito | 300 | 0 | 0.5918 | 0.9319 |
| emote | 200 | 200 | 1.0209 | 1.7263 |
| link offuscato | 100 | 100 | 1.3621 | 4.0687 |
| parola vietata | 200 | 200 | 0.6148 | 0.8326 |
| menzioni | 200 | 200 | 0.9068 | 1.3340 |
| regex | 100 | 100 | 0.5302 | 0.9130 |
| link vietato | 200 | 200 | 1.2753 | 3.9581 |
| parola vietata spaziata | 100 | 100 | 0.6515 | 1.0645 |
