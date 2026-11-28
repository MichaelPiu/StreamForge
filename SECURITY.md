# Sicurezza

## Segnalare una vulnerabilità

Non aprire una issue pubblica. Usa la funzione **Private vulnerability reporting** di GitHub (scheda *Security* del repository) oppure scrivi al responsabile del progetto tramite il profilo GitHub [MichaelPiu](https://github.com/MichaelPiu). Indica versione, passi per riprodurre e impatto. Riceverai una risposta entro 7 giorni.

## Versioni supportate

StreamForge è in sviluppo iniziale (0.x): sono supportate solo l'ultima versione e il ramo `main`.

## Come sono protetti i dati

Dettagli in [docs/SECURITY_PLAN.md](docs/SECURITY_PLAN.md). In breve:

- **Accesso**: account con password argon2id, sessioni in cookie HttpOnly + SameSite=Strict, token CSRF, controllo dell'origine, rate limit. Su Umbrel, anche il login di Umbrel davanti alla dashboard.
- **Segreti a riposo** (URL degli overlay, in futuro token OAuth): AES-256-GCM con una sottochiave della **master key**, un file casuale in `DATA_DIR/keys/master.key` (permessi 0600), mai nel database, nei backup o nei log.
- **Recovery key**: 256 bit mostrati una sola volta, mai salvati da StreamForge. Cifrano una copia della master key (la "busta di recupero") inclusa nei backup.
- **Backup** (`.sfbak`): interamente cifrati e autenticati. Senza la recovery key (o senza la master key dell'installazione d'origine) nessuno può leggerli.

> ⚠️ **Cosa succede se perdi la recovery key**
> - Se hai ancora la cartella dati originale (con `keys/master.key`), nulla: StreamForge funziona e puoi generarne una nuova.
> - Se perdi la cartella dati, un backup `.sfbak` **non è decifrabile da nessuno** senza la recovery key, nemmeno dagli sviluppatori: il suo contenuto è perso. Il backup di sistema di Umbrel, che include la cartella dati, resta invece utilizzabile.
> - Se perdi solo `keys/master.key` ma il database è intatto, senza recovery key si possono solo scartare i segreti cifrati: eventi, overlay e account restano, gli URL degli overlay vanno rigenerati.

## Cosa non è ancora coperto

- Nessuna integrazione con piattaforme esterne è attiva: i token OAuth arriveranno dallo Sprint 2, già protetti da questo sistema.
- Il Plugin Engine (ADR-024) non esiste ancora: nessun codice di terze parti viene eseguito.
