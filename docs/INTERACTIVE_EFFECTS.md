# Interactive GIF & Sound

Effetti che gli spettatori fanno comparire in diretta: GIF, immagini, video brevi, effetti
visivi integrati e suoni, attivati da **comandi di chat**, **riscatti dei punti canale**,
**richieste di GIF** e **automazioni**. Riferimento funzionale: Lumia Stream (nessun codice o
asset copiato).

## Come si usa

1. Overlay Studio → Nuovo overlay → tipo **Interactive GIF & Sound** → copia l'URL in una
   Browser Source di OBS (1920×1080, “Controlla l'audio tramite OBS” se vuoi il mixer di OBS).
2. Effetti interattivi → **Effetti**: crea effetti o usa i 12 predefiniti (Bonk, Esplosione,
   Coriandoli, Cuori, Stelle, Fulmine, Arcobaleno, Neve, Fuoco, Pioggia di emoji, Onda d'urto,
   Festa a tutto schermo), tutti originali (CSS/SVG/canvas + suoni sintetizzati).
3. **Comandi** (es. `!bonk @utente`, `!gif dance`, `!sound airhorn`, `!randomgif`,
   `!gifrequest gatto`) e **Punti canale**: collegamenti guidati che creano un'azione
   modificabile in Automazioni.

## Un effetto

Media (uno o più, a caso o in sequenza): GIF/WebP/PNG/JPEG caricati, video MP4/WebM, GIF di
GIPHY o Tenor (salvate solo come id), effetti integrati. Suoni (nessuno, uno a caso, in
sequenza o tutti insieme) con volume, ritardo, fade in/out. Testo con `{{user}}`, `{{target}}`,
`{{command}}`, `{{message}}`, `{{query}}`. Posizione fissa, casuale in un'area o a schermo
intero; dimensione, rotazione, opacità, durata, entrata/uscita (pop, fade, slide, zoom, spin,
glitch, bounce, shake), effetto (shake, rgb-split, glow, rainbow, spin, pulse, flash), loop,
ripetizioni massime dei video, priorità, **esclusivo** (svuota lo schermo e blocca gli altri).

## Player nella Browser Source

- Riproduce GIF, WebP animati, MP4 e WebM (quando il provider offre MP4 si usa quello: più
  leggero della GIF). Il CEF di OBS supporta questi formati; la riproduzione automatica dei
  video è muta, l'audio viene dai suoni dell'effetto.
- Alla fine di ogni effetto rilascia media, audio e canvas (nessun accumulo dopo molte
  riproduzioni) e conferma al server la fine (ack).
- Mostra l'attribuzione del provider (“Powered By GIPHY”, “Via Tenor”) finché un contenuto del
  provider è visibile.
- Gli effetti arrivati dopo una disconnessione lunga (oltre 30 s) non vengono riprodotti in
  ritardo.

## Sub-action (Automazioni)

Riproduci effetto · GIF casuale da collezione · Cerca e riproduci GIF · Riproduci suono · Suono
casuale da pacchetto · Effetto casuale · Ferma effetto · Ferma tutti · Svuota coda ·
Pausa/ripresa · Volume generale · Durata/priorità predefinite · Leggi stato coda. Dopo
“Riproduci” l'azione ha `%effectQueued%`, `%effectStatus%`, `%effectReason%`, `%effectJobId%`
per le condizioni (es. rimborsare un riscatto). Il trigger **Effetto riprodotto** parte alla fine.

Condizioni disponibili tramite If/Else: utente, ruolo (`has_role`), gruppo, piattaforma,
comando, ricompensa, contatori di riscatti (contatori/variabili utente), cooldown (trigger
“Comando in cooldown”), variabili, stato della coda.

## Moderazione e sicurezza

- Modalità di chi può richiedere: tutti, abbonati/VIP/moderatori, moderatori, solo broadcaster.
- Approvazione di un moderatore (le richieste attendono nella scheda Coda).
- Classificazione massima (G, PG, PG-13) passata al provider; blocklist e allowlist di termini;
  URL rimossi dalle ricerche; lunghezza massima; cooldown, deduplicazione e limiti della coda.
- Le GIF dei provider sono caricate solo da `https://*.giphy.com` e `https://*.tenor.com`
  (CSP); nessun codice viene eseguito da GIF, immagini o URL.
- Limite di dimensione delle risorse caricate (25 MB per file, 300 MB in totale).

Limite onesto: non c'è un'analisi automatica del contenuto delle immagini; la protezione da
contenuti espliciti si basa sulla classificazione del provider, sulle liste di termini e
sull'approvazione dei moderatori.

## Prestazioni

Il server gestisce solo code ed eventi (nessuna decodifica di GIF). Il rendering avviene nella
Browser Source; si usano rendition ridotte (GIPHY `fixed_height`, Tenor `gif`/`tinygif` per le
anteprime), un numero limitato di effetti contemporanei e particelle limitate.

Vedi anche: GIF_PROVIDER_INTEGRATION.md, SOUND_ENGINE.md, CHANNEL_POINTS_INTEGRATION.md,
GIF_QUEUE_MANAGER.md.
