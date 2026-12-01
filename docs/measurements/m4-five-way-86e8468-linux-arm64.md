# M4 — confronto a cinque 0.2.0 / M1 (e25fdc1) / M2 (2ac8ce9) / M3 (b500740) / commit 86e8468 (run precedente al commit finale 7b23725), Linux arm64

Workflow perf-compare.yml, run 46661750492 (runner GitHub nativo arm64). Stesso runner, stessi script, 5 ripetizioni per build, ordine ruotato. Colonna «m4» = commit 86e8468. Community e Soundboard sono spenti nelle misure Event Bus e automazione (predefinito dopo l'aggiornamento); la tabella Community li misura accesi. 500 e 1.000 regole di moderazione: configurazioni di stress del motore, non accettate dall'API (massimo 200).

CPU: unknown · arm64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 145 <sub>145–147</sub> | 151 <sub>151–151</sub> | 151 <sub>150–151</sub> | 152 <sub>151–153</sub> | 153 <sub>153–154</sub> | +5.4% | +0.5% |
| CPU a riposo (%) | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.1</sub> | 0.2 <sub>0.1–0.2</sub> | +100.0% | +100.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.4 <sub>1.8–2.5</sub> | 2.2 <sub>1.9–2.6</sub> | 2.3 <sub>1.9–2.6</sub> | 2.5 <sub>2.1–2.6</sub> | 2.6 <sub>2.0–2.7</sub> | +8.3% | +4.0% |
| Latenza a 20 eventi/s, p95 (ms) | 3.3 <sub>2.6–3.5</sub> | 3.2 <sub>2.9–3.6</sub> | 3.1 <sub>2.6–3.5</sub> | 3.3 <sub>2.9–3.6</sub> | 3.0 <sub>2.8–3.5</sub> | -9.1% | -9.1% |
| Raffica 100: eventi/s | 623 <sub>573–682</sub> | 683 <sub>637–703</sub> | 672 <sub>593–699</sub> | 586 <sub>578–670</sub> | 586 <sub>544–723</sub> | -5.9% | +0.0% |
| Raffica 300: eventi/s | 708 <sub>699–735</sub> | 734 <sub>720–756</sub> | 727 <sub>704–793</sub> | 689 <sub>661–703</sub> | 687 <sub>657–773</sub> | -3.0% | -0.3% |
| Raffica 1000: eventi/s | 788 <sub>761–818</sub> | 798 <sub>769–866</sub> | 789 <sub>746–883</sub> | 749 <sub>717–875</sub> | 750 <sub>720–891</sub> | -4.8% | +0.1% |
| Raffica 5000: eventi/s | 874 <sub>794–924</sub> | 910 <sub>803–934</sub> | 845 <sub>771–940</sub> | 844 <sub>772–916</sub> | 814 <sub>800–934</sub> | -6.9% | -3.6% |
| Raffica 100: latenza p95 (ms) | 145 <sub>132–157</sub> | 134 <sub>132–147</sub> | 138 <sub>124–158</sub> | 160 <sub>140–163</sub> | 161 <sub>128–175</sub> | +11.4% | +0.7% |
| Raffica 300: latenza p95 (ms) | 247 <sub>233–260</sub> | 245 <sub>229–249</sub> | 233 <sub>228–247</sub> | 270 <sub>251–277</sub> | 260 <sub>238–278</sub> | +5.4% | -3.7% |
| Raffica 1000: latenza p95 (ms) | 664 <sub>646–678</sub> | 646 <sub>604–674</sub> | 652 <sub>581–692</sub> | 680 <sub>588–726</sub> | 683 <sub>588–703</sub> | +2.8% | +0.4% |
| Raffica 5000: latenza p95 (ms) | 2859 <sub>2694–3153</sub> | 2774 <sub>2704–3114</sub> | 2919 <sub>2670–3300</sub> | 2967 <sub>2773–3285</sub> | 3051 <sub>2717–3122</sub> | +6.7% | +2.8% |
| Raffica 100: RAM di picco (MB) | 148 <sub>148–150</sub> | 153 <sub>152–153</sub> | 152 <sub>152–153</sub> | 129 <sub>129–130</sub> | 130 <sub>129–131</sub> | -12.2% | +0.3% |
| Raffica 300: RAM di picco (MB) | 162 <sub>160–162</sub> | 165 <sub>165–166</sub> | 166 <sub>166–167</sub> | 144 <sub>144–145</sub> | 145 <sub>143–146</sub> | -10.5% | +0.3% |
| Raffica 1000: RAM di picco (MB) | 175 <sub>174–176</sub> | 184 <sub>183–189</sub> | 186 <sub>185–189</sub> | 164 <sub>163–165</sub> | 164 <sub>163–165</sub> | -6.2% | -0.1% |
| Raffica 5000: RAM di picco (MB) | 196 <sub>193–198</sub> | 200 <sub>199–201</sub> | 202 <sub>200–203</sub> | 200 <sub>195–200</sub> | 200 <sub>199–203</sub> | +2.4% | +0.3% |
| RAM dopo le raffiche (MB) | 194 <sub>192–198</sub> | 200 <sub>199–201</sub> | 201 <sub>200–203</sub> | 200 <sub>195–200</sub> | 200 <sub>199–202</sub> | +2.9% | +0.1% |
| Recupero di 1000 eventi persi (ms) | 28.0 <sub>25.0–29.0</sub> | 28.0 <sub>26.0–30.0</sub> | 28.0 <sub>28.0–29.0</sub> | 30.0 <sub>29.0–31.0</sub> | 27.0 <sub>26.0–28.0</sub> | -3.6% | -10.0% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | m3 | m4 | Δ m4 vs v020 | Δ m4 vs m3 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Esecuzioni/s | 449 <sub>432–464</sub> | 447 <sub>415–458</sub> | 438 <sub>427–449</sub> | 425 <sub>405–461</sub> | 427 <sub>367–451</sub> | -4.8% | +0.5% |
| Tempo totale per 1000 esecuzioni (ms) | 2229 <sub>2155–2316</sub> | 2239 <sub>2183–2411</sub> | 2284 <sub>2226–2341</sub> | 2353 <sub>2170–2467</sub> | 2342 <sub>2219–2722</sub> | +5.1% | -0.5% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 145 <sub>138–146</sub> | 151 <sub>150–151</sub> | 151 <sub>150–151</sub> | 152 <sub>152–152</sub> | 152 <sub>152–153</sub> | +5.2% | +0.2% |
| RAM di picco sotto carico (MB) | 185 <sub>165–189</sub> | 189 <sub>184–191</sub> | 190 <sub>189–191</sub> | 192 <sub>191–193</sub> | 194 <sub>192–200</sub> | +4.9% | +1.1% |
| RAM dopo il carico (MB) | 185 <sub>165–189</sub> | 189 <sub>184–191</sub> | 190 <sub>189–191</sub> | 192 <sub>191–193</sub> | 194 <sub>192–200</sub> | +4.9% | +1.0% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna

**Moderazione** (measure-moderation.mjs: 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Scenario | ms/messaggio p50 (min–max) | p95 | p99 | max a regime | riscaldamento¹ (max nei primi 50) | messaggi/s | messaggi segnalati | scritture DB | azioni inviate | rifiutate (coda piena) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nessuna regola | 0.0032 <sub>0.0031–0.0033</sub> | 0.0099 | 0.0195 | 0.1 | 2.6 | 213930 | 0 | 0 | 0 | 0 |
| 20 regole in osservazione | 0.0314 <sub>0.0305–0.0323</sub> | 0.1649 | 0.2628 | 11.9 | 12.5 | 14263 | 2980 | 6152 | 0 | 0 |
| 20 regole applicate | 0.0321 <sub>0.0305–0.0325</sub> | 0.1832 | 0.2561 | 11.5 | 0.8 | 13445 | 2980 | 8732 | 2580 | 0 |
| 100 regole in osservazione | 0.0714 <sub>0.0709–0.0719</sub> | 0.2563 | 0.5014 | 12.4 | 44.3 | 7609 | 2980 | 12432 | 0 | 0 |
| 100 regole applicate | 0.0770 <sub>0.0753–0.0790</sub> | 0.2915 | 0.5332 | 13.4 | 2.6 | 7038 | 2980 | 15012 | 2580 | 0 |
| 500 regole in osservazione | 0.2984 <sub>0.2954–0.3007</sub> | 0.7876 | 1.8404 | 14.2 | 245.6 | 2220 | 2980 | 44438 | 0 | 0 |
| 500 regole applicate | 0.2992 <sub>0.2936–0.3040</sub> | 0.8420 | 1.8702 | 14.1 | 242.7 | 2160 | 2980 | 47018 | 2580 | 0 |
| 1000 regole in osservazione | 0.5772 <sub>0.5679–0.5892</sub> | 2.0643 | 3.6783 | 16.0 | 497.8 | 1171 | 2980 | 117372 | 0 | 0 |
| 1000 regole applicate | 0.5863 <sub>0.5800–0.6156</sub> | 2.0290 | 3.6999 | 17.5 | 496.4 | 1153 | 2980 | 119952 | 2580 | 0 |

¹ V8 compila ogni espressione regolare alla prima esecuzione e di nuovo al primo testo fuori da Latin-1 (emoji, alfabeti non latini). È un costo una tantum per regola (poi il motore va a regime). V8 riusa le espressioni già compilate tra scenari con le stesse regole finché la sua cache basta: per questo con 20 e 100 regole il riscaldamento si vede solo nello scenario «in osservazione», che viene prima. Messaggi/s = capacità del solo motore (tempo di valutazione sommato).

Per tipo di messaggio, 20 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.0249 | 0.0437 |
| simboli | 200 | 200 | 0.1475 | 0.2010 |
| falso positivo (parole simili) | 600 | 0 | 0.0283 | 0.0442 |
| emoji e non latino | 500 | 0 | 0.0304 | 0.0442 |
| raffica stesso utente | 1000 | 980 | 0.1363 | 0.2062 |
| maiuscole | 300 | 300 | 0.1224 | 0.1960 |
| parola vietata leet | 100 | 100 | 0.1000 | 0.1660 |
| normale lungo | 400 | 300 | 0.1994 | 0.2821 |
| link consentito | 300 | 0 | 0.0262 | 0.0417 |
| emote | 200 | 200 | 0.1207 | 0.1972 |
| link offuscato | 100 | 100 | 0.1205 | 0.1842 |
| parola vietata | 200 | 200 | 0.0974 | 0.1621 |
| menzioni | 200 | 200 | 0.0998 | 0.1604 |
| regex | 100 | 100 | 0.0756 | 0.1373 |
| link vietato | 200 | 200 | 0.1223 | 0.1949 |
| parola vietata spaziata | 100 | 100 | 0.1070 | 0.1672 |

Per tipo di messaggio, 1000 regole applicate (mediana di 5)

| Tipo | messaggi | segnalati | p50 ms | p95 ms |
|---|---:|---:|---:|---:|
| normale breve | 5500 | 0 | 0.4926 | 0.6261 |
| simboli | 200 | 200 | 1.1982 | 2.0955 |
| falso positivo (parole simili) | 600 | 0 | 0.6641 | 0.6906 |
| emoji e non latino | 500 | 0 | 0.6437 | 0.9927 |
| raffica stesso utente | 1000 | 980 | 0.8268 | 1.1220 |
| maiuscole | 300 | 300 | 1.3106 | 3.6820 |
| parola vietata leet | 100 | 100 | 0.6009 | 0.7425 |
| normale lungo | 400 | 300 | 3.0038 | 3.8365 |
| link consentito | 300 | 0 | 0.5803 | 0.7087 |
| emote | 200 | 200 | 0.9962 | 1.4652 |
| link offuscato | 100 | 100 | 1.3243 | 3.8448 |
| parola vietata | 200 | 200 | 0.5915 | 0.6792 |
| menzioni | 200 | 200 | 0.8843 | 1.1460 |
| regex | 100 | 100 | 0.5128 | 0.7691 |
| link vietato | 200 | 200 | 1.2508 | 3.5820 |
| parola vietata spaziata | 100 | 100 | 0.6357 | 0.9396 |

**Community e Soundboard** (measure-community.mjs; 10000 messaggi di 2000 utenti, uno ogni 20 ms simulati, 10 badge e 10 quest; mediana di 5 ripetizioni; arm64, Node v26.13.1)

| Operazione | p50 ms | p95 ms | p99 ms | max ms | operazioni/s |
|---|---:|---:|---:|---:|---:|
| Messaggio di chat → punti, XP, badge, quest (sottoscrittore) | 0.2470 <sub>0.2402–0.2482</sub> | 0.4206 <sub>0.4157–0.4303</sub> | 8.7296 <sub>8.2572–8.8506</sub> | 13.69 <sub>13.44–38.27</sub> | 2885 |
| Acquisto nello shop | 0.1431 <sub>0.1378–0.1498</sub> | 0.2404 <sub>0.2326–0.2452</sub> | 8.8851 <sub>8.4221–9.4179</sub> | 10.79 <sub>10.45–11.10</sub> | 3486 |
| Giocata ai dadi (punti virtuali) | 0.0571 <sub>0.0542–0.0588</sub> | 0.0987 <sub>0.0937–0.1001</sub> | 0.3491 <sub>0.3319–0.4035</sub> | 12.16 <sub>11.99–12.52</sub> | 6750 |
| Suono della soundboard: controlli + consegna + ack | 0.1441 <sub>0.1380–0.1593</sub> | 0.2079 <sub>0.2050–0.2192</sub> | 0.2985 <sub>0.2642–0.3372</sub> | 12.59 <sub>12.19–12.79</sub> | 5194 |

Righe del registro per 10000 messaggi: 22000; registro coerente in tutte le ripetizioni: sì.

| Server compilato a riposo | RSS mediana (MB) | heap usato (MB) | CPU (%) |
|---|---:|---:|---:|
| Community e Soundboard spenti (predefinito) | 135.2 <sub>132.1–135.5</sub> | 26.1 <sub>26.1–26.1</sub> | 0.2 <sub>0.2–0.2</sub> |
| Community e Soundboard accesi | 137.9 <sub>137.4–138.0</sub> | 27.1 <sub>27.1–27.1</sub> | 0.2 <sub>0.2–0.2</sub> |
