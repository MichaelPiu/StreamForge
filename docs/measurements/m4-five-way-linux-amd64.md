# M4 — confronto a cinque 0.2.0 / M1 (e25fdc1) / M2 (2ac8ce9) / M3 (b500740) / commit 7b23725, Linux amd64

Workflow perf-compare.yml, run 46697257036 (runner GitHub nativo amd64). Stesso runner, stessi script, 5 ripetizioni per build, ordine ruotato. Colonna «m4» = commit 7b23725 (commit finale di M4). Community e Soundboard sono spenti nelle misure Event Bus e automazione (predefinito dopo l'aggiornamento); la tabella Community li misura accesi. 500 e 1.000 regole di moderazione: configurazioni di stress del motore, non accettate dall'API (massimo 200). Una run precedente sul commit 86e8468 è in m4-five-way-86e8468-linux-amd64.md.

CPU: Intel(R) Xeon(R) 6975P-C · x64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 142 <sub>141–150</sub> | 154 <sub>153–154</sub> | 153 <sub>153–155</sub> | 156 <sub>155–156</sub> | 156 <sub>156–157</sub> | +10.3% | +0.4% |
| CPU a riposo (%) | 0.4 <sub>0.3–0.4</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | -50.0% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.6 <sub>2.5–2.6</sub> | 2.6 <sub>2.5–2.7</sub> | 2.7 <sub>2.6–2.7</sub> | 2.7 <sub>2.6–2.7</sub> | 2.6 <sub>2.5–2.7</sub> | +0.0% | -3.7% |
| Latenza a 20 eventi/s, p95 (ms) | 3.4 <sub>3.3–3.5</sub> | 3.5 <sub>3.2–3.7</sub> | 3.4 <sub>3.4–3.5</sub> | 3.4 <sub>3.2–3.5</sub> | 3.4 <sub>3.3–3.6</sub> | +0.0% | +0.0% |
| Raffica 100: eventi/s | 1024 <sub>881–1129</sub> | 1096 <sub>1044–1108</sub> | 1043 <sub>905–1081</sub> | 935 <sub>925–1057</sub> | 937 <sub>933–1029</sub> | -8.5% | +0.2% |
| Raffica 300: eventi/s | 1192 <sub>1111–1214</sub> | 1214 <sub>1134–1267</sub> | 1204 <sub>1183–1264</sub> | 1091 <sub>1035–1143</sub> | 1081 <sub>1015–1151</sub> | -9.3% | -0.9% |
| Raffica 1000: eventi/s | 1756 <sub>1713–1876</sub> | 1675 <sub>1645–1860</sub> | 1728 <sub>1693–1757</sub> | 1703 <sub>1608–1755</sub> | 1703 <sub>1619–1781</sub> | -3.0% | +0.0% |
| Raffica 5000: eventi/s | 2012 <sub>1983–2088</sub> | 1982 <sub>1907–2024</sub> | 1988 <sub>1957–2045</sub> | 1986 <sub>1929–2042</sub> | 1988 <sub>1849–2007</sub> | -1.2% | +0.1% |
| Raffica 100: latenza p95 (ms) | 77.4 <sub>69.2–106</sub> | 77.8 <sub>68.8–86.1</sub> | 87.1 <sub>74.9–106</sub> | 94.3 <sub>89.9–105</sub> | 95.0 <sub>91.3–105</sub> | +22.7% | +0.7% |
| Raffica 300: latenza p95 (ms) | 178 <sub>169–195</sub> | 176 <sub>167–196</sub> | 170 <sub>165–175</sub> | 203 <sub>185–210</sub> | 192 <sub>185–208</sub> | +7.8% | -5.6% |
| Raffica 1000: latenza p95 (ms) | 351 <sub>313–372</sub> | 367 <sub>331–376</sub> | 355 <sub>350–364</sub> | 366 <sub>343–376</sub> | 359 <sub>333–387</sub> | +2.3% | -1.8% |
| Raffica 5000: latenza p95 (ms) | 1382 <sub>1336–1442</sub> | 1409 <sub>1341–1513</sub> | 1429 <sub>1347–1518</sub> | 1432 <sub>1388–1478</sub> | 1452 <sub>1434–1627</sub> | +5.1% | +1.4% |
| Raffica 100: RAM di picco (MB) | 143 <sub>143–152</sub> | 155 <sub>154–156</sub> | 155 <sub>154–157</sub> | 132 <sub>129–133</sub> | 133 <sub>130–134</sub> | -6.7% | +0.5% |
| Raffica 300: RAM di picco (MB) | 162 <sub>161–163</sub> | 168 <sub>165–169</sub> | 168 <sub>168–169</sub> | 146 <sub>144–146</sub> | 147 <sub>145–149</sub> | -9.7% | +0.4% |
| Raffica 1000: RAM di picco (MB) | 171 <sub>167–177</sub> | 184 <sub>181–188</sub> | 185 <sub>184–192</sub> | 167 <sub>165–169</sub> | 168 <sub>166–169</sub> | -1.7% | +0.8% |
| Raffica 5000: RAM di picco (MB) | 199 <sub>195–200</sub> | 202 <sub>200–204</sub> | 203 <sub>201–203</sub> | 205 <sub>201–205</sub> | 205 <sub>205–208</sub> | +3.4% | +0.3% |
| RAM dopo le raffiche (MB) | 199 <sub>195–201</sub> | 202 <sub>200–204</sub> | 203 <sub>201–203</sub> | 205 <sub>201–205</sub> | 205 <sub>205–207</sub> | +3.3% | +0.3% |
| Recupero di 1000 eventi persi (ms) | 16.0 <sub>15.0–25.0</sub> | 16.0 <sub>16.0–25.0</sub> | 18.0 <sub>16.0–27.0</sub> | 17.0 <sub>16.0–17.0</sub> | 18.0 <sub>16.0–27.0</sub> | +12.5% | +5.9% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 797 <sub>759–855</sub> | 762 <sub>749–797</sub> | 749 <sub>743–761</sub> | 752 <sub>724–763</sub> | 749 <sub>744–752</sub> | -6.1% | -0.5% |
| Tempo totale per 1000 esecuzioni (ms) | 1255 <sub>1170–1317</sub> | 1313 <sub>1254–1336</sub> | 1336 <sub>1314–1346</sub> | 1329 <sub>1310–1382</sub> | 1336 <sub>1329–1345</sub> | +6.5% | +0.5% |
| Durata esecuzione p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>0.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 147 <sub>147–148</sub> | 154 <sub>152–155</sub> | 152 <sub>152–153</sub> | 155 <sub>154–156</sub> | 155 <sub>155–156</sub> | +5.3% | +0.3% |
| RAM di picco sotto carico (MB) | 187 <sub>186–188</sub> | 192 <sub>187–194</sub> | 192 <sub>187–193</sub> | 195 <sub>192–201</sub> | 196 <sub>194–202</sub> | +4.8% | +0.3% |
| RAM dopo il carico (MB) | 187 <sub>186–188</sub> | 192 <sub>187–194</sub> | 192 <sub>187–193</sub> | 196 <sub>193–202</sub> | 196 <sub>194–202</sub> | +5.1% | +0.4% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0028 <sub>0.0027–0.0035</sub> | 0.0075 | 0.0131 | 0.1 | 2.0 | 255742 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0213 <sub>0.0209–0.0216</sub> | 0.1001 | 0.1751 | 3.0 | 9.1 | 24834 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0200 <sub>0.0198–0.0203</sub> | 0.0994 | 0.1628 | 3.0 | 0.7 | 24823 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0487 <sub>0.0483–0.0489</sub> | 0.1833 | 0.3899 | 3.3 | 31.9 | 12386 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0492 <sub>0.0489–0.0501</sub> | 0.1994 | 0.4086 | 3.2 | 2.2 | 12276 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.2085 <sub>0.2078–0.2098</sub> | 0.7311 | 1.5835 | 4.8 | 177.8 | 3134 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.2108 <sub>0.2084–0.2136</sub> | 0.7270 | 1.5760 | 5.0 | 176.0 | 3121 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.4706 <sub>0.4642–0.4731</sub> | 1.8252 | 3.1830 | 6.9 | 361.2 | 1457 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.4729 <sub>0.4662–0.4802</sub> | 1.6412 | 3.1371 | 8.6 | 358.9 | 1448 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0147 | 0.0257 |
| simboli | 200 | 200 | 0.0677 | 0.1307 |
| falso positivo (parole simili) | 600 | 0 | 0.0235 | 0.0393 |
| emoji e non latino | 500 | 0 | 0.0271 | 0.0435 |
| raffica stesso utente | 1000 | 980 | 0.0707 | 0.1164 |
| maiuscole | 300 | 300 | 0.0641 | 0.0969 |
| parola vietata leet | 100 | 100 | 0.0579 | 0.0851 |
| normale lungo | 400 | 300 | 0.1364 | 0.1877 |
| link consentito | 300 | 0 | 0.0210 | 0.0318 |
| emote | 200 | 200 | 0.0619 | 0.1072 |
| link offuscato | 100 | 100 | 0.0707 | 0.1017 |
| parola vietata | 200 | 200 | 0.0485 | 0.0766 |
| menzioni | 200 | 200 | 0.0482 | 0.0827 |
| regex | 100 | 100 | 0.0351 | 0.0624 |
| link vietato | 200 | 200 | 0.0621 | 0.0941 |
| parola vietata spaziata | 100 | 100 | 0.0531 | 0.0822 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.3924 | 0.5167 |
| simboli | 200 | 200 | 0.9441 | 1.6228 |
| falso positivo (parole simili) | 600 | 0 | 0.5209 | 0.5613 |
| emoji e non latino | 500 | 0 | 0.7298 | 0.8311 |
| raffica stesso utente | 1000 | 980 | 0.6400 | 0.8383 |
| maiuscole | 300 | 300 | 1.0348 | 2.9655 |
| parola vietata leet | 100 | 100 | 0.4669 | 0.6286 |
| normale lungo | 400 | 300 | 2.6270 | 3.5149 |
| link consentito | 300 | 0 | 0.4691 | 0.7847 |
| emote | 200 | 200 | 0.7704 | 1.4225 |
| link offuscato | 100 | 100 | 1.0627 | 3.0974 |
| parola vietata | 200 | 200 | 0.4765 | 0.5731 |
| menzioni | 200 | 200 | 0.6895 | 0.8745 |
| regex | 100 | 100 | 0.3880 | 0.5390 |
| link vietato | 200 | 200 | 1.0082 | 3.0213 |
| parola vietata spaziata | 100 | 100 | 0.5187 | 0.8459 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.1200 <sub>0.1198–0.1209</sub> | 0.2558 <sub>0.2469–0.2753</sub> | 2.2856 <sub>2.1892–2.3323</sub> | 13.06 <sub>6.63–13.38</sub> | 6447 |
| Acquisto nello shop | 0.0685 <sub>0.0678–0.0697</sub> | 0.1277 <sub>0.1265–0.1323</sub> | 14.4093 <sub>13.5827–14.5383</sub> | 15.23 <sub>15.11–16.53</sub> | 3496 |
| Giocata ai dadi (punti virtuali) | 0.0331 <sub>0.0323–0.0334</sub> | 0.0558 <sub>0.0549–0.0574</sub> | 0.2707 <sub>0.2448–0.3112</sub> | 16.19 <sub>15.87–16.29</sub> | 6674 |
| Suono della soundboard: controlli + consegna + ack | 0.0735 <sub>0.0726–0.0748</sub> | 0.1136 <sub>0.1125–0.1276</sub> | 0.1833 <sub>0.1527–0.2263</sub> | 11.74 <sub>8.67–12.55</sub> | 10359 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 139.3 <sub>139.2–139.5</sub> | 26.3 <sub>26.3–26.3</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 140.7 <sub>140.5–141.6</sub> | 27.3 <sub>27.3–27.3</sub> | 0.2 <sub>0.2–0.2</sub> |
