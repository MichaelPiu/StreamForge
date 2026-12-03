# Release 0.3.0 — Release Readiness Audit (bozza)

> **Stato: BOZZA, audit concluso, in attesa della decisione del proprietario.** Questo documento non autorizza nulla: build definitiva, pubblicazione su GHCR, modifiche allo store, tag e release restano decisioni esclusive del proprietario.
>
> - **Commit di riferimento dell'audit:** codice `b4fd8bf` (ultimo commit che cambia codice), documentazione `a0350b5` più il commit che aggiunge questo file. Branch `milestone/platform-expansion`, creato da `main` @ `7e69a36` (= 0.2.0 pubblicata più i report).
> - **Autorizzazione:** Release Readiness Audit del 2026-12-02. M6 non è iniziata; nessuna funzione aggiunta; nessuna immagine, tag, release o pacchetto pubblicato; store non toccato; nessun segreto usato.
> - **Raccomandazione (§ 7): NON ANCORA PRONTA** per la preparazione finale. Restano blocchi di codice (R1, R5), di documentazione (R2, guide utente, piano R3/R4) e una decisione di perimetro (§ 4, B0).

Ogni prova indica la sua classe:

| Classe | Significato |
|---|---|
| **automatica** | test vitest o Playwright, o script, eseguiti in CI o in locale contro il server reale |
| **simulata** | con eventi di piattaforma simulati, server finti o client finti (nessun Twitch, YouTube, OBS reale) |
| **reale (container)** | umbrelOS 2.0.2 in container sui runner nativi amd64 e arm64: sistema reale, hardware virtuale |
| **reale (hardware/servizio)** | sul Mac Pro, in OBS, su Twitch/YouTube reali, dallo store reale |
| **non eseguita** | nessuna prova; chi la esegue e come |

---

## 1. Verifica del codice

