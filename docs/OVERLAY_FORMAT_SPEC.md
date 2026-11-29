# Formato `.sf-overlay` — specifica (versione 1)

Archivio ZIP (metodi *stored* o *deflate*, nomi UTF-8) che contiene uno o più overlay con risorse,
codice e metadati. Pensato per essere scambiato tra installazioni StreamForge, venduto o
condiviso da designer.

```
manifest.json
overlays/01.json        documento OverlayDoc (uno per overlay)
assets/<sha16>.<ext>    immagini, SVG, video, audio, font
code/<ref>/…            pacchetti di codice (HTML/CSS/JS e file collegati)
preview.png             facoltativa
```

## manifest.json

| Campo | Tipo | Obbligatorio | Significato |
|---|---|---|---|
| `format` | `"streamforge.sf-overlay"` | sì | identifica il formato |
| `formatVersion` | intero | sì | `1`; versioni più alte sono rifiutate con un messaggio chiaro |
| `name`, `author`, `license` | testo | sì | licenza dichiarata (es. `MIT`, `CC-BY-4.0`, `Tutti i diritti riservati`) |
| `version` | SemVer | sì | versione del pacchetto |
| `description`, `source`, `attribution` | testo | no | fonte e attribuzione richieste dalla licenza |
| `createdWith`, `createdAt` | testo | no | — |
| `overlays[]` | `{ name, mode, doc, templateId? }` | sì | `mode`: `studio` · `effects` · `events`; `doc`: percorso del documento |
| `assets[]` | `{ path, name, mime, sha256, author?, license? }` | sì | ogni file è verificato con l'hash SHA-256 |
| `packages[]` | `{ ref, path, entry, compat, name }` | sì (anche vuoto) | `path` termina con `/`; `compat`: `none` o `streamelements` |
| `dependencies` | `{ fonts[], externalHosts[] }` | no | dipendenze dichiarate |
| `permissions` | `{ network[] }` | no | domini che il codice chiede di contattare |
| `preview` | percorso | no | — |

## Documenti

`OverlayDoc` (`packages/shared/src/overlay-doc.ts`), con due differenze nel file esportato:
- le risorse sono citate come `"src": "file:assets/<file>"` (e `alertSound`);
- i livelli di codice citano il pacchetto con `"packageId": "<ref>"` e `"entry"` relativo alla
  cartella del pacchetto.

All'importazione diventano `asset:<id>` e l'id reale del pacchetto. Ogni campo viene
rivalidato (vedi OVERLAY_SECURITY.md): proprietà sconosciute e valori non ammessi sono scartati.

## Compatibilità

- Un pacchetto esportato e reimportato produce un documento **identico** (test automatico).
- Le risorse con lo stesso contenuto non vengono duplicate.
- Campi aggiunti in versioni future del formato sono ignorati dalle versioni precedenti; un
  cambiamento incompatibile incrementa `formatVersion`.
