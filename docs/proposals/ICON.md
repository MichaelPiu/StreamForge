# Proposta: icona dell'app per Umbrel

> Stato: **Scintilla approvata come proposta preferita** (2026-11-28). Non pubblicata e non collegata a `umbrel-app.yml`: l'inserimento nello store pubblico non è autorizzato.

## Requisiti

Fonti: un modello di invio app del 2023 nel forum Umbrel, il codice dello store e l'app `michaelpiu-twitch-first-chat` già installata. Andranno ricontrollati sul README attuale di `getumbrel/umbrel-apps` prima di un eventuale invio allo store ufficiale.

| Requisito | Valore |
|---|---|
| Formato | SVG, 256 × 256 |
| Angoli | **quadrati**: Umbrel li arrotonda da sé |
| Campo | `icon:` in `umbrel-app.yml`, con un **URL** all'immagine |
| Leggibilità | deve restare riconoscibile a 32–48 px (griglia delle app, launcher) |

## Dove ospitarla: punto da decidere

`twitch-first-chat` usa `https://raw.githubusercontent.com/MichaelPiu/twitch-first-chat/main/assets/icon.svg`, che funziona perché quel repository è pubblico. Il repository StreamForge è **privato**: Umbrel non può scaricare l'icona da lì. Ci sono due strade:

- **A (consigliata):** mettere il file nello store pubblico, `umbrel-store-michaelpiu/michaelpiu-streamforge/icon.svg`. L'URL sarebbe `https://raw.githubusercontent.com/MichaelPiu/umbrel-store-michaelpiu/main/michaelpiu-streamforge/icon.svg`. L'icona diventa pubblica, ma il codice no.
- **B:** aspettare che il repository StreamForge diventi pubblico.

## Tre proposte originali

File in [icon/](icon/). Anteprima con angoli arrotondati e piccole dimensioni in [icon/preview.html](icon/preview.html): aprirla con un browser.

| | Idea | Pro | Contro |
|---|---|---|---|
| **A. Scintilla** (`a-spark.svg`) | Una scintilla di forgia al centro di onde di trasmissione | Unisce "Forge" e "Stream"; resta leggibile a 32 px | Le onde di trasmissione sono un motivo comune |
| **B. Flusso** (`b-flow.svg`) | Tre barre (eventi) che diventano una freccia (overlay) | Racconta cosa fa l'app; molto pulita | Meno legata al nome "Forge" |
| **C. Incudine** (`c-anvil.svg`) | Incudine con un triangolo "play" che ne esce come scintilla | Forte riferimento al nome | Più dettagli: a 32 px le scintille si perdono |

Suggerimento: **A**. È la più riconoscibile a piccole dimensioni e tiene insieme i due concetti del nome.

Tutte e tre:
- sono disegnate da zero con forme geometriche semplici;
- non usano loghi, marchi o font di terzi;
- non richiamano i colori o le forme dei loghi di Twitch, YouTube, Kick o OBS, per evitare confusione con quei marchi.

## Passi dopo la scelta (da eseguire solo dopo l'approvazione)

1. Rifinire la proposta scelta, se servono modifiche di colore o forma.
2. Copiarla come `michaelpiu-streamforge/icon.svg` nello store. È una pubblicazione: serve approvazione.
3. Fatto nel rilascio pubblico 0.1.0: `assets/icon.svg`, collegata in `deploy/umbrel/michaelpiu-streamforge/umbrel-app.yml`.
4. Facoltativo: le immagini della galleria (in passato 1440 × 900 PNG), fatte con screenshot reali della dashboard.
