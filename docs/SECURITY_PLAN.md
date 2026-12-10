# StreamForge — Piano di sicurezza

> Stato: proposta Fase 0. Ogni controllo ha un test associato (colonna **Test**) che deve passare prima della release.

## 1. Modello delle minacce

**Asset da proteggere**
1. Token OAuth (Twitch, YouTube, Kick) → permettono di scrivere in chat, bannare, cambiare il titolo, avviare raid, a nome dello streamer.
2. JWT StreamElements, socket token Streamlabs → accesso all'account e ai dati delle donazioni.
3. Password OBS → controllo completo della diretta (stop stream, cambio scena).
4. Dashboard admin → controllo di tutto quanto sopra.
5. Dati degli spettatori (nomi, messaggi, importi donati).

**Superfici d'attacco**

| Superficie | Esposizione | Attaccante tipico |
|---|---|---|
| Dashboard + API | LAN / Tailscale, dietro login Umbrel + login StreamForge | Altri dispositivi in LAN, malware sul PC |
| Rotte overlay `/overlay/*`, `/ws/overlay` | Escluse dal login Umbrel (OBS non può loggarsi) | Chi ottiene l'URL dell'overlay (es. leak a schermo in diretta) |
| Webhook `/hooks/*` | Internet, **solo** se l'utente attiva un tunnel | Chiunque su Internet |
| Contenuti di terzi renderizzati | Nomi utente, messaggi chat, messaggi donazione | Spettatori malintenzionati (XSS in overlay) |
| HTML/CSS/JS personalizzato | Scritto dall'utente o da template importati | Template condivisi malevoli |
| Plugin | Codice di terze parti | Autore di plugin malevolo |
| Script utente | Codice JS nelle automazioni | Automazioni importate da terzi |

**Fuori perimetro**: compromissione completa del server Umbrel (root), compromissione degli account presso i provider.

## 2. Autenticazione e sessioni

| Controllo | Implementazione | Test |
|---|---|---|
| Account owner creato al primo avvio | Wizard; su Umbrel password iniziale = `${APP_PASSWORD}` (deterministica, mostrata da Umbrel), cambiabile. | E2E primo avvio |
| Hash password | **argon2id** (memoria 19 MiB, t=2, p=1 — parametri OWASP minimi, adatti al Pi) | Unit |
| Cookie di sessione | `HttpOnly`, `SameSite=Strict`, `Secure` quando servito via HTTPS, nome con prefisso `__Host-` quando possibile; token casuale 256 bit; in DB solo l'hash | Unit + E2E |
| Scadenza | Inattività 7 giorni, assoluta 30 giorni, revoca da UI ("disconnetti tutti i dispositivi") | Integrazione |
| Brute force | Rate limit login: 5 tentativi/min per IP + backoff esponenziale per utente | Integrazione |
| 2FA | TOTP opzionale (Fase 7) | — |
| API token | Per client esterni (Stream Deck, script); scope granulari (`events:read`, `actions:run`, `chat:send`...), mostrati una sola volta, revocabili | Integrazione |
| Doppio login su Umbrel | Il login Umbrel resta attivo davanti alla dashboard; StreamForge ha comunque il proprio login (difesa in profondità, e necessario fuori da Umbrel) | E2E |

## 3. CSRF, XSS, input

