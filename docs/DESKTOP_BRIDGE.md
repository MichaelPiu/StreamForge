# Desktop Bridge (servizio locale separato)

Introdotto con la Platform Completion (fase 2, in sviluppo per la 0.4.0, decisione **D-2**).
Il Desktop Bridge è un eseguibile leggero che gira sul PC dello streamer (macOS, Windows, Linux)
e si collega **in uscita** al server StreamForge (per esempio su Umbrel) senza aprire alcuna porta
in ascolto sulla rete locale.

Affianca il **Bridge nel browser** (introdotto nella 0.3.0 per Web MIDI, Web Speech, tasti in primo
piano e Gamepad), che resta disponibile nella scheda dedicata della pagina **Desktop Bridge**.

## Architettura

```
PC dello streamer (apps/desktop-bridge)         Server StreamForge (apps/server/src/modules/bridge)
┌──────────────────────────────────────┐        ┌───────────────────────────────────────────────────┐
│ Node 26 SEA (zero dipendenze npm)    │        │ Modulo bridge (SQLite: bridge_devices, pairings)  │
│  - nessuna porta aperta in ascolto   │  WSS/  │  - POST /api/bridge/v1/pair (codice monouso)      │
│  - config locale 0600                │ ─────▶ │  - WS /ws/bridge (token SHA-256, ping solo attivo)│
│  - BridgePolicyEngine (difesa locale)│ ◀───── │  - /api/v1/bridge/* (sessione + CSRF + bridge:use)│
│  - Adattatori OS (shell: false)      │  JSON  │  - Sub-action e trigger OS in AutomationEngine    │
│  - OsEventWatcher (eventi OS)        │        │  - Audit log su ogni comando, consenso e revoca   │
└──────────────────────────────────────┘        └───────────────────────────────────────────────────┘
```

## Sicurezza e difesa in profondità

