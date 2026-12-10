/**
 * StreamForge — Property Inspector, vista DOM (Fase 3, Step 3.3c.3b.3).
 *
 * Collega il WebSocket di Stream Deck (`connectElgatoStreamDeckSocket`) al controller
 * `StreamForgeInspectorController` e disegna lo stato. Nessuna logica di protocollo qui.
 *
 * Regole di sicurezza:
 * - solo `textContent`, `createElement` e proprietà DOM; mai markup HTML assegnato come stringa, valutazione di codice o codice dinamico;
 * - la chiave API è letta dal campo solo al salvataggio, passata al controller e il campo viene svuotato
 *   appena il messaggio parte; non è mai scritta nel DOM, in storage, log o messaggi;
 * - nessuna connessione oltre al WebSocket locale fornito da Stream Deck.
 */
(function initStreamForgeInspectorView(win) {
  'use strict';

  const doc = win.document;
  const core = win.StreamForgeInspectorCore;
  const ControllerApi = win.StreamForgeInspectorController;

  const SOCKET_TEXT = Object.freeze({
    connecting: 'Connessione a Stream Deck…',
    open: 'Collegato a Stream Deck',
    closed: 'Connessione con Stream Deck chiusa',
    error: 'Errore di connessione con Stream Deck',
  });
  const TARGET_LABELS = Object.freeze({ stream: 'Diretta', record: 'Registrazione', replay: 'Replay buffer' });
  const OUTPUT_ACTION_LABELS = Object.freeze({
    start: 'Avvia',
    stop: 'Ferma',
    toggle: 'Alterna',
    pause: 'Metti in pausa',
    resume: 'Riprendi',
    save: 'Salva replay',
  });
  const MODE_LABELS = Object.freeze({ toggle: 'Alterna', mute: 'Silenzia', unmute: 'Riattiva audio' });
  const ARG_TYPE_LABELS = Object.freeze({ string: 'Testo', number: 'Numero', boolean: 'Sì/No' });
  const SAVE_STATE_TEXT = Object.freeze({
    idle: '',
    pending: 'Modifiche in attesa di salvataggio…',
    saved: 'Impostazioni salvate',
    invalid: 'Correggi i campi evidenziati: impostazioni non salvate',
    error: 'Impostazioni non salvate',
  });
  const SECTION_IDS = Object.freeze({
    'com.michaelpiu.streamforge.obs-scene': 'sf-fields-obs-scene',
    'com.michaelpiu.streamforge.obs-output': 'sf-fields-obs-output',
    'com.michaelpiu.streamforge.obs-mute': 'sf-fields-obs-mute',
    'com.michaelpiu.streamforge.run-action': 'sf-fields-run-action',
  });
  /** Campi con messaggio d'errore dedicato (`sf-err-<campo>`) e relativo controllo. */
  const ERROR_FIELDS = Object.freeze({
    baseUrl: 'sf-base-url',
    allowInsecureLan: 'sf-insecure-lan',
    apiKey: 'sf-api-key',
    label: 'sf-label',
    sceneName: 'sf-scene-name',
    target: 'sf-target',
    action: 'sf-output-action',
    inputName: 'sf-input-name',
    mode: 'sf-mode',
    actionId: 'sf-action-id',
    argRows: null,
  });
  const CLEAR_CONFIRM_MS = 5000;
  const PORT_RE = /^[0-9]{1,5}$/;

  /** Sessione corrente: una per ogni chiamata di Stream Deck a `connectElgatoStreamDeckSocket`. */
  let session = null;
  let clearDisarmTimer = null;

  function el(id) {
    return doc.getElementById(id);
  }

  function setText(node, text) {
    if (node) node.textContent = text;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function makeOption(value, text) {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = text;
    return option;
  }

  function showNotice(node, notice) {
    if (!node) return;
    if (!notice) {
      node.hidden = true;
      node.textContent = '';
      node.className = 'sf-notice';
      return;
    }
    node.textContent = notice.text;
    node.className = `sf-notice ${notice.kind === 'error' ? 'sf-notice-error' : notice.kind === 'success' ? 'sf-notice-success' : ''}`.trim();
    node.hidden = false;
  }

  function display(text, max) {
    return typeof text === 'string' && text.length > 0 ? core.sanitizeRenderText(text, max) : '';
  }

  function currentController() {
    return session ? session.controller : null;
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function renderStatus(state) {
    const status = state.status;
    let connection;
    if (status) {
      connection = status.statusLabel + (status.isSyncing ? ' (sincronizzazione)' : '');
    } else if (state.readsExhausted) {
      connection = 'Nessuna risposta dal plugin: riprova con «Aggiorna stato»';
    } else {
      connection = 'In attesa del plugin…';
    }
    if (state.refreshing) connection += ' · aggiornamento…';
    setText(el('sf-st-connection'), connection);

    if (!status) {
      setText(el('sf-st-key'), '—');
      setText(el('sf-st-server'), '—');
      setText(el('sf-st-error'), '—');
    } else {
      let keyText = 'Non configurata';
      if (status.configured) {
        keyText = 'Configurata';
        if (status.keyId) keyText += ` (${status.keyId})`;
        if (status.connectedKeyName) keyText += ` · ${status.connectedKeyName}`;
      }
      setText(el('sf-st-key'), keyText);
      const server = display(status.baseUrl, 200) || '—';
      setText(el('sf-st-server'), status.serverVersion ? `${server} · v${status.serverVersion}` : server);
      setText(el('sf-st-error'), status.lastError ? status.lastError.message : '—');
    }

    let obs = '—';
    if (state.optionsReceived) {
      const options = state.options;
      if (!options.connected) obs = 'Non disponibile: server non connesso';
      else if (!options.obsConnected) obs = 'OBS non connesso';
      else obs = options.currentScene ? `Connesso · scena attuale: ${display(options.currentScene, 128)}` : 'Connesso';
    }
    setText(el('sf-st-obs'), obs);
  }

  function renderConfig(state, changes) {
    const baseUrl = el('sf-base-url');
    const insecure = el('sf-insecure-lan');
    if (changes.includes('config')) {
      baseUrl.value = state.config.baseUrl;
      insecure.checked = state.config.allowInsecureLan;
    }
    // Campi bloccati durante un'operazione e fino allo stato autorevole (o al fallback): quello stato li sostituisce.
    const locked = state.pending !== null || state.awaitingAuthoritativeStatus !== null;
    const busy = locked || state.lateOp !== null || state.socket !== 'open';
    baseUrl.disabled = locked;
    insecure.disabled = locked;
    el('sf-save-config').disabled = busy;
    const clearButton = el('sf-clear-credentials');
    clearButton.disabled = busy;
    clearButton.textContent = state.clearArmed ? 'Conferma rimozione' : 'Rimuovi credenziali';
    clearButton.className = state.clearArmed ? 'sf-danger sf-armed' : 'sf-danger';
    el('sf-refresh').disabled = state.socket !== 'open' || state.refreshing || state.pending !== null;
    showNotice(el('sf-config-notice'), state.configNotice);
  }

  function renderOutputActions(state) {
    const select = el('sf-output-action');
    clearChildren(select);
    const allowed = core.OBS_OUTPUT_ACTIONS[state.form.target] || [];
    for (const action of allowed) select.appendChild(makeOption(action, OUTPUT_ACTION_LABELS[action] || action));
    select.value = state.form.action;
  }

  function renderForm(state) {
    const form = state.form;
    el('sf-label').value = form.label;
    switch (state.uuid) {
      case core.ACTION_UUIDS.obsScene:
        el('sf-scene-name').value = form.sceneName;
        break;
      case core.ACTION_UUIDS.obsOutput:
        el('sf-target').value = form.target;
        renderOutputActions(state);
        break;
      case core.ACTION_UUIDS.obsMute:
        el('sf-input-name').value = form.inputName;
        el('sf-mode').value = form.mode;
        break;
      case core.ACTION_UUIDS.runAction:
        el('sf-action-id').value = form.actionId;
        renderArgRows(state);
        break;
    }
  }

  function renderArgRows(state) {
    const container = el('sf-arg-rows');
    const active = doc.activeElement;
    const focus = active && container.contains(active)
      ? { index: active.dataset.index, field: active.dataset.field }
      : null;
    clearChildren(container);
    state.form.argRows.forEach((row, index) => {
      const wrap = doc.createElement('div');
      wrap.className = 'sf-arg-row';

      const key = doc.createElement('input');
      key.type = 'text';
      key.spellcheck = false;
      key.placeholder = 'nome';
      key.value = row.key;
      key.setAttribute('aria-label', `Nome argomento ${index + 1}`);
      key.dataset.index = String(index);
      key.dataset.field = 'key';

      const type = doc.createElement('select');
      for (const t of core.ARG_TYPES) type.appendChild(makeOption(t, ARG_TYPE_LABELS[t] || t));
      type.value = row.type;
      type.setAttribute('aria-label', `Tipo argomento ${index + 1}`);
      type.dataset.index = String(index);
      type.dataset.field = 'type';

      let value;
      if (row.type === 'boolean') {
        value = doc.createElement('select');
        value.appendChild(makeOption('true', 'Sì (true)'));
        value.appendChild(makeOption('false', 'No (false)'));
      } else {
        value = doc.createElement('input');
        value.type = 'text';
        value.spellcheck = false;
        value.placeholder = row.type === 'number' ? '0' : 'valore';
        if (row.type === 'number') value.inputMode = 'decimal';
      }
      value.value = row.value;
      value.setAttribute('aria-label', `Valore argomento ${index + 1}`);
      value.dataset.index = String(index);
      value.dataset.field = 'value';

      const remove = doc.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Rimuovi argomento ${index + 1}`);
      remove.dataset.index = String(index);
      remove.dataset.remove = 'true';

      const error = doc.createElement('p');
      error.className = 'sf-error';
      error.id = `sf-err-arg-${index}`;
      error.hidden = true;

      wrap.append(key, type, value, remove);
      container.append(wrap, error);
    });
    el('sf-add-arg').disabled = state.form.argRows.length >= core.MAX_ACTION_ARGS;
    if (focus) {
      for (const node of container.querySelectorAll('[data-index]')) {
        if (node.dataset.index === focus.index && node.dataset.field === focus.field) {
          node.focus();
          break;
        }
      }
    }
  }

  function renderOptions(state) {
    const sceneList = el('sf-scene-list');
    clearChildren(sceneList);
    const scenes = state.options.scenes.filter((s) => s.selectable);
    for (const scene of scenes) sceneList.appendChild(makeOption(scene.name, scene.name));
    let sceneHint;
    if (!state.optionsReceived) sceneHint = 'Elenco scene non ancora disponibile.';
    else if (scenes.length === 0) sceneHint = 'Nessuna scena disponibile da OBS: scrivi il nome manualmente.';
    else sceneHint = `${scenes.length} ${scenes.length === 1 ? 'scena disponibile' : 'scene disponibili'} da OBS.`;
    setText(el('sf-scene-hint'), sceneHint);

    const actionList = el('sf-action-list');
    clearChildren(actionList);
    const actions = state.options.actions.filter((a) => a.selectable);
    for (const action of actions) {
      const option = makeOption(action.id, '');
      option.label = core.sanitizeRenderText(
        `${action.name}${action.group ? ` (${action.group})` : ''}${action.enabled ? '' : ' — disattivata'}`,
        120,
      );
      actionList.appendChild(option);
    }
    let actionHint;
    if (!state.optionsReceived) actionHint = 'Elenco azioni non ancora disponibile.';
    else if (actions.length === 0) actionHint = 'Nessuna azione disponibile dal server: scrivi l\'ID manualmente.';
    else actionHint = `${actions.length} ${actions.length === 1 ? 'azione disponibile' : 'azioni disponibili'} dal server.`;
    setText(el('sf-action-hint'), actionHint);
  }

  function renderErrors(state) {
    const byField = new Map();
    const rowErrors = new Map();
    for (const e of state.configErrors.concat(state.formErrors)) {
      if (typeof e.field === 'string' && e.field.startsWith('argRows.')) {
        if (Number.isInteger(e.row) && e.row >= 0) {
          if (!rowErrors.has(e.row)) rowErrors.set(e.row, e.message);
          continue;
        }
        if (!byField.has('argRows')) byField.set('argRows', e.message);
        continue;
      }
      if (!byField.has(e.field)) byField.set(e.field, e.message);
    }
    for (const field of Object.keys(ERROR_FIELDS)) {
      const node = el(`sf-err-${field}`);
      const message = byField.get(field);
      if (node) {
        node.textContent = message || '';
        node.hidden = !message;
      }
      const controlId = ERROR_FIELDS[field];
      if (controlId) {
        const control = el(controlId);
        if (message) control.setAttribute('aria-invalid', 'true');
        else control.removeAttribute('aria-invalid');
      }
    }
    const container = el('sf-arg-rows');
    for (const node of container.querySelectorAll('.sf-error')) {
      const index = Number(node.id.slice('sf-err-arg-'.length));
      const message = rowErrors.get(index);
      node.textContent = message || '';
      node.hidden = !message;
    }
  }

  function render(state, changes) {
    setText(el('sf-action-title'), state.title);
    setText(el('sf-socket'), SOCKET_TEXT[state.socket] || '');
    showNotice(el('sf-general-notice'), state.generalNotice);
    renderStatus(state);
    renderConfig(state, changes);
    if (changes.includes('form')) renderForm(state);
    else if (changes.includes('args')) renderArgRows(state);
    if (changes.includes('options')) renderOptions(state);
    const invalid = el('sf-stored-invalid');
    if (state.storedInvalidReason) {
      invalid.textContent = `Le impostazioni salvate non sono valide (${state.storedInvalidReason}): il tasto non esegue l'operazione finché non le correggi.`;
      invalid.hidden = false;
    } else {
      invalid.textContent = '';
      invalid.hidden = true;
    }
    setText(el('sf-save-state'), SAVE_STATE_TEXT[state.saveState] || '');
    renderErrors(state);
  }

  function setupLayout(state) {
    for (const id of Object.values(SECTION_IDS)) el(id).hidden = true;
    const sectionId = SECTION_IDS[state.uuid];
    if (sectionId) el(sectionId).hidden = false;
    el('sf-fields-label').hidden = !state.known;
  }

  // ---------------------------------------------------------------------------
  // Eventi DOM (registrati una sola volta, inoltrati al controller della sessione corrente)
  // ---------------------------------------------------------------------------

  function clearApiKeyField() {
    const input = el('sf-api-key');
    if (input) input.value = '';
  }

  function bindDom() {
    const target = el('sf-target');
    for (const t of core.OBS_OUTPUT_TARGETS) target.appendChild(makeOption(t, TARGET_LABELS[t] || t));
    const mode = el('sf-mode');
    for (const m of core.OBS_MUTE_MODES) mode.appendChild(makeOption(m, MODE_LABELS[m] || m));

    el('sf-base-url').addEventListener('input', (ev) => {
      const c = currentController();
      if (c) c.setConfigField('baseUrl', ev.target.value);
    });
    el('sf-insecure-lan').addEventListener('change', (ev) => {
      const c = currentController();
      if (c) c.setConfigField('allowInsecureLan', ev.target.checked);
    });
    el('sf-config').addEventListener('submit', (ev) => {
      ev.preventDefault();
      const c = currentController();
      const keyInput = el('sf-api-key');
      if (!c) {
        keyInput.value = '';
        return;
      }
      const apiKey = keyInput.value;
      // Il campo viene svuotato a ogni tentativo, anche se la validazione fallisce o l'invio non riesce:
      // la chiave non resta nel DOM oltre il salvataggio. Un campo vuoto mantiene la credenziale esistente.
      keyInput.value = '';
      c.saveConfig(apiKey);
    });
    el('sf-clear-credentials').addEventListener('click', () => {
      const c = currentController();
      if (!c) return;
      if (clearDisarmTimer !== null) win.clearTimeout(clearDisarmTimer);
      clearDisarmTimer = null;
      const wasArmed = c.getState().clearArmed;
      c.clearCredentials();
      if (!wasArmed) {
        clearDisarmTimer = win.setTimeout(() => {
          clearDisarmTimer = null;
          const current = currentController();
          if (current) current.disarmClearCredentials();
        }, CLEAR_CONFIRM_MS);
      }
    });
    el('sf-refresh').addEventListener('click', () => {
      const c = currentController();
      if (c) c.refresh();
    });

    const fieldInputs = [
      ['sf-label', 'label'],
      ['sf-scene-name', 'sceneName'],
      ['sf-input-name', 'inputName'],
      ['sf-action-id', 'actionId'],
    ];
    for (const [id, field] of fieldInputs) {
      const input = el(id);
      input.addEventListener('input', () => {
        const c = currentController();
        if (c) c.setActionField(field, input.value);
      });
      // Uscita dal campo: salvataggio immediato invece di attendere il debounce.
      input.addEventListener('change', () => {
        const c = currentController();
        if (c) c.flushSave();
      });
    }
    const fieldSelects = [
      ['sf-target', 'target'],
      ['sf-output-action', 'action'],
      ['sf-mode', 'mode'],
    ];
    for (const [id, field] of fieldSelects) {
      const select = el(id);
      select.addEventListener('change', () => {
        const c = currentController();
        if (!c) return;
        c.setActionField(field, select.value);
        c.flushSave();
      });
    }

    const rows = el('sf-arg-rows');
    const onRowEdit = (ev) => {
      const node = ev.target;
      const c = currentController();
      if (!c || !node.dataset || node.dataset.field === undefined) return;
      const index = Number(node.dataset.index);
      c.setArgRow(index, node.dataset.field, node.value);
      if (ev.type === 'change') c.flushSave();
    };
    rows.addEventListener('input', onRowEdit);
    rows.addEventListener('change', onRowEdit);
    rows.addEventListener('click', (ev) => {
      const node = ev.target;
      const c = currentController();
      if (!c || !node.dataset || node.dataset.remove !== 'true') return;
      c.removeArgRow(Number(node.dataset.index));
      c.flushSave();
    });
    el('sf-add-arg').addEventListener('click', () => {
      const c = currentController();
      if (!c || !c.addArgRow()) return;
      const keys = rows.querySelectorAll('input[data-field="key"]');
      if (keys.length > 0) keys[keys.length - 1].focus();
    });

    // Ciclo di vita: l'SDK non documenta un evento di chiusura del PI (dalla 6.9 `beforeunload` non è più emesso).
    // `visibilitychange` e `pagehide` sono standard Chromium ma usati solo come rinforzo: le impostazioni sono
    // già salvate alla modifica (debounce breve e `change`), e la chiave è già rimossa dal campo all'invio.
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState !== 'hidden') return;
      clearApiKeyField();
      const c = currentController();
      if (c) c.flushSave();
    });
    win.addEventListener('pagehide', teardown);
  }

  // ---------------------------------------------------------------------------
  // Sessione WebSocket con Stream Deck
  // ---------------------------------------------------------------------------

  function teardown() {
    const current = session;
    session = null;
    if (clearDisarmTimer !== null) win.clearTimeout(clearDisarmTimer);
    clearDisarmTimer = null;
    clearApiKeyField();
    if (!current) return;
    if (current.unsubscribe) current.unsubscribe();
    // dispose() salva eventuali modifiche valide in sospeso finché il socket è ancora aperto.
    current.controller.dispose();
    try {
      current.socket.close();
    } catch {
      /* socket già chiuso */
    }
  }

  function showFatal(text) {
    showNotice(el('sf-general-notice'), { kind: 'error', text });
    setText(el('sf-socket'), SOCKET_TEXT.error);
  }

  function parseActionInfo(raw, fallbackContext) {
    let info;
    try {
      info = typeof raw === 'string' ? JSON.parse(raw) : null;
    } catch {
      info = null;
    }
    if (info === null || typeof info !== 'object' || Array.isArray(info)) return { context: fallbackContext };
    const context = typeof info.context === 'string' && info.context.length > 0 ? info.context : fallbackContext;
    return { action: info.action, context, payload: info.payload };
  }

  function connect(port, uuid, registerEvent, _info, actionInfo) {
    teardown();
    const portText = typeof port === 'number' ? String(port) : port;
    if (
      typeof portText !== 'string'
      || !PORT_RE.test(portText)
      || Number(portText) < 1
      || Number(portText) > 65535
      || typeof uuid !== 'string'
      || uuid.length === 0
      || typeof registerEvent !== 'string'
      || registerEvent.length === 0
    ) {
      showFatal('Parametri di connessione di Stream Deck non validi');
      return;
    }

    let socket;
    try {
      socket = new win.WebSocket(`ws://127.0.0.1:${portText}`);
    } catch {
      showFatal('Impossibile aprire la connessione con Stream Deck');
      return;
    }

    const controller = ControllerApi.create({
      core,
      actionInfo: parseActionInfo(actionInfo, uuid),
      send(command) {
        if (socket.readyState !== win.WebSocket.OPEN) return false;
        socket.send(JSON.stringify(command));
        return true;
      },
      timers: {
        setTimeout: (fn, ms) => win.setTimeout(fn, ms),
        clearTimeout: (id) => win.clearTimeout(id),
      },
    });
    const current = { socket, controller, unsubscribe: null };
    session = current;
    current.unsubscribe = controller.subscribe((state, changes) => {
      if (session === current) render(state, changes);
    });
    const initial = controller.getState();
    setupLayout(initial);
    render(initial, ['config', 'form', 'options']);

    socket.addEventListener('open', () => {
      if (session !== current) return;
      socket.send(JSON.stringify({ event: registerEvent, uuid }));
      controller.start();
    });
    socket.addEventListener('message', (ev) => {
      if (session !== current || typeof ev.data !== 'string') return;
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      controller.handleEvent(data);
    });
    socket.addEventListener('close', () => {
      if (session !== current) return;
      clearApiKeyField();
      controller.setSocketState('closed');
    });
    socket.addEventListener('error', () => {
      if (session !== current) return;
      clearApiKeyField();
      controller.setSocketState('error');
    });
  }

  if (!core || !ControllerApi) {
    showFatal('Componenti del Property Inspector non caricati');
    win.connectElgatoStreamDeckSocket = function connectUnavailable() {
      showFatal('Componenti del Property Inspector non caricati');
    };
    return;
  }

  bindDom();
  win.connectElgatoStreamDeckSocket = connect;
})(window);