| Controllo | Implementazione | Test |
|---|---|---|
| CSRF | Token sincronizzato per sessione in header `X-CSRF-Token` su tutte le richieste che modificano stato + `SameSite=Strict` + verifica `Origin`/`Host` | Integrazione: richiesta senza token → 403 |
| WebSocket hijacking | Verifica `Origin` sull'upgrade di `/ws/admin` + cookie di sessione | Integrazione |
| XSS dashboard | React (escape di default), **vietato** `dangerouslySetInnerHTML` salvo componente `SafeHtml` con DOMPurify; lint rule dedicata | Lint + E2E con payload |
| XSS overlay | Testi dinamici inseriti **solo** come `textContent`; emote costruite da frammenti strutturati, mai da HTML | E2E con nomi utente `<img onerror>` |
| HTML/JS personalizzato | `<iframe sandbox="allow-scripts">` senza `allow-same-origin` → origine opaca: niente cookie, niente token, niente accesso al DOM padre; dati via `postMessage` già sanificati | E2E: lo script nell'iframe non legge `parent.location` né il token |
| CSP | Dashboard: `default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'self'`. Overlay: CSP dedicata che consente solo `self` + media locali | Test header |
| Validazione input | Schema TypeBox su **ogni** rotta (body, query, params); limiti di lunghezza; rifiuto proprietà sconosciute | Unit per schema |
| Regex utente | Esecuzione con limite di tempo (worker o libreria RE2-compatibile) contro ReDoS | Unit con regex catastrofica |
| Template `{var}` | Motore senza valutazione di codice; filtri whitelisted | Unit |
| Upload | Limite dimensione (es. 50 MB video, 10 MB audio, 5 MB immagini); MIME verificato dai *magic bytes*; nome file generato dal server (hash); niente SVG eseguibile (SVG sanificato o rasterizzato) | Integrazione con file falsificati |
| Path traversal | Nessun percorso fornito dall'utente usato sul filesystem | Unit |
| SSRF (azione HTTP, plugin) | Blocco di default degli IP privati/loopback/link-local (169.254.x, 10.x, 192.168.x...) salvo allowlist esplicita; risoluzione DNS verificata prima della connessione; timeout e limite dimensione risposta | Integrazione |

## 4. Segreti e cifratura a riposo (implementato nello Sprint 1b, ADR-028)

