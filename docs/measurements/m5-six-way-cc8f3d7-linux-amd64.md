# M5 — confronto a sei (0.2.0, M1, M2, M3, M4, M5) su linux-amd64

Workflow `perf-compare.yml`, run [46724378820](https://github.com/MichaelPiu/StreamForge/actions/runs/46724378820) su `cc8f3d7`. Il codice del server, del pacchetto condiviso, degli script e dei workflow è identico fino al commit finale `78c3254` (`git diff cc8f3d7..78c3254` vuoto su quei percorsi). Colonna «m5» = commit; «m4» = `7b23725`. Classe: processi reali sul runner CI; eventi simulati.

CPU: Intel(R) Xeon(R) 6975P-C · x64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 143 <sub>142–150</sub> | 154 <sub>153–155</sub> | 153 <sub>153–154</sub> | 155 <sub>155–156</sub> | 156 <sub>155–156</sub> | 156 <sub>155–157</sub> | +9.2% | +0.3% |
| CPU a riposo (%) | 0.3 <sub>0.3–0.3</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | -33.3% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.2 <sub>1.5–2.3</sub> | 1.8 <sub>1.8–2.6</sub> | 1.9 <sub>1.6–2.2</sub> | 1.6 <sub>1.4–2.5</sub> | 2.0 <sub>1.4–2.4</sub> | 1.8 <sub>1.5–2.6</sub> | -18.2% | -10.0% |
| Latenza a 20 eventi/s, p95 (ms) | 2.8 <sub>2.6–3.1</sub> | 2.7 <sub>2.6–3.4</sub> | 2.7 <sub>2.2–3.1</sub> | 2.4 <sub>2.1–3.3</sub> | 3.0 <sub>2.3–3.2</sub> | 2.8 <sub>2.3–3.3</sub> | +0.0% | -6.7% |
| Raffica 100: eventi/s | 1075 <sub>920–1168</sub> | 1114 <sub>1011–1143</sub> | 1077 <sub>921–1164</sub> | 1008 <sub>926–1087</sub> | 948 <sub>911–1085</sub> | 1031 <sub>926–1042</sub> | -4.1% | +8.8% |
| Raffica 300: eventi/s | 1274 <sub>1169–1324</sub> | 1205 <sub>1131–1284</sub> | 1266 <sub>1214–1289</sub> | 1167 <sub>1140–1218</sub> | 1146 <sub>1083–1193</sub> | 1158 <sub>1064–1215</sub> | -9.1% | +1.0% |
| Raffica 1000: eventi/s | 1919 <sub>1838–1997</sub> | 1824 <sub>1769–1862</sub> | 1853 <sub>1761–1892</sub> | 1690 <sub>1632–1762</sub> | 1758 <sub>1684–1843</sub> | 1800 <sub>1748–1849</sub> | -6.2% | +2.4% |
| Raffica 5000: eventi/s | 2112 <sub>2092–2150</sub> | 2108 <sub>2083–2152</sub> | 2095 <sub>2027–2130</sub> | 2083 <sub>2011–2158</sub> | 2085 <sub>2047–2142</sub> | 2047 <sub>2006–2084</sub> | -3.1% | -1.8% |
| Raffica 100: latenza p95 (ms) | 78.0 <sub>66.1–87.8</sub> | 82.5 <sub>71.0–87.2</sub> | 88.3 <sub>81.8–97.4</sub> | 93.5 <sub>87.6–104</sub> | 92.3 <sub>88.0–106</sub> | 91.5 <sub>90.1–105</sub> | +17.3% | -0.9% |
| Raffica 300: latenza p95 (ms) | 166 <sub>159–179</sub> | 175 <sub>163–195</sub> | 169 <sub>161–174</sub> | 185 <sub>178–196</sub> | 187 <sub>180–205</sub> | 184 <sub>177–205</sub> | +10.8% | -1.8% |
| Raffica 1000: latenza p95 (ms) | 293 <sub>275–324</sub> | 341 <sub>326–357</sub> | 331 <sub>313–357</sub> | 366 <sub>359–376</sub> | 356 <sub>319–362</sub> | 345 <sub>331–350</sub> | +17.6% | -3.2% |
| Raffica 5000: latenza p95 (ms) | 1323 <sub>1312–1351</sub> | 1357 <sub>1301–1359</sub> | 1373 <sub>1309–1441</sub> | 1399 <sub>1285–1410</sub> | 1371 <sub>1323–1404</sub> | 1416 <sub>1388–1469</sub> | +7.0% | +3.3% |
| Raffica 100: RAM di picco (MB) | 144 <sub>143–152</sub> | 155 <sub>154–156</sub> | 154 <sub>154–156</sub> | 129 <sub>129–131</sub> | 132 <sub>129–133</sub> | 130 <sub>128–134</sub> | -9.9% | -1.9% |
| Raffica 300: RAM di picco (MB) | 163 <sub>162–164</sub> | 167 <sub>167–169</sub> | 167 <sub>167–168</sub> | 147 <sub>145–148</sub> | 147 <sub>147–148</sub> | 148 <sub>146–148</sub> | -9.3% | +0.4% |
| Raffica 1000: RAM di picco (MB) | 175 <sub>172–177</sub> | 187 <sub>184–188</sub> | 185 <sub>185–189</sub> | 168 <sub>166–169</sub> | 168 <sub>167–169</sub> | 167 <sub>167–168</sub> | -4.2% | -0.6% |
| Raffica 5000: RAM di picco (MB) | 199 <sub>197–201</sub> | 204 <sub>202–206</sub> | 204 <sub>202–204</sub> | 204 <sub>203–207</sub> | 206 <sub>201–207</sub> | 206 <sub>201–208</sub> | +3.4% | -0.1% |
| RAM dopo le raffiche (MB) | 199 <sub>197–201</sub> | 204 <sub>202–206</sub> | 204 <sub>202–204</sub> | 204 <sub>203–207</sub> | 206 <sub>201–207</sub> | 206 <sub>201–208</sub> | +3.2% | -0.1% |
| Recupero di 1000 eventi persi (ms) | 16.0 <sub>15.0–17.0</sub> | 16.0 <sub>16.0–21.0</sub> | 16.0 <sub>15.0–22.0</sub> | 19.0 <sub>16.0–21.0</sub> | 17.0 <sub>16.0–22.0</sub> | 19.0 <sub>17.0–23.0</sub> | +18.8% | +11.8% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 861 <sub>835–867</sub> | 838 <sub>797–847</sub> | 783 <sub>764–789</sub> | 775 <sub>759–784</sub> | 758 <sub>746–776</sub> | 765 <sub>747–779</sub> | -11.2% | +0.8% |
| Tempo totale per 1000 esecuzioni (ms) | 1162 <sub>1153–1197</sub> | 1193 <sub>1181–1255</sub> | 1278 <sub>1267–1309</sub> | 1291 <sub>1276–1318</sub> | 1319 <sub>1289–1341</sub> | 1308 <sub>1283–1338</sub> | +12.6% | -0.8% |
| Durata esecuzione p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>0.0–1.0</sub> | 1.0 <sub>0.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 144 <sub>141–148</sub> | 154 <sub>153–154</sub> | 153 <sub>152–153</sub> | 155 <sub>154–155</sub> | 155 <sub>155–156</sub> | 156 <sub>155–157</sub> | +8.4% | +0.1% |
| RAM di picco sotto carico (MB) | 170 <sub>164–186</sub> | 191 <sub>191–192</sub> | 192 <sub>189–193</sub> | 197 <sub>196–199</sub> | 197 <sub>194–198</sub> | 198 <sub>194–201</sub> | +16.9% | +0.9% |
| RAM dopo il carico (MB) | 170 <sub>164–187</sub> | 191 <sub>191–192</sub> | 192 <sub>189–193</sub> | 197 <sub>197–199</sub> | 197 <sub>195–199</sub> | 199 <sub>194–201</sub> | +17.3% | +1.0% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0027 <sub>0.0025–0.0028</sub> | 0.0072 | 0.0136 | 0.1 | 1.9 | 274981 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0200 <sub>0.0197–0.0203</sub> | 0.0973 | 0.1682 | 2.6 | 9.0 | 26540 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0192 <sub>0.0183–0.0195</sub> | 0.1028 | 0.1513 | 2.7 | 0.7 | 26369 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0463 <sub>0.0451–0.0471</sub> | 0.1724 | 0.3701 | 2.9 | 31.6 | 13112 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0474 <sub>0.0468–0.0483</sub> | 0.1906 | 0.4072 | 2.8 | 2.1 | 12770 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.2018 <sub>0.2012–0.2057</sub> | 0.6503 | 1.5235 | 4.5 | 177.2 | 3268 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.2064 <sub>0.2034–0.2081</sub> | 0.6415 | 1.5349 | 4.5 | 174.2 | 3225 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.4565 <sub>0.4515–0.4653</sub> | 1.7697 | 3.0555 | 6.3 | 360.4 | 1525 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.4605 <sub>0.4552–0.4692</sub> | 1.5819 | 3.0504 | 8.2 | 358.1 | 1498 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0139 | 0.0249 |
| simboli | 200 | 200 | 0.0783 | 0.1312 |
| falso positivo (parole simili) | 600 | 0 | 0.0225 | 0.0346 |
| emoji e non latino | 500 | 0 | 0.0261 | 0.0417 |
| raffica stesso utente | 1000 | 980 | 0.0666 | 0.1202 |
| maiuscole | 300 | 300 | 0.0610 | 0.1028 |
| parola vietata leet | 100 | 100 | 0.0490 | 0.0770 |
| normale lungo | 400 | 300 | 0.1244 | 0.1853 |
| link consentito | 300 | 0 | 0.0202 | 0.0290 |
| emote | 200 | 200 | 0.0585 | 0.1077 |
| link offuscato | 100 | 100 | 0.0623 | 0.1001 |
| parola vietata | 200 | 200 | 0.0448 | 0.0780 |
| menzioni | 200 | 200 | 0.0452 | 0.0903 |
| regex | 100 | 100 | 0.0338 | 0.0550 |
| link vietato | 200 | 200 | 0.0583 | 0.0973 |
| parola vietata spaziata | 100 | 100 | 0.0517 | 0.0883 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.3847 | 0.5034 |
| simboli | 200 | 200 | 0.9212 | 2.6738 |
| falso positivo (parole simili) | 600 | 0 | 0.5058 | 0.5472 |
| emoji e non latino | 500 | 0 | 0.5052 | 0.5554 |
| raffica stesso utente | 1000 | 980 | 0.6298 | 0.8159 |
| maiuscole | 300 | 300 | 1.0138 | 2.8666 |
| parola vietata leet | 100 | 100 | 0.4587 | 0.6256 |
| normale lungo | 400 | 300 | 2.5604 | 3.4143 |
| link consentito | 300 | 0 | 0.4627 | 0.7169 |
| emote | 200 | 200 | 0.7564 | 1.3092 |
| link offuscato | 100 | 100 | 1.0494 | 2.9226 |
| parola vietata | 200 | 200 | 0.4588 | 0.5418 |
| menzioni | 200 | 200 | 0.6751 | 0.9530 |
| regex | 100 | 100 | 0.3873 | 0.5463 |
| link vietato | 200 | 200 | 0.9891 | 2.7900 |
| parola vietata spaziata | 100 | 100 | 0.5010 | 0.7290 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.1167 <sub>0.1156–0.1173</sub> | 0.2488 <sub>0.2445–0.2605</sub> | 2.1307 <sub>2.0339–2.2898</sub> | 9.43 <sub>6.79–13.92</sub> | 6642 |
| Acquisto nello shop | 0.0652 <sub>0.0624–0.0676</sub> | 0.1220 <sub>0.1182–0.1281</sub> | 14.4075 <sub>14.1063–14.7215</sub> | 15.40 <sub>15.26–15.86</sub> | 3813 |
| Giocata ai dadi (punti virtuali) | 0.0317 <sub>0.0296–0.0327</sub> | 0.0539 <sub>0.0515–0.0565</sub> | 0.2665 <sub>0.2448–0.3196</sub> | 16.45 <sub>16.05–16.64</sub> | 6674 |
| Suono della soundboard: controlli + consegna + ack | 0.0732 <sub>0.0704–0.0743</sub> | 0.1135 <sub>0.1091–0.1180</sub> | 0.1942 <sub>0.1525–0.1993</sub> | 12.00 <sub>8.33–12.44</sub> | 10501 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 139.2 <sub>136.0–139.8</sub> | 26.5 <sub>26.5–26.5</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 140.9 <sub>137.9–142.6</sub> | 27.5 <sub>27.5–27.5</sub> | 0.2 <sub>0.2–0.2</sub> |

**Creator Tools** (measure-creator.mjs; 10000 eventi di 2000 utenti, uno ogni 20 ms simulati, 20 obiettivi; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Per evento (ms) | checkpoint WAL | p50 | p95 | p99 | max | eventi > 1 ms |
|---|---|---:|---:|---:|---:|---:|
| Totale | predefinito | 0.0268 <sub>0.0265–0.0270</sub> | 0.0484 <sub>0.0464–0.0499</sub> | 0.2120 <sub>0.1655–0.2284</sub> | 2.49 <sub>2.39–3.39</sub> | 58 |
| Elaborazione | predefinito | 0.0050 <sub>0.0050–0.0051</sub> | 0.0098 <sub>0.0089–0.0108</sub> | 0.0281 <sub>0.0267–0.0286</sub> | 0.57 <sub>0.49–1.01</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | predefinito | 0.0217 <sub>0.0213–0.0218</sub> | 0.0371 <sub>0.0349–0.0389</sub> | 0.1693 <sub>0.1382–0.1830</sub> | 2.47 <sub>2.37–3.38</sub> | 58 |
|   di cui BEGIN/COMMIT | predefinito | 0.0117 <sub>0.0116–0.0118</sub> | 0.0208 <sub>0.0195–0.0222</sub> | 0.1409 <sub>0.1147–0.1544</sub> | 2.45 <sub>2.36–3.38</sub> | 58 |
| Totale | disattivato | 0.0319 <sub>0.0318–0.0323</sub> | 0.0479 <sub>0.0476–0.0490</sub> | 0.0709 <sub>0.0666–0.0720</sub> | 0.65 <sub>0.57–0.92</sub> | 0 |
| Elaborazione | disattivato | 0.0055 <sub>0.0054–0.0056</sub> | 0.0087 <sub>0.0086–0.0089</sub> | 0.0194 <sub>0.0180–0.0199</sub> | 0.62 <sub>0.52–0.84</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | disattivato | 0.0262 <sub>0.0260–0.0266</sub> | 0.0398 <sub>0.0393–0.0404</sub> | 0.0549 <sub>0.0528–0.0563</sub> | 0.18 <sub>0.18–0.58</sub> | 0 |
|   di cui BEGIN/COMMIT | disattivato | 0.0163 <sub>0.0163–0.0164</sub> | 0.0268 <sub>0.0266–0.0269</sub> | 0.0382 <sub>0.0376–0.0397</sub> | 0.17 <sub>0.17–0.20</sub> | 0 |

Checkpoint esplicito a fine giro (WAL non riportato): predefinito 1.30 <sub>1.22–1.65</sub> ms, disattivato 80.49 <sub>44.84–82.49</sub> ms.
Stato per gli overlay (p50 ms): tutto dal database 9.513 <sub>9.432–9.634</sub>; dopo un evento di supporto 0.172 <sub>0.147–0.173</sub>; senza cambiamenti 0.074 <sub>0.072–0.077</sub>.

| Server a riposo | RSS MB | CPU % | compiti dello Scheduler del modulo |
|---|---:|---:|---|
| Creator spento (predefinito) | 142.3 <sub>141.6–143.2</sub> | 0.20 <sub>0.20–0.20</sub> | nessuno |
| Creator acceso | 139.9 <sub>139.4–143.7</sub> | 0.20 <sub>0.20–0.20</sub> | supporters-retention |
| Differenza (acceso − spento) | -2.2 <sub>-3.7–2.1</sub> | | |
