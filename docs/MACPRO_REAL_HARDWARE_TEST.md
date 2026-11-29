# Collaudo su hardware reale: StreamForge 0.2.0 sul Mac Pro 6,1

> **Stato: IN CORSO.** Nessun risultato su hardware reale è ancora registrato.
> I risultati sono quelli riportati dal proprietario. Nessuno è simulato. Una voce senza esito resta vuota.

**Autorizzazione:** il proprietario ha autorizzato il collaudo il 2026-11-29. Valgono queste condizioni:
- installazione solo dal Community App Store, con l'immagine AMD64 pubblicata e il digest verificato;
- backup dei dati esistenti prima dell'installazione;
- nessuna sovrascrittura di configurazioni o database senza conferma;
- nessun aggiornamento, rollback o migrazione non necessari;
- nessuna modifica al codice senza segnalare prima il problema;
- nessuno Sprint 2 e nessuna nuova release.

**Esecuzione:** i comandi li esegue il proprietario sul Mac Pro. Claude non ha accesso all'hardware e non riceve credenziali. Si procede un passo alla volta.

**Riferimenti:**
- comandi dettagliati: [INSTALL_MACPRO.md](INSTALL_MACPRO.md);
- prove in container: [RELEASE_MILESTONE_REPORT.md](RELEASE_MILESTONE_REPORT.md).

## Valori attesi (release pubblica)

| | Valore |
|---|---|
| App | `michaelpiu-streamforge`, store `https://github.com/MichaelPiu/umbrel-store-michaelpiu` (id `michaelpiu`) |
| Commit dello store | `a7fee1a669f9cf5ec353f4a935e2490bad4afb3c`, con `version: "0.2.0"` |
| Immagine nel compose | `ghcr.io/michaelpiu/streamforge:0.2.0@sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006` (indice) |
| Manifest linux/amd64 | `sha256:010987c95cefea26528263ec4b224501a2f5e0d038dd0787a7aa464167ed666d` |
| Config (Image ID locale) linux/amd64 | `sha256:046b415389e03a11f3939895f36d7bf09aec71b8a11dc52efe769228893a5dd2` |
| Dimensione compressa dei layer amd64 | 69 565 779 byte (~66 MB) |

**Come si collegano:**
- Docker sul Mac Pro risolve l'indice e scarica solo il manifest amd64.
- Con lo storage classico di Docker l'Image ID locale è il digest di config.
- Con lo storage containerd l'Image ID locale è il digest dell'indice.

## Controlli eseguiti da remoto (Claude, 2026-11-29, senza accesso al Mac Pro)

| Controllo | Esito |
|---|---|
| `main` dello store pubblico | `a7fee1a`: "Update StreamForge to 0.2.0" ✅ |
| `umbrel-app.yml` nello store | `id: michaelpiu-streamforge`, `version: "0.2.0"` ✅ |
| `docker-compose.yml` nello store | immagine fissata all'indice `9822d740…5006` ✅ |
| GHCR anonimo, tag `0.2.0` | indice `9822d740…5006`, con amd64 `010987c9…666d` e arm64 `8151b5ea…d8ae` ✅ |
| GHCR, tag `0.1.0` e `latest` | entrambi `65ebdae9…6170`, invariati ✅ |

## Passo 1: prerequisiti, ambiente e dati esistenti (solo lettura)

| # | Controllo | Atteso | Esito |
|---|---|---|---|
| E1 | `uname -m` | `x86_64` | |
| E2 | versione di umbrelOS | annotare | |
| E3 | Docker: versione, os/arch, storage driver | `linux/amd64` | |
| E4 | spazio libero `df -h ~` | ≥ 2 GB | |
| E5 | memoria `free -h` | ≥ 512 MB available | |
| E6 | porta 3990 | nessun processo in ascolto | |
| E7 | GHCR raggiungibile | `401` | |
| E8 | `umbreld client` | `OK` | |
| E9 | community store `michaelpiu` già aggiunto? | annotare | |
| E10 | StreamForge già installata (Umbrel)? | annotare | |
| E11 | container o immagini `streamforge` esistenti | annotare | |
| E12 | dati esistenti (`~/umbrel/app-data/michaelpiu-streamforge`, `~/streamforge`) | annotare | |

**Decisione dopo il passo 1:**

## Passo 2: backup dei dati esistenti

## Passo 3: installazione dallo store

## Passo 4: verifiche dopo l'installazione

| # | Controllo | Esito |
|---|---|---|
| I1 | versione installata 0.2.0, immagine amd64 e digest | |
| I2 | container healthy, utente 1000:1000, nessuna porta pubblicata | |
| I3 | dashboard e login (con e senza login di Umbrel) | |
| I4 | database: migrazioni, Diagnostica | |
| I5 | smoke test (`smoke.mjs`) | |
| I6 | persistenza dopo il riavvio dell'app | |
| I7 | log (nessun segreto), RAM e CPU a riposo | |
| I8 | overlay nel browser, evento e riconnessione | |

## Passo 5: OBS reale

## Passo 6: Twitch reale

## Problemi riscontrati

Nessuno per ora. Ogni problema va segnalato prima di qualsiasi modifica al codice.
