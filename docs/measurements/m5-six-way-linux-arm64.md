# M5 — confronto a sei (0.2.0, M1, M2, M3, M4, M5) su linux-arm64, commit finale

Workflow `perf-compare.yml`, run [46754072031](https://github.com/MichaelPiu/StreamForge/actions/runs/46754072031) sul commit finale `65bd256`. Colonne: v020 = tag `v0.2.0`, m1 = `e25fdc1`, m2 = `2ac8ce9`, m3 = `b500740`, m4 = `7b23725`, m5 = `65bd256`. Classe: processi reali sul runner CI; eventi simulati.

**Macchina:** Neoverse-N2 · 4 CPU · 15 GB RAM · aarch64 · Ubuntu 24.04.5 LTS · Node v26.13.1 · runner ubuntu-24.04-arm · 5 ripetizioni per build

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


CPU: unknown · arm64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 145 <sub>141–145</sub> | 151 <sub>151–151</sub> | 151 <sub>150–151</sub> | 153 <sub>152–154</sub> | 153 <sub>153–153</sub> | 153 <sub>153–154</sub> | +5.6% | +0.1% |
| CPU a riposo (%) | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.2</sub> | 0.2 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.1</sub> | 0.2 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.2</sub> | +0.0% | -50.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.3 <sub>2.3–2.6</sub> | 2.4 <sub>2.3–2.7</sub> | 2.5 <sub>2.4–2.7</sub> | 2.6 <sub>2.4–2.8</sub> | 2.7 <sub>2.3–2.8</sub> | 2.6 <sub>2.4–2.9</sub> | +13.0% | -3.7% |
| Latenza a 20 eventi/s, p95 (ms) | 3.7 <sub>3.2–4.1</sub> | 3.4 <sub>3.0–3.7</sub> | 3.4 <sub>3.2–3.9</sub> | 3.3 <sub>3.2–3.9</sub> | 3.5 <sub>3.2–3.8</sub> | 3.5 <sub>3.3–4.3</sub> | -5.4% | +0.0% |
| Raffica 100: eventi/s | 546 <sub>504–584</sub> | 571 <sub>538–603</sub> | 567 <sub>543–588</sub> | 548 <sub>448–559</sub> | 520 <sub>472–574</sub> | 536 <sub>478–557</sub> | -1.8% | +3.1% |
| Raffica 300: eventi/s | 630 <sub>584–654</sub> | 665 <sub>587–668</sub> | 639 <sub>612–657</sub> | 617 <sub>566–633</sub> | 576 <sub>552–640</sub> | 608 <sub>546–625</sub> | -3.5% | +5.6% |
| Raffica 1000: eventi/s | 694 <sub>661–723</sub> | 699 <sub>652–703</sub> | 704 <sub>662–707</sub> | 690 <sub>642–706</sub> | 670 <sub>638–704</sub> | 675 <sub>622–694</sub> | -2.7% | +0.7% |
| Raffica 5000: eventi/s | 734 <sub>680–747</sub> | 731 <sub>676–745</sub> | 736 <sub>701–740</sub> | 734 <sub>685–748</sub> | 705 <sub>692–745</sub> | 721 <sub>667–728</sub> | -1.8% | +2.3% |
| Raffica 100: latenza p95 (ms) | 166 <sub>160–178</sub> | 163 <sub>155–176</sub> | 166 <sub>159–172</sub> | 172 <sub>168–205</sub> | 181 <sub>165–195</sub> | 176 <sub>170–196</sub> | +5.7% | -3.0% |
| Raffica 300: latenza p95 (ms) | 276 <sub>265–304</sub> | 271 <sub>260–302</sub> | 278 <sub>268–281</sub> | 289 <sub>283–319</sub> | 306 <sub>274–326</sub> | 292 <sub>284–326</sub> | +5.5% | -4.9% |
| Raffica 1000: latenza p95 (ms) | 747 <sub>715–786</sub> | 737 <sub>729–795</sub> | 737 <sub>734–765</sub> | 745 <sub>724–791</sub> | 766 <sub>729–811</sub> | 762 <sub>745–828</sub> | +2.0% | -0.5% |
| Raffica 5000: latenza p95 (ms) | 3378 <sub>3369–3616</sub> | 3516 <sub>3351–3668</sub> | 3398 <sub>3380–3520</sub> | 3398 <sub>3327–3599</sub> | 3519 <sub>3380–3617</sub> | 3450 <sub>3411–3746</sub> | +2.1% | -2.0% |
| Raffica 100: RAM di picco (MB) | 148 <sub>148–148</sub> | 153 <sub>152–153</sub> | 152 <sub>152–153</sub> | 130 <sub>129–130</sub> | 130 <sub>130–130</sub> | 130 <sub>128–131</sub> | -12.0% | +0.3% |
| Raffica 300: RAM di picco (MB) | 161 <sub>158–166</sub> | 166 <sub>165–166</sub> | 165 <sub>164–166</sub> | 145 <sub>144–146</sub> | 146 <sub>144–146</sub> | 146 <sub>144–146</sub> | -9.5% | +0.0% |
| Raffica 1000: RAM di picco (MB) | 176 <sub>172–178</sub> | 184 <sub>175–186</sub> | 186 <sub>185–190</sub> | 164 <sub>164–166</sub> | 165 <sub>164–165</sub> | 165 <sub>163–166</sub> | -6.0% | +0.3% |
| Raffica 5000: RAM di picco (MB) | 195 <sub>192–197</sub> | 200 <sub>199–203</sub> | 201 <sub>199–203</sub> | 200 <sub>197–203</sub> | 200 <sub>199–204</sub> | 200 <sub>196–202</sub> | +2.9% | +0.2% |
| RAM dopo le raffiche (MB) | 194 <sub>191–196</sub> | 198 <sub>197–202</sub> | 200 <sub>197–201</sub> | 200 <sub>197–203</sub> | 200 <sub>199–204</sub> | 200 <sub>196–202</sub> | +3.3% | +0.2% |
| Recupero di 1000 eventi persi (ms) | 31.0 <sub>27.0–32.0</sub> | 29.0 <sub>28.0–29.0</sub> | 29.0 <sub>27.0–33.0</sub> | 30.0 <sub>29.0–33.0</sub> | 29.0 <sub>28.0–35.0</sub> | 29.0 <sub>27.0–34.0</sub> | -6.5% | +0.0% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | m5 | Δ m5 vs v020 | Δ m5 vs m4 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 389 <sub>374–404</sub> | 382 <sub>354–397</sub> | 381 <sub>346–385</sub> | 373 <sub>357–382</sub> | 358 <sub>338–386</sub> | 367 <sub>343–382</sub> | -5.5% | +2.6% |
| Tempo totale per 1000 esecuzioni (ms) | 2574 <sub>2476–2672</sub> | 2620 <sub>2522–2824</sub> | 2626 <sub>2597–2888</sub> | 2681 <sub>2618–2801</sub> | 2794 <sub>2588–2961</sub> | 2724 <sub>2616–2919</sub> | +5.8% | -2.5% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 145 <sub>143–145</sub> | 151 <sub>150–151</sub> | 150 <sub>150–151</sub> | 152 <sub>152–154</sub> | 153 <sub>152–153</sub> | 153 <sub>152–153</sub> | +5.7% | +0.3% |
| RAM di picco sotto carico (MB) | 185 <sub>184–186</sub> | 190 <sub>189–191</sub> | 190 <sub>188–190</sub> | 193 <sub>190–194</sub> | 191 <sub>190–194</sub> | 193 <sub>193–200</sub> | +4.4% | +1.3% |
| RAM dopo il carico (MB) | 185 <sub>184–186</sub> | 190 <sub>189–191</sub> | 190 <sub>188–190</sub> | 193 <sub>190–194</sub> | 191 <sub>191–194</sub> | 194 <sub>193–200</sub> | +4.4% | +1.3% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0034 <sub>0.0034–0.0034</sub> | 0.0103 | 0.0223 | 0.2 | 2.7 | 198529 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0331 <sub>0.0331–0.0348</sub> | 0.1777 | 0.2645 | 14.6 | 13.1 | 11656 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0327 <sub>0.0311–0.0332</sub> | 0.1919 | 0.2522 | 15.8 | 0.9 | 11205 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0768 <sub>0.0732–0.0819</sub> | 0.2724 | 0.5320 | 16.6 | 45.4 | 6493 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0802 <sub>0.0762–0.0833</sub> | 0.3025 | 0.5547 | 16.0 | 2.8 | 6325 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.3028 <sub>0.3013–0.3076</sub> | 0.8964 | 1.8828 | 18.7 | 248.7 | 2032 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.3075 <sub>0.3029–0.3106</sub> | 0.9307 | 1.8992 | 21.4 | 243.8 | 1972 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.6135 <sub>0.5989–0.6219</sub> | 2.1273 | 3.9522 | 23.2 | 501.6 | 1040 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.5986 <sub>0.5909–0.6398</sub> | 2.0738 | 3.9372 | 30.1 | 501.8 | 1030 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0250 | 0.0463 |
| simboli | 200 | 200 | 0.1508 | 0.2023 |
| falso positivo (parole simili) | 600 | 0 | 0.0289 | 0.0512 |
| emoji e non latino | 500 | 0 | 0.0321 | 0.0485 |
| raffica stesso utente | 1000 | 980 | 0.1529 | 0.2246 |
| maiuscole | 300 | 300 | 0.1343 | 0.2002 |
| parola vietata leet | 100 | 100 | 0.1246 | 0.1729 |
| normale lungo | 400 | 300 | 0.2095 | 0.2819 |
| link consentito | 300 | 0 | 0.0271 | 0.0422 |
| emote | 200 | 200 | 0.1289 | 0.1934 |
| link offuscato | 100 | 100 | 0.1450 | 0.1995 |
| parola vietata | 200 | 200 | 0.1097 | 0.1680 |
| menzioni | 200 | 200 | 0.1129 | 0.1795 |
| regex | 100 | 100 | 0.0892 | 0.1355 |
| link vietato | 200 | 200 | 0.1336 | 0.1944 |
| parola vietata spaziata | 100 | 100 | 0.1163 | 0.1743 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.4977 | 0.6693 |
| simboli | 200 | 200 | 1.2405 | 2.2074 |
| falso positivo (parole simili) | 600 | 0 | 0.6719 | 0.7446 |
| emoji e non latino | 500 | 0 | 1.0131 | 1.1073 |
| raffica stesso utente | 1000 | 980 | 0.8552 | 1.4291 |
| maiuscole | 300 | 300 | 1.3452 | 3.9967 |
| parola vietata leet | 100 | 100 | 0.6185 | 0.9639 |
| normale lungo | 400 | 300 | 3.0690 | 4.0707 |
| link consentito | 300 | 0 | 0.5857 | 0.9572 |
| emote | 200 | 200 | 1.0247 | 1.8708 |
| link offuscato | 100 | 100 | 1.3689 | 4.0458 |
| parola vietata | 200 | 200 | 0.6167 | 0.7513 |
| menzioni | 200 | 200 | 0.9098 | 1.3351 |
| regex | 100 | 100 | 0.5212 | 0.9190 |
| link vietato | 200 | 200 | 1.2969 | 2.2136 |
| parola vietata spaziata | 100 | 100 | 0.6499 | 1.0952 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.2755 <sub>0.2715–0.2857</sub> | 0.4802 <sub>0.4650–0.4940</sub> | 14.0339 <sub>13.7450–14.1855</sub> | 19.23 <sub>15.69–21.15</sub> | 2239 |
| Acquisto nello shop | 0.1659 <sub>0.1650–0.1706</sub> | 0.2705 <sub>0.2652–0.2752</sub> | 13.3736 <sub>13.2388–13.4783</sub> | 15.57 <sub>14.14–19.92</sub> | 2674 |
| Giocata ai dadi (punti virtuali) | 0.0671 <sub>0.0657–0.0690</sub> | 0.1124 <sub>0.1102–0.1141</sub> | 0.4559 <sub>0.4536–0.4793</sub> | 14.40 <sub>14.22–30.09</sub> | 5670 |
| Suono della soundboard: controlli + consegna + ack | 0.1891 <sub>0.1827–0.1916</sub> | 0.2495 <sub>0.2393–0.2528</sub> | 0.3353 <sub>0.3133–0.3476</sub> | 14.53 <sub>14.03–14.75</sub> | 3779 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 134.5 <sub>134.2–135.1</sub> | 26.3 <sub>26.3–26.3</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 137.4 <sub>135.8–137.5</sub> | 27.2 <sub>27.2–27.2</sub> | 0.2 <sub>0.2–0.2</sub> |

**Creator Tools** (measure-creator.mjs; 10000 eventi di 2000 utenti, uno ogni 20 ms simulati, 20 obiettivi; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Per evento (ms) | checkpoint WAL | p50 | p95 | p99 | max | eventi > 1 ms |
|---|---|---:|---:|---:|---:|---:|
| Totale | predefinito | 0.0602 <sub>0.0589–0.0616</sub> | 0.1009 <sub>0.0980–0.1063</sub> | 0.4057 <sub>0.3935–0.4252</sub> | 13.70 <sub>13.45–22.42</sub> | 58 |
| Elaborazione | predefinito | 0.0112 <sub>0.0112–0.0120</sub> | 0.0216 <sub>0.0214–0.0238</sub> | 0.0628 <sub>0.0603–0.0667</sub> | 0.66 <sub>0.56–1.38</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | predefinito | 0.0485 <sub>0.0472–0.0491</sub> | 0.0803 <sub>0.0782–0.0820</sub> | 0.3411 <sub>0.3320–0.3477</sub> | 13.68 <sub>13.43–22.39</sub> | 58 |
|   di cui BEGIN/COMMIT | predefinito | 0.0311 <sub>0.0303–0.0316</sub> | 0.0540 <sub>0.0514–0.0548</sub> | 0.2781 <sub>0.2695–0.2806</sub> | 13.66 <sub>13.40–22.37</sub> | 58 |
| Totale | disattivato | 0.0698 <sub>0.0678–0.0721</sub> | 0.1060 <sub>0.0992–0.1069</sub> | 0.1437 <sub>0.1351–0.1459</sub> | 1.07 <sub>0.91–1.14</sub> | 1 |
| Elaborazione | disattivato | 0.0123 <sub>0.0115–0.0130</sub> | 0.0179 <sub>0.0168–0.0187</sub> | 0.0386 <sub>0.0348–0.0397</sub> | 0.95 <sub>0.83–1.02</sub> | — |
| Persistenza (SQL + BEGIN/COMMIT) | disattivato | 0.0568 <sub>0.0556–0.0587</sub> | 0.0877 <sub>0.0831–0.0887</sub> | 0.1104 <sub>0.1056–0.1130</sub> | 0.30 <sub>0.25–0.39</sub> | 0 |
|   di cui BEGIN/COMMIT | disattivato | 0.0386 <sub>0.0381–0.0400</sub> | 0.0616 <sub>0.0588–0.0626</sub> | 0.0816 <sub>0.0766–0.0834</sub> | 0.28 <sub>0.23–0.30</sub> | 0 |

Checkpoint esplicito a fine giro (WAL non riportato): predefinito 6.62 <sub>6.06–8.75</sub> ms, disattivato 733.51 <sub>686.79–845.55</sub> ms.
Stato per gli overlay (p50 ms): tutto dal database 12.285 <sub>12.179–12.443</sub>; dopo un evento di supporto 0.173 <sub>0.161–0.185</sub>; senza cambiamenti 0.114 <sub>0.111–0.121</sub>.

| Server a riposo | RSS MB | CPU % | compiti dello Scheduler del modulo |
|---|---:|---:|---|
| Creator spento (predefinito) | 137.5 <sub>135.2–137.7</sub> | 0.20 <sub>0.10–0.20</sub> | nessuno |
| Creator acceso | 137.3 <sub>137.1–138.0</sub> | 0.20 <sub>0.10–0.20</sub> | supporters-retention |
| Differenza (acceso − spento) | -0.1 <sub>-0.4–2.1</sub> | | |