- **Trasporto sicuro (`wss://` vs `ws://`):** `http://` e `ws://` sono consentiti per impostazione
  predefinita **soltanto verso host loopback** (`localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped
  loopback). Verso host remoti o in LAN il trasporto non cifrato viene rifiutato salvo il flag
  esplicito `--allow-insecure-lan`, che stampa un avviso sui rischi di intercettazione,
  impersonazione (MitM) e compromissione. **Requisito per la Fase 9 (Hardening):** valutare
  TLS in LAN con certificato autofirmato + fingerprint pinning, poiché `localAllowlistOnly` riduce
  ma non sostituisce TLS.
- **Abbinamento monouso:** dalla dashboard (**Desktop Bridge → Abbinamento**) si genera un codice
  `sfp_<id>_<segreto>` con scadenza (30–900 s), salvato solo come hash SHA-256 e mostrato una sola
  volta (`Cache-Control: no-store`). Il Bridge lo scambia tramite `POST /api/bridge/v1/pair` (preferendo
  la variabile d'ambiente `SF_BRIDGE_PAIR_CODE` rispetto a `--code`) con un token dispositivo
  `sfb_<id>_<segreto>` salvato solo come hash SHA-256 sul server e in modo atomico (`0600`) sul PC.
- **Umbrel `app_proxy`:** `/api/bridge/*` e `/ws/bridge` sono nella `PROXY_AUTH_WHITELIST` di
  `deploy/umbrel/michaelpiu-streamforge/docker-compose.yml` (protette da codice monouso / token
  dispositivo), mentre `/api/v1/bridge/*` resta dietro login Umbrel + sessione + CSRF + `bridge:use`.
- **Protezione WebSocket `/ws/bridge`:** rifiuta header `Origin` browser (`403`), applica rate limit
  dedicati a handshake (`30/min`), tentativi di autenticazione falliti (`10/min` → `4429`) ed eventi
  (`300/min`), con deduplicazione dell'audit `bridge.auth_rejected` per impedire audit flooding.
- **Permessi granulari:** ogni dispositivo ha un insieme esplicito di permessi (`app:launch`,
  `app:close`, `audio:read`, `audio:control`, `window:read`, `window:focus`, `media:control`,
  `notify`, `speak`, `events:emit`), con default restrittivo (`audio:read`, `window:read`, `notify`,
  `events:emit`). Il Bridge applica l'intersezione tra i permessi del server e l'eventuale tetto
  locale (`allowedPermissions`).
- **Allowlist applicazioni (locale per default):** `localAllowlistOnly` è **`true` per impostazione
  predefinita** (il server non può aggiungere eseguibili sul PC senza opt-in `--allow-server-allowlist`).
  `app.launch` e `app.close` accettano soltanto un `appId` pre-approvato. Shell, interpreti (anche
  con versioni, es. `python3.12`, `node`, `perl`, `ruby`, `php`, `lua`) e launcher generici (`open`,
  `xdg-open`, `rundll32.exe`, `regsvr32.exe`, `curl`, `wget`, …) sono bloccati; i symlink vengono
  risolti tramite `realpathSync` prima dell'esecuzione; `processName` deve essere coerente con
  l'eseguibile autorizzato e non può riferirsi a processi critici di sistema.
- **Nessuna shell negli adattatori OS:** tutti gli strumenti di sistema vengono invocati con
  `execFile` / `spawn` e `shell: false`:
  - **macOS:** `osascript` con script statici e parametri via `on run argv` dopo `--`, JXA AppKit
    `NSEvent` (`NSSystemDefined` `14/8`) per i tasti media (`NX_KEYTYPE_PLAY/NEXT/PREVIOUS`),
    `open -a`, `pkill -x --`, `say --`, `system_profiler`, `SwitchAudioSource`, `ioreg`.
  - **Windows:** `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command` con
    script statici incorporati, confronto letterale `IndexOf` (senza wildcard `-like`), tutti gli
    input esclusivamente via env `SF_ARG_*`, `TickCount64` anti-wraparound, `ToastNotificationManager`
    con fallback `NotifyIcon` (4 s), `AudioDeviceCmdlets` per endpoint WASAPI reali e sonda combinata
    `pollSnapshot` (1 processo per tick, intervallo minimo 5 s).
  - **Linux:** `pactl` sempre con `LC_ALL=C`/`LANG=C` e parsing resiliente anche a output localizzati
    (es. `Muto: sì`), `wmctrl`, `xdotool`, `playerctl`, `notify-send --`, `spd-say --`, `xprintidle`,
    `ps`, `pkill -x --`, con validazione regex su sink e `windowId`.
- **Revoca immediata e ripristino backup:** `POST /api/v1/bridge/devices/:id/revoke` invalida il
  dispositivo in DB, chiude subito il WebSocket con codice `4403`, rifiuta eventuali comandi in volo
  e ogni comando o riconnessione successiva. Anche il ripristino di un backup `.sfbak` revoca tutti
  i dispositivi Bridge presenti nel backup per impedire la riattivazione di dispositivi revocati in
  precedenza.
- **Audit:** abbinamenti, connessioni, auth rifiutate, modifiche di policy, revoche e ogni comando
  eseguito o negato finiscono in `audit_log` con prefisso `bridge.*` (senza segreti), visibili nella
  scheda **Desktop Bridge → Audit**.

## Utilizzo CLI e build SEA

Build del bundle CJS e dell'eseguibile autonomo Node 26 SEA (fuori dall'immagine Docker):

```bash
npm run build:bridge        # solo bundle apps/desktop-bridge/dist/desktop-bridge.cjs
npm run build:bridge:sea    # bundle + eseguibile SEA apps/desktop-bridge/dist/streamforge-bridge[.exe]
```

Comandi principali sul PC dello streamer:

```bash
SF_BRIDGE_PAIR_CODE='sfp_...' streamforge-bridge pair --server https://streamforge.tailnet.ts.net
# Solo su LAN fidata senza HTTPS (mostra avviso esplicito):
SF_BRIDGE_PAIR_CODE='sfp_...' streamforge-bridge pair --server http://umbrel.local:3990 --allow-insecure-lan
streamforge-bridge allowlist add --id obs --name "OBS Studio" --exec /Applications/OBS.app
streamforge-bridge run --os-events
streamforge-bridge status
streamforge-bridge allowlist list
streamforge-bridge allowlist remove --id obs
```

## Sub-action e trigger nelle automazioni

**Sub-action** (tutte classificate con effetto `external` in Prova/Debug simulato):
- `bridge.app_launch`, `bridge.app_close`
- `bridge.audio_get_volume`, `bridge.audio_set_volume`, `bridge.audio_mute`, `bridge.audio_list_devices`, `bridge.audio_set_device`
- `bridge.window_active`, `bridge.window_list`, `bridge.window_focus`
- `bridge.media_control` (`play_pause`, `next`, `previous`, `stop`)
- `bridge.notify`, `bridge.speak`, `bridge.midi_out` (retrocompatibili con la 0.3.0)

**Trigger** (protocollo eventi unificato su `platform: 'bridge'`):
- Eventi OS: `bridge.os_window_changed`, `bridge.os_app_started`, `bridge.os_app_stopped`, `bridge.os_idle`, `bridge.os_audio_changed`
- Eventi esistenti: `bridge.midi`, `bridge.voice`, `bridge.hotkey`, `bridge.gamepad`

## Stato delle verifiche e limiti noti

- **Verificato con test automatici:** validazione allowlist, blocco shell e comandi arbitrari,
  `localAllowlistOnly`, abbinamento monouso/scadenza/replay, permessi granulari, revoca immediata,
  audit, automazioni, RBAC, spegnimento modulo, build ed esecuzione CLI dell'eseguibile Node 26 SEA
  su `darwin/arm64`, adattatori macOS, Windows e Linux contro un **simulatore dell'OS** (inclusi
  test anti-injection per AppleScript, PowerShell e flag Linux).
- **Non ancora verificato su hardware reale:** esecuzione reale degli strumenti di sistema su
  macOS (permessi Accessibilità / `SwitchAudioSource`), Windows (CoreAudio / `AudioDeviceCmdlets` /
  notifiche desktop) e Linux desktop (PulseAudio/PipeWire `pactl`, X11/Wayland `wmctrl`/`xdotool`,
  `playerctl`, `notify-send`). Su Wayland alcuni strumenti X11 (`wmctrl`/`xdotool`/`xprintidle`)
  dipendono da XWayland o compositor compatibili.
