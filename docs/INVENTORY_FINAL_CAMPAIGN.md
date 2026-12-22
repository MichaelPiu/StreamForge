# Inventario: checklist della campagna finale 0.4.0

> **Nessuna voce è stata eseguita.** L'elenco raccoglie ciò che i test automatici e le prove locali non dimostrano. Si esegue solo dopo l'autorizzazione della campagna finale, con dati di prova. Per ogni voce annotare data, ambiente, digest dell'immagine ed esito.

## Installazione e aggiornamento
- [ ] Installazione pulita su UmbrelOS; Community attivata; primo oggetto creato.
- [ ] Backup `.sfbak` e copia di `keys/` **prima** dell'aggiornamento.
- [ ] Aggiornamento da una 0.3.0 reale con dati Community; copia pre-migration presente; punti, premi, riscatti e overlay invariati.
- [ ] Ritorno alla 0.3.0 secondo [ROLLBACK.md](ROLLBACK.md), sezione F, su un'installazione di prova.
- [ ] Immagini Docker AMD64 e ARM64: avvio, migrazione, acquisto e consumo su entrambe.
- [ ] Riavvio e ricreazione del container: catalogo, lotti, cronologia e acquisti presenti; un'offerta in attesa non è più valida.

## Chat e automazioni con piattaforme collegate
- [ ] Twitch, YouTube e Kick: `!inv`, `!use`, `!buy` con offerta e conferma da un account reale.
- [ ] Offerta con nomi lunghi: leggibile per intero nella chat di ogni piattaforma.
- [ ] Stesso nome utente su due piattaforme: inventari separati.
- [ ] Codice di conferma copiato da un altro spettatore: rifiutato.
- [ ] Attese tra i comandi e utente bloccato.
- [ ] «Oggetto dell'inventario usato» avvia un'azione una sola volta; un effetto collegato arriva all'overlay via WebSocket in OBS.
- [ ] Trasferimento tramite automazione tra due account reali.

## Dashboard, permessi, accessibilità
- [ ] Proprietario, amministratore e moderatore su un'installazione reale, anche da rete locale in HTTP.
- [ ] Rettifica con la rete interrotta durante l'invio, poi recupero.
- [ ] Safari, Firefox, Chrome e un telefono reale.
- [ ] Solo tastiera, zoom al 200 %, VoiceOver e NVDA.
- [ ] Difetto già noto a 375 px in **Panoramica** (la parola «coerente» esce dal riquadro): correggere o accettare.

## Backup e ripristino
- [ ] `.sfbak` con dati Inventory ripristinato su un'altra installazione con la recovery key; saldi e cronologia identici.
- [ ] Conferma di un acquisto precedente ripetuta dopo il ripristino: nessun nuovo addebito.

## Prestazioni e stabilità
- [ ] Costo della registrazione delle scadenze all'avvio con 100.000 lotti scaduti (richiesto da D-65, **mai misurato**).
- [ ] Tempi di inventario, cronologia e lotti con dati realistici sull'hardware di destinazione.
- [ ] Prova prolungata con chat attiva: memoria stabile, nessun evento o consumo duplicato.
- [ ] Controllo d'integrità dell'inventario alla fine di ogni prova.
