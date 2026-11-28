# Verifica finale di sicurezza: ADR-028 (gerarchia delle chiavi)

> Richiesta nella revisione dello Sprint 1b ("ADR-028 approvato, con verifica finale della sicurezza").
>
> **Cosa è stato esaminato:** `core/security/keys.ts`, `core/security/recovery-key.ts`, `core/backup.ts`, `modules/security/module.ts` e il logger.
>
> **Esito:** nessun difetto nella crittografia. Ho trovato **3 difetti di robustezza**, tutti corretti con test che **falliscono sul codice precedente**, e **2 rafforzamenti** preventivi.

## Controlli eseguiti

| # | Controllo | Esito | Prova |
|---|---|---|---|
| 1 | Solo primitive standard (AES-256-GCM, HKDF-SHA256, HMAC-SHA256, `randomBytes`) di node:crypto/OpenSSL; nessun algoritmo proprio | ✅ | lettura del codice |
| 2 | Chiavi casuali da CSPRNG: master key 32 byte, recovery key 32 byte + checksum, sali 16 byte, nonce 12 byte | ✅ | `keys.test.ts` (formato e unicità) |
| 3 | Nonce GCM casuale a ogni cifratura, mai riusato con la stessa chiave. Rischio di collisione trascurabile sotto 2³² cifrature per chiave, mentre StreamForge ne fa al massimo qualche migliaio | ✅ | lettura del codice |
| 4 | Separazione dei domini: sottochiavi HKDF diverse per segreti, backup, busta di recupero, id di recupero | ✅ | etichette `streamforge/*/v1|v2` distinte |
| 5 | AAD lega ogni segreto alla sua riga, e ogni busta alla master key e alla recovery key | ✅ | test "valore spostato su un'altra riga" |
| 6 | **Tag GCM di 16 byte:** Node 26 rifiuta già i tag corti, ma ora è anche esplicito (`authTagLength: 16`) | ✅ rafforzato | nuovo test "tag accorciato" |
| 7 | **Busta di recupero con tag malformato:** prima lanciava `TypeError`, quindi errore interno 500; ora "busta danneggiata" (400) | ❌ → ✅ **corretto** | nuovo test in `keys.test.ts` |
| 8 | **Intestazione del backup costruita ad arte** (tipi sbagliati, nonce corto, `cipher: null`): prima errore 500; ora `backup_format` (400). L'intestazione è in chiaro, quindi ogni campo va validato prima dell'uso | ❌ → ✅ **corretto** | nuovo test, **fallito sul codice precedente con 500** |
| 9 | **Permessi già esistenti troppo larghi** su `keys/`, `master.key`, `recovery.json`, per esempio dopo una copia a mano o con un volume Docker creato da un altro utente: prima non venivano corretti, perché `mkdir`/`open` applicano il modo solo quando creano. Ora vengono riportati a 0700/0600 con un avviso nel log | ❌ → ✅ **corretto** | nuovo test |
| 10 | **File temporaneo rimasto da un crash** con permessi larghi: ora viene ricreato da zero (`wx`) | ✅ rafforzato | nuovo test |
| 11 | Nessuna chiave in database, log, backup e dashboard | ✅ | test esistenti: byte del DB, log catturati, backup |
| 12 | Risposte con la recovery key e download dei backup con `Cache-Control: no-store` | ✅ | test API |
| 13 | Ogni operazione che crea o sostituisce chiavi chiede di nuovo la password; limite di 10 richieste al minuto; CSRF e origine verificati | ✅ | test API esistenti |
| 14 | Forza bruta sulla recovery key: 256 bit, impraticabile anche senza limite di frequenza | ✅ | — |
| 15 | Nessuna nuova chiave generata se esistono dati cifrati: lo stato resta "bloccato", senza perdita silenziosa | ✅ | test esistenti |
| 16 | Ripristino: decifratura autenticata **prima** di scrivere qualunque file; DB verificato (`integrity_check`, coerenza con l'intestazione) prima di prepararlo | ✅ | test esistenti e nuovi di concorrenza |

## Rischi residui accettati (da conoscere)

1. **La memoria non viene azzerata del tutto.** I buffer delle chiavi vengono azzerati dopo l'uso (`fill(0)`), ma JavaScript non garantisce che non ne restino copie: stringhe, garbage collector. Chi può leggere la memoria del processo ha già accesso al file `master.key`, quindi il rischio aggiunto è nullo.
2. **`master.key` in chiaro sul disco del server**, nella cartella dati, con permessi 0600. Chi ha accesso root a Umbrel può leggerla. È il modello previsto da ADR-028: protegge i **backup** e i dati copiati altrove, non un server compromesso. La cifratura del disco resta compito del sistema.
3. **Chiave temporanea durante un ripristino da un'altra installazione:** `restore/pending.json` contiene per qualche istante la master key dell'installazione d'origine (0600), fino all'applicazione al riavvio, che avviene subito dopo. Viene cancellato da "Annulla ripristino" e dopo l'applicazione.
4. **Vecchia chiave conservata dopo un ripristino:** `backups/pre-restore-*/` conserva il database e la master key sostituiti, per poter tornare indietro ([ROLLBACK.md](ROLLBACK.md)). Restano lì finché l'utente non li cancella.
5. **Metadati in chiaro nell'intestazione dei backup:** data, versione, elenco delle migrazioni, id della master key e della recovery key. Nessun dato degli utenti e nessuna chiave. L'intestazione è comunque autenticata: modificarla rende il backup illeggibile.
6. **Password del backup:** il ripristino porta con sé gli account del backup, quindi dopo un ripristino vale la password di amministratore che c'era al momento del backup. Va detto all'utente: la verifica ha trovato che la schermata di ripristino non lo diceva, e ora c'è l'avviso accanto al pulsante "Ripristina e riavvia".

## Conclusione

ADR-028 si può considerare **verificato** per lo Sprint 1b. I difetti trovati riguardavano la robustezza contro file manomessi e permessi preesistenti, non la crittografia. Sono corretti e coperti da test.
