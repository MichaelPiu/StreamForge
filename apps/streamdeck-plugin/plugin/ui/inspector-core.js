/**
 * StreamForge — Property Inspector core (Fase 3, Step 3.3c.3b.2).
 *
 * Logica pura del Property Inspector, indipendente dal DOM: nessun accesso a document, window, storage o rete.
 * Caricato come script classico (compatibile con pagine servite da file://) e testabile direttamente in Node/Vitest.
 * Espone un unico namespace congelato: `globalThis.StreamForgeInspectorCore`.
 *
 * Tutte le regole replicano esattamente il codice del plugin (nessuna regola inventata):
 * - messaggi PI → plugin: `src/pi-bridge.ts` (parseInboundMessage);
 * - chiave API: `src/settings.ts` (parseApiKey);
 * - URL: parte sintattica di `src/transport.ts` (validateTransportUrl); la classificazione host (loopback/LAN/remoto)
 *   e l'opt-in `allowInsecureLan` restano autoritativi nel plugin;
 * - etichette: `src/render.ts` (sanitizeRenderText) e `src/state.ts` (sanitizeDiagnosticMessage);
 * - impostazioni delle azioni: `normalizeSettings` delle cinque classi in `src/actions/`.
 * La coerenza con il codice del plugin è verificata da `test/p3-inspector.test.ts`.
 *
 * Sicurezza: la chiave API compare solo nel messaggio `saveConfig` restituito al chiamante, che deve inviarlo
 * e smettere di referenziarlo subito. Nessuna funzione la conserva, la registra o la include negli errori.
 * `buildActionSettings` rifiuta (codice `secret_like`) etichette, nomi, ID e argomenti testuali che contengono
 * testo con l'aspetto di una chiave (`sfk_…`) o di un token (`Bearer …`), perché Stream Deck salva le impostazioni
 * delle azioni in chiaro. I normalizer che replicano le classi (`normalizeActionSettings`) restano invece identici.
 */
