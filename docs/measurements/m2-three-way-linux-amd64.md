# M2: 0.2.0, M1 e M2 sulla stessa macchina (Linux amd64)

Run [46624245253](https://github.com/MichaelPiu/StreamForge/actions/runs/46624245253), `perf-compare.yml`, commit `2ac8ce9`. v020 = tag `v0.2.0`, m1 = `e25fdc1`, m2 = `2ac8ce9`.

CPU: AMD EPYC 7763 64-Core Processor · x64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | Δ m2 vs v020 | Δ m2 vs m1 |
|---|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 148 <sub>148–148</sub> | 153 <sub>152–155</sub> | 153 <sub>153–153</sub> | +3.5% | -0.1% |
| CPU a riposo (%) | 0.3 <sub>0.3–0.4</sub> | 0.2 <sub>0.1–0.2</sub> | 0.2 <sub>0.2–0.2</sub> | -33.3% | +0.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.4 <sub>1.7–2.5</sub> | 2.5 <sub>1.7–2.6</sub> | 2.6 <sub>2.2–2.8</sub> | +8.3% | +4.0% |
| Latenza a 20 eventi/s, p95 (ms) | 3.4 <sub>2.6–3.7</sub> | 3.6 <sub>2.6–3.9</sub> | 3.8 <sub>3.0–4.6</sub> | +11.8% | +5.6% |
| Raffica 100: eventi/s | 682 <sub>669–715</sub> | 751 <sub>680–811</sub> | 694 <sub>630–776</sub> | +1.8% | -7.6% |
| Raffica 300: eventi/s | 825 <sub>807–869</sub> | 822 <sub>756–861</sub> | 792 <sub>716–844</sub> | -4.0% | -3.6% |
| Raffica 1000: eventi/s | 1029 <sub>987–1051</sub> | 1009 <sub>955–1057</sub> | 988 <sub>963–1011</sub> | -4.0% | -2.1% |
| Raffica 5000: eventi/s | 1080 <sub>1035–1127</sub> | 1074 <sub>1017–1114</sub> | 1069 <sub>981–1129</sub> | -1.0% | -0.5% |
| Raffica 100: latenza p95 (ms) | 129 <sub>125–130</sub> | 113 <sub>107–128</sub> | 124 <sub>112–130</sub> | -3.4% | +9.8% |
| Raffica 300: latenza p95 (ms) | 220 <sub>207–225</sub> | 225 <sub>215–236</sub> | 230 <sub>214–256</sub> | +4.5% | +2.0% |
| Raffica 1000: latenza p95 (ms) | 491 <sub>485–510</sub> | 504 <sub>498–541</sub> | 511 <sub>504–534</sub> | +4.1% | +1.3% |
| Raffica 5000: latenza p95 (ms) | 2252 <sub>2129–2285</sub> | 2293 <sub>2138–2444</sub> | 2233 <sub>2131–2475</sub> | -0.8% | -2.6% |
| Raffica 100: RAM di picco (MB) | 151 <sub>151–151</sub> | 155 <sub>154–157</sub> | 155 <sub>154–155</sub> | +2.6% | -0.1% |
| Raffica 300: RAM di picco (MB) | 163 <sub>162–164</sub> | 168 <sub>167–169</sub> | 168 <sub>167–168</sub> | +2.8% | -0.1% |
| Raffica 1000: RAM di picco (MB) | 176 <sub>175–182</sub> | 187 <sub>178–190</sub> | 190 <sub>186–192</sub> | +8.0% | +1.6% |
| Raffica 5000: RAM di picco (MB) | 199 <sub>195–199</sub> | 203 <sub>202–205</sub> | 203 <sub>201–204</sub> | +2.1% | -0.1% |
| RAM dopo le raffiche (MB) | 195 <sub>195–199</sub> | 203 <sub>202–205</sub> | 203 <sub>201–204</sub> | +3.8% | -0.1% |
| Recupero di 1000 eventi persi (ms) | 34.0 <sub>30.0–41.0</sub> | 32.0 <sub>31.0–41.0</sub> | 33.0 <sub>31.0–39.0</sub> | -2.9% | +3.1% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | Δ m2 vs v020 | Δ m2 vs m1 |
|---|---:|---:|---:|---:|---:|
| Esecuzioni/s | 500 <sub>493–516</sub> | 474 <sub>470–496</sub> | 471 <sub>458–496</sub> | -5.8% | -0.7% |
| Tempo totale per 1000 esecuzioni (ms) | 2002 <sub>1938–2029</sub> | 2110 <sub>2017–2126</sub> | 2125 <sub>2016–2182</sub> | +6.1% | +0.7% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 147 <sub>147–147</sub> | 153 <sub>152–155</sub> | 152 <sub>152–153</sub> | +3.5% | -0.3% |
| RAM di picco sotto carico (MB) | 186 <sub>182–192</sub> | 191 <sub>188–192</sub> | 192 <sub>186–192</sub> | +2.8% | +0.2% |
| RAM dopo il carico (MB) | 186 <sub>182–192</sub> | 191 <sub>188–192</sub> | 192 <sub>186–192</sub> | +2.8% | +0.1% |

Eventi persi o duplicati (Event Bus): nessuno · Esecuzioni perse, fallite o duplicate (automazione): nessuna


## Aggiornamento 0.2.0 → M2 e rollback (processi locali, stesso runner)

```
— 0.2.0: dati di partenza
✓ 0.2.0: 2 azioni con trigger e rami annidati, coda in pausa con 3 esecuzioni in attesa, globale e contatore (10 migrazioni)
— candidata: aggiornamento (migrazioni con copia automatica)
✓ migrazioni: 3 nuove applicate (automation/0003_priority_trace, automation/0004_versions_drafts_templates, core/0010_module_settings), nessuna persa
✓ integrità del database: ok
✓ dopo l’aggiornamento: azioni, sub-action annidate e trigger identici a prima dell'aggiornamento
✓ azioni della 0.2.0: priorità predefinita 50
✓ globale e contatore invariati
✓ 3 esecuzioni ancora in attesa nella coda in pausa
✓ esecuzioni in attesa riprese dopo l’aggiornamento: completate, con priorità e traccia
✓ versioni: la prima conserva l’azione della 0.2.0, poi 2 salvataggi
✓ dati M2 creati: 3 versioni, bozza, macro con azione che la chiama, template utente, duplicato, esportazione
Fase upgraded superata
✓ copia pre-migration: backups/pre-migration-2026-12-01T10-29-28-735Z.db
— candidata: riavvio
✓ dopo il riavvio: azione modificata, 3 versioni, bozza, macro, template e duplicato presenti; la macro si esegue
Fase restarted superata
— rollback, passo 1: la 0.2.0 sul database migrato
✓ la 0.2.0 si rifiuta di partire sul database migrato (uscita 1); file del database identico (sha256), nessun dato nel WAL
— rollback, passo 2: copia pre-migration (ROLLBACK.md, punto B)
✓ database della 0.2.0: stesse migrazioni di prima dell’aggiornamento
✓ dopo il rollback: azioni, sub-action annidate e trigger identici a prima dell'aggiornamento
✓ globale, contatore, coda in pausa e 3 esecuzioni in attesa come prima dell’aggiornamento
✓ atteso: le aggiunte fatte dopo l’aggiornamento (versioni, bozza, macro, template) non sono nella copia pre-migration
✓ esportazione con macro: rifiutata dalla 0.2.0 senza scrivere nulla (Tipo di sub-action sconosciuto: core.call_macro)
✓ esportazione con soli tipi della 0.2.0: reimportata nella 0.2.0 dopo il rollback (lavoro fatto sulla candidata recuperato)
Fase rolled-back superata
Aggiornamento e rollback locali superati
```
