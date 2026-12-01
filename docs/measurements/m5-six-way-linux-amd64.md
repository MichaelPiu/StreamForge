# M5 — confronto a sei (0.2.0, M1, M2, M3, M4, M5) su linux-amd64, commit finale

Workflow `perf-compare.yml`, run [46754072031](https://github.com/MichaelPiu/StreamForge/actions/runs/46754072031) sul commit finale `65bd256`. Colonne: v020 = tag `v0.2.0`, m1 = `e25fdc1`, m2 = `2ac8ce9`, m3 = `b500740`, m4 = `7b23725`, m5 = `65bd256`. Classe: processi reali sul runner CI; eventi simulati.

**Macchina:** Intel(R) Xeon(R) 6975P-C · 4 CPU · 15 GB RAM · x86_64 · Ubuntu 24.04.5 LTS · Node v26.13.1 · runner ubuntu-24.04 · 5 ripetizioni per build

**Dimensioni dei bundle** (kB grezzi · kB gzip -9; file .map esclusi; Δ = m5 − m4, grezzi)

| Bundle | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs m4 (kB) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Server: main.js | 528.76 · 136.48 | 418.67 · 109.45 | 456.61 · 118.37 | 451.05 · 116.50 | 444.19 · 114.95 | 457.80 · 118.54 | +13.61 |
| Server: main.js + moduli caricati a richiesta | 528.76 · 136.48 | 570.40 · 151.04 | 617.88 · 162.67 | 694.19 · 186.16 | 853.15 · 229.81 | 921.76 · 248.88 | +68.61 |
| Dashboard: JS d’ingresso (primo caricamento) | 600.72 · 175.65 | 293.01 · 91.13 | 290.41 · 90.14 | 291.37 · 90.37 | 293.05 · 90.91 | 293.60 · 91.05 | +0.55 |
| Dashboard: tutto il JS (pagine a richiesta incluse) | 600.72 · 175.65 | 626.44 · 205.28 | 949.72 · 311.07 | 983.75 · 321.58 | 1037.05 · 336.50 | 1079.08 · 348.63 | +42.03 |
| Dashboard: CSS | 76.92 · 22.15 | 77.01 · 22.16 | 97.50 · 25.45 | 97.89 · 25.51 | 99.18 · 25.70 | 102.89 · 26.41 | +3.71 |
| Browser Source: JS d’ingresso | 108.90 · 35.09 | 109.38 · 35.23 | 105.85 · 34.02 | 105.85 · 34.02 | 105.85 · 34.02 | 63.96 · 21.44 | -41.90 |
| Browser Source: tutti i JS e CSS | 123.92 · 38.28 | 124.39 · 38.42 | 120.86 · 37.21 | 120.86 · 37.21 | 120.86 · 37.21 | 79.96 · 24.88 | -40.90 |


CPU: Intel(R) Xeon(R) 6975P-C · x64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 148 <sub>142–150</sub> | 154 <sub>154–154</sub> | 153 <sub>153–154</sub> | 155 <sub>155–156</sub> | 156 <sub>156–156</sub> | 156 <sub>155–157</sub> | +5.3% | +0.3% |
| CPU a riposo (%) | 0.3 <sub>0.3–0.3</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | -33.3% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.4 <sub>2.0–2.5</sub> | 2.4 <sub>2.2–2.7</sub> | 2.6 <sub>1.8–2.7</sub> | 2.5 <sub>1.7–2.8</sub> | 2.5 <sub>2.3–2.6</sub> | 2.4 <sub>2.0–2.6</sub> | +0.0% | -4.0% |
| Latenza a 20 eventi/s, p95 (ms) | 3.1 <sub>2.9–3.3</sub> | 3.1 <sub>2.9–3.5</sub> | 3.2 <sub>3.1–3.7</sub> | 3.3 <sub>2.7–3.5</sub> | 3.2 <sub>3.0–3.3</sub> | 3.1 <sub>3.0–3.5</sub> | +0.0% | -3.1% |
| Raffica 100: eventi/s | 930 <sub>913–1126</sub> | 1111 <sub>1008–1122</sub> | 1106 <sub>1025–1127</sub> | 936 <sub>926–1047</sub> | 1049 <sub>945–1055</sub> | 936 <sub>929–1043</sub> | +0.6% | -10.8% |
| Raffica 300: eventi/s | 1296 <sub>1161–1332</sub> | 1210 <sub>1182–1277</sub> | 1220 <sub>1180–1312</sub> | 1167 <sub>1106–1179</sub> | 1119 <sub>1099–1157</sub> | 1136 <sub>1087–1185</sub> | -12.3% | +1.5% |
| Raffica 1000: eventi/s | 1812 <sub>1672–1873</sub> | 1728 <sub>1595–1824</sub> | 1816 <sub>1676–1878</sub> | 1688 <sub>1598–1835</sub> | 1771 <sub>1640–1814</sub> | 1684 <sub>1606–1813</sub> | -7.1% | -4.9% |
| Raffica 5000: eventi/s | 2091 <sub>2052–2114</sub> | 2055 <sub>2015–2097</sub> | 2067 <sub>1888–2128</sub> | 2017 <sub>1952–2123</sub> | 1993 <sub>1950–2021</sub> | 1992 <sub>1925–2034</sub> | -4.7% | -0.1% |
| Raffica 100: latenza p95 (ms) | 81.3 <sub>68.1–106</sub> | 85.1 <sub>83.5–94.1</sub> | 84.3 <sub>83.0–91.4</sub> | 95.0 <sub>90.3–104</sub> | 91.1 <sub>89.7–104</sub> | 96.5 <sub>91.2–106</sub> | +18.7% | +5.9% |
| Raffica 300: latenza p95 (ms) | 163 <sub>159–184</sub> | 169 <sub>161–180</sub> | 172 <sub>163–177</sub> | 184 <sub>176–193</sub> | 195 <sub>185–199</sub> | 194 <sub>183–198</sub> | +19.0% | -0.3% |
| Raffica 1000: latenza p95 (ms) | 323 <sub>315–361</sub> | 358 <sub>336–380</sub> | 333 <sub>323–376</sub> | 360 <sub>346–393</sub> | 345 <sub>331–374</sub> | 367 <sub>335–386</sub> | +13.7% | +6.6% |
| Raffica 5000: latenza p95 (ms) | 1342 <sub>1290–1392</sub> | 1385 <sub>1339–1410</sub> | 1377 <sub>1321–1537</sub> | 1393 <sub>1330–1468</sub> | 1444 <sub>1406–1509</sub> | 1452 <sub>1418–1541</sub> | +8.2% | +0.5% |
| Raffica 100: RAM di picco (MB) | 151 <sub>144–153</sub> | 155 <sub>155–156</sub> | 154 <sub>154–155</sub> | 132 <sub>129–133</sub> | 130 <sub>129–133</sub> | 133 <sub>130–134</sub> | -12.1% | +2.7% |
| Raffica 300: RAM di picco (MB) | 162 <sub>162–164</sub> | 169 <sub>167–169</sub> | 167 <sub>167–168</sub> | 147 <sub>145–148</sub> | 146 <sub>145–147</sub> | 146 <sub>145–147</sub> | -9.7% | +0.0% |
| Raffica 1000: RAM di picco (MB) | 175 <sub>167–177</sub> | 187 <sub>185–190</sub> | 189 <sub>185–193</sub> | 168 <sub>167–170</sub> | 168 <sub>167–168</sub> | 166 <sub>165–170</sub> | -4.6% | -0.7% |
| Raffica 5000: RAM di picco (MB) | 198 <sub>197–201</sub> | 205 <sub>203–206</sub> | 202 <sub>201–205</sub> | 205 <sub>202–206</sub> | 206 <sub>202–208</sub> | 205 <sub>203–208</sub> | +3.7% | -0.4% |
| RAM dopo le raffiche (MB) | 198 <sub>197–201</sub> | 205 <sub>203–206</sub> | 202 <sub>201–205</sub> | 205 <sub>202–206</sub> | 206 <sub>202–208</sub> | 205 <sub>203–208</sub> | +3.7% | -0.3% |
| Recupero di 1000 eventi persi (ms) | 18.0 <sub>17.0–23.0</sub> | 17.0 <sub>16.0–22.0</sub> | 18.0 <sub>17.0–22.0</sub> | 17.0 <sub>15.0–25.0</sub> | 18.0 <sub>17.0–23.0</sub> | 17.0 <sub>16.0–27.0</sub> | -5.6% | -5.6% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 845 <sub>826–867</sub> | 781 <sub>759–834</sub> | 764 <sub>738–796</sub> | 759 <sub>745–775</sub> | 760 <sub>725–770</sub> | 772 <sub>762–782</sub> | -8.6% | +1.6% |
| Tempo totale per 1000 esecuzioni (ms) | 1183 <sub>1154–1210</sub> | 1281 <sub>1199–1318</sub> | 1309 <sub>1256–1356</sub> | 1318 <sub>1291–1342</sub> | 1316 <sub>1299–1380</sub> | 1295 <sub>1279–1312</sub> | +9.5% | -1.6% |
| Durata esecuzione p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>0.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 142 <sub>141–149</sub> | 153 <sub>153–155</sub> | 153 <sub>152–154</sub> | 155 <sub>155–156</sub> | 155 <sub>155–155</sub> | 155 <sub>155–156</sub> | +9.7% | +0.1% |
| RAM di picco sotto carico (MB) | 167 <sub>164–188</sub> | 192 <sub>191–193</sub> | 191 <sub>191–193</sub> | 193 <sub>192–198</sub> | 199 <sub>198–201</sub> | 195 <sub>193–201</sub> | +16.6% | -1.9% |
| RAM dopo il carico (MB) | 167 <sub>164–188</sub> | 192 <sub>191–193</sub> | 191 <sub>191–193</sub> | 194 <sub>192–199</sub> | 199 <sub>199–202</sub> | 195 <sub>194–202</sub> | +16.9% | -1.9% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0029 <sub>0.0027–0.0029</sub> | 0.0079 | 0.0140 | 0.1 | 1.9 | 259457 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0205 <sub>0.0200–0.0209</sub> | 0.0937 | 0.1669 | 2.9 | 9.1 | 26002 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0196 <sub>0.0193–0.0201</sub> | 0.0999 | 0.1567 | 2.6 | 0.7 | 25845 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0473 <sub>0.0465–0.0481</sub> | 0.1721 | 0.3807 | 2.8 | 31.9 | 12896 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0480 <sub>0.0475–0.0487</sub> | 0.1908 | 0.4045 | 3.0 | 2.1 | 12589 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.2037 <sub>0.2020–0.2057</sub> | 0.6554 | 1.5503 | 4.6 | 177.4 | 3249 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.2086 <sub>0.2052–0.2106</sub> | 0.6675 | 1.5453 | 4.6 | 175.6 | 3196 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.4567 <sub>0.4518–0.4619</sub> | 1.7638 | 3.0784 | 6.6 | 362.9 | 1520 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.4664 <sub>0.4515–0.4679</sub> | 1.6350 | 3.0543 | 8.2 | 360.1 | 1492 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0144 | 0.0249 |
| simboli | 200 | 200 | 0.0776 | 0.1224 |
| falso positivo (parole simili) | 600 | 0 | 0.0230 | 0.0382 |
| emoji e non latino | 500 | 0 | 0.0267 | 0.0414 |
| raffica stesso utente | 1000 | 980 | 0.0686 | 0.1152 |
| maiuscole | 300 | 300 | 0.0622 | 0.0986 |
| parola vietata leet | 100 | 100 | 0.0501 | 0.0822 |
| normale lungo | 400 | 300 | 0.1297 | 0.1884 |
| link consentito | 300 | 0 | 0.0207 | 0.0351 |
| emote | 200 | 200 | 0.0600 | 0.0993 |
| link offuscato | 100 | 100 | 0.0639 | 0.1051 |
| parola vietata | 200 | 200 | 0.0462 | 0.0769 |
| menzioni | 200 | 200 | 0.0452 | 0.0850 |
| regex | 100 | 100 | 0.0338 | 0.0549 |
| link vietato | 200 | 200 | 0.0595 | 0.0935 |
| parola vietata spaziata | 100 | 100 | 0.0517 | 0.0825 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.3898 | 0.5113 |
| simboli | 200 | 200 | 0.9231 | 2.5655 |
| falso positivo (parole simili) | 600 | 0 | 0.5161 | 0.5544 |
| emoji e non latino | 500 | 0 | 0.5437 | 0.6092 |
| raffica stesso utente | 1000 | 980 | 0.6302 | 0.8509 |
| maiuscole | 300 | 300 | 1.0201 | 2.8638 |
| parola vietata leet | 100 | 100 | 0.4567 | 0.5884 |
| normale lungo | 400 | 300 | 2.5637 | 3.4152 |
| link consentito | 300 | 0 | 0.4626 | 0.6938 |
| emote | 200 | 200 | 0.7576 | 1.2449 |
| link offuscato | 100 | 100 | 1.0514 | 2.9109 |
| parola vietata | 200 | 200 | 0.4648 | 0.5443 |
| menzioni | 200 | 200 | 0.6742 | 0.9324 |
| regex | 100 | 100 | 0.3850 | 0.5281 |
| link vietato | 200 | 200 | 0.9906 | 2.8031 |
| parola vietata spaziata | 100 | 100 | 0.5044 | 0.7687 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.1170 <sub>0.1153–0.1184</sub> | 0.2468 <sub>0.2351–0.2564</sub> | 1.9845 <sub>1.8568–2.0157</sub> | 13.35 <sub>6.43–13.85</sub> | 6550 |
| Acquisto nello shop | 0.0668 <sub>0.0648–0.0678</sub> | 0.1254 <sub>0.1224–0.1262</sub> | 14.5739 <sub>14.4674–14.6986</sub> | 15.45 <sub>15.24–15.53</sub> | 3497 |
| Giocata ai dadi (punti virtuali) | 0.0320 <sub>0.0314–0.0327</sub> | 0.0536 <sub>0.0530–0.0548</sub> | 0.2587 <sub>0.2502–0.3263</sub> | 16.29 <sub>16.04–16.33</sub> | 6677 |
| Suono della soundboard: controlli + consegna + ack | 0.0728 <sub>0.0719–0.0736</sub> | 0.1166 <sub>0.1047–0.1208</sub> | 0.1866 <sub>0.1473–0.2177</sub> | 12.08 <sub>8.93–12.27</sub> | 10316 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 139.3 <sub>136.2–140.4</sub> | 26.5 <sub>26.5–26.5</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 141.6 <sub>141.2–141.8</sub> | 27.5 <sub>27.5–27.5</sub> | 0.2 <sub>0.2–0.2</sub> |

**Creator Tools** (measure-creator.mjs; 10000 eventi di 2000 utenti, uno ogni 20 ms simulati, 20 obiettivi; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Per evento (ms) | checkpoint WAL | p50 | p95 | p99 | max | eventi > 1 ms |
|---|---|---:|---:|---:|---:|---:|
| Totale | predefinito | 0.0267 <sub>0.0266–0.0270</sub> | 0.0464 <sub>0.0446–0.0471</sub> | 0.1824 <sub>0.1693–0.1949</sub> | 2.31 <sub>2.19–3.36</sub> | 58 |
| Elaborazione | predefinito | 0.0050 <sub>0.0049–0.0050</sub> | 0.0094 <sub>0.0085–0.0100</sub> | 0.0246 <sub>0.0238–0.0257</sub> | 0.59 <sub>0.53–0.99</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | predefinito | 0.0216 <sub>0.0215–0.0218</sub> | 0.0364 <sub>0.0345–0.0369</sub> | 0.1474 <sub>0.1406–0.1610</sub> | 2.30 <sub>2.17–3.34</sub> | 58 |
|   di cui BEGIN/COMMIT | predefinito | 0.0117 <sub>0.0115–0.0118</sub> | 0.0199 <sub>0.0189–0.0210</sub> | 0.1200 <sub>0.1143–0.1405</sub> | 2.29 <sub>2.16–3.34</sub> | 58 |
| Totale | disattivato | 0.0319 <sub>0.0317–0.0322</sub> | 0.0472 <sub>0.0469–0.0481</sub> | 0.0678 <sub>0.0653–0.0714</sub> | 0.65 <sub>0.50–0.84</sub> | 0 |
| Elaborazione | disattivato | 0.0054 <sub>0.0053–0.0055</sub> | 0.0088 <sub>0.0087–0.0089</sub> | 0.0177 <sub>0.0172–0.0184</sub> | 0.60 <sub>0.46–0.77</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | disattivato | 0.0264 <sub>0.0260–0.0264</sub> | 0.0391 <sub>0.0389–0.0400</sub> | 0.0507 <sub>0.0499–0.0528</sub> | 0.18 <sub>0.17–0.42</sub> | 0 |
|   di cui BEGIN/COMMIT | disattivato | 0.0164 <sub>0.0163–0.0165</sub> | 0.0267 <sub>0.0262–0.0269</sub> | 0.0361 <sub>0.0352–0.0366</sub> | 0.17 <sub>0.16–0.18</sub> | 0 |

Checkpoint esplicito a fine giro (WAL non riportato): predefinito 1.21 <sub>0.98–1.57</sub> ms, disattivato 45.35 <sub>43.69–84.99</sub> ms.
Stato per gli overlay (p50 ms): tutto dal database 9.577 <sub>9.515–9.594</sub>; dopo un evento di supporto 0.161 <sub>0.102–0.183</sub>; senza cambiamenti 0.074 <sub>0.071–0.075</sub>.

| Server a riposo | RSS MB | CPU % | compiti dello Scheduler del modulo |
|---|---:|---:|---|
| Creator spento (predefinito) | 142.0 <sub>137.4–143.0</sub> | 0.20 <sub>0.20–0.20</sub> | nessuno |
| Creator acceso | 142.3 <sub>138.6–142.8</sub> | 0.20 <sub>0.20–0.20</sub> | supporters-retention |
| Differenza (acceso − spento) | 0.2 <sub>-4.4–4.9</sub> | | |
