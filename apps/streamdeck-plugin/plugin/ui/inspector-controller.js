/**
 * StreamForge — Property Inspector controller (Fase 3, Step 3.3c.3b.3).
 *
 * Stato e protocollo del Property Inspector, indipendenti dal DOM e testabili in Node/Vitest.
 * Usa esclusivamente `globalThis.StreamForgeInspectorCore` per validare messaggi e impostazioni.
 * Espone un unico namespace congelato: `globalThis.StreamForgeInspectorController`.
 *
 * Protocollo (src/pi-bridge.ts, src/runtime.ts, SDK @elgato/streamdeck):
 * - PI → plugin, comando SDK `sendToPlugin` con payload `getConnectionStatus`, `getOptions`, `saveConfig`,
 *   `clearCredentials`, sempre validati da `core.validatePiRequest` prima dell'invio;
 * - plugin → PI, evento SDK `sendToPropertyInspector` con payload `connectionStatus`, `options`, `operationResult`;
 * - impostazioni dell'azione: comando SDK `setSettings`, evento `didReceiveSettings`.
 * Il plugin risponde solo su richiesta, senza identificativi di correlazione, e l'SDK consegna le risposte solo
 * al Property Inspector visibile: le letture vengono ripetute un numero limitato di volte se non arriva risposta.
 * Dopo `saveConfig`/`clearCredentials` il primo `connectionStatus` successivo a `operationResult` è autorevole;
 * gli stati ricevuti mentre l'operazione è in corso descrivono la situazione precedente e vengono ignorati.
 *
 * Sicurezza: la chiave API non entra mai nello stato del controller. `saveConfig(apiKey)` la riceve dal campo,
 * la inserisce solo nel payload `saveConfig` validato e non la conserva. Il PI non usa mai GlobalSettings
 * né storage del browser; le impostazioni delle azioni sono prodotte solo da `core.buildActionSettings`.
 */