(function initStreamForgeInspectorCore(root) {
  'use strict';

  // ---------------------------------------------------------------------------
  // Identificativi delle azioni (manifest.json / classi)
  // ---------------------------------------------------------------------------

  const ACTION_UUIDS = Object.freeze({
    status: 'com.michaelpiu.streamforge.status',
    obsScene: 'com.michaelpiu.streamforge.obs-scene',
    obsOutput: 'com.michaelpiu.streamforge.obs-output',
    obsMute: 'com.michaelpiu.streamforge.obs-mute',
    runAction: 'com.michaelpiu.streamforge.run-action',
  });

  // ---------------------------------------------------------------------------
  // Utilità
  // ---------------------------------------------------------------------------

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function freezeDeep(value) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const key of Object.keys(value)) {
        freezeDeep(value[key]);
      }
    }
    return value;
  }

  function hasControlChars(text) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Sanificazione testo (state.ts sanitizeDiagnosticMessage, render.ts sanitizeRenderText)
  // ---------------------------------------------------------------------------

  function sanitizeDiagnosticMessage(raw) {
    return raw
      .replace(/Bearer\s+[^\s,;'"`]+/gi, 'Bearer [REDACTED]')
      .replace(/sfk_[^\s,;'"`]+/g, '[REDACTED_KEY]');
  }

  /**
   * Equivalente di `String.prototype.toWellFormed` per motori che non lo offrono (surrogati isolati → U+FFFD).
   * Ciclo manuale sulle unità UTF-16: nessuna regex con lookbehind, così anche motori datati analizzano il file.
   */
  function toWellFormed(text) {
    if (typeof text.toWellFormed === 'function') return text.toWellFormed();
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += text[i] + text[i + 1];
          i++;
        } else {
          out += '\uFFFD';
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        out += '\uFFFD';
      } else {
        out += text[i];
      }
    }
    return out;
  }

  /** Pattern di chiave StreamForge o token Bearer (stessi di sanitizeDiagnosticMessage). */
  function matchesSecretPattern(text) {
    return /sfk_[^\s,;'"`]+/.test(text) || /Bearer\s+[^\s,;'"`]+/i.test(text);
  }

  /**
   * Testo con l'aspetto di una chiave o di un token. I caratteri di controllo sono trattati anche come spazi,
   * come fa sanitizeRenderText: `Bearer\u0001abc` è riconosciuto.
   */
  function looksLikeSecret(text) {
    let spaced = '';
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      spaced += code < 0x20 || code === 0x7f ? ' ' : text[i];
    }
    // Verifica su entrambe le forme: `sfk_\u0001…` è un match solo nel testo originale, `Bearer\u0001…` solo nel convertito.
    return matchesSecretPattern(text) || matchesSecretPattern(spaced);
  }

  /**
   * Copia di render.ts sanitizeRenderText. Unica differenza voluta: dove manca `toWellFormed` (render.ts lascerebbe
   * il testo invariato) si applica l'equivalente manuale, perché il plugin su Node 24 lo applica sempre.
   */
  function sanitizeRenderText(raw, maxLen) {
    const safeMax = Math.max(1, Math.floor(maxLen === undefined ? 18 : maxLen));
    const wellFormed = toWellFormed(raw);
    const redacted = sanitizeDiagnosticMessage(wellFormed);
    let cleaned = '';
    for (const ch of redacted) {
      const code = ch.codePointAt(0) ?? 0;
      cleaned += code < 0x20 || code === 0x7f ? ' ' : ch;
    }
    const collapsed = cleaned.replace(/\s+/g, ' ').trim();
    const codePoints = Array.from(collapsed);
    if (codePoints.length <= safeMax) {
      return collapsed;
    }
    if (safeMax <= 1) {
      return codePoints.slice(0, safeMax).join('');
    }
    return `${codePoints.slice(0, safeMax - 1).join('').trimEnd()}…`;
  }

  /** Lunghezza massima delle etichette dei tasti (tutte le azioni: `sanitizeRenderText(label, 16)`). */
  const LABEL_MAX = 16;

  /** Normalizzazione dell'etichetta identica alle classi: stringa non vuota dopo trim → sanitizeRenderText(16). */
  function normalizeLabel(raw) {
    if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
    const clean = sanitizeRenderText(raw, LABEL_MAX);
    return clean.length > 0 ? clean : undefined;
  }

  // ---------------------------------------------------------------------------
  // A. Messaggi Property Inspector → plugin (pi-bridge.ts parseInboundMessage)
  // ---------------------------------------------------------------------------

  const SAVE_CONFIG_KEYS = new Set(['type', 'baseUrl', 'allowInsecureLan', 'apiKey']);

  function requestError(op, code, message) {
    return freezeDeep({ ok: false, op, code, message });
  }

  /**
   * Valida un messaggio diretto al plugin con le stesse regole di `pi-bridge.ts`.
   * Restituisce il messaggio normalizzato che il bridge produrrebbe, o lo stesso errore (op, code).
   * L'eventuale chiave API compare solo in `msg.apiKey` del risultato positivo; mai negli errori.
   */
  function validatePiRequest(raw) {
    if (!isPlainObject(raw)) {
      return requestError('unknown', 'invalid_message', 'Messaggio Property Inspector non valido');
    }
    const type = raw.type;
    if (typeof type !== 'string') {
      return requestError('unknown', 'invalid_message', 'Tipo messaggio Property Inspector mancante');
    }
    switch (type) {
      case 'saveConfig': {
        for (const key of Object.keys(raw)) {
          if (!SAVE_CONFIG_KEYS.has(key)) {
            return requestError('saveConfig', 'invalid_message', 'Proprietà non ammessa in saveConfig');
          }
        }
        if (typeof raw.baseUrl !== 'string') {
          return requestError('saveConfig', 'invalid_url', 'URL StreamForge mancante o non valido');
        }
        if (raw.allowInsecureLan !== undefined && typeof raw.allowInsecureLan !== 'boolean') {
          return requestError('saveConfig', 'invalid_message', 'Parametro allowInsecureLan non valido');
        }
        if (raw.apiKey !== undefined && typeof raw.apiKey !== 'string') {
          return requestError('saveConfig', 'invalid_api_key', 'Formato chiave API non valido');
        }
        const trimmedKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
        const msg = {
          type: 'saveConfig',
          baseUrl: raw.baseUrl.trim(),
          allowInsecureLan: raw.allowInsecureLan === true,
        };
        if (trimmedKey.length > 0) msg.apiKey = trimmedKey;
        return freezeDeep({ ok: true, msg });
      }
      case 'clearCredentials':
        if (Object.keys(raw).length !== 1) {
          return requestError('clearCredentials', 'invalid_message', 'Parametri non ammessi in clearCredentials');
        }
        return freezeDeep({ ok: true, msg: { type: 'clearCredentials' } });
      case 'getConnectionStatus':
        if (Object.keys(raw).length !== 1) {
          return requestError('unknown', 'invalid_message', 'Parametri non ammessi in getConnectionStatus');
        }
        return freezeDeep({ ok: true, msg: { type: 'getConnectionStatus' } });
      case 'getOptions':
        if (Object.keys(raw).length !== 1) {
          return requestError('unknown', 'invalid_message', 'Parametri non ammessi in getOptions');
        }
        return freezeDeep({ ok: true, msg: { type: 'getOptions' } });
      default:
        return requestError('unknown', 'unknown_message', 'Operazione Property Inspector non supportata');
    }
  }

  function buildClearCredentialsMessage() {
    return Object.freeze({ type: 'clearCredentials' });
  }

  function buildGetConnectionStatusMessage() {
    return Object.freeze({ type: 'getConnectionStatus' });
  }

  function buildGetOptionsMessage() {
    return Object.freeze({ type: 'getOptions' });
  }

  // ---------------------------------------------------------------------------
  // B. Configurazione globale
  // ---------------------------------------------------------------------------

  const URL_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

  /**
   * Controllo sintattico dell'URL, identico alla prima parte di `validateTransportUrl` (codice `invalid_url`,
   * come `classifyUrlErrorCode`). Non classifica l'host: le regole su HTTP non cifrato e `allowInsecureLan`
   * sono applicate dal plugin, che risponde con un `operationResult` di errore.
   */
  function validateBaseUrl(raw) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      return freezeDeep({ ok: false, code: 'invalid_url', message: 'URL del server mancante o vuoto' });
    }
    let parsed;
    try {
      parsed = new URL(raw.trim());
    } catch {
      return freezeDeep({ ok: false, code: 'invalid_url', message: 'URL del server non valido' });
    }
    if (!URL_PROTOCOLS.has(parsed.protocol)) {
      return freezeDeep({ ok: false, code: 'invalid_url', message: 'Protocollo non supportato: usare http, https, ws o wss' });
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return freezeDeep({ ok: false, code: 'invalid_url', message: 'Le credenziali incorporate nell URL non sono consentite' });
    }
    if (!parsed.hostname) {
      return freezeDeep({ ok: false, code: 'invalid_url', message: 'Hostname mancante nell URL' });
    }
    const encrypted = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
    return freezeDeep({ ok: true, baseUrl: raw.trim(), encrypted });
  }

  /** Formato canonico della chiave (settings.ts API_KEY_RE). */
  const API_KEY_RE = /^sfk_([0-9A-HJKMNP-TV-Z]{26})_([A-Za-z0-9_-]{40,64})$/;

  /**
   * Classifica il campo chiave API senza mai restituirne il valore.
   * - vuoto o solo spazi: `{ ok: true, provided: false }` → la chiave memorizzata non viene sostituita;
   * - formato valido: `{ ok: true, provided: true, keyId }` (il keyId è un identificativo pubblico, non il segreto);
   * - altrimenti: `{ ok: false, code: 'invalid_api_key' }`.
   */
  function validateApiKeyInput(raw) {
    if (raw === undefined || raw === null) {
      return freezeDeep({ ok: true, provided: false });
    }
    if (typeof raw !== 'string') {
      return freezeDeep({ ok: false, code: 'invalid_api_key', message: 'Chiave API mancante o non valida' });
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return freezeDeep({ ok: true, provided: false });
    }
    const match = API_KEY_RE.exec(trimmed);
    if (!match) {
      return freezeDeep({
        ok: false,
        code: 'invalid_api_key',
        message: 'Formato chiave API non valido: atteso sfk_<ULID>_<segreto>',
      });
    }
    return freezeDeep({ ok: true, provided: true, keyId: match[1] });
  }

  /**
   * Costruisce il messaggio `saveConfig` dai campi del form.
   * Errori per campo (`field`: baseUrl | allowInsecureLan | apiKey), mai contenenti la chiave.
   * Il messaggio positivo contiene la chiave solo se fornita: il chiamante deve inviarlo e scartarlo subito.
   */
  function buildSaveConfigMessage(form) {
    if (!isPlainObject(form)) {
      return freezeDeep({ ok: false, errors: [{ field: 'form', code: 'invalid_message', message: 'Dati del form non validi' }] });
    }
    const errors = [];
    const url = validateBaseUrl(form.baseUrl);
    if (!url.ok) errors.push({ field: 'baseUrl', code: url.code, message: url.message });
    if (form.allowInsecureLan !== undefined && typeof form.allowInsecureLan !== 'boolean') {
      errors.push({ field: 'allowInsecureLan', code: 'invalid_message', message: 'Parametro allowInsecureLan non valido' });
    }
    const key = validateApiKeyInput(form.apiKey);
    if (!key.ok) errors.push({ field: 'apiKey', code: key.code, message: key.message });
    if (errors.length > 0) {
      return freezeDeep({ ok: false, errors });
    }
    const msg = {
      type: 'saveConfig',
      baseUrl: url.baseUrl,
      allowInsecureLan: form.allowInsecureLan === true,
    };
    if (key.provided) msg.apiKey = form.apiKey.trim();
    return freezeDeep({ ok: true, msg });
  }

  // ---------------------------------------------------------------------------
  // C. Normalizzazione delle impostazioni delle azioni (copie dei normalizeSettings delle classi)
  // ---------------------------------------------------------------------------

  /** obs-scene.ts sanitizeObsName / obs-mute.ts sanitizeInputName: trim, 1–128 caratteri, nessun carattere di controllo. */
  function sanitizeObsName(raw, maxLen) {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > maxLen) return undefined;
    if (hasControlChars(trimmed)) return undefined;
    return trimmed;
  }

  const OBS_NAME_MAX = 128;

  /** run-action.ts sanitizeActionId: trim, 1–100 caratteri, nessun carattere di controllo. */
  const ACTION_ID_MAX = 100;
  function sanitizeActionId(raw) {
    return sanitizeObsName(raw, ACTION_ID_MAX);
  }

  /** obs-output.ts ALLOWED_ACTIONS_BY_TARGET. */
  const OBS_OUTPUT_ACTIONS = freezeDeep({
    stream: ['start', 'stop', 'toggle'],
    record: ['start', 'stop', 'toggle', 'pause', 'resume'],
    replay: ['save'],
  });
  const OBS_OUTPUT_TARGETS = Object.freeze(['stream', 'record', 'replay']);
  const OBS_OUTPUT_ALL_ACTIONS = new Set(['start', 'stop', 'toggle', 'pause', 'resume', 'save']);

  const OBS_MUTE_MODES = Object.freeze(['toggle', 'mute', 'unmute']);

  /** run-action.ts: ARG_KEY_RE, FORBIDDEN_ARG_KEYS, MAX_ACTION_ARGS. */
  const ARG_KEY_RE = /^[A-Za-z_]\w{0,39}$/;
  const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const MAX_ACTION_ARGS = 50;

  function normalizeStatusSettings(raw) {
    if (!isPlainObject(raw)) return {};
    const label = normalizeLabel(raw.label);
    return label ? { label } : {};
  }

  function normalizeObsSceneSettings(raw) {
    if (!isPlainObject(raw)) return {};
    const sceneName = sanitizeObsName(raw.sceneName, OBS_NAME_MAX);
    const label = normalizeLabel(raw.label);
    const out = {};
    if (sceneName) out.sceneName = sceneName;
    if (label) out.label = label;
    return out;
  }

  function normalizeObsOutputSettings(raw) {
    if (!isPlainObject(raw)) return { target: 'stream', action: 'toggle' };
    const label = normalizeLabel(raw.label);
    let target = 'stream';
    let invalidReason;
    const rawTarget = raw.target;
    if (rawTarget === undefined) {
      target = 'stream';
    } else if (rawTarget === 'stream' || rawTarget === 'record' || rawTarget === 'replay') {
      target = rawTarget;
    } else {
      invalidReason = 'Target non supportato';
    }
    const rawAction = raw.action;
    let action = target === 'replay' ? 'save' : 'toggle';
    if (!invalidReason && rawAction !== undefined) {
      if (typeof rawAction === 'string' && OBS_OUTPUT_ALL_ACTIONS.has(rawAction)) {
        if (OBS_OUTPUT_ACTIONS[target].includes(rawAction)) {
          action = rawAction;
        } else if (target === 'replay') {
          invalidReason = 'Replay: solo save';
        } else {
          invalidReason = 'Azione non supportata';
        }
      } else {
        invalidReason = 'Azione non valida';
      }
    }
    const out = { target, action };
    if (label) out.label = label;
    if (invalidReason) out.invalidReason = invalidReason;
    return out;
  }

  function normalizeObsMuteSettings(raw) {
    if (!isPlainObject(raw)) return { mode: 'toggle' };
    const inputName = sanitizeObsName(raw.inputName, OBS_NAME_MAX);
    const mode = raw.mode === 'mute' || raw.mode === 'unmute' ? raw.mode : 'toggle';
    const label = normalizeLabel(raw.label);
    const out = {};
    if (inputName) out.inputName = inputName;
    out.mode = mode;
    if (label) out.label = label;
    return out;
  }

  /** run-action.ts validateArgs. */
  function validateArgs(raw) {
    if (raw === undefined || raw === null) return { ok: true };
    if (!isPlainObject(raw)) return { ok: false, reason: 'Argomenti non validi' };
    const entries = Object.entries(raw);
    if (entries.length > MAX_ACTION_ARGS) return { ok: false, reason: 'Troppi argomenti' };
    const clean = {};
    for (const [key, value] of entries) {
      if (FORBIDDEN_ARG_KEYS.has(key) || !ARG_KEY_RE.test(key)) {
        return { ok: false, reason: 'Argomento non valido' };
      }
      if (typeof value === 'string' || typeof value === 'boolean') {
        clean[key] = value;
      } else if (typeof value === 'number') {
        if (!Number.isFinite(value)) return { ok: false, reason: 'Numero non valido' };
        clean[key] = value;
      } else {
        return { ok: false, reason: 'Valore non valido' };
      }
    }
    return Object.keys(clean).length > 0 ? { ok: true, args: clean } : { ok: true };
  }

  function normalizeRunActionSettings(raw) {
    if (!isPlainObject(raw)) return {};
    const actionId = sanitizeActionId(raw.actionId);
    const label = normalizeLabel(raw.label);
    let invalidReason;
    const isUnsetActionId =
      raw.actionId === undefined
      || raw.actionId === null
      || (typeof raw.actionId === 'string' && raw.actionId.trim() === '');
    if (!isUnsetActionId && !actionId) invalidReason = 'ID azione non valido';
    const argsCheck = validateArgs(raw.args);
    if (!argsCheck.ok && !invalidReason) invalidReason = argsCheck.reason;
    const out = {};
    if (actionId) out.actionId = actionId;
    if (argsCheck.ok && argsCheck.args) out.args = argsCheck.args;
    if (label) out.label = label;
    if (invalidReason) out.invalidReason = invalidReason;
    return out;
  }

  const NORMALIZERS = Object.freeze({
    [ACTION_UUIDS.status]: normalizeStatusSettings,
    [ACTION_UUIDS.obsScene]: normalizeObsSceneSettings,
    [ACTION_UUIDS.obsOutput]: normalizeObsOutputSettings,
    [ACTION_UUIDS.obsMute]: normalizeObsMuteSettings,
    [ACTION_UUIDS.runAction]: normalizeRunActionSettings,
  });

  /**
   * Restituisce esattamente ciò che `normalizeSettings` della classe produrrebbe (incluso l'eventuale
   * `invalidReason` calcolato), oppure `null` per un UUID sconosciuto. Non modifica l'input.
   */
  function normalizeActionSettings(actionUuid, raw) {
    const fn = typeof actionUuid === 'string' && hasOwn(NORMALIZERS, actionUuid) ? NORMALIZERS[actionUuid] : null;
    return fn ? freezeDeep(fn(raw)) : null;
  }

  // ---------------------------------------------------------------------------
  // D. Editor argomenti di Run Action (righe chiave/tipo/valore)
  // ---------------------------------------------------------------------------

  const ARG_TYPES = Object.freeze(['string', 'number', 'boolean']);
  const NUMBER_TEXT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

  function isBlankText(value) {
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  }

  /** Riga interamente vuota: chiave e valore assenti o solo spazi (nessuna conversione di valori non testuali). */
  function isBlankRow(row) {
    return isBlankText(row.key) && isBlankText(row.value);
  }

  /**
   * Converte le righe dell'editor in `args`, con le regole di `validateArgs`.
   * Righe interamente vuote ignorate; chiavi duplicate rifiutate; numeri in forma decimale finita;
   * booleani solo `true`/`false`; stringhe conservate senza modifiche.
   * Restituisce `{ ok: true, args? }` oppure `{ ok: false, errors: [{ row, field, code, message }] }`.
   */
  function rowsToArgs(rows) {
    if (rows === undefined || rows === null) return freezeDeep({ ok: true });
    if (!Array.isArray(rows)) {
      return freezeDeep({ ok: false, errors: [{ row: -1, field: 'rows', code: 'invalid_rows', message: 'Righe argomenti non valide' }] });
    }
    const errors = [];
    const args = {};
    const seen = new Set();
    let count = 0;
    rows.forEach((row, index) => {
      if (!isPlainObject(row)) {
        errors.push({ row: index, field: 'row', code: 'invalid_row', message: 'Riga non valida' });
        return;
      }
      if (isBlankRow(row)) return;
      if (isBlankText(row.key)) {
        errors.push({ row: index, field: 'key', code: 'missing_key', message: 'Nome argomento mancante' });
        return;
      }
      // Nessun trim implicito: la chiave salvata è esattamente quella scritta.
      const key = row.key;
      if (typeof key !== 'string' || FORBIDDEN_ARG_KEYS.has(key) || !ARG_KEY_RE.test(key)) {
        errors.push({ row: index, field: 'key', code: 'invalid_key', message: 'Nome argomento non valido' });
        return;
      }
      if (seen.has(key)) {
        errors.push({ row: index, field: 'key', code: 'duplicate_key', message: 'Nome argomento duplicato' });
        return;
      }
      seen.add(key);
      count++;
      const type = row.type;
      const rawValue = row.value;
      if (type === 'string') {
        if (typeof rawValue !== 'string') {
          errors.push({ row: index, field: 'value', code: 'invalid_value', message: 'Valore testo non valido' });
          return;
        }
        if (looksLikeSecret(rawValue)) {
          errors.push({ row: index, field: 'value', code: 'secret_like', message: 'Il valore sembra una chiave o un token' });
          return;
        }
        args[key] = rawValue;
      } else if (type === 'number') {
        const text = typeof rawValue === 'string' ? rawValue.trim() : typeof rawValue === 'number' ? String(rawValue) : '';
        const num = NUMBER_TEXT_RE.test(text) ? Number(text) : Number.NaN;
        if (!Number.isFinite(num)) {
          errors.push({ row: index, field: 'value', code: 'invalid_number', message: 'Numero non valido' });
          return;
        }
        args[key] = num;
      } else if (type === 'boolean') {
        if (rawValue === true || rawValue === 'true') {
          args[key] = true;
        } else if (rawValue === false || rawValue === 'false') {
          args[key] = false;
        } else {
          errors.push({ row: index, field: 'value', code: 'invalid_boolean', message: 'Valore booleano non valido' });
          return;
        }
      } else {
        errors.push({ row: index, field: 'type', code: 'invalid_type', message: 'Tipo argomento non valido' });
      }
    });
    if (count > MAX_ACTION_ARGS) {
      errors.push({ row: -1, field: 'rows', code: 'too_many_args', message: `Massimo ${MAX_ACTION_ARGS} argomenti` });
    }
    if (errors.length > 0) return freezeDeep({ ok: false, errors });
    return Object.keys(args).length > 0 ? freezeDeep({ ok: true, args }) : freezeDeep({ ok: true });
  }

  /** Converte `args` validi in righe per l'editor; `null` se gli args non superano `validateArgs`. */
  function argsToRows(args) {
    const check = validateArgs(args);
    if (!check.ok) return null;
    if (!check.args) return freezeDeep([]);
    return freezeDeep(
      Object.entries(check.args).map(([key, value]) => ({
        key,
        type: typeof value,
        value: typeof value === 'string' ? value : String(value),
      })),
    );
  }

  // ---------------------------------------------------------------------------
  // Costruzione delle impostazioni da salvare (setSettings) a partire dal form
  // ---------------------------------------------------------------------------

  function fieldError(field, code, message) {
    return { field, code, message };
  }

  function checkLabel(form, errors) {
    if (form.label === undefined || form.label === null) return undefined;
    if (typeof form.label !== 'string') {
      errors.push(fieldError('label', 'invalid_label', 'Etichetta non valida'));
      return undefined;
    }
    if (form.label.trim() === '') return undefined;
    if (looksLikeSecret(form.label)) {
      errors.push(fieldError('label', 'secret_like', 'L\'etichetta sembra una chiave o un token'));
      return undefined;
    }
    const clean = sanitizeRenderText(form.label, Number.MAX_SAFE_INTEGER);
    // Doppia verifica sul testo già sanificato: ciò che si salva non deve poter essere redatto dal plugin.
    if (looksLikeSecret(clean)) {
      errors.push(fieldError('label', 'secret_like', 'L\'etichetta sembra una chiave o un token'));
      return undefined;
    }
    if (clean.length === 0) {
      errors.push(fieldError('label', 'invalid_label', 'Etichetta composta solo da caratteri non ammessi'));
      return undefined;
    }
    if (Array.from(clean).length > LABEL_MAX) {
      errors.push(fieldError('label', 'label_too_long', `Etichetta oltre ${LABEL_MAX} caratteri`));
      return undefined;
    }
    return clean;
  }

  function checkName(value, field, maxLen, errors, required) {
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      if (required) errors.push(fieldError(field, 'required', 'Campo obbligatorio'));
      return undefined;
    }
    if (typeof value !== 'string') {
      errors.push(fieldError(field, 'invalid_value', 'Valore non valido'));
      return undefined;
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLen) {
      errors.push(fieldError(field, 'too_long', `Massimo ${maxLen} caratteri`));
      return undefined;
    }
    if (hasControlChars(trimmed)) {
      errors.push(fieldError(field, 'control_chars', 'Caratteri non ammessi'));
      return undefined;
    }
    if (looksLikeSecret(trimmed)) {
      errors.push(fieldError(field, 'secret_like', 'Il valore sembra una chiave o un token'));
      return undefined;
    }
    return trimmed;
  }

  /**
   * Costruisce le impostazioni da salvare con `setSettings` per l'azione indicata a partire dai valori del form.
   * Rifiuta (invece di correggere in silenzio) ciò che la classe scarterebbe o sostituirebbe con un default.
   * Le impostazioni prodotte non contengono mai `invalidReason` né la chiave API e sono un punto fisso del
   * normalizer della classe: `normalizeActionSettings(uuid, settings)` restituisce un oggetto uguale.
   * Restituisce `{ ok: true, settings }` oppure `{ ok: false, errors: [{ field, code, message }] }`.
   */
  function buildActionSettings(actionUuid, form) {
    if (typeof actionUuid !== 'string' || !hasOwn(NORMALIZERS, actionUuid)) {
      return freezeDeep({ ok: false, errors: [fieldError('action', 'unknown_action', 'Azione sconosciuta')] });
    }
    if (!isPlainObject(form)) {
      return freezeDeep({ ok: false, errors: [fieldError('form', 'invalid_form', 'Dati del form non validi')] });
    }
    const errors = [];
    const label = checkLabel(form, errors);
    const settings = {};

    switch (actionUuid) {
      case ACTION_UUIDS.status:
        break;
      case ACTION_UUIDS.obsScene: {
        const sceneName = checkName(form.sceneName, 'sceneName', OBS_NAME_MAX, errors, false);
        if (sceneName) settings.sceneName = sceneName;
        break;
      }
      case ACTION_UUIDS.obsOutput: {
        const target = form.target;
        if (typeof target !== 'string' || !OBS_OUTPUT_TARGETS.includes(target)) {
          errors.push(fieldError('target', 'invalid_target', 'Target non supportato'));
          break;
        }
        const action = form.action;
        if (typeof action !== 'string' || !OBS_OUTPUT_ACTIONS[target].includes(action)) {
          errors.push(
            fieldError(
              'action',
              target === 'replay' ? 'replay_save_only' : 'invalid_action',
              target === 'replay' ? 'Replay: solo save' : 'Azione non supportata',
            ),
          );
          break;
        }
        settings.target = target;
        settings.action = action;
        break;
      }
      case ACTION_UUIDS.obsMute: {
        const inputName = checkName(form.inputName, 'inputName', OBS_NAME_MAX, errors, false);
        const mode = form.mode === undefined ? 'toggle' : form.mode;
        if (typeof mode !== 'string' || !OBS_MUTE_MODES.includes(mode)) {
          errors.push(fieldError('mode', 'invalid_mode', 'Modalità non valida'));
          break;
        }
        if (inputName) settings.inputName = inputName;
        settings.mode = mode;
        break;
      }
      case ACTION_UUIDS.runAction: {
        const actionId = checkName(form.actionId, 'actionId', ACTION_ID_MAX, errors, false);
        const argsResult = rowsToArgs(form.argRows);
        if (!argsResult.ok) {
          for (const e of argsResult.errors) errors.push({ ...e, field: `argRows.${e.field}` });
        }
        if (actionId) settings.actionId = actionId;
        if (argsResult.ok && argsResult.args) settings.args = argsResult.args;
        break;
      }
    }

    if (errors.length > 0) return freezeDeep({ ok: false, errors });
    if (label) settings.label = label;
    return freezeDeep({ ok: true, settings });
  }

  // ---------------------------------------------------------------------------
  // E. Opzioni ricevute dal plugin (messaggio `options` di pi-bridge.ts)
  // ---------------------------------------------------------------------------

  /**
   * Normalizza il messaggio `options` del plugin senza inventare dati:
   * voci malformate scartate; `selectable` indica se il nome può essere salvato con le regole della classe.
   * Restituisce `null` se il messaggio non è un `options` valido.
   */
  function normalizeOptionsMessage(raw) {
    if (!isPlainObject(raw) || raw.type !== 'options') return null;
    const scenes = [];
    if (Array.isArray(raw.scenes)) {
      const seen = new Set();
      for (const s of raw.scenes) {
        if (!isPlainObject(s) || typeof s.name !== 'string' || !Number.isInteger(s.index)) continue;
        if (seen.has(s.name)) continue;
        seen.add(s.name);
        scenes.push({ name: s.name, index: s.index, selectable: sanitizeObsName(s.name, OBS_NAME_MAX) === s.name });
      }
    }
    const actions = [];
    if (Array.isArray(raw.actions)) {
      const seen = new Set();
      for (const a of raw.actions) {
        if (
          !isPlainObject(a)
          || typeof a.id !== 'string'
          || typeof a.name !== 'string'
          || typeof a.group !== 'string'
          || typeof a.enabled !== 'boolean'
        ) {
          continue;
        }
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        actions.push({
          id: a.id,
          name: a.name,
          group: a.group,
          enabled: a.enabled,
          selectable: sanitizeActionId(a.id) === a.id,
        });
      }
    }
    return freezeDeep({
      connected: raw.connected === true,
      obsConnected: raw.obsConnected === true,
      currentScene: typeof raw.currentScene === 'string' ? raw.currentScene : null,
      scenes,
      actions,
    });
  }

  /** Stato iniziale/assente delle opzioni (plugin non connesso o messaggio non ancora ricevuto). */
  const EMPTY_OPTIONS = freezeDeep({ connected: false, obsConnected: false, currentScene: null, scenes: [], actions: [] });

  // ---------------------------------------------------------------------------
  // Namespace pubblico
  // ---------------------------------------------------------------------------

  const api = freezeDeep({
    ACTION_UUIDS,
    LABEL_MAX,
    OBS_NAME_MAX,
    ACTION_ID_MAX,
    MAX_ACTION_ARGS,
    ARG_TYPES,
    OBS_OUTPUT_TARGETS,
    OBS_OUTPUT_ACTIONS,
    OBS_MUTE_MODES,
    EMPTY_OPTIONS,
    sanitizeRenderText,
    validatePiRequest,
    buildClearCredentialsMessage,
    buildGetConnectionStatusMessage,
    buildGetOptionsMessage,
    validateBaseUrl,
    validateApiKeyInput,
    buildSaveConfigMessage,
    normalizeActionSettings,
    buildActionSettings,
    rowsToArgs,
    argsToRows,
    normalizeOptionsMessage,
  });

  // Caricamento ripetuto dello script: il namespace già presente (non riconfigurabile) resta quello originale.
  if (hasOwn(root, 'StreamForgeInspectorCore')) return;
  Object.defineProperty(root, 'StreamForgeInspectorCore', {
    value: api,
    writable: false,
    configurable: false,
    enumerable: false,
  });
})(globalThis);
