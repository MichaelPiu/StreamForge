# StreamForge — Matrice funzionalità

> Stato: Fase 0. Fonti: documentazione pubblica di Streamer.bot (docs.streamer.bot, streamer.bot/features) e StreamElements (docs.streamelements.com), documentazione ufficiale delle piattaforme. Nessun codice sorgente proprietario è stato letto o copiato.

## 0. Natura dei prodotti di riferimento

| | Streamer.bot | StreamElements |
|---|---|---|
| Modello | App desktop **Windows** (.NET), gratuita, **closed source**. Gira in locale sul PC dello streamer. | **SaaS cloud**. Overlay, bot e tip ospitati sui loro server. |
| Codice pubblico | Solo il repository della **documentazione** (`github.com/streamerbot/docs`). Nessun sorgente dell'applicazione. | Nessun sorgente del prodotto. API e protocollo WebSocket (Astro) documentati. |
| Licenza | Proprietaria. Studiabile solo come comportamento/documentazione. | Proprietaria + Termini di servizio. Usabile solo tramite API ufficiali. |
| Punto di forza | Automazione estremamente potente: centinaia di trigger e sub-action, C# inline, molte integrazioni. | Overlay/alert in cloud pronti, tip/merch, bot chat, loyalty, nessuna installazione. |
| Debolezza rispetto a StreamForge | Solo Windows, interfaccia complessa, deve restare acceso sul PC di gioco, consuma risorse lì. | Dipendenza dal cloud, dati non tuoi, limiti di personalizzazione, account esterno obbligatorio. |

**Posizionamento di StreamForge**: la potenza di automazione di Streamer.bot + la comodità di alert/overlay di StreamElements, **self-hosted su un server sempre acceso**, multipiattaforma lato browser, con UI moderna. Il prezzo: le azioni "locali al PC" (tasti, avvio programmi, Meld) richiedono il Desktop Bridge.

Legenda: ✅ disponibile · 🟡 parziale/limitato · ❌ assente · 🔌 tramite integrazione · — non applicabile
Colonna **Fase** = milestone StreamForge che la realizza. Colonna **Fattibilità** = vincoli tecnici reali (vedi `API_INTEGRATIONS.md`).

## 1. Automazione