(function initStreamForgeInspectorController(root) {
  'use strict';

  const STATUS_LABELS = Object.freeze({
    disconnected: 'Disconnesso',
    connecting: 'Connessione in corso',
    authenticating: 'Autenticazione in corso',
    connected: 'Connesso',
    reconnecting: 'Riconnessione in corso',
    unauthorized: 'Chiave non autorizzata',
    rate_limited: 'Limite di richieste raggiunto',
    error: 'Errore di connessione',
  });

  const ACTION_TITLES = Object.freeze({
    'com.michaelpiu.streamforge.status': 'StreamForge Status',
    'com.michaelpiu.streamforge.obs-scene': 'OBS Switch Scene',
    'com.michaelpiu.streamforge.obs-output': 'OBS Stream / Record / Replay',
    'com.michaelpiu.streamforge.obs-mute': 'OBS Audio Mute',
    'com.michaelpiu.streamforge.run-action': 'Run StreamForge Action',
  });

  /** Tentativi di lettura dopo il primo invio, se lo stato o le opzioni non arrivano. */
  const READ_RETRY_DELAYS_MS = Object.freeze([2000, 5000]);
  /**
   * Oltre questo tempo l'interfaccia di un'operazione senza risposta viene sbloccata.
   * Stima del caso peggiore di una singola operazione nel plugin (runtime.ts, timeout esistenti):
   * vault (fino a 8 s su Windows, anche due volte), connessione (handshake 8 s + welcome 5 s),
   * subscribe e snapshot iniziali (8 s ciascuno, in parallelo) → circa 45–55 s.
   * L'operazione scaduta resta però «senza esito» (`lateOp`): vedi `beginMutation`.
   */
  const MUTATION_TIMEOUT_MS = 60000;
  /**
   * Se dopo `operationResult` non arriva `connectionStatus` (es. ramo `internal_error` del bridge, che non lo invia),
   * lo stato viene richiesto una sola volta con `getConnectionStatus`.
   */
  const STATUS_FALLBACK_MS = 3000;
  /** Attesa tra l'ultima modifica e il salvataggio delle impostazioni dell'azione. */
  const SAVE_DEBOUNCE_MS = 400;
  /** Lunghezza massima dei testi del plugin mostrati nell'interfaccia. */
  const DISPLAY_MAX = 300;

  const FORM_FIELDS = Object.freeze({
    'com.michaelpiu.streamforge.status': ['label'],
    'com.michaelpiu.streamforge.obs-scene': ['sceneName', 'label'],
    'com.michaelpiu.streamforge.obs-output': ['target', 'action', 'label'],
    'com.michaelpiu.streamforge.obs-mute': ['inputName', 'mode', 'label'],
    'com.michaelpiu.streamforge.run-action': ['actionId', 'label'],
  });

  const ARG_ROW_FIELDS = new Set(['key', 'type', 'value']);

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  /** Copia profonda di soli dati JSON (rimuove anche il congelamento degli output del core). */
  function plainCopy(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function freezeDeep(value) {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) freezeDeep(value[key]);
    }
    return value;
  }

  function isFiniteOrNull(value) {
    return value === null || (typeof value === 'number' && Number.isFinite(value));
  }

  /**
   * Valida un messaggio `connectionStatus` del plugin (PiConnectionStatusMessage).
   * Campi obbligatori con tipo errato → messaggio scartato; campi descrittivi errati → null (nessun dato inventato).
   */
  function normalizeStatusMessage(raw, core) {
    if (!isPlainObject(raw) || raw.type !== 'connectionStatus') return null;
    if (
      typeof raw.configured !== 'boolean'
      || typeof raw.baseUrl !== 'string'
      || typeof raw.allowInsecureLan !== 'boolean'
      || !(raw.keyId === null || typeof raw.keyId === 'string')
      || typeof raw.connectionStatus !== 'string'
      || !hasOwn(STATUS_LABELS, raw.connectionStatus)
    ) {
      return null;
    }
    const text = (value, max) => (typeof value === 'string' && value.length > 0 ? core.sanitizeRenderText(value, max) : null);
    let lastError = null;
    if (isPlainObject(raw.lastError) && typeof raw.lastError.code === 'string' && typeof raw.lastError.message === 'string') {
      lastError = {
        code: core.sanitizeRenderText(raw.lastError.code, 60),
        message: core.sanitizeRenderText(raw.lastError.message, DISPLAY_MAX),
        statusCode: Number.isInteger(raw.lastError.statusCode) ? raw.lastError.statusCode : null,
        retryAfterMs: isFiniteOrNull(raw.lastError.retryAfterMs) ? raw.lastError.retryAfterMs : null,
      };
    }
    return {
      configured: raw.configured,
      baseUrl: raw.baseUrl,
      allowInsecureLan: raw.allowInsecureLan,
      keyId: text(raw.keyId, 40),
      connectionStatus: raw.connectionStatus,
      statusLabel: STATUS_LABELS[raw.connectionStatus],
      isSyncing: raw.isSyncing === true,
      connectedKeyName: text(raw.connectedKeyName, 60),
      serverVersion: text(raw.serverVersion, 40),
      scopes: Array.isArray(raw.scopes)
        ? raw.scopes.filter((s) => typeof s === 'string').slice(0, 50).map((s) => core.sanitizeRenderText(s, 60))
        : [],
      nextRetryAtMs: isFiniteOrNull(raw.nextRetryAtMs) ? raw.nextRetryAtMs : null,
      lastSnapshotAtMs: isFiniteOrNull(raw.lastSnapshotAtMs) ? raw.lastSnapshotAtMs : null,
      lastError,
    };
  }

  /** Valida un messaggio `operationResult` del plugin (PiOperationResultMessage). */
  function normalizeOperationResult(raw, core) {
    if (!isPlainObject(raw) || raw.type !== 'operationResult' || typeof raw.ok !== 'boolean') return null;
    if (raw.ok) {
      if (raw.op !== 'saveConfig' && raw.op !== 'clearCredentials') return null;
      if (!(raw.keyId === null || typeof raw.keyId === 'string') || typeof raw.configured !== 'boolean') return null;
      return { op: raw.op, ok: true, keyId: raw.keyId === null ? null : core.sanitizeRenderText(raw.keyId, 40), configured: raw.configured };
    }
    if (raw.op !== 'saveConfig' && raw.op !== 'clearCredentials' && raw.op !== 'unknown') return null;
    if (typeof raw.code !== 'string' || typeof raw.message !== 'string') return null;
    return {
      op: raw.op,
      ok: false,
      code: core.sanitizeRenderText(raw.code, 60),
      message: core.sanitizeRenderText(raw.message, DISPLAY_MAX),
    };
  }

  function emptyForm(uuid) {
    const form = { label: '' };
    switch (uuid) {
      case 'com.michaelpiu.streamforge.obs-scene':
        form.sceneName = '';
        break;
      case 'com.michaelpiu.streamforge.obs-output':
        form.target = 'stream';
        form.action = 'toggle';
        break;
      case 'com.michaelpiu.streamforge.obs-mute':
        form.inputName = '';
        form.mode = 'toggle';
        break;
      case 'com.michaelpiu.streamforge.run-action':
        form.actionId = '';
        form.argRows = [];
        break;
    }
    return form;
  }

  /** Modello modificabile del form a partire dalle impostazioni normalizzate come la classe. */
  function formFromSettings(uuid, normalized, core) {
    const form = emptyForm(uuid);
    if (!normalized) return form;
    if (typeof normalized.label === 'string') form.label = normalized.label;
    switch (uuid) {
      case 'com.michaelpiu.streamforge.obs-scene':
        if (typeof normalized.sceneName === 'string') form.sceneName = normalized.sceneName;
        break;
      case 'com.michaelpiu.streamforge.obs-output':
        form.target = normalized.target;
        form.action = normalized.action;
        break;
      case 'com.michaelpiu.streamforge.obs-mute':
        if (typeof normalized.inputName === 'string') form.inputName = normalized.inputName;
        form.mode = normalized.mode;
        break;
      case 'com.michaelpiu.streamforge.run-action': {
        if (typeof normalized.actionId === 'string') form.actionId = normalized.actionId;
        const rows = core.argsToRows(normalized.args);
        // Le righe del core sono congelate: copie modificabili per l'editor.
        form.argRows = rows ? rows.map((r) => ({ key: r.key, type: r.type, value: r.value })) : [];
        break;
      }
    }
    return form;
  }

  /**
   * Crea il controller del Property Inspector.
   * @param {object} options
   *   core: StreamForgeInspectorCore; actionInfo: oggetto `actionInfo` già analizzato;
   *   send(command): invia un comando SDK, restituisce `true` se inviato;
   *   timers: { setTimeout, clearTimeout }.
   */
  function create(options) {
    const core = options && options.core;
    if (!core || typeof core.validatePiRequest !== 'function') throw new TypeError('StreamForgeInspectorCore mancante');
    const send = options.send;
    const timers = options.timers;
    if (typeof send !== 'function' || !timers || typeof timers.setTimeout !== 'function' || typeof timers.clearTimeout !== 'function') {
      throw new TypeError('Opzioni del controller non valide');
    }

    const info = isPlainObject(options.actionInfo) ? options.actionInfo : {};
    const uuid = typeof info.action === 'string' ? info.action : '';
    const context = typeof info.context === 'string' ? info.context : '';
    const known = core.normalizeActionSettings(uuid, {}) !== null;
    const initialSettings = isPlainObject(info.payload) ? info.payload.settings : undefined;
    const initialNormalized = known ? core.normalizeActionSettings(uuid, initialSettings) : null;

    const state = {
      uuid,
      context,
      known,
      title: known ? ACTION_TITLES[uuid] : 'Azione sconosciuta',
      socket: 'connecting',
      status: null,
      options: plainCopy(core.EMPTY_OPTIONS),
      statusReceived: false,
      optionsReceived: false,
      readsExhausted: false,
      refreshing: false,
      pending: null,
      // Operazione scaduta senza esito. Il plugin serializza le operazioni (runtime.ts `enqueueOp`) e il
      // protocollo non ha ID di correlazione: un nuovo `operationResult` dello stesso tipo non sarebbe
      // distinguibile da quello tardivo. Finché l'esito non arriva, nuove operazioni sono bloccate.
      lateOp: null,
      awaitingAuthoritativeStatus: null,
      config: { baseUrl: '', allowInsecureLan: false },
      configDirty: false,
      configErrors: [],
      configNotice: null,
      clearArmed: false,
      form: formFromSettings(uuid, initialNormalized, core),
      formDirty: false,
      formErrors: [],
      storedInvalidReason: initialNormalized && typeof initialNormalized.invalidReason === 'string' ? initialNormalized.invalidReason : null,
      saveState: 'idle',
      generalNotice: known ? null : { kind: 'error', text: 'Azione non riconosciuta: impostazioni non disponibili' },
    };

    let lastSavedKey = savedKeyFor(initialNormalized);
    let saveTimer = null;
    let mutationTimer = null;
    let statusFallbackTimer = null;
    // Dopo il primo `setSettings` inviato da questo PI il form locale è la fonte più recente:
    // una risposta tardiva a `getSettings` (inviata da start()) non deve sovrascriverlo.
    let settingsSentLocally = false;
    let readTimers = [];
    let disposed = false;
    const listeners = new Set();

    /**
     * Chiave di confronto delle impostazioni già salvate. Impostazioni memorizzate non valide (invalidReason)
     * non sono confrontabili: la prima modifica valida le sostituisce sempre.
     */
    function savedKeyFor(normalized) {
      if (!normalized || typeof normalized.invalidReason === 'string') return null;
      return JSON.stringify(plainCopy(normalized));
    }

    function notify(changes) {
      if (disposed) return;
      const snapshot = getState();
      for (const listener of Array.from(listeners)) {
        try {
          listener(snapshot, changes);
        } catch {
          /* un errore della vista non deve interrompere il protocollo */
        }
      }
    }

    function getState() {
      return freezeDeep(plainCopy(state));
    }

    function sendCommand(command) {
      if (disposed) return false;
      try {
        return send(command) === true;
      } catch {
        return false;
      }
    }

    function sendToPlugin(message) {
      const checked = core.validatePiRequest(message);
      if (!checked.ok) return false;
      return sendCommand({ event: 'sendToPlugin', action: uuid, context, payload: plainCopy(checked.msg) });
    }

    function clearReadTimers() {
      for (const t of readTimers) timers.clearTimeout(t);
      readTimers = [];
    }

    function sendReads(force) {
      const sentStatus = force || !state.statusReceived ? sendToPlugin(core.buildGetConnectionStatusMessage()) : true;
      const sentOptions = force || !state.optionsReceived ? sendToPlugin(core.buildGetOptionsMessage()) : true;
      return sentStatus && sentOptions;
    }

    function scheduleReadRetries() {
      clearReadTimers();
      state.readsExhausted = false;
      READ_RETRY_DELAYS_MS.forEach((delay, index) => {
        readTimers.push(
          timers.setTimeout(() => {
            if (disposed || (state.statusReceived && state.optionsReceived)) return;
            sendReads(false);
            if (index === READ_RETRY_DELAYS_MS.length - 1) {
              readTimers.push(
                timers.setTimeout(() => {
                  if (disposed || (state.statusReceived && state.optionsReceived)) return;
                  // Durante un'operazione gli stati sono ignorati di proposito: lo stato autorevole arriverà dopo.
                  if (state.pending) return;
                  state.readsExhausted = true;
                  state.refreshing = false;
                  notify(['status']);
                }, delay),
              );
            }
          }, delay),
        );
      });
    }

    function start() {
      if (disposed) return;
      state.socket = 'open';
      // Impostazioni aggiornate dell'istanza (actionInfo può essere precedente a modifiche recenti).
      if (known) sendCommand({ event: 'getSettings', action: uuid, context });
      sendReads(true);
      scheduleReadRetries();
      notify(['socket']);
    }

    function setSocketState(next) {
      if (disposed || (next !== 'open' && next !== 'closed' && next !== 'error')) return;
      state.socket = next;
      if (next !== 'open') {
        state.generalNotice = { kind: 'error', text: 'Connessione con Stream Deck interrotta: riapri il Property Inspector' };
      }
      notify(['socket', 'notice']);
    }

    function refresh() {
      // Durante un'operazione lo stato autorevole arriva dopo `operationResult`: nessuna lettura aggiuntiva.
      if (disposed || state.pending) return false;
      state.statusReceived = false;
      state.optionsReceived = false;
      state.refreshing = true;
      const ok = sendReads(true);
      if (!ok) {
        state.refreshing = false;
        state.generalNotice = { kind: 'error', text: 'Impossibile contattare il plugin: connessione con Stream Deck non disponibile' };
      }
      scheduleReadRetries();
      notify(['status', 'notice']);
      return ok;
    }

    // -------------------------------------------------------------------------
    // Configurazione globale
    // -------------------------------------------------------------------------

    /**
     * Configurazione bloccata durante un'operazione e fino allo stato autorevole che la segue (o fino al
     * fallback): quello stato sostituisce i campi, quindi valori digitati nel frattempo andrebbero persi.
     */
    function configLocked() {
      return state.pending !== null || state.awaitingAuthoritativeStatus !== null;
    }

    function setConfigField(name, value) {
      if (disposed) return;
      if (configLocked()) return;
      if (name === 'baseUrl' && typeof value === 'string') state.config.baseUrl = value;
      else if (name === 'allowInsecureLan' && typeof value === 'boolean') state.config.allowInsecureLan = value;
      else return;
      state.configDirty = true;
      state.configErrors = [];
      notify(['configErrors']);
    }

    function clearStatusFallback() {
      if (statusFallbackTimer !== null) timers.clearTimeout(statusFallbackTimer);
      statusFallbackTimer = null;
    }

    /** Una sola lettura di stato tramite il protocollo esistente, se lo stato atteso non è arrivato. */
    function scheduleStatusFallback() {
      clearStatusFallback();
      statusFallbackTimer = timers.setTimeout(() => {
        statusFallbackTimer = null;
        if (disposed || state.pending) return;
        // Lo stato atteso non è arrivato: la lettura di riserva e le successive non sono più autorevoli,
        // e i campi tornano modificabili (i valori digitati da qui in poi non vengono sovrascritti).
        state.awaitingAuthoritativeStatus = null;
        sendToPlugin(core.buildGetConnectionStatusMessage());
        notify(['pending']);
      }, STATUS_FALLBACK_MS);
    }

    function beginMutation(op, message, pendingText) {
      if (state.lateOp) {
        state.configNotice = {
          kind: 'error',
          text: 'L\'operazione precedente non ha ancora risposto: attendi l\'esito o riapri il Property Inspector',
        };
        notify(['configNotice']);
        return false;
      }
      if (configLocked()) {
        state.configNotice = { kind: 'error', text: 'Operazione già in corso: attendi la risposta del plugin' };
        notify(['configNotice']);
        return false;
      }
      if (!sendToPlugin(message)) {
        state.configNotice = { kind: 'error', text: 'Invio non riuscito: connessione con Stream Deck non disponibile' };
        notify(['configNotice']);
        return false;
      }
      state.pending = { op };
      state.awaitingAuthoritativeStatus = null;
      clearStatusFallback();
      state.configNotice = { kind: 'info', text: pendingText };
      mutationTimer = timers.setTimeout(() => {
        mutationTimer = null;
        if (disposed || !state.pending || state.pending.op !== op) return;
        state.pending = null;
        state.lateOp = { op };
        state.configNotice = {
          kind: 'error',
          text: 'Nessuna risposta dal plugin: l\'operazione potrebbe essere ancora in corso. Nuove modifiche bloccate fino all\'esito; usa «Aggiorna stato» o riapri il Property Inspector',
        };
        // Lo stato ricevuto da qui in poi non è autorevole: rispetta i valori digitati.
        sendToPlugin(core.buildGetConnectionStatusMessage());
        notify(['pending', 'configNotice']);
      }, MUTATION_TIMEOUT_MS);
      notify(['pending', 'configNotice']);
      return true;
    }

    /**
     * Valida e invia `saveConfig`. La chiave è usata solo per costruire il payload e non viene conservata.
     * Restituisce `{ sent: true }` se il messaggio è partito (il chiamante deve svuotare il campo della chiave),
     * altrimenti `{ sent: false }` con gli errori nello stato.
     */
    function saveConfig(apiKey) {
      if (disposed) return { sent: false };
      state.clearArmed = false;
      const built = core.buildSaveConfigMessage({
        baseUrl: state.config.baseUrl,
        allowInsecureLan: state.config.allowInsecureLan,
        apiKey: typeof apiKey === 'string' ? apiKey : undefined,
      });
      if (!built.ok) {
        state.configErrors = built.errors.map((e) => ({ field: e.field, code: e.code, message: e.message }));
        state.configNotice = null;
        notify(['configErrors', 'configNotice']);
        return { sent: false };
      }
      state.configErrors = [];
      const sent = beginMutation('saveConfig', built.msg, 'Salvataggio della configurazione in corso…');
      return { sent };
    }

    function armClearCredentials() {
      if (disposed) return;
      state.clearArmed = true;
      notify(['clearArmed']);
    }

    function disarmClearCredentials() {
      if (disposed || !state.clearArmed) return;
      state.clearArmed = false;
      notify(['clearArmed']);
    }

    function clearCredentials() {
      if (disposed) return false;
      if (!state.clearArmed) {
        armClearCredentials();
        return false;
      }
      state.clearArmed = false;
      return beginMutation('clearCredentials', core.buildClearCredentialsMessage(), 'Rimozione delle credenziali in corso…');
    }

    // -------------------------------------------------------------------------
    // Impostazioni dell'azione
    // -------------------------------------------------------------------------

    function scheduleSave() {
      if (saveTimer !== null) timers.clearTimeout(saveTimer);
      saveTimer = timers.setTimeout(() => {
        saveTimer = null;
        flushSave();
      }, SAVE_DEBOUNCE_MS);
    }

    function formInput() {
      const input = {};
      for (const field of FORM_FIELDS[uuid]) input[field] = state.form[field];
      if (uuid === 'com.michaelpiu.streamforge.run-action') input.argRows = state.form.argRows.map((r) => ({ ...r }));
      return input;
    }

    /** Valida il form con il core e, se valido e diverso dall'ultimo salvato, invia `setSettings`. */
    function flushSave() {
      if (disposed || !known) return false;
      if (saveTimer !== null) {
        timers.clearTimeout(saveTimer);
        saveTimer = null;
      }
      const built = core.buildActionSettings(uuid, formInput());
      if (!built.ok) {
        state.formErrors = built.errors.map((e) => ({ field: e.field, code: e.code, message: e.message, row: e.row }));
        state.saveState = 'invalid';
        notify(['formErrors']);
        return false;
      }
      state.formErrors = [];
      const payload = plainCopy(built.settings);
      const key = JSON.stringify(payload);
      if (key === lastSavedKey) {
        state.saveState = 'saved';
        state.formDirty = false;
        notify(['formErrors']);
        return true;
      }
      if (!sendCommand({ event: 'setSettings', action: uuid, context, payload })) {
        state.saveState = 'error';
        state.generalNotice = { kind: 'error', text: 'Impostazioni non salvate: connessione con Stream Deck non disponibile' };
        notify(['formErrors', 'notice']);
        return false;
      }
      lastSavedKey = key;
      settingsSentLocally = true;
      state.storedInvalidReason = null;
      state.saveState = 'saved';
      state.formDirty = false;
      notify(['formErrors']);
      return true;
    }

    function touchForm() {
      state.formDirty = true;
      state.saveState = 'pending';
      scheduleSave();
    }

    function setActionField(name, value) {
      if (disposed || !known || typeof value !== 'string') return;
      if (!FORM_FIELDS[uuid].includes(name)) return;
      state.form[name] = value;
      if (name === 'target') {
        // Operazioni consentite per il target scelto (obs-output.ts ALLOWED_ACTIONS_BY_TARGET).
        const allowed = Object.prototype.hasOwnProperty.call(core.OBS_OUTPUT_ACTIONS, value)
          ? core.OBS_OUTPUT_ACTIONS[value]
          : null;
        if (allowed && !allowed.includes(state.form.action)) {
          state.form.action = allowed.includes('toggle') ? 'toggle' : allowed[0];
        }
        touchForm();
        notify(['form']);
        return;
      }
      touchForm();
      notify(['formState']);
    }

    function addArgRow() {
      if (disposed || uuid !== 'com.michaelpiu.streamforge.run-action') return false;
      if (state.form.argRows.length >= core.MAX_ACTION_ARGS) {
        state.formErrors = [{ field: 'argRows.rows', code: 'too_many_args', message: `Massimo ${core.MAX_ACTION_ARGS} argomenti` }];
        notify(['formErrors']);
        return false;
      }
      state.form.argRows.push({ key: '', type: 'string', value: '' });
      // Una riga vuota è ignorata dal core: nessun salvataggio necessario finché non viene compilata.
      notify(['args']);
      return true;
    }

    function removeArgRow(index) {
      if (disposed || uuid !== 'com.michaelpiu.streamforge.run-action') return;
      if (!Number.isInteger(index) || index < 0 || index >= state.form.argRows.length) return;
      state.form.argRows.splice(index, 1);
      touchForm();
      notify(['args']);
    }

    function setArgRow(index, field, value) {
      if (disposed || uuid !== 'com.michaelpiu.streamforge.run-action') return;
      if (!Number.isInteger(index) || index < 0 || index >= state.form.argRows.length) return;
      if (!ARG_ROW_FIELDS.has(field) || typeof value !== 'string') return;
      const row = state.form.argRows[index];
      row[field] = value;
      if (field === 'type') {
        if (value === 'boolean' && row.value !== 'true' && row.value !== 'false') row.value = 'true';
        touchForm();
        notify(['args']);
        return;
      }
      touchForm();
      notify(['formState']);
    }

    function applySettings(rawSettings) {
      if (!known) return;
      const normalized = core.normalizeActionSettings(uuid, rawSettings);
      state.form = formFromSettings(uuid, normalized, core);
      state.storedInvalidReason = typeof normalized.invalidReason === 'string' ? normalized.invalidReason : null;
      state.formErrors = [];
      state.formDirty = false;
      state.saveState = 'idle';
      lastSavedKey = savedKeyFor(normalized);
      notify(['form']);
    }

    // -------------------------------------------------------------------------
    // Eventi da Stream Deck
    // -------------------------------------------------------------------------

    function applyStatus(status) {
      if (state.pending && !state.awaitingAuthoritativeStatus) {
        // Stato precedente all'operazione in corso: non autorevole.
        return;
      }
      const authoritative = state.awaitingAuthoritativeStatus;
      state.awaitingAuthoritativeStatus = null;
      clearStatusFallback();
      state.status = status;
      state.statusReceived = true;
      state.readsExhausted = false;
      if (state.optionsReceived) state.refreshing = false;
      // Dopo un'operazione riuscita lo stato autorevole sostituisce il form; dopo un errore
      // i valori digitati restano per la correzione (il bridge non invia sempre lo stato dopo un rifiuto).
      if ((authoritative && authoritative.ok) || !state.configDirty) {
        state.config = { baseUrl: status.baseUrl, allowInsecureLan: status.allowInsecureLan };
        state.configDirty = false;
        notify(['status', 'config']);
        return;
      }
      notify(['status']);
    }

    function applyOptions(options) {
      state.options = plainCopy(options);
      state.optionsReceived = true;
      state.readsExhausted = false;
      if (state.statusReceived) state.refreshing = false;
      notify(['options', 'status']);
    }

    function applyOperationResult(result) {
      if (result.op === 'unknown') {
        state.generalNotice = { kind: 'error', text: `Richiesta rifiutata dal plugin: ${result.message}` };
        notify(['notice']);
        return;
      }
      // Esito tardivo dell'operazione scaduta: sblocca nuove operazioni, ma non è autorevole.
      const late = state.pending === null && state.lateOp !== null && state.lateOp.op === result.op;
      if (late) state.lateOp = null;
      const matched = state.pending !== null && state.pending.op === result.op;
      if (state.pending && !matched) {
        // Risultato di un'altra operazione (es. inviata da un PI precedente): non sblocca quella in corso.
        return;
      }
      if (matched) {
        state.pending = null;
        if (mutationTimer !== null) {
          timers.clearTimeout(mutationTimer);
          mutationTimer = null;
        }
        // Regola del bridge: dopo `operationResult` di saveConfig/clearCredentials invia `connectionStatus`,
        // calcolato dopo l'operazione; il primo stato ricevuto ora è autorevole (consegna FIFO dell'SDK).
        state.awaitingAuthoritativeStatus = { op: result.op, ok: result.ok };
        scheduleStatusFallback();
      }
      if (!late && !matched && state.lateOp !== null) {
        // Esito di un altro tipo mentre si attende quello dell'operazione scaduta: non lo risolve.
        // L'avviso sul blocco resta; l'esito estraneo è mostrato come avviso generale.
        state.generalNotice = {
          kind: 'info',
          text: `Esito non atteso ricevuto: ${result.op === 'saveConfig' ? 'salvataggio configurazione' : 'rimozione credenziali'} (${result.ok ? 'riuscito' : 'non riuscito'})`,
        };
        notify(['notice']);
        return;
      }
      // Risultato non sollecitato (nessuna operazione in corso, es. dopo il timeout o da un PI precedente):
      // solo avviso; lo stato successivo è trattato come normale lettura e non sovrascrive i valori digitati.
      const prefix = late ? 'Esito tardivo — ' : '';
      if (result.ok) {
        state.configNotice = result.op === 'saveConfig'
          ? { kind: 'success', text: prefix + (result.keyId ? `Configurazione salvata (chiave ${result.keyId})` : 'Configurazione salvata') }
          : { kind: 'success', text: `${prefix}Credenziali rimosse` };
      } else {
        state.configNotice = {
          kind: 'error',
          text: `${prefix}${result.op === 'saveConfig' ? 'Salvataggio non riuscito' : 'Rimozione non riuscita'}: ${result.message}`,
        };
      }
      notify(['pending', 'configNotice']);
    }

    function handlePluginPayload(payload) {
      if (!isPlainObject(payload)) return;
      switch (payload.type) {
        case 'connectionStatus': {
          const status = normalizeStatusMessage(payload, core);
          if (status) applyStatus(status);
          return;
        }
        case 'options': {
          const options = core.normalizeOptionsMessage(payload);
          if (options) applyOptions(options);
          return;
        }
        case 'operationResult': {
          const result = normalizeOperationResult(payload, core);
          if (result) applyOperationResult(result);
          return;
        }
        default:
          return;
      }
    }

    /** Gestisce un evento SDK ricevuto dal WebSocket (già analizzato come JSON). */
    function handleEvent(raw) {
      if (disposed || !isPlainObject(raw) || typeof raw.event !== 'string') return;
      // Eventi per un'altra istanza: ignorati.
      if (typeof raw.context === 'string' && raw.context !== context) return;
      switch (raw.event) {
        case 'sendToPropertyInspector':
          handlePluginPayload(raw.payload);
          return;
        case 'didReceiveSettings':
          if (raw.action !== uuid || !isPlainObject(raw.payload)) return;
          // Il plugin non scrive le impostazioni: arrivano solo su richiesta. Le modifiche in corso hanno la precedenza.
          if (state.formDirty || saveTimer !== null || settingsSentLocally) return;
          applySettings(raw.payload.settings);
          return;
        default:
          return;
      }
    }

    function subscribe(listener) {
      if (typeof listener !== 'function') return () => undefined;
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    /** Chiusura del PI: salva le modifiche valide in sospeso e ferma timer e listener. */
    function dispose() {
      if (disposed) return;
      if (saveTimer !== null) flushSave();
      clearReadTimers();
      if (mutationTimer !== null) timers.clearTimeout(mutationTimer);
      mutationTimer = null;
      clearStatusFallback();
      disposed = true;
      listeners.clear();
    }

    return Object.freeze({
      getState,
      subscribe,
      start,
      setSocketState,
      refresh,
      handleEvent,
      setConfigField,
      saveConfig,
      armClearCredentials,
      disarmClearCredentials,
      clearCredentials,
      setActionField,
      addArgRow,
      removeArgRow,
      setArgRow,
      flushSave,
      dispose,
    });
  }

  const api = freezeDeep({
    STATUS_LABELS,
    ACTION_TITLES,
    READ_RETRY_DELAYS_MS,
    MUTATION_TIMEOUT_MS,
    STATUS_FALLBACK_MS,
    SAVE_DEBOUNCE_MS,
    create,
  });
  Object.freeze(create);

  if (hasOwn(root, 'StreamForgeInspectorController')) return;
  Object.defineProperty(root, 'StreamForgeInspectorController', {
    value: api,
    writable: false,
    configurable: false,
    enumerable: false,
  });
})(globalThis);
