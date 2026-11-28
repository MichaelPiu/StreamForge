# StreamForge — Integrazioni e limiti delle API

> Stato: Fase 0, ricerca del 2026-11-28 su documentazione ufficiale e fonti secondarie.
> Ogni voce ha un **livello di verifica**:
> - **V1** = confermato in produzione (codice già funzionante nel progetto `twitch-first-chat`).
> - **V2** = confermato dalla documentazione ufficiale.
> - **V3** = da fonti secondarie o parziali: **va verificato** con una prova reale nel primo sprint dell'integrazione (Fase 2) prima di scrivere codice che ne dipende.
>
> Nessuna integrazione verrà dichiarata completata senza test contro il servizio reale (oltre ai mock).

## 0. Riepilogo

| Integrazione | Trasporto eventi | Funziona dietro NAT senza tunnel? | Auth | Rischio |
|---|---|---|---|---|
| Twitch | EventSub **WebSocket** (in uscita) | ✅ sì | OAuth Device Code Flow (app dell'utente) | Basso |
| YouTube | gRPC **streamList** (in uscita) | ✅ sì | OAuth Google (progetto Cloud dell'utente) | Medio (quota, verifica app) |
| Kick | **Webhook** HTTPS (in ingresso) | ❌ no, serve URL pubblico | OAuth 2.1 + PKCE | Alto |
| StreamElements | **Astro** WebSocket (in uscita) | ✅ sì | JWT / Overlay token dell'utente | Basso |
| Streamlabs | **Socket API** socket.io (in uscita) | ✅ sì | Socket token (o OAuth) | Basso-medio |
| OBS Studio | obs-websocket v5 (client verso il PC) | ✅ in LAN | Password obs-websocket | Basso |
| Meld Studio | Qt WebChannel su `127.0.0.1:13376` | ❌ non raggiungibile da un altro host | Nessuna | Alto (serve Desktop Bridge) |

---

## 1. Twitch

**Documentazione**: dev.twitch.tv/docs/eventsub, dev.twitch.tv/docs/api/reference

### Autenticazione
- **Device Code Flow** (V1): l'utente registra la propria applicazione su dev.twitch.tv (Client ID/Secret), StreamForge mostra un codice, l'utente lo inserisce su `twitch.tv/activate`. Nessun redirect HTTPS verso il server di casa. Refresh automatico, validazione oraria del token (richiesta da Twitch).
- **Account bot opzionale**: secondo token per un utente "bot" che scrive in chat (Send Chat Message accetta `sender_id` diverso dal broadcaster).
- **Decisione**: ogni utente usa **la propria app Twitch** (nessun Client ID condiviso di StreamForge): niente segreti centralizzati, nessun limite condiviso. Costo: 2 minuti di setup guidato in UI.

### Eventi (EventSub WebSocket, V2)
Limiti ufficiali per coppia client/utente: **max 3 connessioni WebSocket con sottoscrizioni attive**, **max 300 sottoscrizioni per connessione**, `max_total_cost` 10 (le sottoscrizioni autorizzate dall'utente interessato costano 0). Reconnect tramite `session_reconnect` senza contare come nuova connessione. Keepalive configurabile.

Sottoscrizioni previste (Fase 2):

| Evento StreamForge | Tipo EventSub | Scope |
|---|---|---|
| follow | `channel.follow` v2 | `moderator:read:followers` |
| sub / resub / gift | `channel.subscribe`, `channel.subscription.message`, `channel.subscription.gift` | `channel:read:subscriptions` |
| bits | `channel.cheer` (e `channel.bits.use`, V3) | `bits:read` |
| raid | `channel.raid` (to_broadcaster_user_id) | — |
| channel points | `channel.channel_points_custom_reward_redemption.add` | `channel:read:redemptions` |
| chat message | `channel.chat.message` | `user:read:chat` (+ `user:bot`/`channel:bot` per bot) |
| notifiche chat (annunci, sub in chat...) | `channel.chat.notification` | `user:read:chat` |
| moderazione | `channel.moderate` v2, `channel.ban`, `channel.unban` | `moderator:read:*` |
| stream online/offline | `stream.online`, `stream.offline` | — |
| update canale | `channel.update` | — |
| hype train, poll, prediction, ad break, shoutout | rispettivi tipi | scope dedicati |

**Nota "user join"**: Twitch non espone più in modo affidabile l'ingresso dei singoli spettatori (IRC JOIN è aggregato e ritardato, e non esiste un evento EventSub equivalente). StreamForge implementerà **"primo messaggio dell'utente nella live"** (già realizzato in `twitch-first-chat`) e, opzionalmente, il polling di Get Chatters (`moderator:read:chatters`) ogni 60 s. Il limite va documentato in UI.

### Azioni (Helix, V2)
Send Chat Message, Send Announcement, Ban/Timeout/Unban, Delete Chat Message, Shoutout, Raid, Update channel info (titolo/gioco), Create Clip, Create Stream Marker, Run Commercial, gestione ricompense channel points (solo ricompense create dalla stessa app — limite ufficiale), Get Followers count.

### Limiti
- Rate limit Helix a token bucket (header `Ratelimit-Remaining`), gestito con coda per token.
- Le ricompense channel points possono essere aggiornate/rimborsate **solo se create dalla stessa Client ID**.
- Le sottoscrizioni chat contano nei limiti di "join" se l'utente non è già nella chat (rilevante solo per il bot).

---

## 2. YouTube

**Documentazione**: developers.google.com/youtube/v3/live

### Autenticazione
- Progetto **Google Cloud dell'utente** con YouTube Data API v3 abilitata.
- Flusso OAuth: obiettivo **Device Flow** "TV and Limited Input devices" (nessun redirect). **V3**: va verificato che gli scope `youtube` / `youtube.force-ssl` siano accettati dal device flow; in caso contrario fallback "redirect su `http://localhost` del PC + incolla URL/codice".
- **Rischio importante (V3)**: le app Google in stato *Testing* emettono refresh token che **scadono dopo 7 giorni**. L'utente dovrà pubblicare l'app in stato *In production* (uso personale, schermata "app non verificata" accettabile per sé stesso) oppure riautorizzare. Da verificare e guidare in UI.

### Eventi
- **`liveChatMessages.streamList`** (gRPC server-streaming, V2): invia lo storico recente e poi i nuovi messaggi in push. Costo documentato **5 unità per chiamata** (la connessione resta aperta). Una fonte secondaria sostiene che il costo reale per connessione sia diverso → da misurare.
- I tipi di messaggio includono `textMessageEvent`, `superChatEvent`, `superStickerEvent`, `newSponsorEvent` (nuovo membro), `memberMilestoneChatEvent`, `membershipGiftingEvent`, `giftMembershipReceivedEvent`, `messageDeletedEvent`, `userBannedEvent`. Super Chat, Super Sticker e membership arrivano **attraverso la chat**: non serve un'API separata.
- **Stato stream**: `liveBroadcasts.list` (`broadcastStatus=active`, 1 unità) per trovare la live attiva e il suo `liveChatId`. Polling adattivo: ogni 60 s quando offline, sospeso quando la chat è connessa.

### Azioni
`liveChatMessages.insert` (invio), `liveChatMessages.delete`, `liveChatBans.insert/delete` (ban permanente o temporaneo) — richiedono proprietario o moderatore. Aggiornamento titolo via `videos.update`.

### Limiti
- **Quota predefinita 10.000 unità/giorno** per progetto. Le scritture costano molto più delle letture (indicativamente ~50 unità per `insert`, **V3** da verificare): ordine di grandezza **~150–200 messaggi bot al giorno** prima di esaurire la quota. La UI mostrerà la quota stimata consumata e avvisi.
- Nessun evento "nuovo iscritto al canale" in tempo reale utilizzabile in live (l'API subscriptions non è pensata per questo): **non verrà offerto come trigger**.
- gRPC non distingue `LIVE_CHAT_DISABLED` da `LIVE_CHAT_ENDED` (documentato).

---

## 3. Kick

**Documentazione**: docs.kick.com (repo `KickEngineering/KickDevDocs`)

### Autenticazione
- OAuth 2.1 con **PKCE** su `id.kick.com` (V3: endpoint authorize/token/revoke/introspect). App registrata dall'utente nelle impostazioni sviluppatore di Kick.
- **V3**: verificare se Kick accetta redirect `http://` non-localhost. Se no: redirect su `http://localhost` del PC con incolla dell'URL, oppure via tunnel HTTPS.
- Una fonte secondaria indica che il refresh emette un nuovo refresh token da salvare ogni volta (rotazione) — da gestire comunque.

### Eventi — vincolo principale
- Gli eventi arrivano **solo come webhook HTTPS** verso un URL pubblico registrato nell'app Kick, firmati (consegna tramite Svix, con retry; verifica firma con chiave pubblica). Consegna *at-least-once* → **dedup obbligatoria** sull'id messaggio.
- **Non esiste** un WebSocket ufficiale per la chat. Il WebSocket usato dal sito (Pusher) **non è un'API pubblica** e non verrà usato come dipendenza (requisito del progetto).
- Tipi documentati (V2/V3): `chat.message.sent`, `channel.followed`, `channel.subscription.new`, `channel.subscription.renewal`, `channel.subscription.gifts`, `livestream.status.updated` (nome V3), `livestream.metadata.updated`, `moderation.banned`, `kicks.gifted` (aggiunto ottobre 2025).

**Conseguenza**: senza un URL pubblico, Kick funziona **solo in uscita** (inviare messaggi, aggiornare il titolo). Per ricevere eventi l'utente deve attivare un tunnel. Opzioni documentate in UI:
1. **Cloudflare Tunnel** (app disponibile per Umbrel, V3) — consigliato; esporre **solo** il percorso `/hooks/kick`.
2. **Tailscale Funnel** — alternativa.
3. Reverse proxy proprio con dominio e certificato.

StreamForge verifica la firma di ogni webhook e rifiuta tutto il resto; il percorso webhook è l'unica rotta esposta oltre agli overlay.

### Azioni
`POST /public/v1/chat` (max 500 caratteri, come utente o bot, scope `chat:write`), cancellazione messaggi (`moderation:chat_message:manage`), ban/timeout (scope moderazione), aggiornamento canale. Rate limit con HTTP 429.

---

## 4. StreamElements

**Documentazione**: docs.streamelements.com (WebSocket/Astro riscritta il 2026-03-20)

- **Eventi**: gateway **Astro** `wss://astro.streamelements.com`, messaggi `subscribe` per topic (es. `channel.activities`, `channel.tips`), con `token_type` `jwt` o token overlay. In uscita → nessun tunnel. (V2)
- **REST** `https://api.streamelements.com/kappa/v2` per attività, tip, contatori. La documentazione ufficiale REST è dichiarata obsoleta da più fonti → verificare ogni endpoint prima di usarlo. (V3)
- **Auth**: l'utente copia il **JWT** dal proprio pannello (Account → Channels). È un segreto potente (accesso completo all'account SE): cifrato a riposo, mai mostrato di nuovo in UI. OAuth2 per terze parti esiste ma richiede approvazione di StreamElements (V3).
- **Uso**: importare tip/donazioni SE come eventi `donation` in StreamForge. **Non** replicheremo le overlay SE né useremo i loro asset.
- **Legacy**: `realtime.streamelements.com` (socket.io) ancora attivo ma da non usare per nuovo codice.

## 5. Streamlabs

**Documentazione**: dev.streamlabs.com (v1 e v2.0 coesistono)

- **Eventi**: **Socket API** (socket.io) con *socket token* passato in query. Eventi `donation`, oltre ad eventi re-inoltrati delle piattaforme (che ignoreremo: li riceviamo già alla fonte). In uscita → nessun tunnel. (V2)
- **Auth**: via più semplice = l'utente copia il **Socket API Token** dal pannello Streamlabs (Settings → API Settings). Alternativa: OAuth app (`/api/v2.0/token`, scope `socket.token`, `donations.read`) — la registrazione delle app Streamlabs può richiedere approvazione (V3).
- **Uso**: donazioni Streamlabs → evento `donation` (con `amount`, `currency`, `message`). Lettura storico donazioni via REST opzionale.

## 6. OBS Studio

**Documentazione**: github.com/obsproject/obs-websocket (protocollo v5)

- Incluso in OBS ≥ 28, porta predefinita **4455**, autenticazione challenge/response con password. Protocollo v5 non compatibile con v4 (non supporteremo v4). (V2)
- StreamForge si collega come **client** dal server all'IP del PC (V3: OBS deve accettare connessioni dalla LAN; Windows Firewall può bloccarle → guida in UI).
- Richieste: scene (lista, corrente, cambio, studio mode), sorgenti (visibilità, impostazioni, trasformazioni), input audio (volume, mute, monitor), filtri (on/off, impostazioni), transizioni, `GetSourceScreenshot`, stream/record/replay buffer/virtual cam, `TriggerHotkeyByName`, batch requests.
- Eventi: cambio scena, stato stream/record, mute/volume, input creati/rimossi, eventi "high volume" (meter audio) solo su richiesta esplicita.
- Libreria: `obs-websocket-js` (MIT).
- **Sicurezza**: la password OBS è un segreto cifrato a riposo. Raccomandare la password sempre attiva.

## 7. Meld Studio

**Documentazione**: `MeldStudio/streamdeck/WebChannelAPI.md` (pubblicata da Meld)

- Server **Qt WebChannel** su `127.0.0.1:13376`, da abilitare in Settings → Advanced. Espone scene, tracce audio, effetti, stato di streaming/registrazione tramite oggetti Qt (signal/slot). (V2 parziale: l'elenco completo dei metodi va letto e testato.)
- **Ascolta solo in locale e non ha autenticazione**: un server Umbrel non può raggiungerlo, e non va esposto in rete.
- **Soluzione proposta**: **StreamForge Desktop Bridge**, piccolo agente sul PC (Node single-binary o Tauri) che:
  1. si collega a Meld su `127.0.0.1:13376`;
  2. apre **in uscita** una WebSocket autenticata (token di pairing) verso StreamForge;
  3. inoltra comandi ed eventi.
  Lo stesso Bridge abiliterà in futuro azioni locali al PC (hotkey, avvio programmi, VTube Studio, Voicemod).
- Meld è disponibile per Windows e macOS: il Bridge dovrà supportare entrambi.
- Classificazione: **funzionalità con limitazioni**, Fase 2b (dopo il core Fase 2).

## 8. Webhook generici e HTTP in ingresso

- Endpoint `/hooks/:hookId` con segreto per hook, verifica HMAC (o token in header), payload JSON mappato su un evento `custom`.
- Esposto solo tramite `PROXY_AUTH_WHITELIST` e solo se l'utente lo abilita. Rate limit dedicato.
- Utile per Ko-fi, Fourthwall, IFTTT, script personali, Stream Deck/Companion via HTTP.

## 9. Verifiche da eseguire all'inizio della Fase 2 (checklist)

- [ ] Google Device Flow con scope YouTube: accettato o rifiutato?
- [ ] Scadenza refresh token Google in Testing vs Production per app personali.
- [ ] Costo reale in quota di `streamList` su una live di 3 ore; costo di `liveChatMessages.insert`.
- [ ] Kick: redirect URI ammessi, rotazione refresh token, nome esatto evento stato live, verifica firma.
- [ ] Kick: funzionamento via Cloudflare Tunnel su Umbrel.
- [ ] Twitch: `channel.bits.use` disponibile e differenze da `channel.cheer`.
- [ ] StreamElements Astro: topic esatti per tip/follow/sub e payload.
- [ ] Streamlabs: payload attuale dell'evento `donation` sulla Socket API.
- [ ] OBS: connessione da Umbrel a PC Windows/macOS con firewall predefinito.
- [ ] Meld: elenco completo oggetti/metodi WebChannel su una installazione reale.
