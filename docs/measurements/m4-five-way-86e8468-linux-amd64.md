# M4 — confronto a cinque 0.2.0 / M1 (e25fdc1) / M2 (2ac8ce9) / M3 (b500740) / commit 86e8468 (run precedente al commit finale 7b23725), Linux amd64

Workflow perf-compare.yml, run 46661750492 (runner GitHub nativo amd64). Stesso runner, stessi script, 5 ripetizioni per build, ordine ruotato. Colonna «m4» = commit 86e8468. Community e Soundboard sono spenti nelle misure Event Bus e automazione (predefinito dopo l'aggiornamento); la tabella Community li misura accesi. 500 e 1.000 regole di moderazione: configurazioni di stress del motore, non accettate dall'API (massimo 200).

CPU: Intel(R) Xeon(R) 6973P-C · x64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 148 <sub>143–150</sub> | 154 <sub>152–155</sub> | 154 <sub>153–154</sub> | 155 <sub>155–156</sub> | 156 <sub>156–157</sub> | +5.5% | +0.6% |
| CPU a riposo (%) | 0.1 <sub>0.1–0.1</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | +100.0% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 1.3 <sub>1.2–1.9</sub> | 1.5 <sub>1.2–2.0</sub> | 1.5 <sub>1.3–1.7</sub> | 1.4 <sub>1.3–1.5</sub> | 1.6 <sub>1.3–1.9</sub> | +23.1% | +14.3% |
| Latenza a 20 eventi/s, p95 (ms) | 2.3 <sub>2.0–3.0</sub> | 2.3 <sub>2.0–3.1</sub> | 2.6 <sub>2.3–2.8</sub> | 2.1 <sub>2.1–2.5</sub> | 2.5 <sub>2.2–2.8</sub> | +8.7% | +19.0% |
| Raffica 100: eventi/s | 825 <sub>738–915</sub> | 863 <sub>810–916</sub> | 799 <sub>750–917</sub> | 872 <sub>770–893</sub> | 796 <sub>763–905</sub> | -3.5% | -8.7% |
| Raffica 300: eventi/s | 1033 <sub>961–1121</sub> | 1011 <sub>900–1039</sub> | 912 <sub>846–1029</sub> | 973 <sub>815–1013</sub> | 934 <sub>843–952</sub> | -9.6% | -4.0% |
| Raffica 1000: eventi/s | 1320 <sub>1262–1348</sub> | 1227 <sub>1212–1310</sub> | 1258 <sub>1227–1349</sub> | 1279 <sub>1202–1330</sub> | 1274 <sub>1100–1323</sub> | -3.5% | -0.4% |
| Raffica 5000: eventi/s | 1413 <sub>1406–1437</sub> | 1375 <sub>1335–1421</sub> | 1366 <sub>1358–1436</sub> | 1344 <sub>1317–1380</sub> | 1364 <sub>1327–1370</sub> | -3.5% | +1.5% |
| Raffica 100: latenza p95 (ms) | 90.3 <sub>84.0–108</sub> | 105 <sub>102–110</sub> | 121 <sub>83.4–129</sub> | 111 <sub>90.7–124</sub> | 122 <sub>106–126</sub> | +34.7% | +9.8% |
| Raffica 300: latenza p95 (ms) | 191 <sub>174–199</sub> | 195 <sub>189–207</sub> | 221 <sub>192–232</sub> | 205 <sub>202–245</sub> | 218 <sub>207–237</sub> | +14.1% | +5.9% |
| Raffica 1000: latenza p95 (ms) | 392 <sub>383–430</sub> | 454 <sub>402–475</sub> | 434 <sub>391–451</sub> | 426 <sub>408–468</sub> | 421 <sub>408–499</sub> | +7.4% | -1.2% |
| Raffica 5000: latenza p95 (ms) | 1744 <sub>1736–1770</sub> | 1840 <sub>1720–1925</sub> | 1782 <sub>1709–1913</sub> | 1907 <sub>1835–1984</sub> | 1908 <sub>1889–1932</sub> | +9.4% | +0.0% |
| Raffica 100: RAM di picco (MB) | 151 <sub>146–153</sub> | 156 <sub>154–157</sub> | 155 <sub>155–156</sub> | 132 <sub>132–133</sub> | 133 <sub>133–133</sub> | -11.8% | +0.7% |
| Raffica 300: RAM di picco (MB) | 161 <sub>160–163</sub> | 168 <sub>167–169</sub> | 168 <sub>167–169</sub> | 147 <sub>146–149</sub> | 148 <sub>147–149</sub> | -8.0% | +1.0% |
| Raffica 1000: RAM di picco (MB) | 175 <sub>173–175</sub> | 188 <sub>186–189</sub> | 190 <sub>185–190</sub> | 166 <sub>165–168</sub> | 168 <sub>166–168</sub> | -4.0% | +0.7% |
| Raffica 5000: RAM di picco (MB) | 197 <sub>195–199</sub> | 202 <sub>201–205</sub> | 203 <sub>201–205</sub> | 204 <sub>202–207</sub> | 206 <sub>204–207</sub> | +4.6% | +0.6% |
| RAM dopo le raffiche (MB) | 197 <sub>195–199</sub> | 202 <sub>201–205</sub> | 203 <sub>201–205</sub> | 204 <sub>201–207</sub> | 205 <sub>204–207</sub> | +4.4% | +0.6% |
| Recupero di 1000 eventi persi (ms) | 17.0 <sub>15.0–25.0</sub> | 18.0 <sub>17.0–20.0</sub> | 18.0 <sub>17.0–19.0</sub> | 17.0 <sub>16.0–18.0</sub> | 19.0 <sub>18.0–23.0</sub> | +11.8% | +11.8% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 665 <sub>618–690</sub> | 620 <sub>614–665</sub> | 627 <sub>567–701</sub> | 612 <sub>603–668</sub> | 663 <sub>605–690</sub> | -0.3% | +8.3% |
| Tempo totale per 1000 esecuzioni (ms) | 1503 <sub>1450–1618</sub> | 1613 <sub>1503–1630</sub> | 1594 <sub>1427–1764</sub> | 1634 <sub>1497–1658</sub> | 1508 <sub>1449–1653</sub> | +0.3% | -7.7% |
| Durata esecuzione p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>0.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>0.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 147 <sub>147–149</sub> | 153 <sub>153–154</sub> | 152 <sub>152–154</sub> | 155 <sub>155–156</sub> | 155 <sub>154–156</sub> | +5.3% | +0.1% |
| RAM di picco sotto carico (MB) | 187 <sub>187–188</sub> | 191 <sub>190–196</sub> | 192 <sub>190–192</sub> | 196 <sub>194–199</sub> | 197 <sub>195–203</sub> | +5.0% | +0.2% |
| RAM dopo il carico (MB) | 187 <sub>187–188</sub> | 191 <sub>190–196</sub> | 192 <sub>190–192</sub> | 196 <sub>194–199</sub> | 197 <sub>195–203</sub> | +5.0% | +0.1% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0027 <sub>0.0026–0.0031</sub> | 0.0070 | 0.0134 | 0.1 | 2.0 | 271610 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0199 <sub>0.0193–0.0222</sub> | 0.0966 | 0.1648 | 11.6 | 8.6 | 20360 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0193 <sub>0.0184–0.0209</sub> | 0.1021 | 0.1567 | 11.8 | 0.7 | 19833 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0482 <sub>0.0471–0.0512</sub> | 0.1735 | 0.3977 | 11.7 | 30.2 | 10920 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0490 <sub>0.0478–0.0523</sub> | 0.1957 | 0.4147 | 12.2 | 2.1 | 10460 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.2111 <sub>0.2066–0.2242</sub> | 0.6905 | 1.6016 | 13.6 | 167.7 | 2910 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.2127 <sub>0.2105–0.2183</sub> | 0.6856 | 1.5892 | 13.7 | 162.7 | 2903 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.4733 <sub>0.4549–0.4848</sub> | 1.8184 | 3.2787 | 21.9 | 335.7 | 1423 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.4684 <sub>0.4575–0.4740</sub> | 1.5965 | 3.1060 | 25.9 | 334.3 | 1405 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0140 | 0.0247 |
| simboli | 200 | 200 | 0.0795 | 0.1332 |
| falso positivo (parole simili) | 600 | 0 | 0.0226 | 0.0377 |
| emoji e non latino | 500 | 0 | 0.0258 | 0.0431 |
| raffica stesso utente | 1000 | 980 | 0.0686 | 0.1206 |
| maiuscole | 300 | 300 | 0.0618 | 0.1068 |
| parola vietata leet | 100 | 100 | 0.0500 | 0.0860 |
| normale lungo | 400 | 300 | 0.1275 | 0.1800 |
| link consentito | 300 | 0 | 0.0199 | 0.0295 |
| emote | 200 | 200 | 0.0621 | 0.1047 |
| link offuscato | 100 | 100 | 0.0632 | 0.1059 |
| parola vietata | 200 | 200 | 0.0462 | 0.0830 |
| menzioni | 200 | 200 | 0.0486 | 0.0799 |
| regex | 100 | 100 | 0.0344 | 0.0599 |
| link vietato | 200 | 200 | 0.0594 | 0.0974 |
| parola vietata spaziata | 100 | 100 | 0.0515 | 0.0869 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.3941 | 0.5242 |
| simboli | 200 | 200 | 0.8987 | 1.4635 |
| falso positivo (parole simili) | 600 | 0 | 0.5243 | 0.5884 |
| emoji e non latino | 500 | 0 | 0.4896 | 0.5633 |
| raffica stesso utente | 1000 | 980 | 0.6227 | 0.9861 |
| maiuscole | 300 | 300 | 0.9963 | 2.7006 |
| parola vietata leet | 100 | 100 | 0.4589 | 0.7131 |
| normale lungo | 400 | 300 | 2.6193 | 3.4125 |
| link consentito | 300 | 0 | 0.4761 | 0.7002 |
| emote | 200 | 200 | 0.7463 | 1.3292 |
| link offuscato | 100 | 100 | 1.0335 | 2.8713 |
| parola vietata | 200 | 200 | 0.4588 | 0.5506 |
| menzioni | 200 | 200 | 0.6685 | 0.9862 |
| regex | 100 | 100 | 0.3836 | 0.6261 |
| link vietato | 200 | 200 | 0.9810 | 2.8804 |
| parola vietata spaziata | 100 | 100 | 0.5003 | 0.7971 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; x64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.1099 <sub>0.1084–0.1214</sub> | 0.2436 <sub>0.2363–0.2591</sub> | 9.8691 <sub>9.7288–10.1681</sub> | 14.99 <sub>14.66–15.17</sub> | 3807 |
| Acquisto nello shop | 0.0639 <sub>0.0590–0.0649</sub> | 0.1164 <sub>0.1154–0.1213</sub> | 10.1348 <sub>5.5650–10.7671</sub> | 15.79 <sub>15.36–23.83</sub> | 4064 |
| Giocata ai dadi (punti virtuali) | 0.0291 <sub>0.0278–0.0328</sub> | 0.0501 <sub>0.0466–0.0550</sub> | 0.4223 <sub>0.4127–0.4324</sub> | 15.85 <sub>15.09–26.16</sub> | 8160 |
| Suono della soundboard: controlli + consegna + ack | 0.0684 <sub>0.0670–0.0769</sub> | 0.1103 <sub>0.1025–0.1220</sub> | 0.1777 <sub>0.1585–0.2174</sub> | 11.75 <sub>11.26–18.78</sub> | 8517 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 139.8 <sub>138.7–140.0</sub> | 26.3 <sub>26.3–26.3</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 141.2 <sub>137.9–141.3</sub> | 27.3 <sub>27.3–27.3</sub> | 0.2 <sub>0.2–0.2</sub> |