| Funzione | Streamer.bot | StreamElements | StreamForge | Fase | Fattibilità / note |
|---|---|---|---|---|---|
| Azioni composte da più passi (sub-action) | ✅ | 🟡 (solo comandi/timer) | ✅ grafo a nodi | 3 | Pienamente realizzabile |
| Editor visuale a nodi | ❌ (lista ad albero) | ❌ | ✅ | 3 | Elemento distintivo |
| Trigger multipli per azione | ✅ | — | ✅ | 3 | |
| Condizioni if/else annidate | ✅ | ❌ | ✅ AND/OR, regex, ruoli, tempo | 3 | |
| Variabili globali/utente persistenti | ✅ | 🟡 (contatori) | ✅ 6 livelli | 3 | |
| Code di esecuzione (queue/blocking) | ✅ | — | ✅ parallel/queue/drop/restart | 3 | |
| Cooldown globale e per utente | ✅ | ✅ (comandi) | ✅ | 3 | |
| Codice inline | ✅ C# con accesso completo al PC | 🟡 JS nei custom widget (solo browser) | ✅ JS in sandbox QuickJS (0.4.0, sub-action «Esegui script») | 6 | Processo separato con permission model; **senza** file system, rete, processi né timer (sicurezza). Vedi `SCRIPTING.md` |
| Esegui un'altra azione / sub-routine | ✅ | ❌ | ✅ | 3 | |
| Attesa/delay | ✅ | ❌ | ✅ persistente ai riavvii | 3 | |
| Trigger personalizzati (custom event) | ✅ | ❌ | ✅ | 3 | |
| Timer/ricorrenze | ✅ | ✅ timer chat | ✅ cron + intervalli + "solo se live" | 3 | |
| Webhook / HTTP in ingresso | ✅ (HTTP server locale) | ❌ | ✅ `/hooks/:id` con firma HMAC | 3 | Da Internet serve un tunnel (V2) |
| Richiesta HTTP in uscita | ✅ | ❌ | ✅ | 3 | Allowlist opzionale di host |
| Server WebSocket per client esterni | ✅ | — | ✅ API WS con token scoped | 6 | |
| Simulazione/test eventi | ✅ | ✅ (emulate) | ✅ + debugger con traccia | 3 | |
| Import/export | ✅ (stringa compressa) | ❌ | ✅ JSON versionato | 3 | |
| Tasti/hotkey/avvio programmi sul PC | ✅ | ❌ | ✅ via Desktop Bridge locale (0.4.0: app da allowlist, audio, finestre, media, eventi OS) + Bridge browser | 6 | Il server non è il PC di gioco; vedi `DESKTOP_BRIDGE.md` (prove OS reali da fare) |
| Stream Deck | ✅ plugin | ❌ | ✅ plugin Elgato dedicato (0.4.0: stato, scena OBS, stream/registrazione/replay, mute, esecuzione azioni; aggiornamento live) + API HTTP/WS per Companion e altri client | 6 | macOS e Windows; profili non inclusi; vedi `STREAMDECK.md` (prova nell'app reale da fare) |
| MIDI, controller, voice control | ✅ | ❌ | 🟡 inoltro grezzo dal Bridge nel browser; mapping MIDI e comandi vocali rinviati alla 0.4.1 | — | Richiede hardware sul PC |
| Gruppi/cartelle, abilita/disabilita in blocco | ✅ | — | ✅ | 3 | |
| Credits di fine live | ✅ | ❌ | 🟡 widget overlay "credits" | 5 | |

## 2. Alert

| Funzione | Streamer.bot | StreamElements | StreamForge | Fase | Note |
|---|---|---|---|---|---|
| AlertBox con varianti per evento | ❌ (fa da motore, non da alertbox) | ✅ | ✅ | 4 | |
| Varianti condizionali (es. donazione ≥ 50 €) | 🟡 via logica | ✅ | ✅ regole + priorità | 4 | |
| Editor visuale con anteprima live | ❌ | ✅ | ✅ | 4 | |
| Upload immagini/GIF/video/audio | — | ✅ (cloud) | ✅ locale su `/data/media` | 4 | Limiti di dimensione configurabili |
| Font (Google Fonts) | — | ✅ | ✅ font self-hosted + upload | 4 | Niente chiamate a Google a runtime (privacy) |
| CSS/HTML/JS personalizzato | — | ✅ (custom widget) | ✅ in iframe sandbox | 4 | |
| Template gallery | — | ✅ (themes) | ✅ 10 categorie, template originali | 4 | Asset creati da noi, nessuna copia |
| Coda con skip/pausa/replay | 🟡 | ✅ (activity feed) | ✅ + priorità, dedup, rate limit, accorpamento gift | 4 | |
| Replay alert dal feed | — | ✅ | ✅ | 4 | |
| TTS del messaggio | ✅ (Speaker.bot) | ✅ | 🟡 plugin / provider esterno | 6 | Engine TTS locale pesante per Umbrel |
| Media share / video request | ❌ | ✅ | ❌ v1 | — | Rischio copyright/moderazione, valutare dopo |
| URL overlay con token rigenerabile | — | ✅ | ✅ + revoca + scope per overlay | 4 | |
| Recupero dopo disconnessione | — | ✅ | ✅ resume con `seq` + ack | 4 | |

## 3. Overlay e widget

| Widget | Streamer.bot | StreamElements | StreamForge | Fase |
|---|---|---|---|---|
| Ultimo follower/sub/donatore | ❌ | ✅ | ✅ | 5 |
| Top donazioni / top cheer | ❌ | ✅ | ✅ | 5 |
| Goal (follower, sub, donazioni, bits) | ❌ | ✅ | ✅ con persistenza | 5 |
| Chat box | ❌ | ✅ | ✅ multipiattaforma | 5 |
| Event list | ❌ | ✅ | ✅ | 5 |
| Countdown / timer / subathon | ❌ | 🟡 | ✅ (subathon via automazione) | 5 |
| Info stream (titolo, gioco, spettatori) | ❌ | ✅ | ✅ | 5 |
| Custom widget | ❌ | ✅ | ✅ sandbox | 5 |
| Ultimi riscatti, saldo punti, oggetti ricevuti | — | — | ✅ (0.4.0, in sviluppo) | 4 |
| Editor overlay a canvas (più widget in una scena) | ❌ | ✅ | ✅ | 5 |

## 4. Chat e moderazione

| Funzione | Streamer.bot | StreamElements | StreamForge | Fase | Note |
|---|---|---|---|---|---|
| Lettura chat Twitch | ✅ | ✅ | ✅ EventSub `channel.chat.message` | 2 | |
| Invio chat Twitch (broadcaster o bot) | ✅ | ✅ | ✅ Helix Send Chat Message | 2 | |
| YouTube chat lettura/scrittura | ✅ | ✅ | ✅ liveChatMessages.list con budget di quota / insert (M3; streamList dopo una prova reale) | 2 | Quota Google (vedi API doc) |
| Kick chat | ✅ | 🟡 | 🟡 scrittura sì; **lettura solo via webhook pubblico** | 2 | Serve tunnel |
| Multi-chat unificata | 🟡 | ❌ | ✅ | 5 | |
| Badge ed emote | 🟡 | ✅ | ✅ Twitch/YouTube nativi; 7TV/BTTV/FFZ come plugin | 5 | API terze, opzionali |
| Ban/timeout/delete | ✅ | ✅ | ✅ Twitch, YouTube, Kick (scope moderazione) | 5 | |
| Comandi custom con permessi e cooldown | ✅ | ✅ | ✅ | 3/5 | |
| Filtri spam (link, caps, simboli, parole) | 🟡 | ✅ | ✅ | 5 | |
| Blacklist/whitelist | ✅ | ✅ | ✅ | 5 | |
| Timer messaggi | ✅ | ✅ | ✅ | 3 | |
| Sistema punti/loyalty, giochi chat | ✅ (via script) | ✅ | ✅ modulo Community; inventario e Channel Points nella 0.4.0 | 6 | |
| Quote, contatori, giveaway | ✅ | ✅ | 🟡 template di automazione | 6 | |

## 5. Integrazioni

| Integrazione | Streamer.bot | StreamElements | StreamForge | Fase | Fattibilità |
|---|---|---|---|---|---|
| Twitch (EventSub, Helix) | ✅ | ✅ | ✅ | 2 | Alta. Base già scritta. |
| YouTube Live | ✅ | ✅ | ✅ | 2 | Media: quota 10.000 unità/giorno, OAuth Google con app di proprietà dell'utente. |
| Kick (API pubblica) | ✅ | 🟡 | 🟡 | 2 | Media-bassa: eventi **solo webhook HTTPS pubblici**. |
| OBS (obs-websocket v5) | ✅ | 🟡 (SE.Live) | ✅ | 2 | Alta. |
| Meld Studio | ✅ | ❌ | 🟡 via Desktop Bridge | 2b | Server solo su 127.0.0.1, nessuna auth. |
| StreamElements (tip, activity) | ✅ | — | ❌ rinviato alla 0.4.1 | 2 | Alta. Richiede JWT dell'utente. |
| Streamlabs (donazioni) | ✅ | — | ❌ rinviato alla 0.4.1 | 2 | Alta col socket token; OAuth app da verificare. |
| Ko-fi, Patreon, Throne, Fourthwall... | ✅ molte | 🟡 | 🔌 webhook generico + plugin | 6 | Ko-fi/altri inviano webhook → serve tunnel |
| Discord (webhook) | ✅ | ✅ | ✅ azione "Discord webhook" | 3 | In uscita, nessun vincolo |
| Spotify, VTube Studio, Voicemod, Philips Hue | ✅ | ❌ | 🔌 plugin | 6 | VTube/Voicemod sono locali al PC → Bridge |
| Speaker.bot / TTS | ✅ | ✅ | 🔌 | 6 | |

## 6. Piattaforma

| Funzione | Streamer.bot | StreamElements | StreamForge |
|---|---|---|---|
| Self-hosted, dati locali | ✅ (PC) | ❌ | ✅ (server) |
| Accesso da qualsiasi browser/dispositivo | ❌ | ✅ | ✅ (LAN / Tailscale) |
| Sempre attivo senza PC acceso | ❌ | ✅ | ✅ |
| Multi-OS | ❌ Windows | ✅ | ✅ (server Linux, UI browser) |
| Backup/restore | 🟡 manuale | — | ✅ dall'interfaccia |
| Plugin di terze parti | 🟡 (C#/estensioni) | ❌ | ❌ solo chiavi API e webhook in entrata |
| API pubbliche documentate | ✅ WS/HTTP | ✅ REST/WS | ✅ REST + WS + OpenAPI |
| Multi-utente con ruoli (moderatori) | ❌ | ✅ | ✅ dalla 0.3.0 |

## 7. Funzionalità avanzate "poco visibili" individuate

Elementi che gli streamer esperti usano e che vanno previsti nel design anche se arrivano dopo:

1. **Accorpamento dei gift sub di massa** (un alert "X ha regalato 50 sub" invece di 50 alert) — Twitch invia `channel.subscription.gift` + N `channel.subscribe`: serve correlazione.
2. **Ritardo di sicurezza per la moderazione degli alert** (es. messaggi delle donazioni approvati manualmente o filtrati prima di andare a schermo/TTS).
3. **Profanity filter sui testi dinamici** degli alert (nomi utente e messaggi offensivi).
4. **Valuta normalizzata** per confrontare donazioni in valute diverse (soglie "≥ 50 €").
5. **Modalità "solo quando live"** per timer e comandi.
6. **Variabili di sessione azzerate all'avvio della live** (contatori morti, subathon).
7. **Ripristino della scena OBS** precedente dopo un'azione temporanea.
8. **Gestione delle riconnessioni durante la live** senza alert duplicati (dedup per id provider persistito).
9. **Test di un'automazione con payload modificabile** e traccia passo-passo.
10. **Hype Train, Polls, Predictions, Shoutout, Ad break, Charity** su Twitch (EventSub li espone).
11. **Bot account separato** per scrivere in chat con un nome diverso dal broadcaster.
12. **Coda alert in pausa automatica** durante scene specifiche (es. "Starting soon", schermata di pausa).
13. **Esportazione/condivisione** di automazioni e template tra streamer.
14. **Audit log** di chi ha bannato/cambiato cosa (con moderatori multipli).
