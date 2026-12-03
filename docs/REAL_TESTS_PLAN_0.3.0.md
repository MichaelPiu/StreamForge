# Piano delle verifiche reali della 0.3.0 (R3, R4)

Queste prove richiedono hardware, account e servizi reali. Le esegue il proprietario nel proprio ambiente. Finché una prova non ha un esito riportato dal proprietario, la funzione resta **non verificata** nelle note di rilascio.

Le prove in container (umbrelOS 2.0.2 containerizzato su amd64 e arm64, CI privata) **non equivalgono** a una validazione sul Mac Pro fisico.

Regole:
- nessun segreto (password, token, chiavi, recovery key) si scrive in questo documento, nei log condivisi o in chat;
- si registrano solo gli esiti osservati; una voce senza esito resta vuota;
- prima di ogni prova sul Mac Pro: backup `.sfbak` scaricato (ora chiede la password dell'account), recovery key confermata, copia di `keys/` (ROLLBACK.md, «Prima di ogni aggiornamento»).

## Installare la candidata 0.3.0 senza pubblicarla

L'immagine 0.3.0 non è su GHCR. Per provarla sul Mac Pro senza pubblicare nulla:

1. Sul Mac Pro, in una cartella di lavoro, il sorgente del commit candidato (dal repository privato).
2. Build locale dell'immagine (architettura del Mac Pro, amd64):
   ```bash
   sudo docker build -f deploy/docker/Dockerfile --build-arg VERSION=0.3.0 -t streamforge-candidate:0.3.0 .
   ```
3. Installazione manuale del pacchetto (UMBREL_INSTALL.md, metodo A), sostituendo nella riga `image` del compose l'immagine locale `streamforge-candidate:0.3.0`.
4. Dopo la prova, per tornare indietro: ROLLBACK.md, sezione E (0.3.0 → 0.2.1 o 0.2.0, con la copia `pre-migration`).

## R4 — umbrelOS reale sul Mac Pro 6,1

| # | Prova | Prerequisiti | Esito atteso | Esito |
|---|---|---|---|---|
| R4-1 | Completare il collaudo 0.2.0 (passi 1–6 di MACPRO_REAL_HARDWARE_TEST.md) | Mac Pro con umbrelOS, backup | base reale per il confronto | |
| R4-2 | Aggiornamento 0.2.x → candidata 0.3.0, poi riavvio del Mac Pro | backup, recovery key, copia di `keys/` | 8 migrazioni applicate, copia `pre-migration` in `data/backups`, dati presenti, moduli nuovi spenti | |
| R4-3 | Rollback: pacchetto 0.2.1 (o 0.2.0), ripristino della copia `pre-migration` (ROLLBACK § E) | come sopra | la versione precedente parte con i dati di prima | |
| R4-4 | `measure.mjs`, `measure-automation.mjs`, `measure-creator.mjs`, `measure-community.mjs` sul Mac Pro | sorgente del candidato compilato sul Mac Pro (`npm ci && npm run build`, Node 26 o un container `node:26`), nessuna live in corso; gli script avviano un server proprio su 127.0.0.1 | confronto con i runner amd64 (RAM a riposo, CPU, latenze) | |
| R4-5 | Aggiornamento dallo store reale | solo dopo la pubblicazione | aggiornamento proposto da Umbrel e riuscito | |

## R3 — Integrazioni e servizi reali

| # | Prova | Prerequisiti | Esito atteso | Esito |
|---|---|---|---|---|
| R3-1 | Twitch: follow, sub, regali, bits → obiettivi; punti canale → suoni; punti dalla chat; moderazione prima in osservazione, poi applicazione | canale Twitch, OAuth esistente | eventi contati una volta; nessuna azione in osservazione | |
| R3-2 | YouTube: chat, Super Chat, abbonamenti, moderazione, quota | progetto Google Cloud del proprietario | quota entro il budget impostato | |
| R3-3 | OBS: template, fotogrammi chiave, numeri animati, `glass-reflection`, soundboard (volume, sovrapposizione, kill switch) | OBS sul PC, Browser Source | aspetto come nelle immagini di riferimento; nessun salto di fotogrammi visibile | |
| R3-4 | Programma musicale → Now Playing via API esterna o webhook | chiave con il solo permesso `creator:now_playing` | titolo nell'overlay, voce nell'audit | |
| R3-5 | Widget StreamElements del proprietario (pulsanti, «Salta alert», `bot:counter`), anche con percorsi relativi (script, stili, immagini del pacchetto) | i widget | funzionano o la revisione ne segnala i limiti | |

## R3-6 — Protezione dai cicli con una chat reale

I test automatici simulano l'eco dei messaggi. Con Twitch o YouTube reali va verificato che la piattaforma rimandi i messaggi in modo che StreamForge li riconosca.

| # | Prova | Esito atteso | Esito |
|---|---|---|---|
| R3-6a | Azione su «Messaggio in chat» che risponde in chat; scrivere un messaggio dal proprio account spettatore | una sola risposta; nessuna risposta alla risposta | |
| R3-6b | Stessa azione con «Includi i messaggi inviati da StreamForge» attivo | l'azione non si riattiva con il proprio messaggio; catena ferma entro 3 passaggi; voce «automation.loop_blocked» nell'audit | |
| R3-6c | Comando di chat che risponde col nome del comando stesso | una sola risposta | |
| R3-6d | Scrivere a mano dall'account del canale più messaggi di seguito che attivano un'azione | nessuna sospensione per uno streamer che scrive a mano (soglia: oltre 10 in 30 s dalla stessa azione) | |
| R3-6e | Messaggio inviato dalla dashboard (pagina Chat) | non attiva i trigger di chat | |
