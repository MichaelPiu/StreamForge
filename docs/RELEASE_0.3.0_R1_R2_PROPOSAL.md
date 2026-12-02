# Release 0.3.0 — Proposta tecnica per R1 e R2 (bozza)

> **Stato: PROPOSTA, non implementata.** Nessun file di codice, test o procedura è stato modificato per R1 o R2. L'implementazione parte solo con l'approvazione esplicita del proprietario.
>
> - Analisi sul codice di `a0350b5` (stesso codice di `b4fd8bf`), confrontato con il tag `v0.2.0` (`6c55b1a`).
> - Ogni affermazione sul comportamento indica la sua fonte: file e riga, test, workflow, oppure "verificato leggendo il codice" se nessun test la copre ancora.
> - Contesto e blocchi: [RELEASE_0.3.0_READINESS.md](RELEASE_0.3.0_READINESS.md).

---

## R1 — Esportazione delle automazioni compatibile con la 0.2.0

### R1.1 Comportamento attuale (verificato)

**Esportazione (0.3.0).** Ci sono due vie e nessuna controlla la compatibilità con la 0.2.0:
- `POST /api/v1/automation/export` ([module.ts:597](../apps/server/src/modules/automation/module.ts#L597)) produce un pacchetto `format: 'streamforge.automation', version: 1` con tutti i campi della 0.3.0;
- la dashboard (Import/Export → «Esporta automazioni», [ImportExportPage.tsx:292](../apps/dashboard/src/pages/ImportExportPage.tsx#L292)) esporta **tutte** le automazioni con un solo clic, senza controlli né avvisi.

**Importazione nella 0.2.0** (codice del tag `v0.2.0`: `automation/module.ts:320`, `automation/validate.ts`). Controlla soltanto `format` e `version === 1`, poi pulisce ogni elemento dentro **una transazione**:

| Contenuto del pacchetto 0.3.0 | Cosa fa la 0.2.0 | Effetto |
|---|---|---|
| Sub-action di un tipo nuovo: 25 tipi, tra cui `core.call_macro`, `logic.try`, `soundboard.*`, `community.*`, `creator.*`, `moderation.*`, `chat.warn`, `chat.unban` | 400 «Tipo di sub-action sconosciuto», la transazione viene annullata | **rifiuto del file intero**, nessuna scrittura (verificato in umbrelOS container: `upgrade-check.mjs`, fase `rolled-back`) |
| Trigger di un tipo nuovo: 11 tipi, tra cui `community_*`, `creator_goal_*`, `moderation_match`, `soundboard_played` | 400 «Tipo di trigger sconosciuto», annullata | **rifiuto del file intero** |
| Azione `kind: 'macro'` con `inputs`/`outputs` | `cleanAction` ricostruisce l'azione senza questi campi | **perdita silenziosa:** la macro diventa un'azione normale |
| `priority` diversa da 50 | campo scartato | **perdita silenziosa:** ordine in coda diverso |
| `cooldownSec` / `userCooldownSec` > 0 | campi scartati | **perdita silenziosa:** l'azione può partire più spesso |
| `chat.timeout`, `chat.ban`, `chat.delete_message` con `platform: youtube` o `kick` | il parametro si conserva ma la 0.2.0 lo ignora: in 0.2.0 queste sub-action vanno **sempre** a Twitch (`tw(...)` in `integrations/module.ts`; la 0.2.0 non ha un connettore YouTube) | **cambio di comportamento silenzioso e pericoloso:** una moderazione pensata per YouTube colpisce su Twitch un utente con lo stesso nome |
| Stessa terna con `platform: 'source'` (predefinito della 0.3.0) | idem: sempre Twitch | diverso **solo** se l'azione può partire da eventi YouTube o Kick |
| `layout` (posizioni nell'editor visuale) | scartato | nessun effetto sul comportamento (presentazione) |
| Comandi, timer, pianificazioni, code | strutture identiche alla 0.2.0 (verificato: tipi invariati) | nessuna perdita |

Il confronto tra i cataloghi è stato fatto caricando con Node 26 il file `automation.ts` del tag e quello di HEAD:
- sub-action: 96 nella 0.2.0, 121 oggi; nessuna rimossa;
- trigger: 41 nella 0.2.0, 52 oggi; nessuno rimosso;
- tra i tipi già presenti nella 0.2.0, solo la terna `chat.timeout`/`chat.ban`/`chat.delete_message` ha un parametro nuovo (`platform`); per tutti gli altri i parametri sono identici.

**Riferimenti mancanti (difetto anche dentro la 0.3.0).** Con `actionIds`, l'API esporta soltanto le azioni indicate. Le macro chiamate e le azioni avviate da `core.run_action` non vengono incluse, mentre il salvataggio dei template le include ([module.ts:385-401](../apps/server/src/modules/automation/module.ts#L385-L401)). Dalla dashboard il difetto non si presenta, perché esporta sempre tutto.

**Importazione nella 0.3.0 di un file esportato dalla 0.2.0** (codice attuale `importBundle`, [module.ts:124](../apps/server/src/modules/automation/module.ts#L124); verificato leggendo il codice):
- `version: 1` è accettata e tutti i 96 tipi di sub-action e i 41 di trigger della 0.2.0 sono ancora nel catalogo, quindi nessun rifiuto;
- i campi nuovi assumono i valori predefiniti (`priority` 50, cooldown 0, `kind` assente = azione normale), che equivalgono al comportamento della 0.2.0;
- comandi, timer e pianificazioni hanno la stessa struttura.
- **Unica differenza di comportamento:** `chat.timeout`, `chat.ban` e `chat.delete_message` senza `platform` usano `source`, cioè la piattaforma dell'evento ([integrations/module.ts:198-201](../apps/server/src/modules/integrations/module.ts#L198-L201)). Un'azione della 0.2.0 con un trigger «qualsiasi piattaforma» (`event.*` con `platform: '*'`) modera su YouTube se l'evento arriva da YouTube, mentre nella 0.2.0 andava sempre su Twitch.
  - È lo stesso comportamento di un database aggiornato (M3, [M3_REPORT.md](M3_REPORT.md) riga 71) e si presenta solo con YouTube collegato.
  - Va scritto nelle note di rilascio.
- **Copertura dei test:** nessun test importa nella 0.3.0 un file **prodotto dalla 0.2.0 reale**. `automation.test.ts` esporta e reimporta nella stessa versione; `upgrade-check.mjs` verifica l'aggiornamento del database, non l'importazione di un file.

### R1.2 Proposta

Lo schema è quello già approvato per `.sf-overlay` in M5 (`overlay-compat.ts`, `/studio/export/check`, 409 `compat_losses`, finestra di conferma nella dashboard). Nessuna funzione nuova: si correggono il controllo e l'avviso di una funzione che esiste già.

**1. Rilevamento: `packages/shared/src/automation-compat.ts` (nuovo).**
- Contiene `V020_SUBACTIONS` (96 tipi) e `V020_TRIGGERS` (41 tipi): elenchi fissi, generati una volta dal tag `v0.2.0` e confrontati in un test con la copia del validatore della 0.2.0.
- Contiene `automationV020Report(bundle)`, che restituisce per ogni azione le incompatibilità, ciascuna con nome dell'azione, nodo o trigger, e motivo in italiano. Le classi sono tre:
  - **`blocking`** (la 0.2.0 rifiuta il file intero): `subaction_type`, `trigger_type`;
  - **`behaviour`** (la 0.2.0 importa ma si comporta diversamente):
    - `macro`;
    - `priority` diversa da 50;
    - `cooldown`;
    - `chat_platform`: `youtube` o `kick`, oppure `source` quando un trigger dell'azione può scattare da YouTube o Kick;
    - `missing_reference`: `actionId`/`macroId` fuori dal pacchetto;
  - **`cosmetic`** (nessun effetto sul comportamento): `layout`.
- Contiene `dependents(bundle)`: se un'azione è esclusa, sono escluse anche quelle che la chiamano con `core.run_action` o `core.call_macro`, fino a un punto fisso.

**2. Nessuna esportazione incompatibile senza avviso.** Due modifiche all'API, sullo schema di M5:
- `POST /api/v1/automation/export/check` (nuovo): stesso corpo dell'esportazione, risponde con il report e non scarica nulla.
- `POST /api/v1/automation/export` accetta in più `target: '0.3.0' | '0.2.0'` (predefinito `0.3.0`) e `acknowledgeLosses`.
  - **`target: '0.3.0'` (completa):** contiene tutto e include automaticamente le dipendenze, come già fanno i template.
    - Se il report è pulito: `version: 1`, identico a oggi, e la 0.2.0 lo importa.
    - Se il report ha voci `blocking` o `behaviour`: `version: 2` più `requires: '0.3.0'`. La 0.2.0 rifiuta il file intero **prima di scrivere** con il suo messaggio attuale («formato o versione non riconosciuti»; controllo in testa all'import, verificato nel codice del tag). Così nemmeno un file passato a mano può perdere dati in silenzio. La 0.3.0 importa `version` 1 e 2.
  - **`target: '0.2.0'` (compatibile):**
    - contiene **solo** le azioni senza voci `blocking` né `behaviour`, tolte anche quelle che dipendono da azioni escluse;
    - i trigger seguono le azioni incluse; comandi, timer, pianificazioni e code sono invariati;
    - si tolgono soltanto i campi che la 0.2.0 scarterebbe comunque e che hanno il valore neutro: `priority` 50, cooldown 0, `layout`, `kind`;
    - il file ha `version: 1`;
    - se qualcosa è escluso e manca `acknowledgeLosses`, l'API risponde **409 `compat_losses`** con il report; se non resta nessuna azione, **422** «Nessuna automazione esportabile per la 0.2.0».
  - **Nessuna conversione "approssimata":**
    - una macro non viene incorporata nel chiamante, perché cambierebbero argomenti, uscite e gestione degli errori;
    - un cooldown non viene tolto;
    - una piattaforma non viene sostituita.
    - Se il comportamento non si può conservare identico, l'azione viene esclusa e compare nell'elenco.

**3. Elenco preciso nella dashboard** (`ImportExportPage.tsx`). Prima di scaricare, «Esporta automazioni» chiama `/export/check`. Se il report non è vuoto, si apre una finestra «Compatibilità con StreamForge 0.2.0» con lo stesso componente accessibile di M5:
- per ogni azione: nome, motivo (per esempio «usa “Chiama macro”: tipo sconosciuto alla 0.2.0», «cooldown 30 s: la 0.2.0 lo ignorerebbe», «Timeout su YouTube: nella 0.2.0 andrebbe su Twitch») e azioni escluse per dipendenza;
- le voci `cosmetic` sono separate («posizioni nell'editor: non trasferite, nessun effetto»);
- tre pulsanti:
  - **Esporta completo (solo 0.3.0)**;
  - **Esporta per 0.2.0 (N di M azioni)**: manda `acknowledgeLosses`;
  - **Annulla**: nessuna richiesta di esportazione e nessun file.
- Il messaggio «Esportate» compare solo dopo uno scaricamento riuscito (stesso difetto corretto in M5).

**4. Nessuna perdita silenziosa, riepilogo.**
- Esportazione completa incompatibile: rifiutata per intero dalla 0.2.0.
- Esportazione per 0.2.0: contiene solo ciò che si comporta in modo identico, e l'elenco di ciò che resta fuori va confermato.
- Le voci `cosmetic` sono dichiarate.
- L'audit registra `automation.exported` con `target` e numero di esclusioni (oggi l'esportazione non scrive audit).

**5. Importazione dei file della 0.2.0 nella 0.3.0.** Il codice resta invariato. Si aggiunge un test con un file prodotto dalla 0.2.0 reale (§ R1.3) e una riga nelle note di rilascio sulla piattaforma `source`.

### R1.3 Test da aggiungere

| Test | Dove | Classe | Architetture |
|---|---|---|---|
| Catalogo: `V020_SUBACTIONS`/`V020_TRIGGERS` coincidono con il tag (fixture JSON generata da `v0.2.0`), e il catalogo attuale li contiene tutti | `packages/shared/test/automation-compat.test.ts` | automatica | vitest in CI, amd64 e arm64 |
| Report: un caso per ogni voce (`subaction_type`, `trigger_type`, `macro`, `priority`, `cooldown`, `chat_platform` nei casi youtube/kick/source con e senza trigger YouTube, `missing_reference`, `layout`), più l'esclusione a catena | idem | automatica | idem |
| Il pacchetto `target: '0.2.0'` passa il **validatore reale della 0.2.0** (copia in `apps/server/test/fixtures/v020-automation-validate.ts`, come `v020-doc-validate.ts` in M5) senza errori, e dopo la pulizia della 0.2.0 ogni azione inclusa ha sub-action, trigger e parametri **identici** | `apps/server/test/r1-automation-compat.test.ts` | automatica | vitest |
| API: `/export/check` non scarica; completa = `version` 1 se pulita, 2 se no; compatibile = 409 senza conferma, 422 se vuota, 200 con conferma; dipendenze incluse nella completa; audit | idem | automatica | vitest |
| Import nella 0.3.0 di `version: 2` e di un file 0.2.0 (fixture salvata dalla 0.2.0 reale) | idem | automatica | vitest |
| **0.2.0 reale in umbrelOS:** **prima** dell'aggiornamento, esportazione dalla 0.2.0; **dopo**, import nella candidata (azioni e trigger identici); sulla candidata, azioni con macro, cooldown, Timeout YouTube e una semplice; esportazione completa (`version` 2) e per 0.2.0. **Dopo il rollback**, la 0.2.0 rifiuta la completa senza scrivere nulla, importa quella per 0.2.0, e solo l'azione semplice è presente e identica | `scripts/upgrade-check.mjs` (fasi `before`, `after`, `rolled-back`), eseguito da `umbrel-update.yml` con `from_version=0.2.0` | reale (container) | amd64 e arm64 |
| Stessa sequenza senza Umbrel | `scripts/upgrade-local.mjs` (confronto prestazionale) | automatica | amd64 e arm64 |
| Dashboard: la finestra elenca i motivi; Annulla = nessuna richiesta né file; «Esporta per 0.2.0» scarica e mostra «Esportate» una sola volta | `tests/browser/dashboard.spec.ts` (Playwright) | automatica (Chromium) | amd64 e arm64 |

### R1.4 Criteri di accettazione
1. Nessuna esportazione con incompatibilità parte senza che l'elenco sia mostrato (dashboard) o restituito (API, 409).
2. Un file completo incompatibile non viene importato **in nessuna parte** dalla 0.2.0 reale, su amd64 e arm64.
3. Ogni azione del file per 0.2.0, importata nella 0.2.0 reale, ha sub-action, trigger e parametri identici all'originale. Fanno eccezione i soli campi neutri dichiarati.
4. Un file prodotto dalla 0.2.0 reale si importa nella 0.3.0 senza differenze.
5. CI completa verde su amd64 e arm64: 370 test più quelli nuovi, Playwright, `umbrel-update.yml`. Nessun test rimosso e nessuna immagine di riferimento aggiornata.

### R1.5 Rischi e compatibilità
- **`version: 2`:** cambia il numero di versione solo per i file incompatibili, ed è voluto. Strumenti esterni che si aspettano sempre `1` lo rifiuterebbero; nel repository non ce ne sono. I template utente salvati restano `version: 1` e la 0.3.0 importa entrambe.
- **Elenco 0.2.0 sbagliato:** escluderebbe troppo o troppo poco. Il test sulla fixture generata dal tag e la prova con la 0.2.0 reale in umbrelOS lo impediscono.
- **`source` prudente:** può escludere azioni che in pratica non ricevono mai eventi YouTube. È preferibile a un falso «compatibile».
- **Dipendenze incluse nell'esportazione completa:** un file con `actionIds` può contenere più azioni di quelle scelte. Vengono elencate nella risposta e nella finestra.
- Nessuna migrazione del database e nessun cambiamento all'importazione dei file esistenti.

### R1.6 Complessità
**Media.**
- Un modulo condiviso (~150 righe), due rotte (~80 righe), una finestra nella dashboard (~120 righe), test (~400 righe), estensione di `upgrade-check.mjs` (~80 righe).
- Da 2 a 3 cicli di CI completa più `umbrel-update` su amd64 e arm64.
- R5 (Playwright dell'editor) si può fare nello stesso ciclo, se autorizzato.

---

## R2 — Rollback 0.3.0 → 0.2.0: `ROLLBACK.md` e note di rilascio

### R2.1 Base verificata
- **Il codice di backup, chiavi, migrazioni e pagina Sicurezza dati è identico alla 0.2.0:** `git diff v0.2.0 HEAD` è vuoto per `core/backup.ts`, `core/security/`, `core/db/migrate.ts`, `modules/security/` e `SecurityPage.tsx`. Le regole già scritte in ROLLBACK.md valgono anche per la 0.3.0.
- **Migrazioni aggiunte dalla 0.2.0 (8, solo additive):**
  - `automation/0003_priority_trace`, `automation/0004_versions_drafts_templates`, `automation/0005_points_ledger`;
  - `community/0001_init`, `core/0010_module_settings`, `creator/0001_init`, `moderation/0001_init`, `soundboard/0001_init`.
- **Verificato in umbrelOS 2.0.2 container, amd64 e arm64** (`umbrel-update.yml`, run 46934326620 su `a0350b5`):
  - 0.2.0 dallo store → candidata → ritorno al pacchetto 0.2.0 con `apps.update.mutate`;
  - la 0.2.0 si ferma con «versione più recente» e il database resta intatto (impronta logica uguale);
  - la copia `pre-migration` più recente viene rimessa al suo posto (comandi del punto B, cartella `/home/umbrel/umbrel/app-data/michaelpiu-streamforge/data`);
  - avvio, dati di prima presenti (`persistence-check`, `upgrade-check rolled-back`), `smoke.mjs`, gateway (`umbrel-e2e.mjs`).
- **Mai verificato:**
  - i passi dall'interfaccia di Umbrel;
  - il Mac Pro reale;
  - il ripristino da `.sfbak` dentro un rollback 0.3.0 → 0.2.0;
  - il caso in cui la master key sia stata ruotata dopo l'aggiornamento;
  - il comportamento di Twitch reale con un token più vecchio.

### R2.2 Testo proposto per ROLLBACK.md, nuova sezione «E. Da 0.3.0 a 0.2.0»

> **Quando serve il backup.** **Prima** di aggiornare alla 0.3.0, non dopo.
> 1. Dashboard → **Sicurezza dati** → **Scarica backup**, e conserva il file `.sfbak` fuori da Umbrel.
> 2. Nella stessa pagina la recovery key deve risultare **confermata**. Senza, un backup si ripristina solo su questa installazione e con la sua master key.
> 3. Annota l'immagine in uso. La 0.2.0 è `ghcr.io/michaelpiu/streamforge:0.2.0@sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006`.
>
> L'aggiornamento crea comunque da solo una copia del database in `data/backups/pre-migration-<data e ora>.db`. Il backup `.sfbak` serve se quella copia manca o se le chiavi sono cambiate.
>
> **Come verificare il backup.** Sicurezza dati → **Ripristino** → **Scegli un file di backup**. Senza applicare nulla, la dashboard mostra:
> - data;
> - versione di StreamForge che l'ha creato;
> - se è di questa installazione;
> - se è ripristinabile, oppure il motivo per cui non lo è («creato da una versione più recente», «senza busta di recupero»).
>
> Poi premi **Annulla**. Questo controllo legge solo l'intestazione. La decifratura e la verifica di integrità del database (`PRAGMA integrity_check`) avvengono solo con «Ripristina e riavvia». Per una prova completa senza toccare l'installazione, ripristinalo su un'installazione di prova (Metodo B su un altro computer) con la recovery key.
>
> **Perché non basta rimettere l'immagine 0.2.0.** La 0.3.0 aggiunge 8 migrazioni al database. La 0.2.0 non conosce lo schema nuovo: si ferma con il messaggio «Il database è stato aggiornato da una versione più recente di StreamForge» e **non modifica** il database. Al cambio di immagine va sempre abbinato il ritorno ai dati di prima.
>
> **Cosa si perde.** Si torna al database com'era **al momento dell'aggiornamento**. Va perso tutto ciò che è stato creato o modificato con la 0.3.0:
> - eventi ricevuti;
> - overlay e risorse modificati;
> - azioni, versioni e bozze, macro, template;
> - regole, registro e livelli di fiducia della moderazione;
> - punti e registro dei movimenti, profili, badge, quest, acquisti, sondaggi, giveaway;
> - suoni, pacchetti e impostazioni della soundboard;
> - obiettivi, supporter, Now Playing e profilo del creator;
> - moduli attivati;
> - account, password e chiavi API cambiati dopo l'aggiornamento;
> - registro di audit successivo.
>
> I file scritti dalle automazioni in `data/files/` **restano** come sono: non tornano indietro. L'integrazione YouTube (solo 0.3.0) sparisce.
>
> **Prima del rollback, per salvare il lavoro:**
> - overlay: Import/Export → Esporta overlay (la 0.3.0 elenca cosa la 0.2.0 non può mostrare);
> - automazioni: Import/Export → Esporta automazioni → **«Esporta per 0.2.0»**, che esporta solo ciò che funziona identico e mostra l'elenco di ciò che resta fuori *(dipende da R1)*.
>
> **Procedura (Metodo A, app installata a mano su Umbrel).**
> 1. Rimetti il pacchetto della 0.2.0 (commit della 0.2.0, come in A1–A2 di UMBREL_INSTALL), poi `sudo umbreld client apps.update.mutate --appId michaelpiu-streamforge`. Verificato in umbrelOS container; dall'interfaccia **non verificato**. La 0.2.0 si ferma sul database migrato: è atteso.
> 2. Ferma l'app (`sudo umbreld client apps.stop.mutate --appId michaelpiu-streamforge`) ed esegui i comandi del **punto B** con la copia `pre-migration-…` **più recente**. Il database migrato resta in `backups/rollback-<ora>/`.
> 3. Avvia l'app (`…apps.start.mutate…`).
>
> **Metodo B (container):** `docker rm -f streamforge`, poi i comandi del punto B in `~/streamforge/data`, poi il `docker run` di B2 con il digest della 0.2.0.
>
> **Dallo store:** il revert nel repository dello store (punto A) è **non verificato** dall'interfaccia.
>
> **Configurazione cifrata e chiavi.**
> - La copia `pre-migration` è cifrata con la stessa master key della cartella `keys/`, che il rollback non tocca. I segreti (Twitch, OBS, webhook) tornano come erano all'aggiornamento.
> - **Se dopo l'aggiornamento hai ruotato la master key** (Sicurezza dati → «Ruota la master key»), la copia non corrisponde più alla chiave e la cifratura resta **bloccata**. In quel caso non forzare nulla: usa il `.sfbak` di prima dell'aggiornamento con la recovery key valida allora. *(Passo da verificare con un test prima della pubblicazione, § R2.4.)*
> - La recovery key si digita solo nel campo della dashboard: mai in chat, ticket o file. Non copiare `keys/master.key` fra installazioni: usa il `.sfbak`.
> - Twitch può aver sostituito il token durante l'uso della 0.3.0. Se dopo il rollback l'integrazione segnala un errore, ricollegala da **Integrazioni** *(non verificato con Twitch reale)*.
>
> **Verificare che il servizio sia tornato operativo.**
> 1. Umbrel mostra l'app in esecuzione; `https://<umbrel>/healthz` (o `http://<host>:<porta>/healthz`) risponde `{"status":"ok"}`.
> 2. Accesso alla dashboard. **Diagnostica** indica la versione **0.2.0**; nei log non compare «versione più recente».
> 3. **Sicurezza dati:** chiavi pronte, non «bloccate»; recovery key confermata.
> 4. **Integrazioni:** Twitch e OBS collegati.
> 5. Un evento di prova raggiunge un overlay aperto (OBS o browser).
>
> I punti 1, 2, 4 (senza servizi reali) e 5 sono coperti in umbrelOS container da `smoke.mjs`, `persistence-check.mjs` e `umbrel-e2e.mjs`. Sul Mac Pro vanno eseguiti a mano (R4-3).
>
> **Se la copia `pre-migration` manca:** la strada documentata non c'è ancora. Avviare la 0.2.0 su una cartella dati senza database e ripristinare il `.sfbak` **non è verificato**: non farlo senza la procedura approvata (§ R2.4).

### R2.3 Note di rilascio 0.3.0 (sezione «Prima di aggiornare» e «Tornare alla 0.2.0»)
Versione breve del testo sopra, per GitHub Release e `releaseNotes` di `umbrel-app.yml`, che ha un limite pratico di poche righe:
> Prima di aggiornare scarica un backup (Sicurezza dati) e controlla che la recovery key sia confermata. Tornare alla 0.2.0 riporta i dati al momento dell'aggiornamento: ciò che crei con la 0.3.0 va perso (procedura in docs/ROLLBACK.md, sezione E). I file di automazioni esportati dalla 0.3.0 si importano nella 0.2.0 solo con «Esporta per 0.2.0». Timeout, ban ed eliminazione messaggi delle automazioni ora agiscono sulla piattaforma dell'evento (YouTube compreso).

Nelle note complete vanno anche l'elenco «non verificato» (OBS, Twitch, YouTube, programma musicale, widget StreamElements e Mac Pro reali) e le deviazioni di prestazione accettate.

### R2.4 Piano d'intervento

| Voce | Dettaglio |
|---|---|
| **File** | `docs/ROLLBACK.md`: intestazione con stato e versioni, nuova sezione E, rimando dal punto B. `docs/RELEASE_NOTES_0.3.0.md` (bozza nuova). `docs/UMBREL_INSTALL.md` e `docs/INSTALL_MACPRO.md` § 7: rimando e digest. `releaseNotes` di `umbrel-app.yml` solo nella preparazione finale. Test: `scripts/upgrade-check.mjs`, `.github/workflows/umbrel-update.yml`, `apps/server/test/r2-rollback.test.ts` (nuovo) |
| **Comportamento atteso** | Nessun cambiamento del codice dell'app. Solo documentazione e test che verificano ogni passo documentato |
| **Test da aggiungere** | 1) In `umbrel-update.yml`: prima dell'aggiornamento, `.sfbak` scaricato dalla 0.2.0; dopo il rollback, upload e descrizione (versione 0.2.0, ripristinabile, stessa installazione), poi applicazione e riavvio: verifica il ripristino da `.sfbak` dopo un rollback, amd64 e arm64. 2) Vitest: migrazione, rotazione della master key, rimessa della copia `pre-migration` → stato `locked`/`mismatch` (atteso), poi ripristino del `.sfbak` precedente con la recovery key → chiavi pronte e segreti leggibili. Stesso controllo dopo la sola sostituzione della recovery key («Sostituisci»): `key_state` della copia e `keys/recovery.json` non corrisponderebbero più. 3) Vitest o workflow: cartella dati senza database e con `keys/` presenti + ripristino `.sfbak`. Se il comportamento non è sicuro, la procedura **non** si documenta e resta «copia pre-migration obbligatoria». 4) `upgrade-check rolled-back`: un file in `data/files/` scritto dopo l'aggiornamento resta dopo il rollback, come dichiarato |
| **Criteri di accettazione** | Ogni comando e ogni etichetta della dashboard citati in ROLLBACK.md § E corrisponde al codice ed è coperto da un test o da un passo di `umbrel-update.yml` (run verde amd64 e arm64), con il riferimento accanto. Ciò che non è verificabile in CI è marcato **NON VERIFICATO** con chi lo verifica (R4). Nessun segreto o recovery key negli esempi |
| **Rischi** | Il passo «rotazione dopo l'aggiornamento» può rivelare che con la 0.2.0 bloccata il ripristino da dashboard non è possibile. Si documenta il limite e si segnala al proprietario prima di qualunque correzione del codice. Le note di Umbrel sono brevi: il dettaglio resta in ROLLBACK.md |
| **Compatibilità** | Nessuna modifica alla 0.2.0 pubblicata, alle immagini o allo store. La procedura vale per i Metodi A e B |
| **Complessità** | **Bassa–media**: documentazione ~1 giorno di lavoro, 3 test (~200 righe), 1–2 cicli di `umbrel-update` |

---

## Ordine consigliato (dopo approvazione)
1. R1 codice e test.
2. R2 test.
3. ROLLBACK.md § E con i riferimenti ai run.
4. Note di rilascio.
5. Un'unica CI completa più `umbrel-update` sullo stesso commit.

R2 dipende da R1 solo per la frase su «Esporta per 0.2.0».
