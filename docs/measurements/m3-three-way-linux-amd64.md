# M3 — confronto a tre 0.2.0 / M1 (e25fdc1) / commit a28e495, Linux amd64

Workflow perf-compare.yml, run 46645926628 (runner GitHub nativo amd64). Stesso runner, stessi script, 5 ripetizioni per build, ordine ruotato. Colonna «m3» = commit a28e495. 500 e 1.000 regole: configurazioni di stress del motore, non accettate dall'API (massimo 200).

CPU: Intel(R) Xeon(R) 6975P-C · x64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m3 | Δ m3 vs v020 | Δ m3 vs m1 |
|---|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 149 <sub>148–150</sub> | 154 <sub>153–154</sub> | 155 <sub>155–157</sub> | +4.5% | +1.1% |
| CPU a riposo (%) | 0.3 <sub>0.2–0.3</sub> | 0.1 <sub>0.1–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | -33.3% | +100.0% |
| Latenza a 20 eventi/s, p50 (ms) | 1.3 <sub>1.3–1.3</sub> | 1.3 <sub>1.3–1.4</sub> | 1.3 <sub>1.3–1.4</sub> | +0.0% | +0.0% |
| Latenza a 20 eventi/s, p95 (ms) | 1.9 <sub>1.8–2.0</sub> | 2.0 <sub>1.9–2.1</sub> | 2.0 <sub>2.0–2.1</sub> | +5.3% | +0.0% |
| Raffica 100: eventi/s | 950 <sub>935–1042</sub> | 1057 <sub>927–1134</sub> | 1049 <sub>922–1073</sub> | +10.4% | -0.8% |
| Raffica 300: eventi/s | 1303 <sub>1225–1396</sub> | 1270 <sub>1161–1282</sub> | 1212 <sub>1150–1263</sub> | -7.0% | -4.6% |
| Raffica 1000: eventi/s | 2060 <sub>1839–2102</sub> | 1768 <sub>1735–2004</sub> | 1879 <sub>1767–1949</sub> | -8.8% | +6.3% |
| Raffica 5000: eventi/s | 2211 <sub>2128–2292</sub> | 2123 <sub>2066–2153</sub> | 2156 <sub>2005–2200</sub> | -2.5% | +1.6% |
| Raffica 100: latenza p95 (ms) | 79.5 <sub>69.8–81.1</sub> | 74.6 <sub>68.7–90.5</sub> | 74.7 <sub>72.7–85.6</sub> | -6.0% | +0.1% |
| Raffica 300: latenza p95 (ms) | 159 <sub>149–177</sub> | 170 <sub>160–185</sub> | 179 <sub>170–190</sub> | +12.2% | +5.3% |
| Raffica 1000: latenza p95 (ms) | 288 <sub>286–330</sub> | 358 <sub>303–378</sub> | 336 <sub>319–373</sub> | +16.8% | -6.2% |
| Raffica 5000: latenza p95 (ms) | 1281 <sub>1251–1325</sub> | 1355 <sub>1320–1418</sub> | 1349 <sub>1321–1516</sub> | +5.3% | -0.4% |
| Raffica 100: RAM di picco (MB) | 152 <sub>151–152</sub> | 155 <sub>154–155</sub> | 130 <sub>129–132</sub> | -14.6% | -16.3% |
| Raffica 300: RAM di picco (MB) | 163 <sub>161–164</sub> | 167 <sub>167–168</sub> | 146 <sub>146–147</sub> | -10.5% | -12.6% |
| Raffica 1000: RAM di picco (MB) | 175 <sub>174–176</sub> | 184 <sub>182–187</sub> | 166 <sub>166–168</sub> | -5.2% | -9.7% |
| Raffica 5000: RAM di picco (MB) | 198 <sub>197–199</sub> | 203 <sub>201–206</sub> | 205 <sub>203–206</sub> | +3.3% | +1.0% |
| RAM dopo le raffiche (MB) | 199 <sub>197–199</sub> | 203 <sub>201–206</sub> | 205 <sub>203–206</sub> | +3.1% | +0.8% |
| Recupero di 1000 eventi persi (ms) | 14.0 <sub>13.0–19.0</sub> | 14.0 <sub>13.0–15.0</sub> | 15.0 <sub>15.0–17.0</sub> | +7.1% | +7.1% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m3 | Δ m3 vs v020 | Δ m3 vs m1 |
|---|---:|---:|---:|---:|---:|
| Esecuzioni/s | 854 <sub>848–888</sub> | 866 <sub>841–883</sub> | 789 <sub>759–853</sub> | -7.6% | -8.8% |
| Tempo totale per 1000 esecuzioni (ms) | 1171 <sub>1126–1179</sub> | 1155 <sub>1132–1189</sub> | 1267 <sub>1172–1318</sub> | +8.2% | +9.7% |
| Durata esecuzione p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 0.0 <sub>0.0–1.0</sub> | 1.0 <sub>0.0–1.0</sub> | 0.0 <sub>0.0–1.0</sub> | — | -100.0% |
| RAM a riposo con l’azione caricata (MB) | 148 <sub>142–149</sub> | 153 <sub>152–154</sub> | 155 <sub>154–155</sub> | +4.8% | +1.2% |
| RAM di picco sotto carico (MB) | 186 <sub>184–187</sub> | 191 <sub>189–192</sub> | 195 <sub>194–197</sub> | +4.8% | +2.1% |
| RAM dopo il carico (MB) | 187 <sub>185–187</sub> | 191 <sub>189–192</sub> | 196 <sub>195–197</sub> | +4.9% | +2.3% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0024 <sub>0.0023–0.0026</sub> | 0.0071 | 0.0133 | 0.1 | 2.2 | 285124 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0187 <sub>0.0182–0.0197</sub> | 0.0878 | 0.1452 | 2.1 | 8.8 | 28774 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0177 <sub>0.0176–0.0178</sub> | 0.0915 | 0.1356 | 2.2 | 0.6 | 28608 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0421 <sub>0.0415–0.0421</sub> | 0.1581 | 0.3240 | 2.3 | 31.7 | 14310 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0436 <sub>0.0429–0.0437</sub> | 0.1665 | 0.3428 | 2.4 | 1.9 | 14036 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.1903 <sub>0.1899–0.1911</sub> | 0.5717 | 1.2895 | 3.7 | 175.6 | 3531 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.1925 <sub>0.1921–0.1944</sub> | 0.5784 | 1.2876 | 3.8 | 173.3 | 3490 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.4216 <sub>0.4181–0.4287</sub> | 1.4578 | 2.5148 | 5.5 | 357.3 | 1676 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.4303 <sub>0.4238–0.4321</sub> | 1.3405 | 2.4946 | 6.6 | 354.3 | 1652 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0129 | 0.0230 |
| simboli | 200 | 200 | 0.0699 | 0.1149 |
| falso positivo (parole simili) | 600 | 0 | 0.0208 | 0.0338 |
| emoji e non latino | 500 | 0 | 0.0253 | 0.0376 |
| raffica stesso utente | 1000 | 980 | 0.0633 | 0.1077 |
| maiuscole | 300 | 300 | 0.0592 | 0.0986 |
| parola vietata leet | 100 | 100 | 0.0459 | 0.0767 |
| normale lungo | 400 | 300 | 0.1124 | 0.1586 |
| link consentito | 300 | 0 | 0.0192 | 0.0287 |
| emote | 200 | 200 | 0.0545 | 0.0887 |
| link offuscato | 100 | 100 | 0.0620 | 0.0988 |
| parola vietata | 200 | 200 | 0.0425 | 0.0692 |
| menzioni | 200 | 200 | 0.0411 | 0.0735 |
| regex | 100 | 100 | 0.0336 | 0.0594 |
| link vietato | 200 | 200 | 0.0571 | 0.0871 |
| parola vietata spaziata | 100 | 100 | 0.0471 | 0.0798 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.3635 | 0.4689 |
| simboli | 200 | 200 | 0.8553 | 1.1799 |
| falso positivo (parole simili) | 600 | 0 | 0.4724 | 0.5031 |
| emoji e non latino | 500 | 0 | 0.4562 | 0.4896 |
| raffica stesso utente | 1000 | 980 | 0.5808 | 0.8212 |
| maiuscole | 300 | 300 | 0.9427 | 2.3909 |
| parola vietata leet | 100 | 100 | 0.4180 | 0.5465 |
| normale lungo | 400 | 300 | 2.1240 | 2.7884 |
| link consentito | 300 | 0 | 0.4272 | 0.6228 |
| emote | 200 | 200 | 0.7010 | 1.0620 |
| link offuscato | 100 | 100 | 0.9587 | 2.4591 |
| parola vietata | 200 | 200 | 0.4252 | 0.5054 |
| menzioni | 200 | 200 | 0.6256 | 0.8828 |
| regex | 100 | 100 | 0.3577 | 0.5144 |
| link vietato | 200 | 200 | 0.9069 | 2.3508 |
| parola vietata spaziata | 100 | 100 | 0.4685 | 0.6982 |
