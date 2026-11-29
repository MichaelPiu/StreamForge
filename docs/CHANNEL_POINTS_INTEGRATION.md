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

## Verificato e non verificato

- Test automatici con un **server Twitch simulato** (Device Code Flow, sottoscrizioni EventSub,
  notifiche duplicate, chat, aggiornamento dello stato del riscatto): `integrations.test.ts`,
  `effects.test.ts`.
- **Non verificato con un account Twitch reale.**
