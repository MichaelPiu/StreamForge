# Punti canale Twitch

## Flusso

1. Twitch invia la notifica EventSub `channel.channel_points_custom_reward_redemption.add`
   (WebSocket; nessun URL pubblico necessario).
2. StreamForge la deduplica (id del messaggio) e la salva nell'Event Bus come evento
   `channel_points` con `rewardId`, `rewardTitle`, `rewardCost`, `redemptionId`, testo dello
   spettatore.
3. Il trigger **Riscatto punti canale** (filtri per id o titolo) avvia l'azione collegata.
4. L'azione sceglie GIF e suono (o fa una ricerca con il testo dello spettatore), accoda
   l'effetto, l'overlay lo riproduce, la cronologia registra l'esecuzione.

## Autorizzazioni

Device Code Flow con il Client ID di un'applicazione **Public** registrata dall'utente su
dev.twitch.tv. Permessi usati per i punti canale: `channel:read:redemptions`,
`channel:manage:redemptions` (più quelli di chat e degli altri eventi, elencati nella pagina
Integrazioni).

## Ricompense esistenti e create da StreamForge

- **Esistenti** (create da Twitch o da altri strumenti): si collegano per titolo o id; StreamForge
  le riceve ma **Twitch non permette di cambiarne lo stato**: i riscatti restano da gestire nella
  coda di Twitch.
- **Create da StreamForge** (Effetti interattivi → Punti canale → “Crea su Twitch”, anche con
  testo dello spettatore): marcate “gestita da StreamForge”; con l'opzione attiva, il riscatto
  viene **completato** (FULFILLED) se l'effetto entra in coda e **annullato** (CANCELED, punti
  restituiti) se è rifiutato (cooldown, coda piena, termine bloccato…).
- Sub-action: “Completa/rimborsa riscatto” e “Abilita/pausa ricompensa”.

## Identità e provenienza dei riscatti (in sviluppo per la 0.4.0)

> Basi interne, non presenti nelle versioni pubblicate. I collegamenti tra ricompense e Community si
> possono solo configurare con le API interne: **non sono operativi**, non si possono attivare, non
> consegnano oggetti e non aggiornano Twitch. Decisioni: D-80…D-91 in `DECISIONS.md`.

- **Identità canonica**: `(platform, broadcaster_id, redemption_id)` (D-81).
- **Canale**: alla ricezione, `broadcaster_user_id` della notifica viene salvato nell'evento come
  `broadcasterId`. Se manca o non è un id Twitch valido (solo cifre) il campo si omette; non si usa mai
  al suo posto l'account collegato.
- **Dati autorevoli**: il motore conserva un riferimento all'evento di avvio e
  `engine.provenance(ctx)` rilegge i dati dall'Event Bus.

  | Stato | Significato |
  |---|---|
  | `event` con `redemption` e `broadcasterId` | riscatto autentico, identità canonica completa |
  | `event` con `redemption`, `broadcasterId: null` | riscatto autentico, canale non disponibile |
  | `event` con `redemption: null` | evento originale che non è un riscatto Twitch valido |
  | `derived` | evento prodotto da StreamForge, anche se la catena nasce da un riscatto |
  | `none` | avvio diretto: manuale, API, debugger, premio dello Shop |
  | `unverified` | provenienza non dimostrabile |

  Solo il primo caso potrà autorizzare una consegna.
- **Argomenti informativi**: `%broadcasterId%`, `%rewardId%`, `%redemptionId%` e gli altri servono alle
  automazioni, si possono riscrivere e non provano nulla.
- **Azioni figlie, macro, tentativi, Riesegui e riavvio** conservano l'evento originale. Riesegui di un
  riscatto autentico resta autentico: chi consegnerà dovrà deduplicare per identità canonica.
- **Cambio account**: un evento ricevuto per un canale resta di quel canale anche se poi se ne collega
  un altro.
- **Eventi precedenti**: senza canale salvato, `broadcasterId` resta `null`. Nessuna ricostruzione.

Ancora da realizzare: la consegna con registro e deduplicazione, il confronto con il canale del
collegamento e, prima di ogni aggiornamento remoto, con l'account autorizzato. «Completa/rimborsa
riscatto» usa ancora gli argomenti dell'automazione.

## Verificato e non verificato

- Test automatici con un **server Twitch simulato** (Device Code Flow, sottoscrizioni EventSub,
  notifiche duplicate, chat, aggiornamento dello stato del riscatto): `integrations.test.ts`,
  `effects.test.ts`; provenienza e canale: `p4-event-provenance.test.ts`.
- **Non verificato con un account Twitch reale.**
