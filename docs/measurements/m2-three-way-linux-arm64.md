# M2: 0.2.0, M1 e M2 sulla stessa macchina (Linux arm64)

Run [46624245253](https://github.com/MichaelPiu/StreamForge/actions/runs/46624245253), `perf-compare.yml`, commit `2ac8ce9`. v020 = tag `v0.2.0`, m1 = `e25fdc1`, m2 = `2ac8ce9`.

CPU: unknown · arm64 · Node v26.13.1 · 5 ripetizioni per build, ordine ruotato a ogni giro

**Event Bus, overlay, RAM** (measure.mjs)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | Δ m2 vs v020 | Δ m2 vs m1 |
|---|---:|---:|---:|---:|---:|
| RAM a riposo, RSS (MB) | 145 <sub>141–145</sub> | 151 <sub>150–151</sub> | 151 <sub>150–153</sub> | +4.1% | +0.1% |
| CPU a riposo (%) | 0.1 <sub>0.1–0.1</sub> | 0.1 <sub>0.1–0.2</sub> | 0.2 <sub>0.1–0.2</sub> | +100.0% | +100.0% |
| Latenza a 20 eventi/s, p50 (ms) | 2.5 <sub>2.2–2.7</sub> | 2.5 <sub>2.3–2.8</sub> | 2.4 <sub>2.1–2.8</sub> | -4.0% | -4.0% |
| Latenza a 20 eventi/s, p95 (ms) | 3.6 <sub>2.9–4.0</sub> | 3.7 <sub>3.1–4.1</sub> | 3.4 <sub>3.0–3.9</sub> | -5.6% | -8.1% |
| Raffica 100: eventi/s | 574 <sub>531–589</sub> | 569 <sub>524–587</sub> | 584 <sub>536–608</sub> | +1.7% | +2.6% |
| Raffica 300: eventi/s | 677 <sub>587–697</sub> | 603 <sub>493–665</sub> | 658 <sub>586–685</sub> | -2.8% | +9.1% |
| Raffica 1000: eventi/s | 709 <sub>670–725</sub> | 700 <sub>655–707</sub> | 700 <sub>659–722</sub> | -1.3% | +0.0% |
| Raffica 5000: eventi/s | 707 <sub>700–765</sub> | 744 <sub>698–746</sub> | 745 <sub>696–755</sub> | +5.4% | +0.1% |
| Raffica 100: latenza p95 (ms) | 163 <sub>143–170</sub> | 161 <sub>157–172</sub> | 159 <sub>154–176</sub> | -2.3% | -1.1% |
| Raffica 300: latenza p95 (ms) | 265 <sub>245–295</sub> | 294 <sub>264–405</sub> | 267 <sub>256–294</sub> | +0.8% | -9.3% |
| Raffica 1000: latenza p95 (ms) | 735 <sub>717–763</sub> | 737 <sub>725–783</sub> | 729 <sub>717–783</sub> | -0.8% | -1.1% |
| Raffica 5000: latenza p95 (ms) | 3522 <sub>3331–3837</sub> | 3412 <sub>3340–3531</sub> | 3392 <sub>3323–3580</sub> | -3.7% | -0.6% |
| Raffica 100: RAM di picco (MB) | 148 <sub>147–148</sub> | 152 <sub>152–153</sub> | 152 <sub>152–155</sub> | +3.0% | +0.0% |
| Raffica 300: RAM di picco (MB) | 159 <sub>158–164</sub> | 165 <sub>165–166</sub> | 166 <sub>165–167</sub> | +4.2% | +0.2% |
| Raffica 1000: RAM di picco (MB) | 172 <sub>170–176</sub> | 186 <sub>176–187</sub> | 189 <sub>185–191</sub> | +9.7% | +1.7% |
| Raffica 5000: RAM di picco (MB) | 195 <sub>194–196</sub> | 201 <sub>201–203</sub> | 201 <sub>199–201</sub> | +3.1% | -0.4% |
| RAM dopo le raffiche (MB) | 194 <sub>192–195</sub> | 200 <sub>199–201</sub> | 200 <sub>199–200</sub> | +2.7% | -0.2% |
| Recupero di 1000 eventi persi (ms) | 31.0 <sub>29.0–32.0</sub> | 30.0 <sub>29.0–31.0</sub> | 30.0 <sub>28.0–32.0</sub> | -3.2% | +0.0% |

**Motore di automazione** (measure-automation.mjs: 1000 eventi follow, 106 passi per esecuzione)

| Misura (mediana di 5, min–max) | v020 | m1 | m2 | Δ m2 vs v020 | Δ m2 vs m1 |
|---|---:|---:|---:|---:|---:|
| Esecuzioni/s | 379 <sub>375–404</sub> | 398 <sub>372–410</sub> | 381 <sub>346–390</sub> | +0.5% | -4.1% |
| Tempo totale per 1000 esecuzioni (ms) | 2637 <sub>2474–2670</sub> | 2515 <sub>2439–2692</sub> | 2624 <sub>2567–2889</sub> | -0.5% | +4.3% |
| Durata esecuzione p50 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Durata esecuzione p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| Attesa in coda p50 (ms) | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | 0.0 <sub>0.0–0.0</sub> | — | — |
| Attesa in coda p95 (ms) | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | 1.0 <sub>1.0–1.0</sub> | +0.0% | +0.0% |
| RAM a riposo con l’azione caricata (MB) | 145 <sub>144–145</sub> | 151 <sub>150–151</sub> | 151 <sub>150–153</sub> | +4.0% | -0.3% |
| RAM di picco sotto carico (MB) | 185 <sub>185–186</sub> | 189 <sub>185–189</sub> | 189 <sub>188–192</sub> | +2.2% | +0.3% |
| RAM dopo il carico (MB) | 185 <sub>185–186</sub> | 189 <sub>185–189</sub> | 189 <sub>188–192</sub> | +2.2% | +0.3% |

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
✓ copia pre-migration: backups/pre-migration-2026-12-01T10-30-13-799Z.db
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
