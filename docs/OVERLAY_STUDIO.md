# Overlay Studio

Editor visuale degli overlay per OBS (Browser Source). Un overlay dello Studio è un **documento**
(`OverlayDoc`, JSON): lo stesso documento è disegnato dalla Browser Source, dall'anteprima
dell'editor e dalle miniature della libreria, con lo stesso codice
(`packages/overlay-runtime`, `StudioRenderer`). Non esistono anteprime “finte”.

## Tipi di overlay

| Tipo | Uso | Note |
|---|---|---|
| **Overlay Studio** | Alert, scene, widget, cornici | Documento modificabile nell'editor |
| **Interactive GIF & Sound** | Effetti attivati dagli spettatori | Vedi INTERACTIVE_EFFECTS.md |
| **Eventi** | Card semplici, come nella 0.1.0 | Invariato, compatibile |

L'URL della Browser Source resta `…/overlay/events/<token>` per tutti i tipi (token di 256 bit,
revocabile): il tipo è deciso dal server.

## Editor

- **Livelli:** testo, forma, immagine, video, audio, SVG, particelle, widget, codice; gruppi
  annidati; ordine, visibilità, blocco; maschere (ellisse, esagono, rombo, sfumature).
- **Tela:** trascinamento, ridimensionamento (8 maniglie, Shift = proporzioni), rotazione
  (Shift = passi di 15°), guide e snapping a bordi e centri della tela e degli altri livelli
  (Alt = disattiva), allineamento, frecce per spostare (Shift = 10 px).
- **Comandi:** annulla/ripeti (100 passi), duplica, copia/incolla (anche tra overlay e browser
  diversi: gli appunti contengono JSON), raggruppa/separa, elimina, Ctrl/Cmd+S per salvare.
- **Formati:** 16:9 (1920×1080), 9:16 (1080×1920), 1:1 (1080×1080) o dimensioni libere.
- **Stile:** riempimento, gradienti lineari/radiali/conici, bordi, raggio, ombre, blur, blur dello
  sfondo (vetro), modalità di fusione, opacità; testo con 6 caratteri inclusi (OFL), gradiente del
  testo, contorno, ombre.
- **Editor avanzato:** livello “Codice” con HTML, CSS, JavaScript e campi configurabili; gira in
  una sandbox isolata (vedi OVERLAY_SECURITY.md). API: `StreamForge.on('event', fn)`,
  `StreamForge.on('state', fn)`, `StreamForge.fields`, `StreamForge.state`.
- **Salvataggio:** con controllo di revisione (due editor aperti non si sovrascrivono in silenzio);
  le Browser Source collegate ricevono il nuovo documento subito, senza ricaricare.

## Segnaposti nei testi

`{{user}}` `{{amount}}` `{{amountValue}}` `{{message}}` `{{type}}` `{{label}}` `{{platform}}`
`{{months}}` `{{count}}` `{{viewers}}` `{{reward}}` `{{tier}}` · stato: `{{session.follows}}`,
`{{session.subs}}`, `{{session.donations}}`, `{{session.bits}}`, `{{total.*}}`, `{{topDonor}}`,
`{{latestFollower}}`, `{{latestSub}}`, `{{latestDonation}}` · variabili globali `{{var.nome}}`,
contatori `{{var.counter.nome}}`, variabili del template.

Tutto il testo è inserito come testo (mai HTML).

## Alert ed eventi

Un livello (o un gruppo) “Durante un alert” compare quando arriva un evento che corrisponde ai
filtri (tipi, importo minimo, piattaforma, titolo della ricompensa), resta per la durata
dell'alert, poi esce. Gli alert sono in coda, uno alla volta; la fine dell'alert conferma il
messaggio al server (ack), che riprende gli alert persi dopo una disconnessione.

## Widget della Community (0.4.0, in sviluppo)

Servono il modulo **Community** attivo e un overlay di tipo Studio. Senza dati, o a modulo spento, mostrano «—».

