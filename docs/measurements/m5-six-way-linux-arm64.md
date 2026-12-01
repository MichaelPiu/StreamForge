# M5 — confronto a sei (0.2.0, M1, M2, M3, M4, M5) su linux-arm64

Workflow `perf-compare.yml`, run [46724378820](https://github.com/MichaelPiu/StreamForge/actions/runs/46724378820) su `cc8f3d7`. Il codice del server, del pacchetto condiviso, degli script e dei workflow è identico fino al commit finale `78c3254` (`git diff cc8f3d7..78c3254` vuoto su quei percorsi). Colonna «m5» = commit; «m4» = `7b23725`. Classe: processi reali sul runner CI; eventi simulati.

CPU: unknown · arm64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 145 <sub>140–147</sub> | 151 <sub>151–151</sub> | 150 <sub>150–151</sub> | 152 <sub>151–153</sub> | 153 <sub>152–155</sub> | 153 <sub>153–153</sub> | +5.5% | -0.2% |
| CPU a riposo (%) | 0.3 <sub>0.2–0.5</sub> | 0.1 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.2</sub> | 0.2 <sub>0.1–0.2</sub> | 0.2 <sub>0.1–0.2</sub> | -33.3% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.7 <sub>2.6–2.9</sub> | 2.7 <sub>2.6–2.8</sub> | 2.7 <sub>2.6–2.7</sub> | 2.7 <sub>2.6–2.8</sub> | 2.8 <sub>2.7–2.8</sub> | 2.7 <sub>2.6–2.9</sub> | +0.0% | -3.6% |
| Latenza a 20 eventi/s, p95 (ms) | 3.9 <sub>3.8–4.1</sub> | 4.1 <sub>4.0–4.9</sub> | 4.3 <sub>3.8–4.4</sub> | 4.1 <sub>3.6–4.7</sub> | 3.9 <sub>3.4–4.4</sub> | 4.1 <sub>3.6–5.8</sub> | +5.1% | +5.1% |
| Raffica 100: eventi/s | 522 <sub>507–546</sub> | 544 <sub>538–560</sub> | 527 <sub>444–565</sub> | 518 <sub>481–535</sub> | 481 <sub>467–512</sub> | 477 <sub>463–537</sub> | -8.6% | -0.8% |
| Raffica 300: eventi/s | 600 <sub>589–621</sub> | 606 <sub>587–625</sub> | 621 <sub>590–638</sub> | 588 <sub>569–590</sub> | 563 <sub>513–570</sub> | 573 <sub>555–621</sub> | -4.5% | +1.8% |
| Raffica 1000: eventi/s | 671 <sub>648–679</sub> | 654 <sub>626–676</sub> | 659 <sub>652–676</sub> | 659 <sub>649–677</sub> | 638 <sub>636–679</sub> | 644 <sub>636–662</sub> | -4.0% | +0.9% |
| Raffica 5000: eventi/s | 707 <sub>693–732</sub> | 708 <sub>695–710</sub> | 696 <sub>686–722</sub> | 705 <sub>689–712</sub> | 701 <sub>680–707</sub> | 690 <sub>684–709</sub> | -2.4% | -1.6% |
| Raffica 100: latenza p95 (ms) | 175 <sub>163–184</sub> | 166 <sub>157–176</sub> | 177 <sub>158–208</sub> | 183 <sub>176–191</sub> | 189 <sub>183–207</sub> | 195 <sub>176–207</sub> | +11.9% | +3.4% |
| Raffica 300: latenza p95 (ms) | 288 <sub>286–298</sub> | 290 <sub>289–299</sub> | 285 <sub>272–301</sub> | 303 <sub>295–314</sub> | 324 <sub>312–349</sub> | 314 <sub>286–316</sub> | +9.1% | -3.1% |
| Raffica 1000: latenza p95 (ms) | 763 <sub>753–799</sub> | 779 <sub>760–821</sub> | 776 <sub>749–784</sub> | 778 <sub>757–799</sub> | 807 <sub>746–810</sub> | 806 <sub>780–814</sub> | +5.6% | -0.2% |
| Raffica 5000: latenza p95 (ms) | 3513 <sub>3462–3590</sub> | 3529 <sub>3492–3548</sub> | 3550 <sub>3475–3642</sub> | 3500 <sub>3464–3564</sub> | 3560 <sub>3493–3661</sub> | 3586 <sub>3485–3611</sub> | +2.1% | +0.7% |
| Raffica 100: RAM di picco (MB) | 148 <sub>142–150</sub> | 153 <sub>152–153</sub> | 152 <sub>151–153</sub> | 129 <sub>128–130</sub> | 130 <sub>129–131</sub> | 130 <sub>128–130</sub> | -12.4% | -0.4% |
| Raffica 300: RAM di picco (MB) | 159 <sub>158–161</sub> | 165 <sub>165–166</sub> | 165 <sub>165–166</sub> | 145 <sub>143–146</sub> | 145 <sub>144–147</sub> | 146 <sub>145–147</sub> | -8.4% | +0.3% |
| Raffica 1000: RAM di picco (MB) | 173 <sub>171–177</sub> | 186 <sub>184–187</sub> | 190 <sub>186–191</sub> | 164 <sub>164–165</sub> | 166 <sub>164–166</sub> | 165 <sub>164–166</sub> | -4.8% | -0.2% |
| Raffica 5000: RAM di picco (MB) | 194 <sub>191–195</sub> | 200 <sub>198–201</sub> | 201 <sub>199–202</sub> | 198 <sub>197–202</sub> | 200 <sub>197–204</sub> | 203 <sub>200–205</sub> | +4.4% | +1.5% |
| RAM dopo le raffiche (MB) | 193 <sub>191–194</sub> | 199 <sub>197–201</sub> | 199 <sub>198–201</sub> | 198 <sub>197–202</sub> | 200 <sub>197–204</sub> | 203 <sub>200–205</sub> | +5.0% | +1.5% |
| Recupero di 1000 eventi persi (ms) | 29.0 <sub>29.0–33.0</sub> | 30.0 <sub>30.0–32.0</sub> | 29.0 <sub>27.0–31.0</sub> | 29.0 <sub>28.0–32.0</sub> | 30.0 <sub>28.0–31.0</sub> | 31.0 <sub>29.0–33.0</sub> | +6.9% | +3.3% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 383 <sub>339–389</sub> | 361 <sub>355–372</sub> | 363 <sub>357–368</sub> | 356 <sub>348–361</sub> | 363 <sub>337–368</sub> | 354 <sub>345–372</sub> | -7.4% | -2.3% |
| Tempo totale per 1000 esecuzioni (ms) | 2613 <sub>2568–2952</sub> | 2771 <sub>2689–2821</sub> | 2759 <sub>2719–2800</sub> | 2809 <sub>2767–2874</sub> | 2756 <sub>2718–2967</sub> | 2822 <sub>2687–2896</sub> | +8.0% | +2.4% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 145 <sub>144–145</sub> | 150 <sub>150–151</sub> | 151 <sub>150–151</sub> | 153 <sub>152–153</sub> | 153 <sub>152–154</sub> | 153 <sub>153–155</sub> | +6.0% | +0.5% |
| RAM di picco sotto carico (MB) | 186 <sub>186–189</sub> | 189 <sub>184–190</sub> | 190 <sub>189–191</sub> | 192 <sub>188–198</sub> | 195 <sub>191–197</sub> | 193 <sub>191–198</sub> | +4.0% | -0.8% |
| RAM dopo il carico (MB) | 186 <sub>186–189</sub> | 189 <sub>184–190</sub> | 190 <sub>190–191</sub> | 192 <sub>188–198</sub> | 195 <sub>191–197</sub> | 193 <sub>191–198</sub> | +4.0% | -0.8% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0036 <sub>0.0035–0.0036</sub> | 0.0108 | 0.0255 | 0.1 | 2.7 | 187856 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0340 <sub>0.0333–0.0352</sub> | 0.1813 | 0.2693 | 15.0 | 13.3 | 11381 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0334 <sub>0.0324–0.0336</sub> | 0.1945 | 0.2636 | 14.8 | 0.9 | 11245 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0772 <sub>0.0752–0.0796</sub> | 0.2710 | 0.5390 | 15.8 | 45.5 | 6468 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0823 <sub>0.0765–0.0867</sub> | 0.3057 | 0.5561 | 15.8 | 2.9 | 6282 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.3172 <sub>0.3077–0.3183</sub> | 1.0236 | 1.9375 | 20.7 | 251.4 | 1936 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.3079 <sub>0.3021–0.3227</sub> | 1.0225 | 1.9118 | 19.3 | 245.3 | 1955 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.6224 <sub>0.6114–0.6373</sub> | 2.1727 | 4.0884 | 23.5 | 504.8 | 1019 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.6296 <sub>0.5982–0.6564</sub> | 2.1384 | 4.0249 | 26.1 | 503.0 | 1014 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0253 | 0.0489 |
| simboli | 200 | 200 | 0.1491 | 0.2257 |
| falso positivo (parole simili) | 600 | 0 | 0.0291 | 0.0500 |
| emoji e non latino | 500 | 0 | 0.0337 | 0.0533 |
| raffica stesso utente | 1000 | 980 | 0.1525 | 0.2247 |
| maiuscole | 300 | 300 | 0.1329 | 0.2044 |
| parola vietata leet | 100 | 100 | 0.1238 | 0.1754 |
| normale lungo | 400 | 300 | 0.2095 | 0.2878 |
| link consentito | 300 | 0 | 0.0279 | 0.0446 |
| emote | 200 | 200 | 0.1294 | 0.2052 |
| link offuscato | 100 | 100 | 0.1424 | 0.2207 |
| parola vietata | 200 | 200 | 0.1118 | 0.1739 |
| menzioni | 200 | 200 | 0.1115 | 0.1680 |
| regex | 100 | 100 | 0.0914 | 0.1424 |
| link vietato | 200 | 200 | 0.1350 | 0.2113 |
| parola vietata spaziata | 100 | 100 | 0.1146 | 0.1782 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.5253 | 0.6873 |
| simboli | 200 | 200 | 1.2837 | 3.8603 |
| falso positivo (parole simili) | 600 | 0 | 0.7038 | 0.7688 |
| emoji e non latino | 500 | 0 | 1.0396 | 1.1063 |
| raffica stesso utente | 1000 | 980 | 0.8957 | 1.3944 |
| maiuscole | 300 | 300 | 1.3942 | 4.1342 |
| parola vietata leet | 100 | 100 | 0.6539 | 1.0204 |
| normale lungo | 400 | 300 | 3.1461 | 4.1586 |
| link consentito | 300 | 0 | 0.6109 | 0.9505 |
| emote | 200 | 200 | 1.0581 | 1.9878 |
| link offuscato | 100 | 100 | 1.4118 | 4.2646 |
| parola vietata | 200 | 200 | 0.6486 | 0.8253 |
| menzioni | 200 | 200 | 0.9497 | 1.6184 |
| regex | 100 | 100 | 0.5449 | 1.0435 |
| link vietato | 200 | 200 | 1.3252 | 4.0849 |
| parola vietata spaziata | 100 | 100 | 0.6842 | 0.8446 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.2693 <sub>0.2613–0.2739</sub> | 0.4832 <sub>0.4590–0.5672</sub> | 14.4811 <sub>14.1766–14.5407</sub> | 20.37 <sub>16.70–34.93</sub> | 2219 |
| Acquisto nello shop | 0.1512 <sub>0.1464–0.1650</sub> | 0.2618 <sub>0.2613–0.3440</sub> | 13.8623 <sub>13.6230–13.9037</sub> | 16.94 <sub>15.25–74.42</sub> | 2669 |
| Giocata ai dadi (punti virtuali) | 0.0598 <sub>0.0592–0.0641</sub> | 0.1102 <sub>0.1076–0.1164</sub> | 0.7311 <sub>0.7083–0.7630</sub> | 15.24 <sub>14.86–35.04</sub> | 5683 |
| Suono della soundboard: controlli + consegna + ack | 0.1477 <sub>0.1456–0.1710</sub> | 0.2217 <sub>0.2135–0.2405</sub> | 0.3059 <sub>0.3005–0.3792</sub> | 15.17 <sub>14.94–108.45</sub> | 4350 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 134.8 <sub>134.5–135.9</sub> | 26.3 <sub>26.3–26.3</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 136.9 <sub>136.7–137.1</sub> | 27.2 <sub>27.2–27.2</sub> | 0.2 <sub>0.2–0.2</sub> |

**Creator Tools** (measure-creator.mjs; 10000 eventi di 2000 utenti, uno ogni 20 ms simulati, 20 obiettivi; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Per evento (ms) | checkpoint WAL | p50 | p95 | p99 | max | eventi > 1 ms |
|---|---|---:|---:|---:|---:|---:|
| Totale | predefinito | 0.0582 <sub>0.0545–0.0590</sub> | 0.0972 <sub>0.0949–0.1031</sub> | 0.5981 <sub>0.5588–0.6302</sub> | 16.44 <sub>13.99–44.41</sub> | 59 |
| Elaborazione | predefinito | 0.0110 <sub>0.0103–0.0112</sub> | 0.0201 <sub>0.0192–0.0224</sub> | 0.0549 <sub>0.0543–0.0617</sub> | 0.68 <sub>0.59–0.83</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | predefinito | 0.0466 <sub>0.0438–0.0474</sub> | 0.0773 <sub>0.0752–0.0813</sub> | 0.5491 <sub>0.5227–0.5729</sub> | 16.43 <sub>13.97–44.39</sub> | 59 |
|   di cui BEGIN/COMMIT | predefinito | 0.0297 <sub>0.0279–0.0301</sub> | 0.0513 <sub>0.0483–0.0538</sub> | 0.4923 <sub>0.4715–0.5046</sub> | 16.40 <sub>13.95–44.38</sub> | 59 |
| Totale | disattivato | 0.0657 <sub>0.0630–0.0673</sub> | 0.0993 <sub>0.0963–0.0999</sub> | 0.1375 <sub>0.1334–0.1506</sub> | 0.99 <sub>0.97–1.02</sub> | 0 |
| Elaborazione | disattivato | 0.0115 <sub>0.0108–0.0116</sub> | 0.0166 <sub>0.0158–0.0173</sub> | 0.0368 <sub>0.0357–0.0377</sub> | 0.89 <sub>0.86–0.94</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | disattivato | 0.0536 <sub>0.0512–0.0550</sub> | 0.0817 <sub>0.0791–0.0828</sub> | 0.1090 <sub>0.1049–0.1144</sub> | 0.87 <sub>0.24–0.98</sub> | 0 |
|   di cui BEGIN/COMMIT | disattivato | 0.0364 <sub>0.0348–0.0374</sub> | 0.0578 <sub>0.0563–0.0582</sub> | 0.0801 <sub>0.0776–0.0837</sub> | 0.23 <sub>0.22–0.36</sub> | 0 |

Checkpoint esplicito a fine giro (WAL non riportato): predefinito 6.65 <sub>6.12–6.91</sub> ms, disattivato 824.71 <sub>808.71–966.62</sub> ms.
Stato per gli overlay (p50 ms): tutto dal database 12.192 <sub>12.003–12.309</sub>; dopo un evento di supporto 0.156 <sub>0.143–0.180</sub>; senza cambiamenti 0.115 <sub>0.111–0.116</sub>.

| Server a riposo | RSS MB | CPU % | compiti dello Scheduler del modulo |
|---|---:|---:|---|
| Creator spento (predefinito) | 137.5 <sub>137.1–138.2</sub> | 0.20 <sub>0.10–0.20</sub> | nessuno |
| Creator acceso | 137.8 <sub>136.8–138.3</sub> | 0.20 <sub>0.10–0.20</sub> | supporters-retention |
| Differenza (acceso − spento) | -0.1 <sub>-0.7–0.9</sub> | | |
