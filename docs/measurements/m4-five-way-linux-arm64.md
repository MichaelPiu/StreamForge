# M4 — confronto a cinque 0.2.0 / M1 (e25fdc1) / M2 (2ac8ce9) / M3 (b500740) / commit 7b23725, Linux arm64

Workflow perf-compare.yml, run 46697257036 (runner GitHub nativo arm64). Stesso runner, stessi script, 5 ripetizioni per build, ordine ruotato. Colonna «m4» = commit 7b23725 (commit finale di M4). Community e Soundboard sono spenti nelle misure Event Bus e automazione (predefinito dopo l'aggiornamento); la tabella Community li misura accesi. 500 e 1.000 regole di moderazione: configurazioni di stress del motore, non accettate dall'API (massimo 200). Una run precedente sul commit 86e8468 è in m4-five-way-86e8468-linux-arm64.md.

CPU: unknown · arm64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 145 <sub>139–145</sub> | 151 <sub>151–151</sub> | 151 <sub>150–151</sub> | 152 <sub>152–152</sub> | 153 <sub>152–153</sub> | +5.7% | +0.6% |
| CPU a riposo (%) | 0.1 <sub>0.0–0.1</sub> | 0.1 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.2</sub> | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.1</sub> | +0.0% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.2 <sub>2.1–2.3</sub> | 2.3 <sub>2.1–2.4</sub> | 2.3 <sub>1.9–2.4</sub> | 2.4 <sub>2.1–2.5</sub> | 2.4 <sub>2.3–2.6</sub> | +9.1% | +0.0% |
| Latenza a 20 eventi/s, p95 (ms) | 3.0 <sub>2.7–3.2</sub> | 3.3 <sub>2.8–3.4</sub> | 3.4 <sub>2.7–3.5</sub> | 3.2 <sub>2.7–3.2</sub> | 3.1 <sub>3.1–3.5</sub> | +3.3% | -3.1% |
| Raffica 100: eventi/s | 587 <sub>578–620</sub> | 616 <sub>593–626</sub> | 603 <sub>589–616</sub> | 571 <sub>519–602</sub> | 579 <sub>453–583</sub> | -1.4% | +1.4% |
| Raffica 300: eventi/s | 678 <sub>658–694</sub> | 672 <sub>626–710</sub> | 665 <sub>653–680</sub> | 646 <sub>633–664</sub> | 644 <sub>641–657</sub> | -5.0% | -0.3% |
| Raffica 1000: eventi/s | 734 <sub>728–751</sub> | 722 <sub>709–740</sub> | 728 <sub>708–733</sub> | 719 <sub>699–760</sub> | 726 <sub>707–740</sub> | -1.1% | +1.0% |
| Raffica 5000: eventi/s | 770 <sub>760–774</sub> | 778 <sub>755–780</sub> | 767 <sub>761–779</sub> | 755 <sub>731–780</sub> | 755 <sub>724–763</sub> | -1.9% | +0.0% |
| Raffica 100: latenza p95 (ms) | 151 <sub>143–162</sub> | 152 <sub>144–159</sub> | 155 <sub>152–158</sub> | 166 <sub>137–183</sub> | 162 <sub>162–210</sub> | +7.6% | -2.1% |
| Raffica 300: latenza p95 (ms) | 258 <sub>253–262</sub> | 264 <sub>250–267</sub> | 265 <sub>260–276</sub> | 280 <sub>268–283</sub> | 279 <sub>273–289</sub> | +8.4% | -0.2% |
| Raffica 1000: latenza p95 (ms) | 702 <sub>691–717</sub> | 714 <sub>694–725</sub> | 708 <sub>701–728</sub> | 718 <sub>680–734</sub> | 712 <sub>696–729</sub> | +1.4% | -0.8% |
| Raffica 5000: latenza p95 (ms) | 3290 <sub>3207–3321</sub> | 3225 <sub>3192–3346</sub> | 3257 <sub>3241–3294</sub> | 3356 <sub>3243–3422</sub> | 3318 <sub>3252–3500</sub> | +0.9% | -1.2% |
| Raffica 100: RAM di picco (MB) | 148 <sub>140–149</sub> | 152 <sub>152–153</sub> | 152 <sub>151–153</sub> | 129 <sub>129–129</sub> | 130 <sub>129–130</sub> | -11.9% | +0.9% |
| Raffica 300: RAM di picco (MB) | 161 <sub>160–162</sub> | 165 <sub>165–166</sub> | 165 <sub>165–166</sub> | 144 <sub>144–144</sub> | 145 <sub>145–146</sub> | -10.0% | +0.5% |
| Raffica 1000: RAM di picco (MB) | 175 <sub>169–176</sub> | 185 <sub>185–189</sub> | 185 <sub>184–187</sub> | 164 <sub>163–166</sub> | 164 <sub>163–166</sub> | -6.3% | +0.1% |
| Raffica 5000: RAM di picco (MB) | 196 <sub>194–199</sub> | 201 <sub>199–202</sub> | 200 <sub>198–201</sub> | 200 <sub>197–201</sub> | 198 <sub>196–200</sub> | +0.9% | -1.2% |
| RAM dopo le raffiche (MB) | 194 <sub>192–196</sub> | 200 <sub>197–200</sub> | 199 <sub>196–200</sub> | 200 <sub>197–201</sub> | 198 <sub>196–200</sub> | +1.8% | -1.0% |
| Recupero di 1000 eventi persi (ms) | 28.0 <sub>26.0–31.0</sub> | 27.0 <sub>26.0–28.0</sub> | 26.0 <sub>25.0–27.0</sub> | 28.0 <sub>26.0–32.0</sub> | 26.0 <sub>25.0–27.0</sub> | -7.1% | -7.1% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 404 <sub>402–431</sub> | 398 <sub>379–417</sub> | 387 <sub>381–409</sub> | 391 <sub>377–407</sub> | 388 <sub>378–395</sub> | -4.1% | -0.7% |
| Tempo totale per 1000 esecuzioni (ms) | 2474 <sub>2318–2489</sub> | 2516 <sub>2399–2637</sub> | 2585 <sub>2444–2622</sub> | 2561 <sub>2460–2654</sub> | 2580 <sub>2534–2649</sub> | +4.3% | +0.7% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 145 <sub>145–147</sub> | 151 <sub>151–154</sub> | 150 <sub>150–151</sub> | 152 <sub>152–154</sub> | 153 <sub>152–154</sub> | +5.5% | +0.5% |
| RAM di picco sotto carico (MB) | 185 <sub>184–186</sub> | 189 <sub>183–193</sub> | 190 <sub>190–195</sub> | 193 <sub>191–196</sub> | 193 <sub>191–194</sub> | +4.2% | +0.0% |
| RAM dopo il carico (MB) | 185 <sub>184–186</sub> | 189 <sub>183–193</sub> | 190 <sub>190–195</sub> | 193 <sub>191–196</sub> | 193 <sub>191–194</sub> | +4.3% | +0.1% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0032 <sub>0.0030–0.0033</sub> | 0.0097 | 0.0188 | 0.1 | 2.6 | 213155 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0313 <sub>0.0306–0.0324</sub> | 0.1589 | 0.2458 | 14.1 | 12.6 | 12383 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0307 <sub>0.0292–0.0311</sub> | 0.1772 | 0.2462 | 14.0 | 0.8 | 12119 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0733 <sub>0.0690–0.0776</sub> | 0.2521 | 0.5084 | 14.9 | 44.6 | 6876 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0773 <sub>0.0727–0.0810</sub> | 0.2800 | 0.5353 | 14.6 | 2.6 | 6546 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.2974 <sub>0.2936–0.3015</sub> | 0.8105 | 1.8561 | 18.1 | 246.6 | 2108 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.2997 <sub>0.2922–0.3056</sub> | 0.8541 | 1.8591 | 17.9 | 241.4 | 2069 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.5891 <sub>0.5841–0.6066</sub> | 2.0843 | 3.7916 | 21.9 | 495.7 | 1102 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.5934 <sub>0.5829–0.6026</sub> | 1.9672 | 3.7752 | 24.7 | 494.0 | 1086 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0238 | 0.0431 |
| simboli | 200 | 200 | 0.1425 | 0.1993 |
| falso positivo (parole simili) | 600 | 0 | 0.0283 | 0.0469 |
| emoji e non latino | 500 | 0 | 0.0304 | 0.0446 |
| raffica stesso utente | 1000 | 980 | 0.1410 | 0.2022 |
| maiuscole | 300 | 300 | 0.1282 | 0.1847 |
| parola vietata leet | 100 | 100 | 0.0996 | 0.1542 |
| normale lungo | 400 | 300 | 0.2011 | 0.2654 |
| link consentito | 300 | 0 | 0.0266 | 0.0386 |
| emote | 200 | 200 | 0.1264 | 0.1727 |
| link offuscato | 100 | 100 | 0.1238 | 0.1718 |
| parola vietata | 200 | 200 | 0.1029 | 0.1478 |
| menzioni | 200 | 200 | 0.1046 | 0.1474 |
| regex | 100 | 100 | 0.0797 | 0.1182 |
| link vietato | 200 | 200 | 0.1298 | 0.1744 |
| parola vietata spaziata | 100 | 100 | 0.1179 | 0.1516 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.4975 | 0.6336 |
| simboli | 200 | 200 | 1.2051 | 3.7105 |
| falso positivo (parole simili) | 600 | 0 | 0.6730 | 0.7002 |
| emoji e non latino | 500 | 0 | 0.7673 | 0.9475 |
| raffica stesso utente | 1000 | 980 | 0.8357 | 1.1663 |
| maiuscole | 300 | 300 | 1.3218 | 3.8043 |
| parola vietata leet | 100 | 100 | 0.6066 | 0.7769 |
| normale lungo | 400 | 300 | 3.0165 | 3.8825 |
| link consentito | 300 | 0 | 0.5836 | 0.8865 |
| emote | 200 | 200 | 1.0003 | 1.4837 |
| link offuscato | 100 | 100 | 1.3401 | 3.9264 |
| parola vietata | 200 | 200 | 0.6017 | 0.7188 |
| menzioni | 200 | 200 | 0.8919 | 1.2022 |
| regex | 100 | 100 | 0.5157 | 0.5915 |
| link vietato | 200 | 200 | 1.2596 | 3.8122 |
| parola vietata spaziata | 100 | 100 | 0.6335 | 0.9561 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.2534 <sub>0.2393–0.2618</sub> | 0.4307 <sub>0.4164–0.4432</sub> | 13.4779 <sub>13.3966–13.6318</sub> | 15.61 <sub>15.31–19.94</sub> | 2430 |
| Acquisto nello shop | 0.1438 <sub>0.1393–0.1515</sub> | 0.2362 <sub>0.2336–0.2423</sub> | 12.8697 <sub>12.7173–12.9796</sub> | 13.98 <sub>13.77–14.61</sub> | 2915 |
| Giocata ai dadi (punti virtuali) | 0.0548 <sub>0.0544–0.0645</sub> | 0.0962 <sub>0.0922–0.1054</sub> | 0.3974 <sub>0.3381–0.4326</sub> | 14.02 <sub>13.92–14.31</sub> | 6326 |
| Suono della soundboard: controlli + consegna + ack | 0.1470 <sub>0.1387–0.1762</sub> | 0.2163 <sub>0.2072–0.2407</sub> | 0.3331 <sub>0.2724–0.3576</sub> | 14.53 <sub>14.27–14.83</sub> | 4541 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 134.7 <sub>131.4–135.5</sub> | 26.1 <sub>26.1–26.1</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 137.4 <sub>137.3–137.9</sub> | 27.1 <sub>27.1–27.1</sub> | 0.2 <sub>0.2–0.2</sub> |