| Widget | Mostra | Opzioni |
|---|---|---|
| Ultimi riscatti (`redemptions`) | riscatti Channel Points e dello shop, con l'esito in StreamForge | titolo, numero di righe |
| Saldo punti (`points-balance`) | punti del solo utente configurato, mai dell'ultimo spettatore (L-5) | titolo, utente (`twitch:nome`) |
| Oggetti ricevuti (`inventory-drops`) | oggetti consegnati di recente | titolo, numero di righe |

- «consegnato» riguarda StreamForge, non Twitch; «avviato» non promette che l'azione sia riuscita.
- Lo stato è una fotografia inviata intera: dopo una disconnessione l'overlay riceve quella corrente, senza doppioni.
- Lo stato si calcola solo se un overlay collegato contiene uno di questi widget, e contiene solo dati pubblici: chi conosce l'URL dell'overlay vede ciò che si vede in live.
- L'anteprima dell'editor usa dati inventati.

## Animazioni

Per ogni livello: **entrata**, **permanenza** (in ciclo), **uscita**, ciascuna con durata,
ritardo e intensità; per il documento: intensità e velocità globali, effetti attivi/disattivi,
rispetto di “riduci movimento”.

- Entrata/uscita (22): fade, slide (4 direzioni), zoom, spring-pop (molla fisica), elastic,
  drop-bounce, flip-3d, tilt-3d, glitch, rgb-split, chromatic, blur-in, liquid, morph,
  reveal-cinematic, reveal-wipe, light-sweep, typewriter.
- Permanenza (15): float, pulse, breathe, neon-pulse, glitch, chromatic, scanline, shimmer,
  holo, light-sweep, glass-reflection (M5, riflesso vetro), rgb-cycle, wobble, spin, liquid.
- Widget: numeri animati (obiettivo dalla 0.2.0; dalla M5 anche contatore e top supporter,
  disattivabili per widget) e barre di avanzamento.
- **Fotogrammi chiave (M5):** fino a 32 per livello, con X/Y, scala, rotazione e opacità relativi al
  livello e andamento verso il fotogramma successivo; in loop facoltativo. Si applicano all'elemento
  del livello (insieme alla sua rotazione), quindi si combinano con entrata e permanenza.
- **Timeline (M5):** sotto la tela, una traccia per livello: barra d'entrata (trascina = ritardo,
  bordo destro = durata), permanenza tratteggiata, uscita alla fine dell'alert, rombi dei fotogrammi
  chiave trascinabili; «Riproduci dall'inizio» riavvia l'anteprima live con la testina.

Tecnica: Web Animations API e animazioni CSS su `transform`, `opacity`, `filter`, `clip-path`
(niente ricalcolo del layout); compatibile con il CEF di OBS (Chromium ≥ 103). Particelle su
canvas, massimo 150 per livello, fermate quando il livello non è visibile. Con
`prefers-reduced-motion` e l'opzione attiva restano solo brevi dissolvenze.

## Widget

Obiettivo (follower, abbonati, donazioni, bits, variabile, oppure un obiettivo del Goal Studio con le
tacche dei traguardi), ultimi eventi, feed, miglior donatore, classifica punti, chat, countdown,
orologio, now playing (con il modulo Creator: titolo, artista, copertina e avanzamento; senza, la
variabile globale), contatore, ticker, rotazione dei social, **top supporter** e **link social**
(M5, modulo Creator: senza il modulo mostrano «—»). I dati arrivano dal server (`state`), calcolati
dall'event log; gli eventi di test non entrano nei totali.

## Prova

- **Anteprima live** con dati simulati per follow, sub, rinnovo, regalo, donazione, bits,
  Super Chat, raid, punti canale, chat, evento personalizzato; audio dell'anteprima solo dopo un
  clic (limite dei browser).
- **Invia a OBS:** l'alert arriva solo a quell'overlay, senza scrivere nell'elenco eventi.
- **Salta alert in OBS (M5):** chiude l'alert in corso nelle Browser Source di quell'overlay.
- **Copia URL OBS**, formati di anteprima (100%, 66%, 40%).

## Automazioni

Sub-action “Mostra alert negli overlay”, “Mostra/nascondi livello”, “Imposta testo livello”
(per nome del livello).