| Controllo | Esito | Prova |
|---|---|---|
| Commit approvati presenti | ✅ tutti antenati di `a0350b5`: base `7e69a36`; M1 → M2 `2ac8ce9`, `be1fa75`; M3 `a28e495`, `b500740`, `87b4631`; M4 `7b23725`, `0d08fa7`, `8f815c1`; M5 architettura `f0b820c`, codice `65bd256`, report `b4a86e1`; D-57 `b4fd8bf`, documenti `a0350b5` | `git merge-base --is-ancestor` |
| Working tree | ✅ pulito; branch locale = `origin/milestone/platform-expansion`; nessuno stash | `git status` |
| Storia | ✅ 58 commit da `7e69a36`, tutti con autore `MichaelPiu <…@users.noreply.github.com>`; nessun commit di merge estraneo | `git log` |
| Codice sperimentale o incompleto | ✅ nessun `TODO`/`FIXME`/`HACK` nel codice (le due occorrenze di `XXXXX` sono il formato della recovery key); nessun `console.log` nel codice delle app; nessun test `.only`/`.skip`/`.todo` | `git grep` |
| Test e controlli rimossi | ✅ nessuno (363 → 370 test vitest con D-57) | report M1–M5 |
| Versioni | ⚠️ tutti i `package.json` e `umbrel-app.yml` dicono ancora `0.2.0`: corretto finché non si prepara la release (checklist § 5, passo 2) | file |
| Coerenza dei documenti | ⚠️ **lacune trovate:** il CHANGELOG non aveva le sezioni M4 e M5 (**aggiunte in questo audit**, solo testo); README, FEATURE_MATRIX, DATABASE_SCHEMA, API_INTEGRATIONS, UMBREL_INSTALL, SECURITY_PLAN e la descrizione in `umbrel-app.yml` descrivono ancora la 0.2.0 (nessuna menzione delle tabelle `creator_*`, `points_ledger`, soundboard, `module_settings`, dei moduli e dei permessi nuovi) → blocco B4 | `grep` sui documenti |
| Dipendenze | ⚠️ `npm audit --omit=dev`: **0 vulnerabilità** nelle dipendenze di produzione. Tutte le dipendenze: 1 critica in `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, solo Windows, file batch), arriva da `eslint` (sviluppo), non è nell'immagine → non bloccante; aggiornamento della dipendenza di sviluppo nella preparazione finale | `npm audit` |

---

## 2. Inventario del backlog e dei problemi noti

Classificazione: **B** = bloccante per la 0.3.0 · **D** = non bloccante, da documentare nelle note di rilascio · **R** = rinviabile a una versione successiva. Per le voci "B" la colonna dice che cosa le chiude. Nessuna verifica è chiusa senza prova.

### 2.1 Backlog di rilascio R1–R5 (roadmap § 9: "vanno chiuse prima della release 0.3.0")

| # | Voce | Stato verificato oggi | Classe | Si chiude con |
|---|---|---|---|---|
| R1 | Esportazione delle automazioni compatibile con la 0.2.0 | **aperta, analizzata.** `POST /api/v1/automation/export` produce sempre `version: 1` senza controlli. Nella 0.2.0: 25 tipi di sub-action e 11 di trigger nuovi → **rifiuto del file intero** (verificato in umbrelOS container); macro, `priority`, cooldown → **persi in silenzio**; `chat.timeout/ban/delete_message` con `platform: youtube` → **eseguiti su Twitch** (verificato leggendo il codice del tag). Import nella 0.3.0 di file della 0.2.0: compatibile, unica differenza la piattaforma `source` | **B** | proposta in [RELEASE_0.3.0_R1_R2_PROPOSAL.md](RELEASE_0.3.0_R1_R2_PROPOSAL.md) § R1; **implementazione solo dopo la tua approvazione** |
| R2 | ROLLBACK.md: il rollback riporta il database a prima dell'aggiornamento e fa perdere ciò che è stato creato dopo | **aperta, analizzata.** ROLLBACK.md descrive solo 0.2.0 → 0.1.0. Il percorso con la copia `pre-migration` è verificato in umbrelOS container (run 46934326620). Non verificati: ripristino da `.sfbak` dentro il rollback, rotazione della master key dopo l'aggiornamento, copia `pre-migration` mancante | **B** | testo e test proposti in [RELEASE_0.3.0_R1_R2_PROPOSAL.md](RELEASE_0.3.0_R1_R2_PROPOSAL.md) § R2 (sostituisce la bozza § 6.2) |
| R3 | Piano scritto dei test reali OBS, Twitch, YouTube, programma musicale | **aperta** (il piano non esiste come documento; ci sono solo gli elenchi nei report) | **B** (il piano) / **D** (l'esecuzione) | bozza in § 6.3, da approvare; l'esecuzione resta del proprietario e, finché non avviene, le funzioni restano "non verificate" nelle note |
| R4 | Piano scritto della validazione su umbrelOS reale e Mac Pro | **aperta.** Anche il collaudo della **0.2.0** sul Mac Pro è ancora "IN CORSO" senza risultati ([MACPRO_REAL_HARDWARE_TEST.md](MACPRO_REAL_HARDWARE_TEST.md)) | **B** (il piano) / vedi § 7 per l'esecuzione | bozza in § 6.3; raccomando di eseguirlo prima dell'aggiornamento dello store |
| R5 | Test nel browser dell'editor visuale delle automazioni | **aperta.** Playwright c'è (M5), ma nessun test apre l'editor | **B** | test Playwright in CI (nessuna funzione nuova): apertura, conversione andata e ritorno, Prova in simulazione senza richieste esterne |

### 2.2 Verifiche reali (mai eseguite)

| Voce | Milestone | Classe | Nota |
|---|---|---|---|
| Twitch reale: moderazione (scope `moderator:manage:warnings`), punti canale → suoni, punti dalla chat, obiettivi da follow/sub/regali/bits | M3, M4, M5 | **D** | note: "provato solo con eventi simulati" |
| YouTube reale: chat, Super Chat, abbonamenti, moderazione, consumo di quota | M3, M5 | **D** | modulo spento di default; note come sopra |
| OBS reale: template, fotogrammi chiave, numeri animati, `glass-reflection`, audio della soundboard | M4, M5 | **D** | Chromium ≠ CEF di OBS (D-52) |
| Programma musicale reale → Now Playing (API esterna o webhook) | M5 | **D** | |
| Widget StreamElements del proprietario con i nuovi eventi dello shim | M5 | **D** | |
| Soundboard web via tunnel/reverse proxy da un'altra rete | M4 | **D**, a condizione che resti spenta e che la guida non ne proponga l'esposizione (S1–S5, § 2.4) | |
| Falsi positivi della moderazione su chat reale | M3 | **D** | la moderazione parte in osservazione |
| **umbrelOS sul Mac Pro reale:** installazione, aggiornamento 0.2.0 → 0.3.0, riavvio, rollback | R4 | **B consigliato** per l'aggiornamento dello store (decisione tua, § 7) | in container è verificato su amd64 e arm64; su hardware reale mai, nemmeno per la 0.2.0 |
| Aggiornamento tramite Community App Store | R4 | si può verificare solo **dopo** la pubblicazione: passo della checklist (§ 5, passo 11), non un prerequisito | |

### 2.3 Funzioni rinviate

| Funzione | Decisione | Classe |
|---|---|---|
| Quiz e trivia, sfide, battaglie di squadra, audio ducking, pacchetti audio aggiuntivi | M4, Q5 / D-45 | **R** (note: "non incluse") |
| Contest completo e contest ridotto | D-51, D-56 | **R** |
| Pagina mance | C4 | **R** |
| Kick | M3 | **R** |
| M6 (Control Room, controller, Smart Environment), M7 (Analytics, AI, plugin) | roadmap § 4 | **R**, salvo diversa decisione (B0) |
| M8 (audit di sicurezza completo, confronti di parità, documenti, migrazioni) | roadmap § 4 | vedi B0 e B5: alcune sue parti servono comunque alla release |

### 2.4 Problemi noti

| Area | Problema | Classe | Prova |
|---|---|---|---|
| Sicurezza | Soundboard web remota: S1–S5 (proxy fidati, identità del client, limite per spettatore, spoofing di `X-Forwarded-For`, separazione dalle API amministrative) non verificati end-to-end. La funzione è **spenta di default** e non crea link senza URL pubblico | **D** se resta spenta e la guida non propone l'esposizione; **B** per qualunque guida all'esposizione | codice; test di `TRUST_PROXY` solo per l'origine (`auth.test.ts`) |
| Sicurezza | Nessuna revisione di sicurezza complessiva delle superfici nuove M1–M5 (chiavi API `creator:*`, webhook, OAuth YouTube, soundboard web, moderazione, plugin di dashboard). Ogni milestone ha test propri; manca il documento d'insieme previsto da M8 | **B** (B5) | — |
| Sicurezza | `cross-spawn` (sviluppo, Windows) | **D** → aggiornare in preparazione finale | `npm audit` |
| Prestazioni | Community: p99 per messaggio 2–14 ms sui runner contro l'obiettivo 0,1 ms (deviazione accettata) | **D** | M4_REPORT § 4.3 |
| Prestazioni | RAM per modulo Community+Soundboard: +1,4 / +2,7 MB sui runner, +4,7 MB sul Mac contro +2 MB (deviazione accettata) | **D** | M4_REPORT § 4.3 |
| Prestazioni | Coda del checkpoint WAL: ~0,6% degli eventi Creator sopra 1 ms; ottimizzazione rinviata a M8 (Q4) | **D** / **R** | M5_REPORT § 4.4 |
| Prestazioni | JS della dashboard al primo caricamento 293,6 kB contro l'obiettivo di roadmap ≤ 250 kB (91 kB compressi), documentato in M1 | **D** | six-way M5 |
| Prestazioni | Soak in CI di 10 minuti, non 30 come previsto in roadmap § 3.3 | **D** | `ci.yml` |
| Accessibilità | Gli interruttori di selezione nella pagina Import/Export non hanno un nome accessibile proprio | **D** (piccola correzione possibile nella preparazione finale, se autorizzata) | M5_REPORT § 8 |
| Accessibilità | Nessun controllo automatico di accessibilità (axe o simili) sulla dashboard | **D** | — |
| Compatibilità | Esportazione automazioni → 0.2.0 (= R1) | **B** | sopra |
| Compatibilità | `.sf-overlay` → 0.2.0: perdite dichiarate e confermate | ✅ chiuso | M5 § 1 |
| Compatibilità | Shim StreamElements: `delete-message(s)` e `alertService:toggleSound` non supportati (segnalati in revisione) | **D** | D-53 |
| Compatibilità | Chromium ≠ OBS CEF | **D** | D-52 |
| Compatibilità | La classifica "live" parte dall'ora d'inizio della live | **D** | D-48 |
| Compatibilità | `chat.timeout`, `chat.ban`, `chat.delete_message` senza piattaforma esplicita agiscono sulla piattaforma dell'evento (`source`); nella 0.2.0 andavano sempre a Twitch. Vale per i database aggiornati e per i file importati dalla 0.2.0 | **D** (note di rilascio) | M3_REPORT; analisi R1 |

---

## 3. Matrice di release readiness

Riferimento: codice `b4fd8bf` (= codice di `a0350b5`). "Ultima prova" indica il commit su cui la prova è stata eseguita.

| Area | Che cosa | Classe | Ultima prova | Esito | Manca |
|---|---|---|---|---|---|
| **Test automatici** | 370 vitest (server, moduli M1–M5, sicurezza, backup, migrazioni) | automatica | CI 46932463294 su `b4fd8bf` | ✅ 370/370 su Node 26.13.1 e 26.0.0 | R5 (editor) |
| **Regressioni nel browser** | 13 Playwright per architettura: 41 template contro le immagini di riferimento, widget, animazioni, shim SE, esportazione `.sf-overlay` end-to-end | automatica (Chromium) | CI 46932463294 | ✅ amd64 e arm64; 41 immagini invariate in modalità confronto | OBS reale |
| **Lint e typecheck** | ESLint, `tsc` | automatica | CI 46932463294 | ✅ | — |
| **Docker amd64 / arm64** | build dell'immagine, smoke test, persistenza, riavvio, arresto pulito (`container-test.sh`, dati vuoti = installazione pulita in container) | automatica, runner nativi | CI 46932463294 | ✅ / ✅, **nessuna pubblicazione** | build multi-arch di release (§ 5) |
| **Node 26** | minimo `>=26.0.0` (`engines`), CI su 26.0.0 e 26.13.1 | automatica | CI 46932463294 | ✅ | — |
| **Migrazioni SQLite** | solo additive; copia `pre-migration` automatica; una versione vecchia si ferma su un database più recente; dati 0.2.0 popolati → 0.3.0 | automatica + reale (container) | vitest (`core.test.ts`, test M1–M5); `upgrade-local.mjs` nel confronto prestazioni; umbrel-update 46934326620 | ✅ (8 migrazioni additive dalla 0.2.0: `automation/0003…0005`, `community/0001`, `core/0010`, `creator/0001`, `moderation/0001`, `soundboard/0001`) | Mac Pro reale |
| **WAL** | modalità WAL, checkpoint, ripristino concorrente | automatica | `restore-concurrency.test.ts`; `measure-creator.mjs` | ✅; coda del checkpoint nota (§ 2.4) | ottimizzazione M8 |
| **Cifratura e recovery key** | segreti cifrati, recovery key (formato, conferma, ripristino su altro server), token YouTube cifrati | automatica | `keys.test.ts`, `backup.test.ts`, `m3-youtube.test.ts` su `b4fd8bf` | ✅ | — (nessuna recovery key reale usata in questo audit) |
| **Installazione pulita** | server su dati vuoti; container su dati vuoti | automatica | vitest; `container-test.sh` | ✅ | **installazione pulita della 0.3.0 dentro umbrelOS:** `umbrel-e2e.yml` prova solo la versione pubblicata nello store, quindi si esegue dopo la pubblicazione (§ 5, passo 9) |
| **Upgrade da 0.2.0** | 0.2.0 dallo store in umbrelOS 2.0.2 → build del branch; dati di tutte le milestone; riavvio | reale (container) | umbrel-update 46934326620 su `a0350b5` | ✅ amd64 e arm64 (§ 3.1) | Mac Pro reale; store reale |
| **Rollback e ripristino backup** | ritorno al pacchetto 0.2.0, la 0.2.0 rifiuta il database migrato senza modificarlo, ripristino della copia `pre-migration`; ripristino `.sfbak` con `pre-restore` | reale (container) + automatica | umbrel-update 46934326620; `backup.test.ts`, `restore-concurrency.test.ts` | ✅ amd64 e arm64: la 0.2.0 si ferma sul database migrato senza modificarlo; copia `pre-migration` ripristinata; dati, smoke e gateway ok | R2 provato (D-60, umbrel-update 46939942982: `.sfbak` dopo il rollback e copia mancante; vitest: rotazione chiave, recovery key sostituita); rollback dall'interfaccia di Umbrel mai verificato |
| **Moduli disabilitati** | modulo spento = nessuna rotta, sottoscrittore, timer, compito; dati conservati; sotto-azioni non disponibili | automatica | `m1-core`, `m3-moderation`, `m4-integration`, `m5-creator` | ✅; RAM per modulo misurata in CI | — |
| **Compatibilità `.sf-overlay`** | ogni funzione M5 contro il validatore reale della 0.2.0; perdite dichiarate, conferma obbligatoria, 409 senza file; import nella 0.2.0 in umbrelOS | automatica + reale (container) | `m5-overlay.test.ts`; umbrel-update | ✅ | — |
| **Compatibilità automazioni → 0.2.0** | R1 (D-59): controllo, esportazione per 0.2.0 con conferma, completa `version: 2` | reale (container) + automatica | umbrel-update 46939942982 e CI 46939994608 su `1f39da8` | ✅ amd64 e arm64: v2 rifiutata senza scritture, file per 0.2.0 importato identico, esclusioni elencate | — |
| **Automazioni 0.2.0 → 0.3.0** | file esportato dalla 0.2.0 vera importato nella 0.3.0; moderazione senza piattaforma fissata su Twitch | reale (container) + automatica | umbrel-update 46939942982; `r1-automation-compat.test.ts` | ✅ | — |
| **Prestazioni e memoria** | confronto a sei (0.2.0, M1…M5) su amd64 e arm64, 5 ripetizioni; benchmark Creator e Community; RAM per modulo; soak 10 min | automatica (runner) | six-way 46754072031 su `65bd256`; confronto 46932390976 su `b4fd8bf` | ✅ RAM a riposo 156 / 153 MB (obiettivo ≤ 160), p95 a 20 eventi/s 3,1 / 3,5 ms (≤ 3,5); su `b4fd8bf` (D-57): RAM a riposo 156 / 153 MB, p95 3,4 / 3,4 ms, invariati rispetto a M5 (§ 3.1) | Mac Pro reale; deviazioni M4 accettate (§ 2.4) |
| **Sicurezza API** | permessi per rotta e ruoli, CSRF e origine, chiavi API con scope, token dei webhook e degli overlay, revisione dei pacchetti importati, audit | automatica | `auth.test.ts`, `security-import.test.ts`, `m1-core.test.ts`, test di permesso M2–M5 | ✅ | revisione d'insieme (B5) |
| **SSRF** | richieste in uscita centralizzate: IP privati, DNS rebinding, redirect, limiti | automatica | `m1-core.test.ts`, `m3-moderation.test.ts` | ✅ | — |
| **Proxy fidati** | `TRUST_PROXY` vuoto = nessuno; con `TRUST_PROXY` l'origine segue `X-Forwarded-Host` solo dal proxy fidato | automatica | `auth.test.ts` | ✅ per l'origine | S1–S5 per la soundboard web (spenta) |
| **Documentazione Umbrel** | UMBREL_INSTALL, ROLLBACK, `umbrel-app.yml` (versione, descrizione, note di rilascio), compose con tag + digest | — | — | ❌ ferma alla 0.2.0 | B2, B4; digest noti solo dopo la build di release |
| **Linter Umbrel** | `getumbrel/umbrel-apps` lint con `--check-images` | automatica | solo sulla 0.2.0 pubblicata (`verify-public.yml`) | — | dopo la pubblicazione (§ 5, passo 8) |


### 3.1 Esiti dei workflow conclusi durante l'audit

| Run | Workflow | Commit | Job e runner | Esito |
|---|---|---|---|---|
| 46934326620 | `umbrel-update.yml` (dispatch, `from_version=0.2.0`) | `a0350b5` | «0.2.0 → candidata, rollback (amd64)», job 143651654751, `ubuntu-24.04`; «… (arm64)», job 143651654655, `ubuntu-24.04-arm` | ✅ / ✅. Tutti i passi verdi: umbrelOS 2.0.2 in container; 0.2.0 dallo store pubblico; dati scritti con la 0.2.0; aggiornamento alla candidata con `umbreld`; dati, migrazione, routing, overlay, API esterne; riavvio; rollback passo 1 (la 0.2.0 si ferma sul database migrato e non lo modifica); rollback passo 2 (copia `pre-migration`, dati di prima, smoke, gateway). Classe: **reale (container)** |
| 46932390976 | `perf-compare.yml` (push) | `b4fd8bf` | «0.2.0 / M1 / M2 / M3 / M4 / commit (amd64)», job 143644513122, `ubuntu-24.04`; «… (arm64)», job 143644512567, `ubuntu-24.04-arm` | ✅ / ✅. 5 ripetizioni. Commit contro 0.2.0: RAM a riposo **156 MB** (+5,4%) amd64 / **153 MB** (+5,5%) arm64, obiettivo ≤ 160; p95 a 20 eventi/s **3,4 / 3,4 ms**, obiettivo ≤ 3,5; raffica 1000 p95 505 / 706 ms (−0,3% / −3,1% contro M4). Benchmark Creator a 5 giri completato. Aggiornamento e rollback locali: 8 migrazioni applicate, nessuna persa; Creator spento dopo l'aggiornamento; dopo il rollback azioni, sub-action e trigger identici; esportazione con soli tipi della 0.2.0 reimportata nella 0.2.0. Classe: **automatica (runner)** |
| 46932463294 | `ci.yml` (push) | `b4fd8bf` | 8 job, amd64 e arm64 | ✅ (già in § 3) |

---

## 4. Blocchi aperti

| # | Blocco | Tipo | Chi | Che cosa serve |
|---|---|---|---|---|
| **B0** | **Perimetro della 0.3.0.** La roadmap prevede la release dopo M8 (fase 20); oggi sono fatte M1–M5. Va deciso se la 0.3.0 contiene M1–M5 e quali parti di M8 servono comunque (revisione di sicurezza, documenti, migrazioni) | decisione | proprietario | decisione scritta in DECISIONS.md |
| **B1** | R1 — esportazione delle automazioni verso 0.2.0 | codice + test | autorizzazione del proprietario, poi Claude | § 2.1 |
| **B2** | R2 — ROLLBACK.md e note di rilascio per 0.3.0 → 0.2.0 | documentazione | Claude (bozza § 6.2) | approvazione del testo |
| **B3** | R3/R4 — piani scritti dei test reali | documentazione | Claude (bozza § 6.3) | approvazione dei piani |
| **B4** | Documenti utente e Umbrel fermi alla 0.2.0 (README, FEATURE_MATRIX, DATABASE_SCHEMA, API_INTEGRATIONS, UMBREL_INSTALL, SECURITY_PLAN, descrizione e `releaseNotes` di `umbrel-app.yml`) | documentazione | Claude | aggiornamento e revisione |
| **B5** | Revisione di sicurezza d'insieme delle superfici M1–M5 (documento tipo SECURITY_REVIEW) | analisi + eventuali test | Claude, autorizzazione del proprietario | documento; i difetti trovati si segnalano prima di correggerli |
| **B6** | R5 — test Playwright dell'editor visuale | test | autorizzazione del proprietario | test verdi in CI su amd64 e arm64 |
| (B7) | Collaudo reale su umbrelOS/Mac Pro (R4, esecuzione) | prova reale | proprietario | **consigliato** prima dell'aggiornamento dello store; la decisione è tua |

---

## 5. Checklist finale pre-release e piano di build e pubblicazione (bozza)

Ogni passo con "▶" richiede la tua autorizzazione esplicita al momento. Nulla di questo è stato eseguito.

**A. Preparazione (sul branch, nessuna pubblicazione)**
1. Blocchi B0–B6 chiusi, con le prove nel documento; B7 deciso.
2. Numero di versione `0.3.0` in tutti i `package.json`, `package-lock.json` e in `umbrel-app.yml` (`version`, `releaseNotes`, descrizione); CHANGELOG `[0.3.0] — data`. Nessun digest nel compose finché l'immagine non esiste.
3. Aggiornamento della dipendenza di sviluppo `cross-spawn` (via eslint) se disponibile; `npm audit --omit=dev` = 0.
4. CI completa sul commit candidato (modalità confronto, nessun aggiornamento delle immagini di riferimento), confronto a sei, `umbrel-update.yml` con `from_version=0.2.0` su amd64 e arm64. Tutto sullo **stesso** commit.
5. Report di release in bozza (commit, run, misure, verifiche reali mancanti).

**B. Integrazione**
6. ▶ Merge di `milestone/platform-expansion` in `main` (pull request, nessun force push); CI verde su `main` con build amd64 e arm64.

**C. Pubblicazione (stessa sequenza verificata per la 0.2.0, roadmap § 5)**
7. ▶ `release-image.yml` con `version=0.3.0`, prima `publish=false` (prova), poi `publish=true` e `confirm=PUBBLICA PUBBLICA`: tag immutabile, indice multi-arch, digest registrato in GHCR.md. Il workflow rifiuta un tag esistente; **la 0.2.0 resta intatta** con il suo digest `sha256:9822d740…`.
8. ▶ `verify-public.yml` con il digest: pull anonimo amd64 e arm64, linter Umbrel con `--check-images`. `latest` non si usa come riferimento.
9. ▶ Compose con `0.3.0@sha256:<digest>`; `umbrel-update.yml` con l'immagine pubblicata (0.2.0 → 0.3.0 → rollback) e `umbrel-e2e.yml` (installazione pulita dallo store di prova) su amd64 e arm64.
10. ▶ Tag git `v0.3.0` e release GitHub con le note (incluso il testo di R2 e l'elenco "non verificato").
11. ▶ Solo dopo: aggiornamento del Community App Store (commit nel repository dello store). Verifica dell'aggiornamento dallo store reale (R4).
12. ▶ Eventuale `promote-latest.yml` (facoltativo, mai usato come riferimento di deployment).

---

## 6. Piano di rollback e recovery (bozza)

### 6.1 Principi (invariati dalla 0.2.0, verificati in container)
- Le immagini pubblicate non si sovrascrivono; il compose usa tag **e** digest. La 0.2.0 si recupera sempre con `sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`.
- Prima di ogni migrazione la 0.3.0 salva `data/backups/pre-migration-<data>.db`.
- La 0.2.0 **non parte** su un database migrato dalla 0.3.0 e non lo modifica (verificato in umbrelOS container, amd64 e arm64). Al rollback dell'immagine va sempre abbinato il ritorno ai dati di prima.
- Un ripristino conserva i dati sostituiti in `data/backups/pre-restore-<data>/`.

### 6.2 Testo proposto per ROLLBACK.md e note di rilascio (R2) — prima stesura, superata dalla proposta completa in [RELEASE_0.3.0_R1_R2_PROPOSAL.md](RELEASE_0.3.0_R1_R2_PROPOSAL.md) § R2.2
> **Prima di aggiornare alla 0.3.0:** scarica un backup (Sicurezza dati → Scarica backup) e controlla che la recovery key sia confermata.
>
> **Tornare alla 0.2.0 riporta i dati a com'erano prima dell'aggiornamento.** Tutto ciò che hai creato o modificato con la 0.3.0 va perso: versioni e bozze delle azioni, macro, template, regole e registro della moderazione, punti e registro dei movimenti successivi, badge, quest, acquisti, giveaway, suoni e pacchetti della soundboard, obiettivi, supporter, Now Playing e profilo del creator, overlay modificati. Gli eventi ricevuti dopo l'aggiornamento non saranno nella 0.2.0.
>
> Per portare qualcosa nella 0.2.0 prima del rollback: gli overlay si esportano in `.sf-overlay` (la 0.3.0 elenca cosa la 0.2.0 non può mostrare e chiede conferma). *Le automazioni con macro: vedi R1, testo da completare quando R1 è chiuso.*

### 6.3 Piani delle verifiche reali (R3, R4) — bozza da approvare
> Piano completo, con le prove della protezione dai cicli su una chat reale: [REAL_TESTS_PLAN_0.3.0.md](REAL_TESTS_PLAN_0.3.0.md).

Eseguiti dal proprietario nel proprio ambiente; i risultati si registrano come in MACPRO_REAL_HARDWARE_TEST.md (solo quelli riportati dal proprietario; una voce senza esito resta vuota). Nessun segreto si scrive nei documenti o in chat.

| # | Prova | Prerequisiti | Esito atteso |
|---|---|---|---|
| R4-1 | Completare il collaudo 0.2.0 sul Mac Pro (passi 1–6 di MACPRO_REAL_HARDWARE_TEST.md) | Mac Pro con umbrelOS, backup | base reale per il confronto |
| R4-2 | Aggiornamento 0.2.0 → candidata 0.3.0 sul Mac Pro (installazione manuale del pacchetto candidato, metodo A di UMBREL_INSTALL), riavvio | backup `.sfbak`, recovery key confermata | migrazioni ok, dati presenti, moduli nuovi spenti |
| R4-3 | Rollback sul Mac Pro: pacchetto 0.2.0, ripristino della copia `pre-migration` (ROLLBACK § B) | come sopra | 0.2.0 parte con i dati di prima |
| R4-4 | `measure-creator.mjs` e `measure-community.mjs` sul Mac Pro | candidata installata | confronto con i runner |
| R4-5 | Aggiornamento dallo store reale | solo dopo la pubblicazione | aggiornamento proposto da Umbrel e riuscito |
| R3-1 | Twitch: follow, sub, regali, bits → obiettivi; punti canale → suoni; punti dalla chat; moderazione prima in osservazione, poi applicazione | canale Twitch, OAuth esistente | eventi contati una volta; nessuna azione in osservazione |
| R3-2 | YouTube: chat, Super Chat, abbonamenti, moderazione, quota | progetto Google Cloud del proprietario | quota entro il budget impostato |
| R3-3 | OBS: template, fotogrammi chiave, numeri animati, `glass-reflection`, soundboard (volume, sovrapposizione, kill switch) | OBS sul PC, Browser Source | aspetto come nelle immagini di riferimento; nessun salto di fotogrammi visibile |
| R3-4 | Programma musicale → Now Playing via API esterna o webhook | chiave con il solo permesso `creator:now_playing` | titolo nell'overlay, voce nell'audit |
| R3-5 | Widget StreamElements del proprietario (pulsanti, «Salta alert», `bot:counter`) | i widget | funzionano o la revisione ne segnala i limiti |

### 6.4 Recovery
- **App che non parte dopo l'aggiornamento:** log (`umbreld client apps.logs.query`), poi rollback § 6.1 con ripristino `pre-migration`.
- **Ripristino su un altro server:** `.sfbak` + recovery key; senza recovery key un backup cifrato non si ripristina altrove (comportamento invariato).
- **Ritiro di una versione da GHCR:** solo il proprietario, e solo se nessuna installazione la usa (le installazioni fissate per digest non potrebbero riscaricarla).

---

## 7. Raccomandazione

**Non ancora pronta per la preparazione finale.**

Motivi:
1. **R1 (B1) è un rischio reale per i dati dell'utente:** chi aggiorna, crea macro e poi torna alla 0.2.0 ottiene un'esportazione che la 0.2.0 rifiuta per intero, senza alcun avviso. Il rischio è dello stesso tipo di quello che hai fatto chiudere per `.sf-overlay` in M5.
2. **R2–R5 sono, per la roadmap, condizioni di uscita della 0.3.0**, e sono ancora aperte; R3 e R4 si chiudono con un piano scritto (bozza qui), R5 con test.
3. **La documentazione utente e quella di Umbrel descrivono la 0.2.0** (B4); le note di rilascio non esistono ancora.
4. **Il perimetro (B0) non è deciso:** senza M6–M8 la release va dichiarata come M1–M5, con la revisione di sicurezza d'insieme (B5) che M8 avrebbe dato.

Il lato tecnico invece è solido sul commit di riferimento: test e regressioni verdi su amd64 e arm64, immagini Docker costruite su entrambe, Node 26, migrazioni additive con copia automatica, rollback e compatibilità `.sf-overlay` verificati in umbrelOS (container), obiettivi di RAM e latenza della roadmap rispettati, nessuna vulnerabilità nelle dipendenze di produzione.

**Ordine suggerito per chiudere i blocchi** (ognuno solo con la tua autorizzazione): B0 → B2, B3, B4 (solo documenti) → B1 e B6 (codice e test circoscritti) → B5 → poi la checklist § 5 dal passo 2. Le prove reali (R3, R4) possono procedere in parallelo; raccomando almeno R4-1…R4-3 prima dello store.


---

## 8. Aggiornamento R1/R2 (2026-12-02, autorizzazione del proprietario)

- **B0 chiuso:** perimetro M1–M5 con D-57 (D-58).
- **B1/R1 chiuso:** commit `0b8b4fd` (D-59).
- **B2/R2 chiuso:** commit `1f39da8` (D-60). ROLLBACK.md § E e note di rilascio in bozza.
- **Prove su `1f39da8`:**
  - CI 46939994608: 8 job verdi (lint, typecheck, test, build, Node 26.0.0, Docker e browser amd64/arm64, prestazioni);
  - umbrel-update 46939942982 (`from_version=0.2.0`): amd64 e arm64 verdi, compresi i passi R1 e R2;
  - locale: 403 vitest, `upgrade-local.mjs` contro la 0.2.0 vera.
- **Non provati e dichiarati:**
  - `data/files/`;
  - token di Twitch rinnovati;
  - interfaccia di Umbrel;
  - Mac Pro reale.

### 8.1 Piano R3/R4/R5 (nessuno è chiuso)

| Voce | Evidenze richieste | Classificazione per M1–M5 |
|---|---|---|
| R3 piano (test reali OBS, Twitch, YouTube, musica, SE) | documento approvato con i passi R3-1…R3-5 di § 6.3 | **bloccante** (il piano) |
| R3 esecuzione | esito per ogni passo, fatto dal proprietario | **non bloccante** se le note dicono "non verificato" |
| R4 piano (umbrelOS reale / Mac Pro) | documento approvato R4-1…R4-5 | **bloccante** (il piano) |
| R4-1…R4-3 esecuzione | collaudo 0.2.0, aggiornamento e rollback sul Mac Pro | **non bloccante per la build, consigliato prima dello store** (decisione del proprietario) |
| R4-5 | aggiornamento dallo store reale | solo dopo la pubblicazione |
| R5 test Playwright dell'editor | test verdi in CI amd64/arm64: apertura, conversione andata e ritorno, Prova senza richieste esterne | **bloccante** (condizione di uscita della roadmap) |

**Blocchi residui:** B3 (piani R3/R4 da approvare), B4 (documenti utente e Umbrel), B5 (revisione di sicurezza d'insieme), B6 (R5); B7 a tua decisione.
