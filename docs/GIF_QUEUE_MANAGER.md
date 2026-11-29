# GIF Queue Manager

Coda degli effetti nel server (`apps/server/src/modules/effects/queue.ts`); il player della
Browser Source disegna e conferma la fine di ogni effetto.

| Modalità | Comportamento |
|---|---|
| Sequential | un effetto alla volta |
| Stack | più effetti insieme, fino a “Contemporanei” (max 10) |
| Random Position | come Stack, posizione casuale nell'area dell'effetto |
| Fullscreen | uno alla volta a tutto schermo |
| Chaos | sovrapposizioni, limitate da contemporanei (max 12) e **effetti al minuto** |

## Regole

- **Ordine:** priorità (0–100) decrescente, poi arrivo (FIFO).
- **Esclusivo:** aspetta lo schermo libero, ferma gli altri e blocca la coda finché non finisce.
- **Limiti:** elementi massimi in coda; coda piena → scarta il nuovo o sostituisce il meno
  prioritario; durata massima per effetto.
- **Cooldown:** globale, per utente; cooldown per comando nel comando stesso.
- **Deduplicazione:** stessa richiesta dello stesso utente entro la finestra → scartata.
- **Approvazione** dei moderatori per le richieste degli spettatori.
- **Controlli:** pausa, ripresa, svuota, salta, rimuovi, cambia priorità, stop immediato.
- **Sicurezza:** se l'overlay non conferma, l'effetto si chiude dopo durata + 10 s; senza
  overlay collegati l'effetto è scartato con il motivo; dopo un riavvio i job in sospeso sono
  chiusi (“Riavvio del server”).
- **Cronologia:** ogni job con stato (in attesa di approvazione, in coda, in riproduzione,
  completato, saltato, scartato, rifiutato) e motivo; 30 giorni.

Il broadcaster e i test dalla dashboard saltano cooldown e deduplicazione.

Test: `effects.test.ts` (priorità, modalità, cooldown, deduplicazione, overflow, esclusivo,
pausa/svuota/salta/stop, approvazione, nessun overlay).
