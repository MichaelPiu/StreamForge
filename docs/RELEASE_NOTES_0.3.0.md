# StreamForge 0.3.0 — note di rilascio

> **Pubblicata il 2026-12-04.**
> - Codice: tag `v0.3.0` (commit `33b4d37`).
> - Immagine: `ghcr.io/michaelpiu/streamforge:0.3.0@sha256:4cf2d7aa7d80c9680932b264eb94061c51cb2cf5fdb73e53d872e14254a535ff` (linux/amd64, linux/arm64).
> - Lo stato delle verifiche è in [RELEASE_0.3.0_READINESS.md](RELEASE_0.3.0_READINESS.md).
> - Il dettaglio delle modifiche è nel [CHANGELOG](../CHANGELOG.md).

## Perimetro (D-58)

La 0.3.0 comprende solo:
- M1, Core modulare e performance;
- M2, Automation Center;
- M3, Chat e moderazione;
- M4, Community e Soundboard;
- M5, Overlay e Creator Tools, incluso D-57.

M6, M7 e M8 non ne fanno parte.

## In breve

- **M1:**
  - moduli attivabili e disattivabili;
  - scheduler e code comuni;
  - richieste in uscita protette (SSRF, DNS rebinding);
  - ruoli `owner` / `admin` / `moderator`;
  - dashboard più leggera.
- **M2:**
  - editor visuale a nodi;
  - prova e debugger in simulazione;
  - versioni, template, macro, priorità e cooldown;
  - traccia delle esecuzioni.
- **M3:**
  - moderazione automatica, che parte in sola osservazione;
  - livelli di fiducia;
  - YouTube, modulo spento di default.
- **M4:**
  - registro dei punti in sola aggiunta;
  - Community e Soundboard, moduli spenti di default.
- **M5:**
  - Creator Tools, modulo spento di default: obiettivi, top supporter, Now Playing, profilo;
  - fotogrammi chiave e nuovi widget nell'Overlay Studio.

Tutti i moduli nuovi partono **spenti** o **in osservazione**: dopo l'aggiornamento nulla cambia finché non li accendi.

## Comportamenti cambiati

- **Timeout, Ban ed Elimina messaggio nelle automazioni** agiscono sulla piattaforma dell'evento (predefinito «Quella dell'evento»). Nella 0.2.0 andavano sempre a Twitch.
  - **Azioni già nel database dopo l'aggiornamento:** se non indicano la piattaforma, un evento YouTube le fa agire su YouTube. Imposta «Twitch» nella sub-action se vuoi il comportamento di prima.
  - **File importati dalla 0.2.0:** vedi sotto, la piattaforma viene fissata su Twitch.
- **Esportazione delle automazioni:** un file con funzioni della 0.3.0 ha `version: 2` e la 0.2.0 lo rifiuta per intero (vedi sotto).

## Compatibilità con la 0.2.0

### Automazioni (R1, D-59)

- **Prima di esportare**, la dashboard elenca le azioni che la 0.2.0 rifiuterebbe o eseguirebbe in modo diverso, con il motivo. I casi:
  - tipi nuovi;
  - macro;
  - priorità diversa da 50;
  - cooldown;
  - moderazione non Twitch;
  - chat o trigger YouTube/Kick;
  - comandi solo YouTube/Kick;
  - riferimenti mancanti;
  - azioni che chiamano un'azione esclusa.
- **Le scelte sono tre:**
  - **«Esporta completo (solo 0.3.0)»:** tutto, `version: 2`. Nella 0.3.0 si reimporta identico. La 0.2.0 lo rifiuta senza scrivere nulla.
  - **«Esporta per 0.2.0 (N di M azioni)»:** solo le azioni che nella 0.2.0 si comportano in modo identico, `version: 1`. Le altre restano fuori e sono elencate. Nessuna viene convertita: un'azione YouTube non diventa mai Twitch.
  - **«Annulla»:** nessun file.
- **Un file della 0.2.0 importato nella 0.3.0:**
  - Timeout, Ban ed Elimina messaggio **senza** piattaforma vengono fissati su Twitch, come nella 0.2.0; il risultato dell'import ne riporta il numero;
  - una piattaforma esplicita resta com'è.
- **Provato:**
  - con la 0.2.0 vera (compilata dal tag; umbrelOS containerizzato su amd64 e arm64, e in locale);
  - con una copia fedele dell'import della 0.2.0 nei test del server;
  - nel browser (Chromium, in CI).

### Overlay (M5)

Un pacchetto `.sf-overlay` con funzioni della 0.3.0 si esporta solo dopo una conferma che elenca le perdite. La 0.2.0 lo importa senza quelle funzioni.

## Aggiornamento dalla 0.2.0

- **8 migrazioni additive.** Il database viene copiato in `data/backups/pre-migration-<data>.db` prima di applicarle.
- **Prima di aggiornare:**
  - scarica un backup `.sfbak` (sulla 0.2.x non chiede la password; dalla 0.3.0 sì; il formato del file è lo stesso);
  - controlla che la recovery key sia confermata;
  - copia la cartella `keys/` ([ROLLBACK.md](ROLLBACK.md), «Prima di ogni aggiornamento»).

## Tornare alla 0.2.0 (R2, D-60)

Procedura completa in [ROLLBACK.md, sezione E](ROLLBACK.md#e-rollback-dalla-030-alla-020). In sintesi, con le prove:

- **Copia pre-migration:** i dati tornano a prima dell'aggiornamento. Provato con la 0.2.0 vera.
- **Copia pre-migration mancante:** la 0.2.0 su un database nuovo, con la stessa `keys/`, ripristina il `.sfbak` di prima dell'aggiornamento. Provato con la 0.2.0 vera e con vitest.
- **Ripristino del `.sfbak` dopo il rollback:** provato con la 0.2.0 vera.
- **Master key ruotata sulla 0.3.0:**
  - la copia pre-migration da sola lascia la cifratura bloccata, e la recovery key non la sblocca;
  - si recupera rimettendo la copia di `keys/`, oppure con il `.sfbak` e la recovery key di allora;
  - senza nessuna delle due, si possono solo scartare i segreti.

  Provato con vitest.
- **Recovery key sostituita sulla 0.3.0:** il rollback funziona; la recovery key va rigenerata. Provato con vitest.
- **Si perde** tutto ciò che è stato fatto dopo l'aggiornamento. Prima del rollback esporta le automazioni «per la 0.2.0» e gli overlay in `.sf-overlay`.

## Limiti noti e cose non verificate

- **Non verificato con servizi reali:**
  - Twitch, YouTube, OBS;
  - programma musicale;
  - widget StreamElements;
  - umbrelOS sul Mac Pro;
  - interfaccia di Umbrel per tornare a una versione più bassa.
- **Cartella `data/files/`:** non è nel `.sfbak` e nessun test la copre.
- **Token di Twitch rinnovati dopo l'aggiornamento:** dopo il rollback potrebbero non valere più, e in quel caso va ricollegato Twitch. Non provato.
- **Blocchi residui per la pubblicazione:** in [RELEASE_0.3.0_READINESS.md](RELEASE_0.3.0_READINESS.md).