- **Master key (MK)**: 32 byte casuali (`crypto.randomBytes`) generati al primo avvio in `DATA_DIR/keys/master.key` (cartella `0700`, file `0600`, scrittura atomica con fsync). Mai nel database (che ne contiene solo l'identificativo, un HMAC), mai nei backup, mai nei log, mai inviata alla dashboard. La `secret.key` dello Sprint 1 viene migrata automaticamente.
- **Cifratura dei campi**: AES-256-GCM con sottochiave `HKDF-SHA256(MK, "streamforge/secrets/v2")`, nonce casuale da 96 bit, *associated data* = id della chiave + `tabella:colonna:id riga` (un valore spostato su un'altra riga non si decifra). Formato versionato `v2.<keyId>.<nonce>.<ct>.<tag>`; il `v1` dello Sprint 1 resta leggibile e viene convertito alla prima rotazione. I campi cifrati sono registrati dai moduli (`KeyManager.registerField`) per la rotazione e l'azzeramento.
- **Recovery key (RK)**: 256 bit casuali mostrati **una sola volta** (base32 Crockford, 11 gruppi da 5, 16 bit di controllo per riconoscere gli errori di battitura). StreamForge non la salva. Apre la **busta di recupero** (MK cifrata con AES-256-GCM sotto `HKDF-SHA256(RK, sale, "streamforge/recovery-wrap/v1")`), presente in `keys/recovery.json` e in ogni backup. Stati: non creata → da confermare → confermata (l'utente la reinserisce). Generarla, sostituirla o ruotare la MK richiede di nuovo la password; ogni operazione finisce nell'audit log senza alcun valore segreto.
- **Rotazione**: nuova MK, ricifratura di tutti i campi in una transazione, sostituzione atomica dei file; una rotazione interrotta viene completata o annullata all'avvio. La RK si mantiene se l'utente la fornisce, altrimenti ne viene emessa una nuova.
- **Chiave mancante o diversa**: con dati cifrati nel database StreamForge **non genera** una chiave nuova e passa in stato "bloccato" (gli overlay continuano a funzionare: il token è verificato tramite hash). Uscite: sblocco con la RK, ripristino di un backup, oppure scarto esplicito dei segreti (password + testo di conferma), che revoca gli URL degli overlay e lascia intatti eventi, overlay e account.
- **Backup `.sfbak`**: l'intero database cifrato e autenticato (AES-256-GCM, chiave `HKDF(MK, sale)`, intestazione come associated data). Nessuna chiave in chiaro nel file. Ripristino: verificato per intero (decifratura, `integrity_check`, coerenza, versione) prima di modificare qualsiasi cosa; applicato al riavvio con passi idempotenti; sessioni invalidate; dati sostituiti conservati in `backups/pre-restore-<data>/` (contiene anche la master key sostituita: da eliminare a mano quando non serve). **Download (dalla 0.3.0, SR-10):** `POST /api/v1/backup` con corpo `{"password"}`; sessione, CSRF e permesso `security:manage` sono verificati prima del corpo (401/403); password assente o non valida 400, sbagliata 403 `wrong_password`, nessun file; limite di 10 richieste al minuto per indirizzo (429); la password è oscurata nei log e non entra nell'audit (`backup.created` registra solo dimensione e presenza della busta di recupero). Formato del file invariato.
- **Rollback e rotazione (R2, D-60)**: la copia pre-migration del database contiene l'id della master key di allora. Se dopo un aggiornamento la master key è stata ruotata, tornare alla copia lascia la cifratura bloccata (mismatch). La recovery key attuale non sblocca, perché la sua busta è per la chiave nuova. Si recupera con la copia di `keys/` fatta prima dell'aggiornamento, oppure con il `.sfbak` di allora e la recovery key di allora. Provato in `r2-rollback.test.ts`; procedura in ROLLBACK.md, sezione E3.
- **Perdita della recovery key**: se si perdono sia la RK sia la cartella dati, i backup `.sfbak` **non sono decifrabili da nessuno**. Comunicato in dashboard (avviso globale finché la RK non è confermata), in `SECURITY.md` e nella finestra che mostra la RK. Il backup di sistema di Umbrel include la cartella dati e quindi resta utilizzabile.
- **Limite onesto**: chi ha accesso root al server e al volume dati può leggere `master.key`. La cifratura protegge da leak del solo database, dei backup `.sfbak` e di dump accidentali, non da un host compromesso.
- **Non esposizione**: le API non restituiscono mai la MK; la RK compare solo nella risposta che la genera (`Cache-Control: no-store`). I log passano da un *redactor* (pino `redact`: `password`, `token`, `secret`, `recoveryKey`, `masterKey`, `key`, cookie, CSRF). Test automatici cercano MK e RK in log, audit, risposte API, file della cartella dati e backup.
- **Repository**: `.gitignore` e `.dockerignore` escludono chiavi, database, backup e `.env`; `scripts/check-secrets.mjs` (anche in CI, sulla cronologia completa) blocca file e pattern di segreti; l'immagine Docker viene ispezionata in CI per assenza di chiavi, database e variabili sensibili.
- **Segreti di ambiente**: supportati via variabili d'ambiente per installazioni non-Umbrel; se presenti, non modificabili da UI.

## 5. OAuth

- Ogni utente usa **la propria app** presso Twitch/Google/Kick: nessun client secret di StreamForge distribuito.
- Device Code Flow dove disponibile; per flussi con redirect: parametro `state` casuale legato alla sessione, **PKCE S256** sempre, scadenza 10 minuti.
- **Scope minimi**: l'UI mostra per ogni funzione quali scope richiede; l'utente può non attivare le funzioni di moderazione.
- Refresh con mutex (una sola richiesta di refresh alla volta), gestione rotazione refresh token, revoca alla disconnessione (`revoke` presso il provider).
- Validazione periodica dei token Twitch (requisito Twitch: ogni ora).

## 6. Overlay

- URL `…/overlay/<tipo>/<token>`: token casuale da 256 bit (base64url). In DB ci sono l'hash SHA-256 (per la ricerca) e una copia cifrata AES-256-GCM legata alla riga, per mostrare di nuovo l'URL all'amministratore (ADR-026). Mai in chiaro su disco né nei log.
- Il token viaggia nel primo messaggio WebSocket (`hello`), non nella query string: non compare negli access log del WebSocket.
- Token **per overlay** con scope di sola lettura: un token overlay non dà accesso a nessuna API di scrittura e non rivela dati non mostrati in quell'overlay.
- **Rigenera** (il vecchio smette di funzionare subito, le connessioni WS aperte vengono chiuse) e **revoca** da UI, con audit log.
- Il token non compare mai nel contenuto renderizzato e non è accessibile agli iframe sandbox.
- **Rischio leak in diretta** (lo streamer mostra la pagina di OBS a schermo): l'UI nasconde l'URL per default (pulsante "copia"), e il danno massimo di un leak è vedere gli alert, non controllarli.
- Rate limit connessioni per token; limite di client WS contemporanei per token (es. 10).

## 7. Webhook in ingresso

- Disabilitati per default. Ogni hook ha il proprio id non indovinabile e segreto.
- Kick: verifica della firma con la chiave pubblica ufficiale + controllo timestamp (anti-replay) + dedup per id messaggio.
- Generici: HMAC-SHA256 del body con segreto per hook (o header token se il servizio esterno non firma), finestra temporale 5 minuti.
- Limite body 64 KB, rate limit per hook, risposta 2xx immediata ed elaborazione asincrona.

## 8. Plugin e script — difesa a strati (rivisto nello Sprint 1, ADR-024)

**Premessa**: QuickJS (WASM) in un worker thread **non** basta come sandbox. Il worker vive nello stesso processo del server, con la stessa memoria, gli stessi file descriptor e gli stessi permessi del sistema operativo. Un difetto nei binding host, nel runtime WASM o in V8 porterebbe all'esecuzione di codice con pieni poteri sul server, cioè su token OAuth, database e chiave di cifratura. Inoltre la superficie più ampia non è il motore JavaScript ma **l'API che l'host espone al plugin**. Per questo i controlli sono a più livelli, ognuno utile anche se un altro cede.

| Livello | Controllo | Cosa protegge |
|---|---|---|
| **L0 — Niente codice di default** | I plugin sono **dichiarativi**: manifest + JSON (azioni HTTP con template, widget, mappature di webhook). Il codice eseguibile è un'eccezione con opt-in esplicito. | Elimina il rischio nella maggioranza dei casi d'uso. |
| **L1 — Processo separato** | Il codice dei plugin gira in un **processo figlio dedicato**, mai nel processo principale, avviato con il permission model di Node (`--permission`): niente scrittura su file, lettura solo della cartella del plugin, niente `child_process`, worker, addon nativi né WASI, ambiente vuoto (nessuna variabile ereditata). Dentro quel processo il codice del plugin gira in **QuickJS**, quindi non vede neanche le API di Node. | Una fuga da QuickJS finisce in un processo senza segreti, senza DB e con permessi ridotti. |
| **L2 — Rete solo tramite host** | Il processo plugin non riceve credenziali né accesso diretto ai servizi. Ogni richiesta di rete passa per IPC all'host, che applica allowlist di host dichiarati, blocco degli IP privati (SSRF), timeout, limiti di dimensione e rate limit. Da verificare in Fase 6: se il permission model di Node della versione in uso blocca anche la rete in uscita del processo figlio; in caso contrario si usa L3. | Esfiltrazione di dati, scansione della LAN dell'utente. |
| **L3 — Container opzionale** | Per i plugin **non verificati**: container "plugin runner" separato nel compose, con filesystem in sola lettura, `cap_drop: [ALL]`, `security_opt: no-new-privileges`, limiti di memoria e PID, nessuna rete, comunicazione con l'host via socket Unix su volume condiviso. Da verificare su Umbrel in Fase 6. | Isolamento a livello di kernel e namespace, anche contro difetti di Node. |
| **L4 — API a capacità** | Ogni chiamata host è controllata contro i permessi del manifest approvati dall'utente (`events:read:<tipo>`, `actions:register`, `net:<host>`, `storage`, `overlay:widget`). I segreti delle integrazioni non passano mai al plugin: l'host esegue le azioni per conto suo. Audit log delle azioni dei plugin. | Abuso di privilegi da parte di un plugin "legittimo". |
| **L5 — Risorse** | Limiti di memoria (QuickJS e `--max-old-space-size` del processo), tempo CPU per chiamata, dimensione e frequenza dei messaggi IPC. Il watchdog termina il processo bloccato, che riparte con backoff; dopo N crash il plugin viene disabilitato. | Denial of service sul server dello streamer durante la live. |
| **L6 — Filiera** | Pacchetti `.sfplugin` firmati (ed25519) con hash SHA-256 bloccato; a ogni aggiornamento i nuovi permessi vanno riapprovati; *safe mode* (avvio senza plugin) dalla dashboard e da variabile d'ambiente. | Plugin manomessi, aggiornamenti malevoli. |

**Livelli di fiducia**: *ufficiale* (codice nel repository, revisionato, gira in L1) → *verificato* (firmato da chiave nota, L1+L2) → *non verificato* (opt-in esplicito con avviso, solo L3; se il container non è disponibile, l'installazione viene rifiutata).

**Script utente nelle automazioni** (implementato per la 0.4.0, `SCRIPTING.md`): stesso modello (L1 + L4 + L5). L1: processo figlio con `--permission`, lettura solo di `sandbox/`, ambiente vuoto; L2 verificato in test: con `--permission` e senza `--allow-net` il permission model di Node 26 rifiuta anche le connessioni in uscita (`ERR_ACCESS_DENIED`). L4: lo script riceve copie dei soli dati dichiarati e le scritture sono richieste che l'host applica se ammesse. L5: memoria lineare WASM limitata, interruzione a scadenza, limiti di output/log/scritture, coda limitata, processo ricreato dopo un errore di memoria. Le automazioni importate da file che contengono script arrivano **disattivate**, con l'elenco nella pagina di importazione: si attivano dopo aver letto il codice.

**Desktop Bridge locale** (implementato per la 0.4.0, `DESKTOP_BRIDGE.md`): eseguibile Node 26 SEA senza dipendenze esterne, connessione esclusivamente in uscita su `/ws/bridge` (nessuna porta in ascolto sul PC), `http://`/`ws://` bloccati verso host non-loopback salvo flag esplicito `--allow-insecure-lan` con avviso, abbinamento con codice monouso a scadenza salvato in hash SHA-256 (`SF_BRIDGE_PAIR_CODE`), token dispositivo revocabile salvato in hash sul server e scrittura atomica `0600` sul PC, rifiuto header `Origin` e rate limit dedicati su handshake/auth/eventi WS con anti audit-flooding, permessi granulari per dispositivo con intersezione lato client, `localAllowlistOnly: true` di default (shell, interpreti e launcher bloccati anche dopo `realpathSync`; `processName` vincolato all'eseguibile), adattatori OS senza shell (`shell: false`), revoca immediata con chiusura WS `4403` (anche al ripristino `.sfbak`) e audit `bridge.*`. Requisito aperto per Fase 9 (Hardening): TLS pinning per LAN senza CA pubblica. Verificato con test automatici e simulatori OS; prove su OS reali dichiarate a parte.

**Plugin Stream Deck** (implementato per la 0.4.0, `STREAMDECK.md`): gira sul PC dentro l'app Stream Deck, fuori dall'immagine e fuori dal processo del server; usa solo l'API esterna con una chiave dedicata a scope minimi, revocabile con chiusura immediata della WebSocket (`4401`). Il segreto della chiave sta solo nell'archivio del sistema (Keychain macOS tramite `/usr/bin/security`; Credential Manager Windows, protetto da DPAPI), passato via stdin senza shell; Linux rifiutato senza fallback in chiaro. GlobalSettings e ActionSettings contengono solo URL, opt-in, id pubblico della chiave e configurazione dei tasti. Trasporto: HTTPS/WSS verso host remoti, HTTP/WS solo verso loopback o, con opt-in esplicito, verso LAN privata. Il Property Inspector ha CSP restrittiva (`default-src 'none'`, connessioni solo a `ws://127.0.0.1:*`), nessun `innerHTML`/`eval`, nessuna rete propria e non riceve mai la chiave dal plugin. Limite dichiarato: senza ID di correlazione nel protocollo PI ↔ plugin, l'esito tardivo di una sessione chiusa può essere attribuito a un'operazione dello stesso tipo in una nuova sessione (L1). Verificato con test automatici e simulatori; prova nell'app reale dichiarata a parte.

**Rischi residui dichiarati**: una vulnerabilità che attraversi tutti gli strati insieme (QuickJS + Node + kernel/container); un plugin con permessi legittimi che li usa in modo ostile entro i limiti concessi (mitigato da L4, audit e revoca).

**Test previsti (Fase 6)**: tentativi di accesso a `fs`/`process`/`require` da QuickJS; lettura di `/data` dal processo plugin; connessioni a IP privati e a host non dichiarati; esaurimento di memoria e CPU; IPC malformato; aggiornamento con permessi nuovi.

## 9. Rete e deployment

- Il container ascolta solo sulla rete interna Docker; su Umbrel l'unico ingresso è `app_proxy`.
- `PROXY_AUTH_WHITELIST` nello Sprint 1: `/overlay/*`, `/overlay-assets/*` (JS/CSS statici dell'overlay, senza dati), `/ws/overlay`. In futuro: `/media/public/*` (asset degli overlay, serviti con token) e `/hooks/*` (rotte chiuse lato app finché l'utente non le abilita).
- Nessun servizio amministrativo esposto direttamente a Internet. Il tunnel consigliato per Kick va configurato per inoltrare **solo** `/hooks/*` (documentato con esempio di regola).
- HTTPS: fornito da Umbrel/Tailscale o da reverse proxy esterno. L'app rileva `X-Forwarded-Proto` solo da proxy fidati configurati.
- Container non root (uid 1000), filesystem dell'immagine in sola lettura dove possibile, `init: true`, nessuna capability aggiuntiva.
- Dipendenze bloccate (lockfile), `npm audit`/OSV in CI, immagine scansionata (Trivy) prima della pubblicazione, immagine Umbrel referenziata per **digest**.

## 10. Audit log

Registrati: login (riusciti/falliti), cambio password, creazione/revoca API token, connessione/disconnessione integrazioni, cambio scope, rigenerazione token overlay, installazione/permessi plugin, azioni di moderazione (ban/timeout/delete) con autore (utente, automazione, plugin), import di automazioni/template, backup/restore. Consultabile ed esportabile da UI. Retention predefinita 180 giorni.

## 11. Rate limiting

| Ambito | Limite iniziale |
|---|---|
| Login | 5/min per IP |
| API REST autenticate | 300/min per sessione |
| Webhook | 60/min per hook |
| Connessioni overlay | 30/min per token |
| Chat in uscita | Rispetto dei limiti di piattaforma + limite proprio anti-loop (es. 20 msg/30 s) |
| Automazioni | Limite di run per automazione al minuto (protezione da loop trigger→azione→trigger) |

## 12. Verifiche di sicurezza per milestone

- **Fase 1**: test auth/sessioni/CSRF/rate limit, redactor log, cifratura segreti.
- **Fase 2**: nessun token nelle risposte API e nei log (test automatico che cerca i token di test in tutti gli output).
- **Fase 4**: suite XSS overlay, sandbox iframe, upload malevoli.
- **Fase 6**: test di evasione sandbox plugin/script, SSRF.
- **Fase 7**: revisione completa, `npm audit`, Trivy, test di penetrazione di base (OWASP ZAP baseline sulla dashboard).
