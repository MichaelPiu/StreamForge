# Parità funzionale con Streamer.bot

- **Data:** 2026-11-29 · milestone `overlay-studio` (release 0.2.0)
- **Fonti (documentazione ufficiale, lette in questa data):** docs.streamer.bot (indice `/api/triggers`, `/api/sub-actions`, sitemap parziale, guide `core/actions`, `core/triggers`, `core/variables`, `core/commands`, `core/timers`, `core/credits`, `core/import-export`, `core/backup`, `core/hotkeys`, `core/midi`, `core/voice-control`, `core/quotes`), docs.streamer.bot/api (WebSocket, HTTP, UDP), streamer.bot/features.
- **Cosa NON significa questa matrice:** StreamForge non è “compatibile al 100%” con Streamer.bot e non importa i suoi file di esportazione (formato UUEncoded proprietario). L'obiettivo è la massima parità **funzionale** su un server domestico (Umbrel), senza simulare ciò che richiede il PC di streaming.

## Come leggere gli stati

| Stato | Significato |
|---|---|
| **IMPLEMENTATA** | Funziona dall'evento all'esecuzione dell'azione ed è coperta da test automatici. Per le piattaforme esterne i test usano server **simulati** che seguono i protocolli ufficiali: la colonna *Test* lo dice esplicitamente. |
| **PARZIALMENTE IMPLEMENTATA** | Funziona, ma con un perimetro ridotto rispetto a Streamer.bot (indicato in *Limitazioni*). |
| **MANCANTE** | Non presente in questa release; decisione e priorità indicate. |
| **NON APPLICABILE** | Richiede il desktop Windows o un'architettura diversa da un server; spiegazione in *Limitazioni*. |
| **BLOCCATA DA API ESTERNA** | La piattaforma non offre (o non permette in LAN) l'API necessaria. |

Legenda delle colonne: *SB* = presente in Streamer.bot · *Desiderato* = stato obiettivo · *Prio* = P0…P3 · *Compl.* = complessità (B/M/A) · *Test* = test automatici (file in `apps/server/test/`).

## A. Motore di automazione

