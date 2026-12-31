# Collaudo reale della 0.4.0

Prove su hardware, account e servizi reali, eseguite dal proprietario. Una voce senza esito **non è verificata**: i test automatici usano servizi simulati e non la sostituiscono.

- Installazione dal Community App Store dopo la pubblicazione, con i dati messi al sicuro prima: [RELEASE_PLAN_0.4.0.md](RELEASE_PLAN_0.4.0.md), passo E.
- Nell'esito: data, ambiente, risultato osservato. Mai password, token, chiavi o recovery key.
- **Min** = collaudo minimo subito dopo l'installazione: se una voce fallisce si valuta il rollback. Le altre voci possono seguire, ma restano dichiarate non verificate.

## R4 — umbrelOS sul Mac Pro 6,1

| # | Min | Prova | Esito atteso | Esito |
|---|---|---|---|---|
| R4-1 | ● | Aggiornamento dallo store, dalla versione installata alla 0.4.0 | stato `ready`, versione 0.4.0, copia `pre-migration` presente | |
| R4-2 | ● | Controllo dei dati: automazioni, overlay, comandi, punti, account collegati | come prima; chiavi API e webhook ancora validi | |
| R4-3 | ● | Riavvio dell'app, poi del Mac Pro | l'app riparte da sola, dati presenti | |
| R4-4 | ● | Automazione con «Esegui script» che restituisce un testo; poi **Diagnostica → Sandbox degli script** | risultato corretto, sandbox attiva | |
| R4-5 | ● | Backup `.sfbak` con la 0.4.0 e ripristino dello stesso file | dati presenti; chiavi API e webhook revocati; ripristino elencato in **Recupero** | |
| R4-6 | | Ritorno alla versione precedente (ROLLBACK.md, sezione F) e nuovo aggiornamento | dati di prima dell'aggiornamento | |
| R4-7 | | CPU e memoria a riposo e con uno script in esecuzione | annotare i valori: non esistono misure su questo hardware | |
| R4-8 | | L'interfaccia di Umbrel propone da sola l'aggiornamento | proposto, senza usare il terminale | |

R4-5 revoca le chiavi API e i webhook in uso: eseguilo quando puoi ricrearli.

## R3 — Servizi e dispositivi reali

| # | Min | Prova | Esito atteso | Esito |
|---|---|---|---|---|
| R3-1 | ● | OBS: overlay esistente nella Browser Source; cambio scena da un'automazione | overlay invariato, scena cambiata | |
| R3-2 | ● | Twitch: accesso, messaggio in chat, un follow o un evento reale | ricevuti una volta | |
| R3-3 | ● | Channel Points: ricompensa di prova collegata a un oggetto; un riscatto da un altro account | un solo oggetto consegnato, riga nel registro, stato su Twitch come configurato | |
| R3-4 | | Channel Points: ricompensa collegata a un'azione | l'azione parte una volta | |
| R3-5 | | Channel Points: riscatto già rimborsato a mano su Twitch, poi **Aggiorna** | nessuna modifica remota errata, stato riallineato o segnalato | |
| R3-6 | ● | Comandi `!inv`, `!buy`, `!use` da un account spettatore | risposta singola; punti e oggetti coerenti | |
| R3-7 | | Punti per il tempo di permanenza durante una diretta di prova | accrediti solo con diretta attiva, secondo la configurazione | |
| R3-8 | | Widget nuovi in OBS: ultimi riscatti, saldo punti, oggetti ricevuti | aggiornamento e leggibilità corretti | |
| R3-9 | | Desktop Bridge sul PC dello streamer: abbinamento, notifica, volume, revoca ([DESKTOP_BRIDGE.md](DESKTOP_BRIDGE.md)) | comandi eseguiti; dopo la revoca il successivo è rifiutato | |
| R3-10 | | Stream Deck fisico: i cinque tasti, riavvio del server ([STREAMDECK.md](STREAMDECK.md)) | stato corretto e riconnessione automatica | |
| R3-11 | | YouTube: chat e comandi su una diretta reale | risposta singola, quota sotto controllo | |

L'elenco esteso per l'inventario è in [INVENTORY_FINAL_CAMPAIGN.md](INVENTORY_FINAL_CAMPAIGN.md). Le prove della 0.3.0 rimaste senza esito sono in [REAL_TESTS_PLAN_0.3.0.md](REAL_TESTS_PLAN_0.3.0.md).
