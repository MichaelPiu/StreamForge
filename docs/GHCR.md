# Immagine Docker su GHCR

> Stato: **0.4.0 pubblica** dal 2027-01-01 (tag `v0.4.0` = `ba0fc05`), pubblicata direttamente come pubblica e provata su amd64 e arm64. **0.3.0 pubblica** dal 2026-12-04 (tag `v0.3.0` = `33b4d37`), pubblicata direttamente come pubblica e verificata con pull anonimo su amd64 e arm64. **0.2.0 pubblica** dal 2026-11-29 ([RELEASE_MILESTONE_REPORT.md](RELEASE_MILESTONE_REPORT.md)), pubblicata direttamente come pubblica e verificata con pull anonimo su amd64 e arm64. **0.1.0 pubblica** dal 2026-11-28, invariata. Pubblicata prima come immagine privata, poi resa pubblica dal responsabile senza ricompilare: è la stessa immagine già verificata. Pull anonimo verificato su amd64 e arm64 ([RELEASE_PUBLIC_0.1.0_REPORT.md](RELEASE_PUBLIC_0.1.0_REPORT.md)).

## Versioni pubblicate

| Tag | Commit | Run | Digest dell'indice multi-arch (da usare) |
|---|---|---|---|
| `0.4.0` | `ba0fc05` | [53052758850](https://github.com/MichaelPiu/StreamForge/actions/runs/53052758850) | `sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454` |
| `0.3.0` | `33b4d37` | [47297581071](https://github.com/MichaelPiu/StreamForge/actions/runs/47297581071) | `sha256:4cf2d7aa7d80c9680932b264eb94061c51cb2cf5fdb73e53d872e14254a535ff` |
| `0.2.0` | `6c55b1a` | [46287792119](https://github.com/MichaelPiu/StreamForge/actions/runs/46287792119) | `sha256:9822d74069e4e4401bc421a6aa6ee3e94e1a3099461d49ce145dd1530ab55006` |
| `0.1.0` | `f5aaf4b` | [46185621844](https://github.com/MichaelPiu/StreamForge/actions/runs/46185621844) | `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170` |
| `latest` (= 0.1.0, non spostato) | `f5aaf4b` | [46191034060](https://github.com/MichaelPiu/StreamForge/actions/runs/46191034060) (`promote-latest.yml`) | `sha256:65ebdae993cef8f5b63287822f1622d057efccd4228a0da3918923859f596170`: lo stesso di `0.1.0`, copiato senza ricompilare |

| Versione | Architettura | Digest dell'immagine | Dimensione |
|---|---|---|---|
| 0.4.0 | linux/amd64 | `sha256:cb83d9b2d72c62618dfbeb0b1fd8c77e05611ed8f6610609320e65a7d9b0c127` | 67,5 MiB da scaricare |
| 0.4.0 | linux/arm64 | `sha256:7e5d1ae0a823213af122da1caeb894fdb137bbabaf4931299e0d574b9ef22e4d` | 72,3 MiB da scaricare |
| 0.3.0 | linux/amd64 | `sha256:0b43c7bdffb49fb606041f8eec1b209641311a2075876f9d887c1b5a6fbaff23` | 66,8 MiB da scaricare |
| 0.3.0 | linux/arm64 | `sha256:13bec9968ee4a5b656a58afb3a0ecfda45e70f0cb7f8e3dc74403f612e320503` | 71,6 MiB da scaricare |
| 0.2.0 | linux/amd64 | `sha256:010987c95cefea26528263ec4b224501a2f5e0d038dd0787a7aa464167ed666d` | 66,3 MiB da scaricare |
| 0.2.0 | linux/arm64 | `sha256:8151b5eae2a7e6f9837e39e15f9f37835eddedf1d413a3b83a0394588f9ed8ae` | 71,2 MiB da scaricare |
| 0.1.0 | linux/amd64 | `sha256:2f2059573d9864a949e612eeb00ef16a5f135da4ebe0a4cfc13aaf6a87867939` | 65,4 MiB da scaricare, 193 MiB su disco |
| 0.1.0 | linux/arm64 | `sha256:e4ca6d1c905e528dc8f7c9aa4f1a0e819d015cd7e4360fdb84779370cf0778f8` | 194 MiB su disco |

- **Pacchetto:** `ghcr.io/michaelpiu/streamforge` — https://github.com/users/MichaelPiu/packages/container/package/streamforge
- **Per installare usa sempre tag + digest dell'indice:** `ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c68883…b454`. Docker sceglie da solo l'architettura giusta. `latest` è una comodità per chi prova a mano: i pacchetti Umbrel non lo usano.

**Verifica manuale, senza login:**

```bash
docker buildx imagetools inspect ghcr.io/michaelpiu/streamforge:0.4.0
docker pull ghcr.io/michaelpiu/streamforge:0.4.0@sha256:00c688838bcd368836623a64f1c2b08bea36f44f23e7631a90783c999158b454
```

## Cosa contiene l'immagine

- Il server compilato, la dashboard e l'overlay compilati, `LICENSE` e `THIRD_PARTY_NOTICES.md`.
- Gira come utente 1000, non root.
- **Non** contiene chiavi, database, backup, file `.env` o variabili d'ambiente sensibili. Lo verifica `container-test.sh` sull'immagine pubblicata, in CI.

Il codice sorgente è pubblico su https://github.com/MichaelPiu/StreamForge (licenza MIT).

## Workflow (solo il responsabile li avvia)

| Workflow | Cosa fa |
|---|---|
| `release-image.yml` — "Immagine Docker (GHCR)" | Build nativa amd64 + arm64, `container-test.sh`, push per digest, indice con tag di versione (**mai sovrascritto**), verifica della visibilità reale (`visibility`: public/private), nuova prova dell'immagine pubblicata. Predefinito: solo prova, nessun push. Per pubblicare: `publish = true` e `confirm` = `PUBBLICA PUBBLICA` (o `PUBBLICA PRIVATA`) |
| `promote-latest.yml` — "Tag latest (senza ricompilare)" | Copia byte per byte il manifest di una versione già pubblicata sul tag `latest`; verifica digest e piattaforme prima e dopo; rifiuta di spostare `latest` se punta già a un'altra versione. Conferma: `LATEST <versione>` |
| `verify-public.yml` — "Verifica pubblica (anonima)" | Senza nessun login: clone del repository, pull per tag, digest e `latest` su amd64 e arm64 nativi, `container-test.sh`, linter ufficiale Umbrel sul pacchetto |

Per ritirare una versione: GitHub → Packages → streamforge → versione → Delete. È un'operazione **distruttiva**: le installazioni fissate per digest non potrebbero più riscaricarla.

## Credenziali e permessi minimi

### In CI: nessuna credenziale salvata

| Job | Permessi del `GITHUB_TOKEN` |
|---|---|
| release-image: validate | `contents: read` |
| release-image: build | `contents: read`, `packages: write` (push solo se publish = true) |
| release-image: publish | `packages: write` |
| release-image: verify | `contents: read`, `packages: read` |
| promote-latest | `packages: write` |
| verify-public | nessuno |

- **Token:** il `GITHUB_TOKEN` è creato per ogni job e scade a fine job. Non ci sono PAT né segreti del repository.
- **Permessi:** a livello di workflow sono vuoti (`permissions: {}`).
- **Avvio:** i workflow che pubblicano partono solo a mano, da chi ha accesso in scrittura al repository, mai su push o pull request (nemmeno dai fork, ora che il repository è pubblico).

### Per scaricare l'immagine: nessuna credenziale

Da quando il pacchetto è pubblico, Umbrel e qualsiasi server Docker scaricano l'immagine **senza** `docker login` e senza token GitHub. Se in passato hai fatto `docker login ghcr.io` sul server per la prova privata, toglilo con `sudo docker logout ghcr.io` ed elimina il token su GitHub.

## Cambiare la visibilità del pacchetto

Il pacchetto `streamforge` è già **pubblico**. Questa sezione serve solo per un eventuale pacchetto nuovo.

La visibilità di un pacchetto GHCR si cambia **solo dall'interfaccia web di GitHub**. L'API REST non offre questa operazione, e rendere pubblico il repository non rende pubblico il pacchetto.

GitHub → foto profilo → **Your profile** → **Packages** → **streamforge** → **Package settings** → in fondo, **Danger Zone** → **Change visibility** → **Public** → digita `streamforge` per confermare.

Per GHCR, un pacchetto reso pubblico **non può tornare privato**. Va trattato come una pubblicazione definitiva.