| Funzionalità | Descrizione | SB | StreamForge | Desiderato | Dipendenze / API | Prio | Compl. | Test | Limitazioni |
|---|---|---|---|---|---|---|---|---|---|
| Actions | Azione con nome, gruppo, coda, abilitazione | Sì | **IMPLEMENTATA** | — | Motore (`modules/automation`) | P0 | M | automation.test.ts | — |
| Sub-Actions | Passi eseguiti in ordine, attivabili/disattivabili | Sì | **IMPLEMENTATA** | — | Sub-Action Registry | P0 | M | automation.test.ts (ogni tipo del catalogo ha un gestore) | 101 tipi; quelli di integrazioni non collegate falliscono con messaggio chiaro |
| Triggers | Più trigger per azione, con criteri | Sì | **IMPLEMENTATA** | — | Trigger Registry sull'Event Bus | P0 | M | automation.test.ts | Criteri: piattaforma, utente, importo min/max, testo, ricompensa, tier, mesi, quantità, spettatori |
| Action Queues | Code bloccanti/non bloccanti, pausa, svuota, contatore | Sì | **IMPLEMENTATA** | — | Queue Manager persistente | P0 | M | automation.test.ts (sequenzialità misurata) | Non bloccante = fino a 16 in parallelo |
| Always Run | Esegue anche con coda in pausa | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Random action / gruppi casuali con peso | Una sub-action a caso | Sì | **IMPLEMENTATA** | — | — | P1 | B | catalogo | — |
| Concurrent | Sub-action in parallelo | Sì | **IMPLEMENTATA** | — | — | P1 | B | — | — |
| Argument stack | Argomenti locali dell'esecuzione | Sì | **IMPLEMENTATA** | — | `%nome%`, `%a.b.c%` | P0 | M | automation.test.ts | Ispezione in Cronologia |
| Variabili globali persistenti/temporanee | Set/Get/Delete, `~nome~` | Sì | **IMPLEMENTATA** | — | SQLite | P0 | B | automation.test.ts (sopravvivono al riavvio) | — |
| Variabili per utente | Valori per spettatore | Sì | **IMPLEMENTATA** | — | — | P1 | B | — | Per login, non per piattaforma separata |
| Funzioni in linea | `$math()$`, `$length()$`… | Sì (mXparser) | **IMPLEMENTATA** | — | Parser proprio (nessun eval) | P1 | M | automation.test.ts | Insieme di funzioni ridotto rispetto a mXparser |
| Condizioni (If/Else) | 17 operatori, regex, gruppo, ruolo | Sì | **IMPLEMENTATA** | — | Condition Engine | P0 | M | automation.test.ts | Regex con protezione dal backtracking |
| While / Repeat / Loop break / continue | Cicli | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | Massimo 1000 iterazioni |
| Switch / Case | Ramo per valore | Sì | **IMPLEMENTATA** | — | — | P1 | B | catalogo | — |
| Break | Interrompe l'azione | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Run Action (attesa/senza) | Azioni concatenate | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Protezione dalla ricorsione | Profondità, catene, passi | Parziale | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | 8 livelli in linea, 16 accodati, 10 000 passi |
| Delay (fisso/casuale) | Attesa | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | Massimo 10 minuti |
| Timer | Intervallo fisso/casuale, righe di chat | Sì | **IMPLEMENTATA** | — | Scheduler | P0 | M | parziale (unit) | Righe contate su tutte le piattaforme insieme |
| Scheduler (cron) | Trigger a orario | Sì (v1.1) | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | Ora del server |
| Cooldown | Comandi globale/utente; effetti | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts, effects.test.ts | — |
| Retry | Nuovi tentativi con backoff | No (C#) | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Gestione errori | Stop o continua, log, cronologia | Parziale | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Execution History | Stato, durata, argomenti, log, riesegui | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | 7 giorni |
| Priorità delle azioni | Ordine in coda | No (code) | **PARZIALMENTE** | IMPLEMENTATA | — | P2 | B | — | Priorità vera solo nella coda degli effetti; le azioni seguono l'ordine di arrivo |
| Dedup eventi riconsegnati | Una sola esecuzione per evento+trigger | — | **IMPLEMENTATA** | — | Event Bus at-least-once | P0 | B | automation.test.ts | — |
| Execute C# Code | Codice arbitrario | Sì | **NON APPLICABILE** | — | — | — | — | — | Eseguire codice arbitrario sul server Umbrel non è sicuro (node:vm non è una sandbox). Alternativa: Plugin API fuori processo e funzioni in linea |
| Custom trigger da codice | `CPH.RegisterCustomTrigger` | Sì | **IMPLEMENTATA** (equivalente) | — | Eventi personalizzati + Plugin API | P1 | B | integrations.test.ts | — |
| Import/Export azioni | Bundle condivisibile | Sì (UUEncoded) | **IMPLEMENTATA** | — | JSON `streamforge.automation` | P0 | B | automation.test.ts | Non legge i file di Streamer.bot |
| Backup/Restore | Configurazione completa | Sì | **IMPLEMENTATA** | — | `.sfbak` cifrato (0.1.0) | P0 | — | backup.test.ts | Include ora overlay, risorse e automazioni |

## B. Chat e comandi

| Funzionalità | Descrizione | SB | StreamForge | Desiderato | Dipendenze / API | Prio | Compl. | Test | Limitazioni |
|---|---|---|---|---|---|---|---|---|---|
| Comandi personalizzati | Inizia con / esatto / ovunque / regex | Sì | **IMPLEMENTATA** | — | — | P0 | M | automation.test.ts | — |
| Alias | Più alias per comando | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Permessi e ruoli | broadcaster, moderator, vip, subscriber; utenti; gruppi | Sì (utenti/gruppi) | **IMPLEMENTATA** | — | Badge EventSub | P0 | B | automation.test.ts | — |
| Cooldown globali e per utente | — | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | — |
| Limiti per live | Per utente e totali | Parziale | **IMPLEMENTATA** | — | — | P1 | B | — | Live = dall'ultimo stream.online |
| Risposte automatiche | Testo con variabili, risposta al messaggio | Sì | **IMPLEMENTATA** | — | Helix `POST /chat/messages` | P0 | B | integrations.test.ts (mock) | Solo Twitch |
| Moderazione | timeout, ban, elimina messaggio | Sì | **IMPLEMENTATA** | — | Helix moderation | P1 | B | catalogo (mock non esteso) | Solo Twitch |
| Shoutout | `/shoutouts` | Sì | **IMPLEMENTATA** | — | Helix | P1 | B | — | Solo Twitch, non testato su Twitch reale |
| Annunci | `/chat/announcements` | Sì | **IMPLEMENTATA** | — | Helix | P2 | B | — | Idem |
| Gestione utenti | Ultimi utenti visti, primo messaggio | Sì | **IMPLEMENTATA** | — | — | P1 | B | — | — |
| Gruppi | Aggiungi/rimuovi/svuota, trigger | Sì | **IMPLEMENTATA** | — | — | P1 | B | automation.test.ts | — |
| Citazioni (Quote) | Aggiungi, leggi, casuale, elimina | Sì | **IMPLEMENTATA** | — | — | P2 | B | automation.test.ts | — |
| Leaderboard | Classifica punti, widget overlay | Sì | **IMPLEMENTATA** | — | — | P2 | B | automation.test.ts | — |
| Contatori | Contatori nominati, widget | Sì | **IMPLEMENTATA** | — | — | P2 | B | automation.test.ts | — |
| Punti interni e ricompense | Assegna, trasferisci, costo comandi, attivi | Sì | **IMPLEMENTATA** | — | — | P2 | M | automation.test.ts | Niente moltiplicatori di gruppo |
| Credits (titoli di coda) | Riepilogo della live | Sì | **PARZIALMENTE** | IMPLEMENTATA | — | P3 | B | — | Widget “ultimi eventi” nel template Final Credits; nessun conteggio per categoria |
| First words | Primo messaggio della live | Sì | **IMPLEMENTATA** | — | — | P1 | B | — | — |
| Pyramid, watch streak, modiversary | Trigger Twitch particolari | Sì | **MANCANTE** | P3 | EventSub | P3 | B | — | Non ancora mappati |

## C. Piattaforme

| Funzionalità | Descrizione | SB | StreamForge | Desiderato | Dipendenze / API | Prio | Compl. | Test | Limitazioni |
|---|---|---|---|---|---|---|---|---|---|
| Twitch: accesso | OAuth | Sì | **IMPLEMENTATA** | — | Device Code Flow (client “Public”) | P1 | M | integrations.test.ts (mock) | **Non verificato su Twitch reale.** Serve un'app registrata su dev.twitch.tv dall'utente |
| Twitch: follow, sub, resub, gift, bits, raid | EventSub WebSocket | Sì | **IMPLEMENTATA** | — | `channel.follow` v2, `channel.subscribe`, `.subscription.message`, `.subscription.gift`, `channel.cheer`, `channel.raid` | P1 | M | integrations.test.ts (mock) | Non verificato su Twitch reale |
| Twitch: punti canale | Riscatti, stato, ricompense | Sì | **IMPLEMENTATA** | — | `channel_points_custom_reward_redemption.add`, Helix custom_rewards | P1 | M | integrations.test.ts, effects.test.ts (mock) | Completamento/rimborso solo per ricompense create da StreamForge (regola Twitch) |
| Twitch: chat in/out | Messaggi, ruoli, risposte | Sì | **IMPLEMENTATA** | — | `channel.chat.message`, Helix chat | P1 | M | integrations.test.ts (mock) | — |
| Twitch: live on/off, ban, hype train, sondaggi, pronostici, shoutout ricevuti, pubblicità | Trigger | Sì | **PARZIALMENTE** | IMPLEMENTATA | EventSub | P1 | B | mappatura unit | Solo eventi d'inizio (begin), non progress/end |
| Twitch: titolo, categoria, marker, clip | Azioni canale | Sì | **IMPLEMENTATA** | — | Helix | P2 | B | — | Non testato su Twitch reale |
| Twitch: sondaggi/pronostici/raid in uscita, Guest Star, tag, pin | Azioni | Sì | **MANCANTE** | P3 | Helix | P3 | B | — | — |
| Twitch: shared chat, emote 7TV/BTTV | Trigger | Sì | **MANCANTE** | P3 | — | P3 | M | — | — |
| YouTube | Live chat, Super Chat, membri | Sì | **MANCANTE** | IMPLEMENTATA | Data API v3, OAuth Google (progetto Cloud dell'utente), quota | P1 | A | — | M3 (0.3.0, non rilasciata): modulo opzionale con chat, Super Chat, abbonamenti e moderazione; lettura con budget di quota. Provato solo con server simulato |
| Kick | Chat, follow, sub, kicks | Sì (API pubblica) | **BLOCCATA DA API ESTERNA** | IMPLEMENTATA | Kick Public API: eventi solo via webhook HTTPS pubblico | P2 | M | — | Un Umbrel in LAN non ha un URL pubblico; con un tunnel sarebbe possibile (webhook in entrata già presente) |
| Comandi multi-piattaforma | Stesso comando su più piattaforme | Sì | **IMPLEMENTATA** | — | — | P0 | B | automation.test.ts | Oggi riceve chat solo Twitch |

## D. Software di streaming

| Funzionalità | Descrizione | SB | StreamForge | Desiderato | Dipendenze / API | Prio | Compl. | Test | Limitazioni |
|---|---|---|---|---|---|---|---|---|---|
| OBS: connessione | obs-websocket 5 con autenticazione | Sì (4 e 5) | **IMPLEMENTATA** | — | obs-websocket 5 | P1 | M | integrations.test.ts (mock) | **Non verificato con OBS reale.** Solo v5 (OBS 28+) |
| OBS: scene, sorgenti, filtri, muto, testo, URL browser, media | Azioni | Sì | **IMPLEMENTATA** | — | SetCurrentProgramScene, SetSceneItemEnabled, SetSourceFilterEnabled, SetInputMute, SetInputSettings, TriggerMediaInputAction | P1 | M | integrations.test.ts (mock) | — |
| OBS: streaming, registrazione, replay, screenshot | Azioni | Sì | **IMPLEMENTATA** | — | Start/Stop/Toggle, SaveReplayBuffer, SaveSourceScreenshot | P1 | B | — | Screenshot salvato sul PC con OBS |
| OBS: richiesta grezza | Qualsiasi requestType | Sì (raw) | **IMPLEMENTATA** | — | — | P2 | B | — | — |
| OBS: trigger scena, streaming, registrazione, connessione | Eventi | Sì | **IMPLEMENTATA** | — | — | P1 | B | integrations.test.ts | Vendor event non mappati |
| Browser Source OBS | Overlay | Sì (HTML overlay) | **IMPLEMENTATA** | — | WebSocket overlay (0.1.0) | P0 | — | studio.test.ts | — |
| Streamlabs Desktop | Remote control | Sì | **MANCANTE** | P3 | API locale sul PC | P3 | M | — | Applicazione desktop (accesso via LAN da verificare) |
| Meld Studio | WebSocket | Sì | **MANCANTE** | P3 | — | P3 | M | — | — |
| PolyPop | Plugin | Sì | **NON APPLICABILE** | — | — | — | — | — | Software desktop |

## E. Funzionalità avanzate

| Funzionalità | Descrizione | SB | StreamForge | Desiderato | Dipendenze / API | Prio | Compl. | Test | Limitazioni |
|---|---|---|---|---|---|---|---|---|---|
| Hotkeys | Tasti come trigger | Sì (globali) | **PARZIALMENTE** | — | Desktop Bridge (pagina web) | P2 | B | — | Solo con la pagina Bridge in primo piano: il browser non consente scorciatoie globali |
| Keypress in uscita | Simula tasti | Sì | **NON APPLICABILE** | — | — | — | — | — | Servirebbe un programma nativo sul PC |
| Voice Control | Comandi vocali | Sì (Windows SAPI) | **PARZIALMENTE** | — | Desktop Bridge, Web Speech API | P2 | B | — | Chrome invia l'audio ai server di Google; italiano |
| MIDI in/out | Controller MIDI | Sì | **IMPLEMENTATA** | — | Desktop Bridge, Web MIDI | P2 | B | — | Solo Chrome/Edge sul PC, pagina aperta |
| Controller (gamepad) | Pulsanti come trigger | Sì | **IMPLEMENTATA** | — | Gamepad API | P3 | B | — | Pagina aperta |
| Stream Deck | Plugin | Sì | **PARZIALMENTE** | — | Plugin API HTTP/WebSocket | P1 | B | integrations.test.ts | Nessun plugin Elgato dedicato: si usano azioni “richiesta web”/“website” del Deck o Touch Portal verso `/api/ext` |
| WebSocket Server | API per client esterni | Sì | **IMPLEMENTATA** | — | `/ws/ext` (auth con chiave) | P1 | M | integrations.test.ts | Protocollo proprio, non quello di Streamer.bot |
| WebSocket Client | Connessione a servizi esterni | Sì | **MANCANTE** | P3 | — | P3 | M | — | — |
| HTTP Server/API | Do Action, eventi, globali | Sì | **IMPLEMENTATA** | — | `/api/ext/v1` con chiavi e permessi | P1 | B | integrations.test.ts | — |
| Richieste HTTP in uscita | Fetch URL | Sì | **IMPLEMENTATA** | — | Protezione SSRF | P1 | B | automation.test.ts | Rete locale bloccata salvo autorizzazione |
| Webhook in entrata | Servizi esterni → evento | Sì | **IMPLEMENTATA** | — | `/hooks/<token>` | P1 | B | integrations.test.ts | — |
| UDP | DoAction via UDP | Sì | **NON APPLICABILE** | — | — | — | — | — | Servirebbe una porta UDP pubblicata su Umbrel; usato da VoiceAttack (desktop). HTTP copre lo stesso caso |
| File Watcher | Modifiche ai file | Sì | **MANCANTE** | P3 | — | P3 | B | — | Il trigger esiste nel catalogo ma non è ancora generato |
| File I/O | Leggi/scrivi righe | Sì | **IMPLEMENTATA** | — | Cartella `DATA_DIR/files` | P2 | B | automation.test.ts | Solo nella cartella di StreamForge (nessun accesso al resto del disco) |
| Esecuzione programmi | Run a Program | Sì | **NON APPLICABILE** | — | — | — | — | — | Sicurezza del server; nel container non ci sono i programmi del PC |
| Suoni | Riproduci suono | Sì (sul PC) | **IMPLEMENTATA** (negli overlay) | — | Audio Engine nella Browser Source | P1 | M | effects.test.ts | Il suono esce da OBS, non dalle casse del PC |
| Notifiche toast / TTS | Notifica, sintesi vocale | Sì | **PARZIALMENTE** | — | Desktop Bridge | P3 | B | — | Con la pagina Bridge aperta |
| Eventi personalizzati | Custom event | Sì | **IMPLEMENTATA** | — | — | P1 | B | integrations.test.ts | — |
| Backup locali e cloud | — | Sì | **PARZIALMENTE** | — | `.sfbak` | P0 | — | backup.test.ts | Nessun backup cloud |
| Plugin / estensioni | Estensioni della community | Sì (C#) | **IMPLEMENTATA** (fuori processo) | — | Plugin API con permessi | P2 | M | integrations.test.ts | Nessun codice di terzi dentro il server (isolamento) |

## F. Integrazioni aggiuntive

| Integrazione | SB | StreamForge | Note |
|---|---|---|---|
| Discord (webhook) | Sì | **IMPLEMENTATA** | Sub-action “Webhook Discord” (solo URL `discord.com/api/webhooks/…`) |
| Ko-Fi, Patreon, Fourthwall, Shopify, Throne, TipeeeStream, Treatstream, DonorDrive, Pally.gg | Sì | **PARZIALMENTE** | Tramite **webhook in entrata** se il servizio invia webhook a un URL raggiungibile: su Umbrel in LAN serve un tunnel. Nessuna verifica della firma specifica di ogni servizio |
| StreamElements / Streamlabs (donazioni) | Sì | **MANCANTE** | Socket API con token personale: P2 |
| Crowd Control, HypeRate, Pulsoid, Speaker.bot, Lumia, T.I.T.S., VTube Studio, Voicemod, Elgato Wave Link/Camera Hub/Control Center/Studio, Obsbot, Streamloots, StreamFog, mtion, IFTTT | Sì | **MANCANTE / NON APPLICABILE** | La maggior parte sono applicazioni desktop o servizi con API proprie; raggiungibili oggi solo via Plugin API/webhook. Nessuna è dichiarata disponibile |
| Streamer.bot Remote / Decks / Chat | Sì | **NON APPLICABILE** | Componenti propri di Streamer.bot |

## G. Overlay ed effetti interattivi (oltre Streamer.bot)

| Funzionalità | SB | StreamForge | Test | Limitazioni |
|---|---|---|---|---|
| Overlay Studio (editor visuale, 37 template, animazioni) | HTML overlay base | **IMPLEMENTATA** | studio.test.ts, verifica nel browser | Verifica in OBS reale a carico dell'utente |
| Import/Export `.sf-overlay`, ZIP, HTML, widget StreamElements | No | **IMPLEMENTATA** | studio.test.ts, security-import.test.ts | Widget SE: vedi OVERLAY_IMPORT_EXPORT.md |
| Interactive GIF & Sound (GIPHY, Tenor, libreria locale, coda) | No (Lumia) | **IMPLEMENTATA** | effects.test.ts | GIPHY/Tenor testati con risposte simulate: **nessuna chiave reale usata** |
| Comandi e punti canale per GIF/suoni | — | **IMPLEMENTATA** | effects.test.ts (EventSub simulato) | — |
| GIF Request Mode con moderazione | — | **IMPLEMENTATA** | effects.test.ts | Filtro di contenuto = rating del provider + blocklist; nessuna analisi delle immagini |
| Sub-action effetti (13) | — | **IMPLEMENTATA** | automation.test.ts (catalogo) | — |

## Riepilogo

| Stato | Funzionalità (righe A–G) |
|---|---|
| IMPLEMENTATA | 73 |
| PARZIALMENTE IMPLEMENTATA | 9 |
| MANCANTE | 9 |
| NON APPLICABILE (incl. una riga “mancante / non applicabile”) | 7 |
| BLOCCATA DA API ESTERNA | 1 |
| **Totale righe** | **99** |

“IMPLEMENTATA” per Twitch e OBS significa: implementata secondo la documentazione ufficiale e provata contro server simulati; **la verifica con un account Twitch e un OBS reali non è ancora stata fatta**.

## Roadmap delle mancanti

1. **P1 — YouTube** (live chat, Super Chat, membri) con Google OAuth Device Flow del progetto Cloud dell'utente e polling adattivo alla quota.
2. **P1 — Verifica reale** di Twitch e OBS sul Mac Pro (prerequisito per dichiararle “verificate”).
3. **P2 — Donazioni StreamElements/Streamlabs** (socket API), **Kick** tramite tunnel + webhook firmati, priorità delle azioni in coda.
4. **P3 — Trigger Twitch rari** (pyramid, watch streak, shared chat, progress/end di hype train e sondaggi), WebSocket client, File Watcher, Streamlabs Desktop/Meld via connettore locale.
