/**
 * Step 3.3c.3b.3 — Property Inspector UI: controller, protocollo con il bridge reale e vista DOM.
 * Nessun jsdom: la vista è eseguita con un DOM minimo simulato che vieta innerHTML/outerHTML/insertAdjacentHTML.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import '../plugin/ui/inspector-core.js';
import '../plugin/ui/inspector-controller.js';
import { ObsMuteAction } from '../src/actions/obs-mute.ts';
import { ObsOutputAction } from '../src/actions/obs-output.ts';
import { ObsSceneAction } from '../src/actions/obs-scene.ts';
import { RunStreamForgeAction } from '../src/actions/run-action.ts';
import { StreamForgeStatusAction } from '../src/actions/status.ts';
import type { CredentialStore } from '../src/credentials/types.ts';
import { PropertyInspectorBridge, type PiOutboundMessage, type PiRuntimeHooks } from '../src/pi-bridge.ts';
import { PluginRuntime } from '../src/runtime.ts';

// ---------------------------------------------------------------------------
// Tipi minimi dei namespace esposti dagli script classici
// ---------------------------------------------------------------------------

type FieldError = { field: string; code: string; message: string; row?: number };
interface InspectorCore {
  ACTION_UUIDS: Record<'status' | 'obsScene' | 'obsOutput' | 'obsMute' | 'runAction', string>;
  MAX_ACTION_ARGS: number;
  OBS_OUTPUT_ACTIONS: Record<string, readonly string[]>;
  EMPTY_OPTIONS: Record<string, unknown>;
  buildActionSettings(uuid: unknown, form: unknown): { ok: true; settings: Record<string, unknown> } | { ok: false; errors: FieldError[] };
}
interface Notice {
  kind: string;
  text: string;
}
interface ControllerState {
  uuid: string;
  context: string;
  known: boolean;
  title: string;
  socket: string;
  status: null | {
    configured: boolean;
    baseUrl: string;
    allowInsecureLan: boolean;
    keyId: string | null;
    connectionStatus: string;
    statusLabel: string;
    connectedKeyName: string | null;
    lastError: null | { code: string; message: string };
    scopes: string[];
  };
  options: {
    connected: boolean;
    obsConnected: boolean;
    currentScene: string | null;
    scenes: { name: string; index: number; selectable: boolean }[];
    actions: { id: string; name: string; group: string; enabled: boolean; selectable: boolean }[];
  };
  statusReceived: boolean;
  optionsReceived: boolean;
  readsExhausted: boolean;
  refreshing: boolean;
  pending: null | { op: string };
  lateOp: null | { op: string };
  awaitingAuthoritativeStatus: null | { op: string; ok: boolean };
  config: { baseUrl: string; allowInsecureLan: boolean };
  configDirty: boolean;
  configErrors: FieldError[];
  configNotice: Notice | null;
  clearArmed: boolean;
  form: Record<string, unknown> & { argRows?: { key: string; type: string; value: string }[] };
  formDirty: boolean;
  formErrors: FieldError[];
  storedInvalidReason: string | null;
  saveState: string;
  generalNotice: Notice | null;
}
interface Controller {
  getState(): ControllerState;
  subscribe(fn: (s: ControllerState, changes: string[]) => void): () => void;
  start(): void;
  setSocketState(s: string): void;
  refresh(): boolean;
  handleEvent(raw: unknown): void;
  setConfigField(name: string, value: unknown): void;
  saveConfig(apiKey: unknown): { sent: boolean };
  armClearCredentials(): void;
  disarmClearCredentials(): void;
  clearCredentials(): boolean;
  setActionField(name: string, value: unknown): void;
  addArgRow(): boolean;
  removeArgRow(index: number): void;
  setArgRow(index: number, field: string, value: unknown): void;
  flushSave(): boolean;
  dispose(): void;
}
interface ControllerApi {
  READ_RETRY_DELAYS_MS: readonly number[];
  MUTATION_TIMEOUT_MS: number;
  STATUS_FALLBACK_MS: number;
  SAVE_DEBOUNCE_MS: number;
  create(options: unknown): Controller;
}

const g = globalThis as unknown as { StreamForgeInspectorCore: InspectorCore; StreamForgeInspectorController: ControllerApi };
const core = g.StreamForgeInspectorCore;
const Ctl = g.StreamForgeInspectorController;
const U = core.ACTION_UUIDS;

const here = dirname(fileURLToPath(import.meta.url));
const uiDir = join(here, '..', 'plugin', 'ui');
const readUi = (name: string): string => readFileSync(join(uiDir, name), 'utf8');

// Valori sintetici, mai realistici.
const KEY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SYNTHETIC_KEY = `sfk_${KEY_ID}_syntheticSecretTokenValue0123456789abcdef`;
const CTX = 'ctx-test-1';

/** Valore presente o errore esplicito (accessi indicizzati con noUncheckedIndexedAccess). */
function must<T>(value: T | undefined | null, what = 'valore'): T {
  if (value === undefined || value === null) throw new Error(`${what} mancante`);
  return value;
}

/** Caratteri di controllo C0 o DEL (senza regex con caratteri di controllo). */
function hasControlChars(text: string | null | undefined): boolean {
  return [...(text ?? '')].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

// ---------------------------------------------------------------------------
// Orologio manuale e harness del controller
// ---------------------------------------------------------------------------

function makeClock() {
  let now = 0;
  let seq = 0;
  const tasks = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn: () => void, ms: number): number => {
      seq += 1;
      tasks.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (id: number): void => {
      tasks.delete(id);
    },
    advance(ms: number): void {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of tasks) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        tasks.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    get size(): number {
      return tasks.size;
    },
  };
}

type Command = { event: string; action?: string; context?: string; payload?: Record<string, unknown> };

function makeHarness(uuid: string, settings: unknown = {}) {
  const sent: Command[] = [];
  let open = true;
  const clock = makeClock();
  const c = Ctl.create({
    core,
    actionInfo: { action: uuid, context: CTX, device: 'dev-1', payload: { settings, controller: 'Keypad', isInMultiAction: false } },
    send: (cmd: unknown) => {
      if (!open) return false;
      sent.push(JSON.parse(JSON.stringify(cmd)) as Command);
      return true;
    },
    timers: clock,
  });
  return {
    c,
    sent,
    clock,
    setOpen(v: boolean) {
      open = v;
    },
    toPlugin: () => sent.filter((m) => m.event === 'sendToPlugin').map((m) => m.payload as Record<string, unknown>),
    settingsWrites: () => sent.filter((m) => m.event === 'setSettings'),
    deliver(payload: unknown) {
      c.handleEvent({ event: 'sendToPropertyInspector', action: uuid, context: CTX, payload });
    },
  };
}

function statusMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'connectionStatus',
    configured: true,
    baseUrl: 'https://sf.example.test',
    allowInsecureLan: false,
    keyId: KEY_ID,
    connectionStatus: 'connected',
    isSyncing: false,
    connectedKeyName: 'Deck',
    serverVersion: '0.4.0',
    scopes: ['obs:read'],
    nextRetryAtMs: null,
    lastSnapshotAtMs: 1,
    lastError: null,
    ...over,
  };
}

function optionsMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'options',
    connected: true,
    obsConnected: true,
    currentScene: 'Main',
    scenes: [{ name: 'Main', index: 0 }, { name: 'BRB', index: 1 }],
    actions: [{ id: 'act.one', name: 'One', group: 'G', enabled: true }],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Runtime e bridge reali
// ---------------------------------------------------------------------------

function makeRuntime(uiSink: PiOutboundMessage[] = []): PluginRuntime {
  const store: CredentialStore = {
    backend: 'macos-keychain',
    async set() {},
    async get() {
      return null;
    },
    async delete() {
      return false;
    },
    async has() {
      return false;
    },
  };
  return new PluginRuntime({
    settingsAdapter: { getGlobalSettings: async () => ({}), setGlobalSettings: async () => {} },
    uiAdapter: { sendToPropertyInspector: async (m) => void uiSink.push(m) },
    credentialStore: store,
  });
}

/** Bridge reale con letture dalla runtime reale e modifiche registrate; consegna le risposte al controller. */
function makeBridgeLoop(h: ReturnType<typeof makeHarness>, saveResult?: Awaited<ReturnType<PiRuntimeHooks['saveConfig']>>) {
  const runtime = makeRuntime();
  const saveInputs: Record<string, unknown>[] = [];
  const outbound: PiOutboundMessage[] = [];
  let clears = 0;
  const bridge = new PropertyInspectorBridge(
    {
      sendToPropertyInspector: async (m) => {
        outbound.push(m);
        h.deliver(JSON.parse(JSON.stringify(m)));
      },
    },
    {
      saveConfig: async (input) => {
        saveInputs.push({ ...input });
        return saveResult ?? { ok: true, keyId: KEY_ID, configured: true };
      },
      clearCredentials: async () => {
        clears += 1;
        return { ok: true, keyId: null, configured: false };
      },
      getSanitizedStatus: () => runtime.getSanitizedStatus(),
      getSanitizedOptions: () => runtime.getSanitizedOptions(),
    },
  );
  let processed = 0;
  return {
    runtime,
    saveInputs,
    outbound,
    get clears() {
      return clears;
    },
    async pump() {
      const msgs = h.toPlugin();
      while (processed < msgs.length) {
        await bridge.handleMessage(msgs[processed]);
        processed += 1;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Controller: protocollo
// ---------------------------------------------------------------------------

describe('Inspector controller — protocollo con il bridge reale', () => {
  it('apertura: getSettings, getConnectionStatus e getOptions con action/context corretti, accettati dal bridge reale', async () => {
    const h = makeHarness(U.obsScene, { sceneName: 'Main' });
    h.c.start();
    expect(h.sent.map((m) => [m.event, m.action, m.context])).toEqual([
      ['getSettings', U.obsScene, CTX],
      ['sendToPlugin', U.obsScene, CTX],
      ['sendToPlugin', U.obsScene, CTX],
    ]);
    expect(h.toPlugin()).toEqual([{ type: 'getConnectionStatus' }, { type: 'getOptions' }]);
    const loop = makeBridgeLoop(h);
    await loop.pump();
    // Nessun operationResult di errore: entrambe le richieste sono valide per il bridge reale.
    expect(loop.outbound.map((m) => m.type)).toEqual(['connectionStatus', 'options']);
    const s = h.c.getState();
    expect(s.statusReceived).toBe(true);
    expect(s.optionsReceived).toBe(true);
    // Stato reale di una runtime non configurata.
    expect(s.status?.configured).toBe(false);
    expect(s.status?.connectionStatus).toBe(loop.runtime.getSanitizedStatus().connectionStatus);
    expect(s.options).toEqual({ connected: false, obsConnected: false, currentScene: null, scenes: [], actions: [] });
    loop.runtime.dispose();
  });

  it('«Aggiorna stato» richiede solo stato e opzioni, senza test di connessione né modifiche', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg());
    h.deliver(optionsMsg());
    h.sent.length = 0;
    expect(h.c.refresh()).toBe(true);
    expect(h.c.getState().refreshing).toBe(true);
    expect(h.sent.map((m) => m.payload)).toEqual([{ type: 'getConnectionStatus' }, { type: 'getOptions' }]);
    h.deliver(statusMsg({ connectionStatus: 'reconnecting' }));
    expect(h.c.getState().refreshing).toBe(true);
    h.deliver(optionsMsg());
    expect(h.c.getState().refreshing).toBe(false);
    expect(h.c.getState().status?.statusLabel).toBe('Riconnessione in corso');
  });

  it('letture senza risposta: ritentate un numero limitato di volte, poi segnalate', () => {
    const h = makeHarness(U.status);
    h.c.start();
    expect(h.toPlugin()).toHaveLength(2);
    h.clock.advance(must(Ctl.READ_RETRY_DELAYS_MS[0]));
    expect(h.toPlugin()).toHaveLength(4);
    h.deliver(statusMsg());
    h.clock.advance(must(Ctl.READ_RETRY_DELAYS_MS[1]));
    // Solo le opzioni mancanti vengono richieste di nuovo.
    expect(h.toPlugin().slice(4)).toEqual([{ type: 'getOptions' }]);
    expect(h.c.getState().readsExhausted).toBe(false);
    h.clock.advance(must(Ctl.READ_RETRY_DELAYS_MS[1]));
    expect(h.c.getState().readsExhausted).toBe(true);
    expect(h.clock.size).toBe(0);
    h.deliver(optionsMsg());
    expect(h.c.getState().readsExhausted).toBe(false);
  });

  it('saveConfig: la chiave va solo nel payload saveConfig, mai nello stato, nelle impostazioni o negli avvisi', async () => {
    const h = makeHarness(U.runAction, { actionId: 'act.one' });
    const seen: string[] = [];
    h.c.subscribe((s) => seen.push(JSON.stringify(s)));
    h.c.start();
    const loop = makeBridgeLoop(h);
    await loop.pump();
    h.c.setConfigField('baseUrl', '  https://sf.example.test  ');
    h.c.setConfigField('allowInsecureLan', false);
    const res = h.c.saveConfig(`  ${SYNTHETIC_KEY}  `);
    expect(res).toEqual({ sent: true });
    const saves = h.toPlugin().filter((m) => m.type === 'saveConfig');
    expect(saves).toEqual([{ type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: false, apiKey: SYNTHETIC_KEY }]);
    expect(h.c.getState().pending).toEqual({ op: 'saveConfig' });
    await loop.pump();
    expect(loop.saveInputs).toEqual([{ baseUrl: 'https://sf.example.test', allowInsecureLan: false, apiKey: SYNTHETIC_KEY }]);
    const s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.configNotice?.kind).toBe('success');
    // Nessuna traccia della chiave fuori dal payload saveConfig.
    const others = h.sent.filter((m) => !(m.event === 'sendToPlugin' && m.payload?.type === 'saveConfig'));
    for (const text of [JSON.stringify(others), JSON.stringify(s), ...seen]) {
      expect(text).not.toContain(SYNTHETIC_KEY);
      expect(text).not.toContain('syntheticSecret');
    }
    expect(h.sent.some((m) => /GlobalSettings/.test(m.event))).toBe(false);
    loop.runtime.dispose();
  });

  it('campo chiave vuoto: saveConfig senza apiKey, il bridge non sostituisce la credenziale', async () => {
    const h = makeHarness(U.status);
    h.c.start();
    const loop = makeBridgeLoop(h);
    for (const empty of ['', '   ', undefined]) {
      // Lo stato autorevole della runtime reale (non configurata) sostituisce l'URL dopo ogni salvataggio.
      h.c.setConfigField('baseUrl', 'https://sf.example.test');
      expect(h.c.saveConfig(empty).sent).toBe(true);
      await loop.pump();
    }
    expect(loop.saveInputs).toEqual([
      { baseUrl: 'https://sf.example.test', allowInsecureLan: false },
      { baseUrl: 'https://sf.example.test', allowInsecureLan: false },
      { baseUrl: 'https://sf.example.test', allowInsecureLan: false },
    ]);
    for (const m of h.toPlugin()) expect(Object.prototype.hasOwnProperty.call(m, 'apiKey')).toBe(false);
    loop.runtime.dispose();
  });

  it('saveConfig non valido: nessun invio, errori per campo senza la chiave', () => {
    const h = makeHarness(U.status);
    h.c.start();
    const before = h.sent.length;
    h.c.setConfigField('baseUrl', 'ftp://nope');
    expect(h.c.saveConfig('sfk_short').sent).toBe(false);
    expect(h.sent.length).toBe(before);
    const errs = h.c.getState().configErrors;
    expect(errs.map((e) => e.field).sort()).toEqual(['apiKey', 'baseUrl']);
    expect(JSON.stringify(errs)).not.toContain('sfk_short');
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    expect(h.c.getState().configErrors).toEqual([]);
    h.c.setConfigField('baseUrl', 42);
    expect(h.c.getState().config.baseUrl).toBe('https://sf.example.test');
  });

  it('HTTP su LAN richiede l\'opt-in esplicito ed è inviato come booleano', async () => {
    const h = makeHarness(U.status);
    h.c.start();
    const loop = makeBridgeLoop(h);
    h.c.setConfigField('baseUrl', 'http://192.168.1.20:3000');
    h.c.setConfigField('allowInsecureLan', true);
    expect(h.c.saveConfig('').sent).toBe(true);
    await loop.pump();
    expect(loop.saveInputs).toEqual([{ baseUrl: 'http://192.168.1.20:3000', allowInsecureLan: true }]);
    loop.runtime.dispose();
  });

  it('errore di salvataggio dal plugin: messaggio sanificato, valori digitati conservati', async () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg());
    const loop = makeBridgeLoop(h, { ok: false, code: 'transport_error', message: `Server irraggiungibile <b>x</b>\u0007 Bearer ${SYNTHETIC_KEY}` });
    h.c.setConfigField('baseUrl', 'https://other.example.test');
    expect(h.c.saveConfig(SYNTHETIC_KEY).sent).toBe(true);
    await loop.pump();
    const s = h.c.getState();
    expect(s.configNotice?.kind).toBe('error');
    expect(s.configNotice?.text).toContain('Salvataggio non riuscito');
    expect(s.configNotice?.text).not.toContain(SYNTHETIC_KEY);
    expect(hasControlChars(s.configNotice?.text)).toBe(false);
    // Lo stato successivo all'errore è autorevole per lo stato, ma non cancella l'URL da correggere.
    expect(s.config.baseUrl).toBe('https://other.example.test');
    expect(s.status?.configured).toBe(false);
    loop.runtime.dispose();
  });

  it('connectionStatus durante un\'operazione è ignorato; quello dopo operationResult è autorevole', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test', keyId: null, configured: false }));
    h.c.setConfigField('baseUrl', 'https://new.example.test');
    expect(h.c.saveConfig('').sent).toBe(true);
    // Risposta a una lettura precedente: descrive lo stato vecchio.
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test', keyId: null, configured: false }));
    expect(h.c.getState().config.baseUrl).toBe('https://new.example.test');
    expect(h.c.getState().status?.configured).toBe(false);
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg({ baseUrl: 'https://new.example.test' }));
    const s = h.c.getState();
    expect(s.status?.configured).toBe(true);
    expect(s.config.baseUrl).toBe('https://new.example.test');
    expect(s.configDirty).toBe(false);
  });

  it('risposte fuori ordine: operationResult di un\'operazione diversa non sblocca quella in corso', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    h.c.saveConfig('');
    expect(h.c.saveConfig('').sent).toBe(false);
    expect(h.c.getState().configNotice?.text).toContain('già in corso');
    const noticeBefore = h.c.getState().configNotice;
    h.deliver({ type: 'operationResult', op: 'clearCredentials', ok: true, keyId: null, configured: false });
    expect(h.c.getState().pending).toEqual({ op: 'saveConfig' });
    expect(h.c.getState().configNotice).toEqual(noticeBefore);
    // Lo stato che segue il risultato estraneo resta non autorevole finché saveConfig è in corso.
    h.deliver(statusMsg({ configured: false, keyId: null }));
    expect(h.c.getState().status).toBeNull();
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    expect(h.c.getState().pending).toBeNull();
  });

  it('operazione senza risposta: sbloccata dopo il timeout con un avviso', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    h.c.saveConfig('');
    h.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    const s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.configNotice?.kind).toBe('error');
  });

  it('clearCredentials: richiede conferma e invia esattamente il messaggio del bridge', async () => {
    const h = makeHarness(U.status);
    h.c.start();
    const loop = makeBridgeLoop(h);
    expect(h.c.clearCredentials()).toBe(false);
    expect(h.c.getState().clearArmed).toBe(true);
    expect(h.toPlugin().some((m) => m.type === 'clearCredentials')).toBe(false);
    h.c.disarmClearCredentials();
    expect(h.c.getState().clearArmed).toBe(false);
    h.c.armClearCredentials();
    expect(h.c.clearCredentials()).toBe(true);
    expect(h.toPlugin().filter((m) => m.type === 'clearCredentials')).toEqual([{ type: 'clearCredentials' }]);
    await loop.pump();
    expect(loop.clears).toBe(1);
    const s = h.c.getState();
    expect(s.configNotice).toEqual({ kind: 'success', text: 'Credenziali rimosse' });
    expect(s.pending).toBeNull();
    loop.runtime.dispose();
  });

  it('messaggi malformati, sconosciuti o per un altro contesto sono ignorati', () => {
    const h = makeHarness(U.status);
    h.c.start();
    const before = JSON.stringify(h.c.getState());
    const bad: unknown[] = [
      null,
      42,
      'x',
      [],
      { event: 'sendToPropertyInspector', context: 'other-ctx', payload: statusMsg() },
      { event: 'sendToPropertyInspector', context: CTX, payload: null },
      { event: 'sendToPropertyInspector', context: CTX, payload: { type: 'nope' } },
      { event: 'sendToPropertyInspector', context: CTX, payload: statusMsg({ connectionStatus: 'hacked' }) },
      { event: 'sendToPropertyInspector', context: CTX, payload: statusMsg({ configured: 'yes' }) },
      { event: 'sendToPropertyInspector', context: CTX, payload: statusMsg({ keyId: 5 }) },
      { event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'saveConfig', ok: 'true' } },
      { event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'evil', ok: false, code: 'x', message: 'y' } },
      { event: 'sendToPropertyInspector', context: CTX, payload: { type: 'options', scenes: 'nope' } },
      { event: 'didReceiveSettings', context: CTX, action: U.obsScene, payload: { settings: {} } },
      { event: 'didReceiveGlobalSettings', context: CTX, payload: { settings: { apiKey: 'x' } } },
    ];
    for (const raw of bad) h.c.handleEvent(raw);
    const after = JSON.parse(JSON.stringify(h.c.getState())) as ControllerState;
    // Le opzioni malformate diventano vuote (nessun dato inventato); il resto non cambia.
    expect(after.options).toEqual(core.EMPTY_OPTIONS);
    expect({ ...after, optionsReceived: false, options: null }).toEqual({ ...(JSON.parse(before) as ControllerState), options: null });
  });

  it('operationResult "unknown" mostra il rifiuto del plugin senza alterare le operazioni', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver({ type: 'operationResult', op: 'unknown', ok: false, code: 'invalid_message', message: 'Tipo <script>' });
    const s = h.c.getState();
    expect(s.generalNotice).toEqual({ kind: 'error', text: 'Richiesta rifiutata dal plugin: Tipo <script>' });
    expect(s.pending).toBeNull();
  });

  it('stringhe non attendibili nello stato: sanificate e lunghezze limitate', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(
      statusMsg({
        connectionStatus: 'error',
        connectedKeyName: `<img src=x onerror=alert(1)>\u0000\u001b[31m`,
        lastError: { code: 'x\u0007', message: `${'A'.repeat(1000)}\u0000`, occurredAtMs: 1 },
        scopes: ['ok', 7, '<b>'],
      }),
    );
    const s = h.c.getState().status!;
    expect(hasControlChars(s.connectedKeyName)).toBe(false);
    expect(s.connectedKeyName).toContain('<img');
    expect([...s.lastError!.message].length).toBeLessThanOrEqual(300);
    expect(hasControlChars(s.lastError!.code)).toBe(false);
    expect(s.scopes).toEqual(['ok', '<b>']);
  });

  it('opzioni vuote, duplicate o malformate: normalizzate dal core e copiate', () => {
    const h = makeHarness(U.runAction);
    h.c.start();
    h.deliver(
      optionsMsg({
        scenes: [{ name: 'Main', index: 0 }, { name: 'Main', index: 2 }, { name: 5, index: 1 }, null, { name: 'Bad\u0001', index: 3 }],
        actions: [
          { id: 'act.one', name: 'One', group: 'G', enabled: true },
          { id: 'act.one', name: 'Dup', group: 'G', enabled: true },
          { id: 'x', name: 'NoEnabled', group: 'G' },
        ],
      }),
    );
    const s = h.c.getState();
    expect(s.options.scenes).toEqual([
      { name: 'Main', index: 0, selectable: true },
      { name: 'Bad\u0001', index: 3, selectable: false },
    ]);
    expect(s.options.actions).toEqual([{ id: 'act.one', name: 'One', group: 'G', enabled: true, selectable: true }]);
    h.deliver(optionsMsg({ scenes: [], actions: [] }));
    expect(h.c.getState().options.scenes).toEqual([]);
  });

  it('stato esposto congelato; output congelati del core intatti', () => {
    const h = makeHarness(U.runAction, { actionId: 'a', args: { n: 1 } });
    const s = h.c.getState();
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(s.form.argRows)).toBe(true);
    expect(() => {
      (s as { title: string }).title = 'x';
    }).toThrow();
    h.c.addArgRow();
    h.c.setArgRow(0, 'value', '2');
    expect(Object.isFrozen(core.EMPTY_OPTIONS)).toBe(true);
    expect(core.EMPTY_OPTIONS).toEqual({ connected: false, obsConnected: false, currentScene: null, scenes: [], actions: [] });
    expect(h.c.getState().form.argRows?.[0]).toEqual({ key: 'n', type: 'number', value: '2' });
  });

  it('regressione: durante un\'operazione niente refresh né «nessuna risposta», lo stato arriva dopo operationResult', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    expect(h.c.saveConfig('').sent).toBe(true);
    const sentBefore = h.toPlugin().length;
    expect(h.c.refresh()).toBe(false);
    expect(h.toPlugin().length).toBe(sentBefore);
    // Le letture iniziali ricevono risposte ignorate (stato precedente): i retry restano limitati.
    h.deliver(statusMsg({ configured: false, keyId: null }));
    h.clock.advance(20000);
    expect(h.c.getState().readsExhausted).toBe(false);
    expect(h.toPlugin().filter((m) => m.type === 'getConnectionStatus').length).toBeLessThanOrEqual(3);
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg());
    expect(h.c.getState().status?.configured).toBe(true);
    expect(h.c.getState().statusReceived).toBe(true);
  });

  it('regressione: internal_error del bridge (nessuno stato dopo il risultato) → una sola lettura di fallback', async () => {
    const h = makeHarness(U.status);
    h.c.start();
    const runtime = makeRuntime();
    const outbound: PiOutboundMessage[] = [];
    const bridge = new PropertyInspectorBridge(
      {
        sendToPropertyInspector: async (m) => {
          outbound.push(m);
          h.deliver(JSON.parse(JSON.stringify(m)));
        },
      },
      {
        saveConfig: async () => {
          throw new Error(`guasto interno ${SYNTHETIC_KEY}`);
        },
        clearCredentials: async () => ({ ok: true, keyId: null, configured: false }),
        getSanitizedStatus: () => runtime.getSanitizedStatus(),
        getSanitizedOptions: () => runtime.getSanitizedOptions(),
      },
    );
    let processed = 0;
    const pump = async () => {
      const msgs = h.toPlugin();
      while (processed < msgs.length) await bridge.handleMessage(msgs[processed++]);
    };
    await pump();
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    h.c.saveConfig(SYNTHETIC_KEY);
    const before = outbound.length;
    await pump();
    // Il bridge reale invia solo operationResult in questo ramo.
    expect(outbound.slice(before).map((m) => m.type)).toEqual(['operationResult']);
    const s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.configNotice?.kind).toBe('error');
    expect(s.configNotice?.text).not.toContain(SYNTHETIC_KEY);
    const readsBefore = h.toPlugin().length;
    h.clock.advance(Ctl.STATUS_FALLBACK_MS);
    expect(h.toPlugin().slice(readsBefore)).toEqual([{ type: 'getConnectionStatus' }]);
    await pump();
    // Stato aggiornato ricevuto; l'URL digitato resta perché l'operazione è fallita.
    expect(h.c.getState().status?.configured).toBe(false);
    expect(h.c.getState().config.baseUrl).toBe('https://sf.example.test');
    h.clock.advance(60000);
    expect(h.toPlugin().length).toBe(readsBefore + 1);
    runtime.dispose();
  });

  it('regressione: stato normale dopo operationResult → nessuna lettura di fallback', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg());
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    h.c.saveConfig('');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg());
    const count = h.toPlugin().length;
    h.clock.advance(Ctl.STATUS_FALLBACK_MS * 2);
    expect(h.toPlugin().length).toBe(count);
  });

  it('regressione: operationResult non sollecitato non rende autorevole lo stato successivo', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://typing.example.test');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg({ baseUrl: 'https://other.example.test' }));
    const s = h.c.getState();
    expect(s.config.baseUrl).toBe('https://typing.example.test');
    expect(s.status?.baseUrl).toBe('https://other.example.test');
    const count = h.toPlugin().length;
    h.clock.advance(Ctl.STATUS_FALLBACK_MS);
    expect(h.toPlugin().length).toBe(count);
  });

  it('regressione: timeout dell\'operazione → una lettura di stato non autorevole', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://typing.example.test');
    h.c.saveConfig('');
    const count = h.toPlugin().length;
    h.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    expect(h.toPlugin().slice(count)).toEqual([{ type: 'getConnectionStatus' }]);
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    expect(h.c.getState().config.baseUrl).toBe('https://typing.example.test');
  });

  it('regressione: campi della configurazione bloccati durante un\'operazione', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://new.example.test');
    h.c.saveConfig('');
    h.c.setConfigField('baseUrl', 'https://late-typing.example.test');
    h.c.setConfigField('allowInsecureLan', true);
    expect(h.c.getState().config).toEqual({ baseUrl: 'https://new.example.test', allowInsecureLan: false });
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg({ baseUrl: 'https://new.example.test' }));
    h.c.setConfigField('baseUrl', 'https://after.example.test');
    expect(h.c.getState().config.baseUrl).toBe('https://after.example.test');
  });

  it('regressione: scaduto il fallback, uno stato tardivo non è più autorevole', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.saveConfig('');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    const count = h.toPlugin().length;
    h.clock.advance(Ctl.STATUS_FALLBACK_MS);
    expect(h.toPlugin().slice(count)).toEqual([{ type: 'getConnectionStatus' }]);
    expect(h.c.getState().awaitingAuthoritativeStatus).toBeNull();
    // Risposta di fallback persa; l'utente modifica, poi arriva uno stato da un refresh.
    h.c.setConfigField('baseUrl', 'https://typing.example.test');
    h.c.refresh();
    h.deliver(statusMsg({ baseUrl: 'https://other.example.test' }));
    expect(h.c.getState().config.baseUrl).toBe('https://typing.example.test');
  });

  it('regressione: keyId di operationResult sanificato prima della visualizzazione', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg());
    h.deliver(optionsMsg());
    h.c.saveConfig('');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: `K\u0000\u001b[31m${'x'.repeat(200)}`, configured: true });
    const text = h.c.getState().configNotice?.text ?? '';
    expect(hasControlChars(text)).toBe(false);
    expect(text.length).toBeLessThan(120);
  });

  it('timeout: 60 s al massimo, UI sbloccata, una lettura non autorevole, nuove operazioni bloccate fino all\'esito', () => {
    expect(Ctl.MUTATION_TIMEOUT_MS).toBe(60000);
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://typing.example.test');
    expect(h.c.saveConfig('').sent).toBe(true);
    h.clock.advance(Ctl.MUTATION_TIMEOUT_MS - 1);
    expect(h.c.getState().pending).toEqual({ op: 'saveConfig' });
    const count = h.toPlugin().length;
    h.clock.advance(1);
    let s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.lateOp).toEqual({ op: 'saveConfig' });
    expect(h.toPlugin().slice(count)).toEqual([{ type: 'getConnectionStatus' }]);
    // UI sbloccata per letture e campi.
    expect(h.c.refresh()).toBe(true);
    h.c.setConfigField('baseUrl', 'https://second.example.test');
    expect(h.c.getState().config.baseUrl).toBe('https://second.example.test');
    // Nuove operazioni bloccate: nessun invio.
    const before = h.toPlugin().filter((m) => m.type === 'saveConfig' || m.type === 'clearCredentials').length;
    expect(h.c.saveConfig(SYNTHETIC_KEY).sent).toBe(false);
    h.c.clearCredentials();
    expect(h.c.clearCredentials()).toBe(false);
    expect(h.toPlugin().filter((m) => m.type === 'saveConfig' || m.type === 'clearCredentials').length).toBe(before);
    s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.configNotice?.text).toContain('operazione precedente');
    expect(JSON.stringify(s)).not.toContain(SYNTHETIC_KEY);
  });

  it('risposta tardiva: sblocca nuove operazioni, non è autorevole e non completa l\'operazione successiva', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://first.example.test');
    h.c.saveConfig('');
    h.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    h.c.setConfigField('baseUrl', 'https://typing.example.test');
    // Esito di un'operazione diversa (es. da un PI precedente): non è quello atteso, il blocco resta.
    h.deliver({ type: 'operationResult', op: 'clearCredentials', ok: true, keyId: null, configured: false });
    expect(h.c.getState().lateOp).toEqual({ op: 'saveConfig' });
    // Esito tardivo della stessa operazione, seguito dallo stato del bridge.
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    let s = h.c.getState();
    expect(s.lateOp).toBeNull();
    expect(s.pending).toBeNull();
    expect(s.awaitingAuthoritativeStatus).toBeNull();
    expect(s.configNotice?.text.startsWith('Esito tardivo')).toBe(true);
    h.deliver(statusMsg({ baseUrl: 'https://first.example.test' }));
    s = h.c.getState();
    expect(s.status?.baseUrl).toBe('https://first.example.test');
    expect(s.config.baseUrl).toBe('https://typing.example.test');
    const count = h.toPlugin().length;
    h.clock.advance(Ctl.STATUS_FALLBACK_MS * 2);
    expect(h.toPlugin().length).toBe(count);
    // Nuova operazione: consentita e completata solo dal proprio esito.
    expect(h.c.saveConfig('').sent).toBe(true);
    h.deliver(statusMsg({ baseUrl: 'https://stale.example.test' }));
    expect(h.c.getState().status?.baseUrl).toBe('https://first.example.test');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg({ baseUrl: 'https://typing.example.test' }));
    s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.config.baseUrl).toBe('https://typing.example.test');
    expect(s.configNotice?.text.startsWith('Esito tardivo')).toBe(false);
  });

  it('plugin serializzato reale (bridge): l\'esito tardivo non viene attribuito a una nuova operazione', async () => {
    const h = makeHarness(U.status);
    h.c.start();
    const runtime = makeRuntime();
    const resolvers: Array<(v: { ok: true; keyId: string | null; configured: boolean }) => void> = [];
    let queue: Promise<unknown> = Promise.resolve();
    const bridge = new PropertyInspectorBridge(
      { sendToPropertyInspector: async (m) => h.deliver(JSON.parse(JSON.stringify(m))) },
      {
        // Come runtime.enqueueOp: operazioni eseguite una alla volta, in ordine.
        saveConfig: () => {
          const run = queue.then(() => new Promise<{ ok: true; keyId: string | null; configured: boolean }>((r) => resolvers.push(r)));
          queue = run;
          return run;
        },
        clearCredentials: async () => ({ ok: true, keyId: null, configured: false }),
        getSanitizedStatus: () => runtime.getSanitizedStatus(),
        getSanitizedOptions: () => runtime.getSanitizedOptions(),
      },
    );
    let processed = 0;
    const inflight: Promise<void>[] = [];
    const pump = () => {
      const msgs = h.toPlugin();
      while (processed < msgs.length) inflight.push(bridge.handleMessage(msgs[processed++]));
    };
    const settle = async () => {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };
    pump();
    await settle();
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    h.c.saveConfig('');
    pump();
    await settle();
    expect(resolvers.length).toBe(1);
    h.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    pump();
    // Nuovo tentativo bloccato: nessun secondo saveConfig raggiunge il plugin.
    expect(h.c.saveConfig('').sent).toBe(false);
    expect(h.toPlugin().filter((m) => m.type === 'saveConfig').length).toBe(1);
    must(resolvers[0], 'resolver')({ ok: true, keyId: KEY_ID, configured: true });
    await settle();
    await Promise.all(inflight);
    expect(h.c.getState().lateOp).toBeNull();
    expect(h.c.getState().configNotice?.text.startsWith('Esito tardivo')).toBe(true);
    // Ora la nuova operazione parte e si completa con il proprio esito.
    expect(h.c.saveConfig('').sent).toBe(true);
    pump();
    await settle();
    expect(h.c.getState().pending).toEqual({ op: 'saveConfig' });
    must(resolvers[1], 'resolver 2')({ ok: true, keyId: KEY_ID, configured: true });
    await settle();
    await Promise.all(inflight);
    expect(h.c.getState().pending).toBeNull();
    expect(h.c.getState().configNotice?.text).toBe(`Configurazione salvata (chiave ${KEY_ID})`);
    runtime.dispose();
  });

  it('riapertura del PI (stesso context): le risposte della sessione precedente non sono autorevoli', () => {
    const old = makeHarness(U.status);
    old.c.start();
    old.c.setConfigField('baseUrl', 'https://old-session.example.test');
    old.c.saveConfig('');
    old.c.dispose(); // PI chiuso con l'operazione in corso
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://before.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://typing.example.test');
    // Esito e stato dell'operazione della sessione precedente consegnati al nuovo PI.
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.deliver(statusMsg({ baseUrl: 'https://old-session.example.test' }));
    const s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.lateOp).toBeNull();
    expect(s.awaitingAuthoritativeStatus).toBeNull();
    expect(s.status?.baseUrl).toBe('https://old-session.example.test');
    expect(s.config.baseUrl).toBe('https://typing.example.test');
    // La sessione chiusa non invia più nulla.
    const oldCount = old.sent.length;
    old.clock.advance(Ctl.MUTATION_TIMEOUT_MS * 2);
    expect(old.sent.length).toBe(oldCount);
    // Nel nuovo PI le operazioni restano disponibili.
    expect(h.c.saveConfig('').sent).toBe(true);
  });

  it('R1: con lateOp un esito di altro tipo non sostituisce l\'avviso di blocco e non sblocca', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg());
    h.deliver(optionsMsg());
    h.c.saveConfig('');
    h.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    const blockNotice = h.c.getState().configNotice;
    expect(blockNotice?.text).toContain('Nuove modifiche bloccate');
    h.deliver({ type: 'operationResult', op: 'clearCredentials', ok: false, code: 'vault_unavailable', message: 'Vault non disponibile' });
    h.deliver(statusMsg());
    const s = h.c.getState();
    expect(s.configNotice).toEqual(blockNotice);
    expect(s.lateOp).toEqual({ op: 'saveConfig' });
    expect(s.generalNotice?.text).toBe('Esito non atteso ricevuto: rimozione credenziali (non riuscito)');
    const n = h.toPlugin().length;
    expect(h.c.saveConfig('').sent).toBe(false);
    h.c.clearCredentials();
    expect(h.c.clearCredentials()).toBe(false);
    expect(h.toPlugin().length).toBe(n);
    expect(h.c.getState().configNotice?.text).toContain('operazione precedente non ha ancora risposto');
  });

  it('R2: dopo un esito positivo i campi restano bloccati fino allo stato autorevole', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://new.example.test');
    h.c.saveConfig('');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    // Finestra tra esito e stato: modifiche e nuove operazioni rifiutate.
    h.c.setConfigField('baseUrl', 'https://in-window.example.test');
    h.c.setConfigField('allowInsecureLan', true);
    expect(h.c.getState().config).toEqual({ baseUrl: 'https://new.example.test', allowInsecureLan: false });
    const n = h.toPlugin().length;
    expect(h.c.saveConfig('').sent).toBe(false);
    expect(h.toPlugin().length).toBe(n);
    h.deliver(statusMsg({ baseUrl: 'https://new.example.test' }));
    expect(h.c.getState().awaitingAuthoritativeStatus).toBeNull();
    h.c.setConfigField('baseUrl', 'https://after.example.test');
    expect(h.c.getState().config.baseUrl).toBe('https://after.example.test');
  });

  it('R2: stato autorevole assente → sblocco al fallback; i valori digitati dopo non vengono sovrascritti', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.saveConfig('');
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    h.clock.advance(Ctl.STATUS_FALLBACK_MS - 1);
    h.c.setConfigField('baseUrl', 'https://too-early.example.test');
    expect(h.c.getState().config.baseUrl).toBe('https://old.example.test');
    const n = h.toPlugin().length;
    h.clock.advance(1);
    expect(h.toPlugin().slice(n)).toEqual([{ type: 'getConnectionStatus' }]);
    expect(h.c.getState().awaitingAuthoritativeStatus).toBeNull();
    h.c.setConfigField('baseUrl', 'https://typed.example.test');
    h.deliver(statusMsg({ baseUrl: 'https://server.example.test' }));
    const s = h.c.getState();
    expect(s.status?.baseUrl).toBe('https://server.example.test');
    expect(s.config.baseUrl).toBe('https://typed.example.test');
    expect(h.c.saveConfig('').sent).toBe(true);
  });

  it('R3 — LIMITE L1 del protocollo (non risolto): l\'esito tardivo di una sessione chiusa completa la nuova operazione dello stesso tipo', () => {
    // Senza ID di correlazione nel protocollo PI (pi-bridge.ts) il nuovo PI non può sapere che il plugin
    // sta ancora eseguendo un'operazione di una sessione precedente. La protezione completa richiede una
    // modifica futura del protocollo (ID di richiesta negli operationResult), fuori dal perimetro di 3b.3.
    // Questo test documenta il comportamento effettivo e deve cambiare solo insieme al protocollo.
    const sessionA = makeHarness(U.status);
    sessionA.c.start();
    sessionA.deliver(statusMsg({ baseUrl: 'https://before.example.test' }));
    sessionA.deliver(optionsMsg());
    sessionA.c.setConfigField('baseUrl', 'https://a.example.test');
    expect(sessionA.c.saveConfig('').sent).toBe(true);
    sessionA.c.dispose(); // PI chiuso; il plugin sta ancora eseguendo A (operazioni serializzate)

    const sessionB = makeHarness(U.status); // stesso context CTX
    sessionB.c.start();
    sessionB.deliver(statusMsg({ baseUrl: 'https://before.example.test' }));
    sessionB.deliver(optionsMsg());
    sessionB.c.setConfigField('baseUrl', 'https://b.example.test');
    expect(sessionB.c.saveConfig('').sent).toBe(true);

    // Il plugin completa prima A: esito e stato di A arrivano al PI visibile, cioè alla sessione B.
    sessionB.deliver({ type: 'operationResult', op: 'saveConfig', ok: false, code: 'transport_error', message: 'Esito di A' });
    let s = sessionB.c.getState();
    // LIMITE: l'esito di A viene attribuito all'operazione B.
    expect(s.pending).toBeNull();
    expect(s.configNotice?.text).toBe('Salvataggio non riuscito: Esito di A');
    sessionB.deliver(statusMsg({ baseUrl: 'https://a.example.test' }));
    s = sessionB.c.getState();
    expect(s.status?.baseUrl).toBe('https://a.example.test');
    // Esito non riuscito: i valori digitati per B restano.
    expect(s.config.baseUrl).toBe('https://b.example.test');

    // Poi arrivano esito e stato reali di B: trattati come non sollecitati (non autorevoli).
    sessionB.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    sessionB.deliver(statusMsg({ baseUrl: 'https://b.example.test' }));
    s = sessionB.c.getState();
    expect(s.configNotice?.text).toBe(`Configurazione salvata (chiave ${KEY_ID})`);
    // Lo stato finale converge su quello reale del plugin.
    expect(s.status?.baseUrl).toBe('https://b.example.test');
    expect(s.pending).toBeNull();
    expect(s.lateOp).toBeNull();
  });

  it('R4: timeout comportamentale con orologio simulato (59 999 ms / 60 000 ms)', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.deliver(statusMsg({ baseUrl: 'https://old.example.test' }));
    h.deliver(optionsMsg());
    h.c.setConfigField('baseUrl', 'https://new.example.test');
    expect(h.c.saveConfig('').sent).toBe(true);
    const n = h.toPlugin().length;
    h.clock.advance(59_999);
    let s = h.c.getState();
    expect(s.pending).toEqual({ op: 'saveConfig' });
    expect(s.lateOp).toBeNull();
    expect(h.toPlugin().length).toBe(n);
    expect(h.c.refresh()).toBe(false);
    h.clock.advance(1);
    s = h.c.getState();
    expect(s.pending).toBeNull();
    expect(s.lateOp).toEqual({ op: 'saveConfig' });
    expect(h.toPlugin().slice(n)).toEqual([{ type: 'getConnectionStatus' }]);
    // UI sbloccata: campi e lettura manuale disponibili.
    h.c.setConfigField('baseUrl', 'https://typed.example.test');
    expect(h.c.getState().config.baseUrl).toBe('https://typed.example.test');
    // Nessuna altra lettura automatica: una sola lettura di riserva.
    h.clock.advance(10 * 60_000);
    expect(h.toPlugin().slice(n)).toEqual([{ type: 'getConnectionStatus' }]);
    // Operazioni sensibili bloccate finché l'esito tardivo non arriva.
    expect(h.c.saveConfig('').sent).toBe(false);
    h.c.clearCredentials();
    expect(h.c.clearCredentials()).toBe(false);
    expect(h.toPlugin().filter((m) => m.type === 'saveConfig' || m.type === 'clearCredentials').length).toBe(1);
    h.deliver({ type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true });
    expect(h.c.getState().lateOp).toBeNull();
    expect(h.c.saveConfig('').sent).toBe(true);
  });

  it('socket chiuso: invii falliti segnalati, nessuna eccezione', () => {
    const h = makeHarness(U.obsMute);
    h.c.start();
    h.setOpen(false);
    h.c.setSocketState('closed');
    expect(h.c.getState().socket).toBe('closed');
    expect(h.c.refresh()).toBe(false);
    expect(h.c.getState().generalNotice?.kind).toBe('error');
    h.c.setConfigField('baseUrl', 'https://sf.example.test');
    expect(h.c.saveConfig('').sent).toBe(false);
    h.c.setActionField('inputName', 'Mic');
    expect(h.c.flushSave()).toBe(false);
    expect(h.c.getState().saveState).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// Controller: impostazioni delle cinque azioni
// ---------------------------------------------------------------------------

const ACTION_CLASSES = {
  [U.status]: StreamForgeStatusAction,
  [U.obsScene]: ObsSceneAction,
  [U.obsOutput]: ObsOutputAction,
  [U.obsMute]: ObsMuteAction,
  [U.runAction]: RunStreamForgeAction,
};

function classNormalize(uuid: string, raw: unknown): Record<string, unknown> {
  const runtime = makeRuntime();
  const Cls = ACTION_CLASSES[uuid];
  const inst = new (must(Cls, 'classe'))(runtime) as unknown as { normalizeSettings(raw: unknown): Record<string, unknown> };
  const out = inst.normalizeSettings(raw);
  runtime.dispose();
  return out;
}

describe('Inspector controller — impostazioni delle azioni', () => {
  const cases: { uuid: string; edits: [string, string][]; expected: Record<string, unknown> }[] = [
    { uuid: U.status, edits: [['label', 'Stato']], expected: { label: 'Stato' } },
    { uuid: U.obsScene, edits: [['sceneName', ' Main '], ['label', 'Main']], expected: { sceneName: 'Main', label: 'Main' } },
    { uuid: U.obsOutput, edits: [['target', 'record'], ['action', 'pause'], ['label', 'Rec']], expected: { target: 'record', action: 'pause', label: 'Rec' } },
    { uuid: U.obsMute, edits: [['inputName', 'Mic/Aux'], ['mode', 'mute']], expected: { inputName: 'Mic/Aux', mode: 'mute' } },
    { uuid: U.runAction, edits: [['actionId', 'act.one'], ['label', 'Go']], expected: { actionId: 'act.one', label: 'Go' } },
  ];

  for (const tc of cases) {
    it(`${tc.uuid}: setSettings con debounce, identico alla normalizzazione della classe reale`, () => {
      const h = makeHarness(tc.uuid);
      h.c.start();
      for (const [field, value] of tc.edits) h.c.setActionField(field, value);
      expect(h.settingsWrites()).toEqual([]);
      expect(h.c.getState().saveState).toBe('pending');
      h.clock.advance(Ctl.SAVE_DEBOUNCE_MS);
      const writes = h.settingsWrites();
      expect(writes).toEqual([{ event: 'setSettings', action: tc.uuid, context: CTX, payload: tc.expected }]);
      expect(classNormalize(tc.uuid, must(writes[0]).payload)).toEqual(tc.expected);
      expect(h.c.getState().saveState).toBe('saved');
      // Stesso valore: nessuna nuova scrittura.
      const [firstField, firstValue] = must(tc.edits[0]);
      h.c.setActionField(firstField, firstValue);
      h.clock.advance(Ctl.SAVE_DEBOUNCE_MS);
      expect(h.settingsWrites()).toHaveLength(1);
    });
  }

  it('campi non previsti per l\'azione o con tipo errato sono ignorati', () => {
    const h = makeHarness(U.status);
    h.c.setActionField('sceneName', 'Main');
    h.c.setActionField('label', 5);
    h.c.setActionField('__proto__', 'x');
    expect(h.c.getState().form).toEqual({ label: '' });
    expect(h.c.getState().formDirty).toBe(false);
  });

  it('obs-output: le operazioni rispettano il target; replay consente solo save', () => {
    const h = makeHarness(U.obsOutput, { target: 'record', action: 'pause' });
    expect(h.c.getState().form).toMatchObject({ target: 'record', action: 'pause' });
    h.c.setActionField('target', 'stream');
    expect(h.c.getState().form.action).toBe('toggle');
    h.c.setActionField('target', 'replay');
    expect(h.c.getState().form.action).toBe('save');
    h.c.setActionField('action', 'toggle');
    expect(h.c.flushSave()).toBe(false);
    expect(h.c.getState().formErrors.map((e) => e.code)).toEqual(['replay_save_only']);
    h.c.setActionField('action', 'save');
    expect(h.c.flushSave()).toBe(true);
    expect(h.settingsWrites().map((w) => w.payload)).toEqual([{ target: 'replay', action: 'save' }]);
    for (const [target, actions] of Object.entries(core.OBS_OUTPUT_ACTIONS)) {
      for (const action of actions) {
        const built = core.buildActionSettings(U.obsOutput, { target, action });
        expect(built.ok && classNormalize(U.obsOutput, built.settings)).toEqual({ target, action });
      }
    }
  });

  it('obs-mute: nome input libero (nessun elenco inventato) e modalità valide', () => {
    const h = makeHarness(U.obsMute);
    expect(h.c.getState().form).toEqual({ label: '', inputName: '', mode: 'toggle' });
    h.c.setActionField('mode', 'loud');
    expect(h.c.flushSave()).toBe(false);
    expect(must(h.c.getState().formErrors[0]).field).toBe('mode');
    h.c.setActionField('mode', 'unmute');
    h.c.setActionField('inputName', 'x'.repeat(129));
    expect(h.c.flushSave()).toBe(false);
    expect(h.c.getState().formErrors[0]).toMatchObject({ field: 'inputName', code: 'too_long' });
  });

  it('etichette: limiti, caratteri di controllo e valori simili a segreti rifiutati', () => {
    const h = makeHarness(U.status);
    h.c.setActionField('label', 'x'.repeat(17));
    expect(h.c.flushSave()).toBe(false);
    expect(must(h.c.getState().formErrors[0]).code).toBe('label_too_long');
    h.c.setActionField('label', SYNTHETIC_KEY);
    expect(h.c.flushSave()).toBe(false);
    expect(must(h.c.getState().formErrors[0]).code).toBe('secret_like');
    expect(JSON.stringify(h.c.getState().formErrors)).not.toContain(SYNTHETIC_KEY);
    expect(h.settingsWrites()).toEqual([]);
  });

  it('run-action: argomenti validi tipizzati come la classe', () => {
    const h = makeHarness(U.runAction);
    h.c.setActionField('actionId', 'act.one');
    h.c.addArgRow();
    h.c.setArgRow(0, 'key', 'count');
    h.c.setArgRow(0, 'type', 'number');
    h.c.setArgRow(0, 'value', ' 2.5 ');
    h.c.addArgRow();
    h.c.setArgRow(1, 'key', 'on');
    h.c.setArgRow(1, 'type', 'boolean');
    expect(h.c.getState().form.argRows?.[1]?.value).toBe('true');
    h.c.setArgRow(1, 'value', 'false');
    h.c.addArgRow();
    h.c.setArgRow(2, 'key', 'name');
    h.c.setArgRow(2, 'value', ' x ');
    h.c.addArgRow(); // riga vuota: ignorata
    expect(h.c.flushSave()).toBe(true);
    const payload = must(must(h.settingsWrites()[0]).payload);
    expect(payload).toEqual({ actionId: 'act.one', args: { count: 2.5, on: false, name: ' x ' } });
    expect(classNormalize(U.runAction, payload)).toEqual(payload);
  });

  it('run-action: argomenti non validi bloccano il salvataggio con errori per riga', () => {
    const invalid: [string, string, string, string][] = [
      ['__proto__', 'string', 'x', 'invalid_key'],
      ['constructor', 'string', 'x', 'invalid_key'],
      ['bad key', 'string', 'x', 'invalid_key'],
      ['n', 'number', 'abc', 'invalid_number'],
      ['n', 'number', 'Infinity', 'invalid_number'],
      ['b', 'boolean', 'yes', 'invalid_boolean'],
      ['t', 'string', SYNTHETIC_KEY, 'secret_like'],
      ['', 'string', 'x', 'missing_key'],
    ];
    for (const [key, type, value, code] of invalid) {
      const h = makeHarness(U.runAction);
      h.c.setActionField('actionId', 'act.one');
      h.c.addArgRow();
      h.c.setArgRow(0, 'type', type);
      h.c.setArgRow(0, 'key', key);
      h.c.setArgRow(0, 'value', value);
      expect(h.c.flushSave(), `${key}/${type}/${value}`).toBe(false);
      expect(h.c.getState().formErrors).toEqual([expect.objectContaining({ field: `argRows.${type === 'number' || type === 'boolean' || code === 'secret_like' ? 'value' : 'key'}`, code, row: 0 })]);
      expect(h.settingsWrites()).toEqual([]);
      expect(JSON.stringify(h.c.getState().formErrors)).not.toContain(SYNTHETIC_KEY);
    }
    const dup = makeHarness(U.runAction);
    for (let i = 0; i < 2; i += 1) {
      dup.c.addArgRow();
      dup.c.setArgRow(i, 'key', 'same');
      dup.c.setArgRow(i, 'value', 'v');
    }
    expect(dup.c.flushSave()).toBe(false);
    expect(dup.c.getState().formErrors).toEqual([expect.objectContaining({ code: 'duplicate_key', row: 1 })]);
  });

  it('run-action: massimo MAX_ACTION_ARGS righe; rimozione e indici non validi gestiti', () => {
    const h = makeHarness(U.runAction);
    for (let i = 0; i < core.MAX_ACTION_ARGS; i += 1) expect(h.c.addArgRow()).toBe(true);
    expect(h.c.addArgRow()).toBe(false);
    expect(must(h.c.getState().formErrors[0]).code).toBe('too_many_args');
    h.c.removeArgRow(-1);
    h.c.removeArgRow(999);
    h.c.setArgRow(999, 'key', 'x');
    h.c.setArgRow(0, 'evil', 'x');
    expect(h.c.getState().form.argRows).toHaveLength(core.MAX_ACTION_ARGS);
    h.c.removeArgRow(0);
    expect(h.c.getState().form.argRows).toHaveLength(core.MAX_ACTION_ARGS - 1);
  });

  it('impostazioni iniziali da actionInfo; args salvati non validi → avviso e nessuna riscrittura automatica', () => {
    const ok = makeHarness(U.runAction, { actionId: 'act.one', args: { a: 'x', n: 3, b: true }, label: 'Go' });
    expect(ok.c.getState().form).toEqual({
      label: 'Go',
      actionId: 'act.one',
      argRows: [
        { key: 'a', type: 'string', value: 'x' },
        { key: 'n', type: 'number', value: '3' },
        { key: 'b', type: 'boolean', value: 'true' },
      ],
    });
    const bad = makeHarness(U.runAction, { actionId: 'act.one', args: { constructor: 1 } });
    bad.c.start();
    expect(bad.c.getState().storedInvalidReason).toBe('Argomento non valido');
    expect(bad.settingsWrites()).toEqual([]);
    // Anche se il form normalizzato coincide, la prima modifica valida sostituisce le impostazioni non valide.
    bad.c.setActionField('actionId', 'act.one');
    expect(bad.c.flushSave()).toBe(true);
    expect(bad.settingsWrites().map((w) => w.payload)).toEqual([{ actionId: 'act.one' }]);
    expect(bad.c.getState().storedInvalidReason).toBeNull();
  });

  it('didReceiveSettings: applicato se non ci sono modifiche in corso, ignorato altrimenti', () => {
    const h = makeHarness(U.obsScene, { sceneName: 'Main' });
    h.c.start();
    h.c.handleEvent({ event: 'didReceiveSettings', action: U.obsScene, context: CTX, payload: { settings: { sceneName: 'BRB', label: 'B' } } });
    expect(h.c.getState().form).toEqual({ label: 'B', sceneName: 'BRB' });
    h.c.setActionField('sceneName', 'Typing');
    h.c.handleEvent({ event: 'didReceiveSettings', action: U.obsScene, context: CTX, payload: { settings: { sceneName: 'Late' } } });
    expect(h.c.getState().form.sceneName).toBe('Typing');
    h.c.handleEvent({ event: 'didReceiveSettings', action: U.obsMute, context: CTX, payload: { settings: {} } });
    h.c.handleEvent({ event: 'didReceiveSettings', action: U.obsScene, context: 'other', payload: { settings: {} } });
    expect(h.c.getState().form.sceneName).toBe('Typing');
  });

  it('azione sconosciuta: nessuna impostazione scritta, avviso visibile', () => {
    const h = makeHarness('com.example.other');
    h.c.start();
    expect(h.c.getState().known).toBe(false);
    expect(h.c.getState().generalNotice?.kind).toBe('error');
    h.c.setActionField('label', 'x');
    expect(h.c.flushSave()).toBe(false);
    expect(h.sent.some((m) => m.event === 'getSettings' || m.event === 'setSettings')).toBe(false);
  });

  it('regressione: risposta tardiva a getSettings dopo un salvataggio locale ignorata', () => {
    const h = makeHarness(U.obsOutput, { target: 'stream', action: 'toggle' });
    h.c.start();
    h.c.setActionField('target', 'record');
    h.c.flushSave();
    expect(h.settingsWrites().map((m) => m.payload)).toEqual([{ target: 'record', action: 'toggle' }]);
    h.c.handleEvent({ event: 'didReceiveSettings', action: U.obsOutput, context: CTX, payload: { settings: { target: 'stream', action: 'toggle' } } });
    expect(h.c.getState().form.target).toBe('record');
    // Nessuna riscrittura: l'ultimo salvato resta quello locale.
    h.c.flushSave();
    expect(h.settingsWrites().length).toBe(1);
  });

  it('regressione: target non previsto (anche chiavi del prototipo) non genera eccezioni', () => {
    const h = makeHarness(U.obsOutput, { target: 'stream', action: 'toggle' });
    for (const t of ['constructor', '__proto__', 'toString']) {
      expect(() => h.c.setActionField('target', t)).not.toThrow();
      expect(h.c.flushSave()).toBe(false);
    }
  });

  it('dispose: salva le modifiche valide in sospeso, poi ignora eventi e timer', () => {
    const h = makeHarness(U.status);
    h.c.start();
    h.c.setActionField('label', 'Bye');
    h.c.dispose();
    expect(h.settingsWrites().map((w) => w.payload)).toEqual([{ label: 'Bye' }]);
    const count = h.sent.length;
    h.clock.advance(60000);
    h.c.handleEvent({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    expect(h.c.refresh()).toBe(false);
    expect(h.sent.length).toBe(count);
    expect(h.clock.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Vista DOM con DOM minimo simulato
// ---------------------------------------------------------------------------

type Listener = (ev: FakeEvent) => void;
interface FakeEvent {
  type: string;
  target: FakeEl;
  data?: unknown;
  preventDefault(): void;
}

class FakeEl {
  readonly tagName: string;
  id = '';
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, Listener[]>();
  value = '';
  checked = false;
  hidden = false;
  disabled = false;
  className = '';
  type = '';
  placeholder = '';
  spellcheck = true;
  inputMode = '';
  label = '';
  private ownText = '';
  private readonly doc: FakeDoc;
  constructor(tag: string, doc: FakeDoc) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.ownText = String(v);
  }
  get innerHTML(): string {
    throw new Error('innerHTML vietato');
  }
  set innerHTML(_v: string) {
    throw new Error('innerHTML vietato');
  }
  set outerHTML(_v: string) {
    throw new Error('outerHTML vietato');
  }
  insertAdjacentHTML(): never {
    throw new Error('insertAdjacentHTML vietato');
  }
  get firstChild(): FakeEl | null {
    return this.children[0] ?? null;
  }
  appendChild(c: FakeEl): FakeEl {
    if (c.parent) c.parent.removeChild(c);
    c.parent = this;
    this.children.push(c);
    return c;
  }
  append(...cs: FakeEl[]): void {
    for (const c of cs) this.appendChild(c);
  }
  removeChild(c: FakeEl): FakeEl {
    this.children = this.children.filter((x) => x !== c);
    c.parent = null;
    return c;
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }
  removeAttribute(k: string): void {
    this.attrs.delete(k);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string): FakeEvent {
    const ev: FakeEvent = { type, target: this, preventDefault() {} };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    for (let node = this.parent; node; node = node.parent) {
      for (const fn of node.listeners.get(type) ?? []) fn(ev);
    }
    return ev;
  }
  contains(n: FakeEl | null): boolean {
    for (let x = n; x; x = x.parent) if (x === this) return true;
    return false;
  }
  descendants(): FakeEl[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }
  querySelectorAll(sel: string): FakeEl[] {
    const all = this.descendants();
    if (sel === '[data-index]') return all.filter((n) => n.dataset.index !== undefined);
    if (sel === '.sf-error') return all.filter((n) => n.className.split(' ').includes('sf-error'));
    const m = /^(\w+)\[data-field="(\w+)"\]$/.exec(sel);
    if (m) {
      const tag = must(m[1]).toUpperCase();
      return all.filter((n) => n.tagName === tag && n.dataset.field === m[2]);
    }
    throw new Error(`Selettore non supportato dal DOM simulato: ${sel}`);
  }
  focus(): void {
    this.doc.activeElement = this;
  }
}

class FakeDoc {
  activeElement: FakeEl | null = null;
  visibilityState = 'visible';
  listeners = new Map<string, (() => void)[]>();
  readonly byId = new Map<string, FakeEl>();
  readonly body = new FakeEl('body', this);
  createElement(tag: string): FakeEl {
    return new FakeEl(tag, this);
  }
  getElementById(id: string): FakeEl | null {
    return this.byId.get(id) ?? null;
  }
  addEventListener(type: string, fn: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
}

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  listeners = new Map<string, ((ev: { data?: unknown }) => void)[]>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    if (this.readyState !== 1) throw new Error('socket non aperto');
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.closed = true;
  }
  addEventListener(type: string, fn: (ev: { data?: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type: string, ev: { data?: unknown } = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  open(): void {
    this.readyState = 1;
    this.emit('open');
  }
  receive(obj: unknown): void {
    this.emit('message', { data: JSON.stringify(obj) });
  }
  messages(): Command[] {
    return this.sent.map((s) => JSON.parse(s) as Command);
  }
}

const HTML = readUi('inspector.html');
const VIEW_JS = readUi('inspector.js');

function loadView() {
  const doc = new FakeDoc();
  for (const m of HTML.matchAll(/<(\w+)\b[^>]*\sid="([^"]+)"/g)) {
    const id = must(m[2]);
    const node = new FakeEl(must(m[1]), doc);
    node.id = id;
    if (/\shidden[\s>]/.test(m[0] + '>')) node.hidden = true;
    doc.byId.set(id, node);
    doc.body.appendChild(node);
  }
  const clock = makeClock();
  const winListeners = new Map<string, (() => void)[]>();
  FakeWebSocket.instances = [];
  const win: Record<string, unknown> = {
    document: doc,
    StreamForgeInspectorCore: core,
    StreamForgeInspectorController: Ctl,
    WebSocket: FakeWebSocket,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    addEventListener(type: string, fn: () => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };
  runInNewContext(VIEW_JS, { window: win }, { filename: 'inspector.js' });
  const connect = win.connectElgatoStreamDeckSocket as (...args: unknown[]) => void;
  const el = (id: string): FakeEl => {
    const node = doc.getElementById(id);
    if (!node) throw new Error(`id mancante: ${id}`);
    return node;
  };
  return {
    doc,
    clock,
    el,
    connect,
    fire: (type: string) => {
      for (const fn of winListeners.get(type) ?? []) fn();
    },
    allText: () => [...doc.byId.values()].map((n) => `${n.textContent}|${n.value}|${n.label}|${n.placeholder}`).join('\n'),
  };
}

function openView(uuid: string, settings: unknown = {}) {
  const v = loadView();
  v.connect('28196', 'pi-uuid-1', 'registerPropertyInspector', '{}', JSON.stringify({ action: uuid, context: CTX, device: 'd', payload: { settings } }));
  const ws = must(FakeWebSocket.instances[0], 'WebSocket');
  ws.open();
  return { ...v, ws };
}

describe('Inspector view — DOM sicuro e WebSocket Stream Deck', () => {
  it('ogni id usato da inspector.js esiste in inspector.html', () => {
    const used = new Set([...VIEW_JS.matchAll(/el\('([a-z0-9-]+)'\)/g)].map((m) => m[1]));
    for (const m of VIEW_JS.matchAll(/'(sf-fields-[a-z-]+)'/g)) used.add(m[1]);
    for (const m of VIEW_JS.matchAll(/^\s+\w+: '(sf-[a-z-]+)',$/gm)) used.add(m[1]);
    const defined = new Set([...HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(25);
    for (const id of used) expect(defined.has(id), id).toBe(true);
  });

  it('registrazione: WebSocket solo su 127.0.0.1 alla porta indicata, poi letture iniziali', () => {
    const v = openView(U.obsScene, { sceneName: 'Main' });
    expect(v.ws.url).toBe('ws://127.0.0.1:28196');
    const msgs = v.ws.messages();
    expect(msgs[0]).toEqual({ event: 'registerPropertyInspector', uuid: 'pi-uuid-1' });
    expect(msgs.slice(1).map((m) => m.event)).toEqual(['getSettings', 'sendToPlugin', 'sendToPlugin']);
    expect(v.el('sf-scene-name').value).toBe('Main');
    expect(v.el('sf-fields-obs-scene').hidden).toBe(false);
    expect(v.el('sf-fields-run-action').hidden).toBe(true);
    expect(v.el('sf-action-title').textContent).toBe('OBS Switch Scene');
  });

  it('parametri di connessione non validi: nessun WebSocket', () => {
    for (const port of ['0', '65536', 'abc', '80/evil', '', 'x:1']) {
      const v = loadView();
      v.connect(port, 'u', 'registerPropertyInspector', '{}', '{}');
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(v.el('sf-general-notice').hidden).toBe(false);
    }
  });

  it('salvataggio: la chiave è inviata solo in saveConfig e il campo viene svuotato e non ripopolato', () => {
    const v = openView(U.status);
    v.el('sf-base-url').value = 'https://sf.example.test';
    v.el('sf-base-url').dispatch('input');
    v.el('sf-api-key').value = SYNTHETIC_KEY;
    v.el('sf-config').dispatch('submit');
    expect(v.el('sf-api-key').value).toBe('');
    const withKey = v.ws.sent.filter((s) => s.includes(SYNTHETIC_KEY));
    expect(withKey).toHaveLength(1);
    expect(JSON.parse(must(withKey[0]))).toEqual({
      event: 'sendToPlugin',
      action: U.status,
      context: CTX,
      payload: { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: false, apiKey: SYNTHETIC_KEY },
    });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true } });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    expect(v.el('sf-api-key').value).toBe('');
    expect(v.allText()).not.toContain('syntheticSecret');
    expect(v.el('sf-st-key').textContent).toContain(KEY_ID);
    expect(v.el('sf-config-notice').textContent).toContain('Configurazione salvata');
  });

  it('chiave non valida: nessun invio, errore senza la chiave', () => {
    const v = openView(U.status);
    v.el('sf-base-url').value = 'https://sf.example.test';
    v.el('sf-base-url').dispatch('input');
    const before = v.ws.sent.length;
    v.el('sf-api-key').value = 'sfk_wrong';
    v.el('sf-config').dispatch('submit');
    expect(v.ws.sent.length).toBe(before);
    expect(v.el('sf-err-apiKey').hidden).toBe(false);
    expect(v.el('sf-err-apiKey').textContent).not.toContain('sfk_wrong');
    expect(v.el('sf-api-key').getAttribute('aria-invalid')).toBe('true');
  });

  it('stringhe del plugin rese come testo: nessun HTML interpretato', () => {
    const v = openView(U.runAction);
    const evil = '<img src=x onerror=alert(1)>';
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg({ connectedKeyName: evil, connectionStatus: 'error', lastError: { code: 'e', message: evil, occurredAtMs: 1 } }) });
    v.ws.receive({
      event: 'sendToPropertyInspector',
      context: CTX,
      payload: optionsMsg({ currentScene: evil, scenes: [{ name: evil, index: 0 }], actions: [{ id: 'act.one', name: evil, group: '<script>', enabled: false }] }),
    });
    expect(v.el('sf-st-error').textContent).toBe(evil);
    expect(v.el('sf-st-key').textContent).toContain(evil);
    expect(v.el('sf-st-obs').textContent).toContain(evil);
    const actionOptions = v.el('sf-action-list').children;
    expect(actionOptions.map((o) => [o.value, o.label])).toEqual([['act.one', `${evil} (<script>) — disattivata`]]);
    expect(v.el('sf-scene-list').children.map((o) => o.value)).toEqual([evil]);
  });

  it('run-action: editor argomenti con righe ricostruite, errori per riga e salvataggio', () => {
    const v = openView(U.runAction, { actionId: 'act.one' });
    v.el('sf-add-arg').dispatch('click');
    const rows = v.el('sf-arg-rows');
    const key = must(rows.querySelectorAll('input[data-field="key"]')[0]);
    expect(v.doc.activeElement).toBe(key);
    key.value = '__proto__';
    key.dispatch('input');
    key.dispatch('change');
    const err = must(rows.querySelectorAll('.sf-error')[0]);
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe('Nome argomento non valido');
    key.value = 'n';
    key.dispatch('input');
    const type = rows.descendants().find((n) => n.dataset.field === 'type')!;
    type.value = 'boolean';
    type.dispatch('change');
    const value = rows.descendants().find((n) => n.dataset.field === 'value')!;
    expect(value.tagName).toBe('SELECT');
    expect(value.value).toBe('true');
    const writes = v.ws.messages().filter((m) => m.event === 'setSettings');
    expect(writes.at(-1)?.payload).toEqual({ actionId: 'act.one', args: { n: true } });
    const remove = rows.descendants().find((n) => n.dataset.remove === 'true')!;
    remove.dispatch('click');
    expect(rows.children).toHaveLength(0);
    expect(v.ws.messages().filter((m) => m.event === 'setSettings').at(-1)?.payload).toEqual({ actionId: 'act.one' });
  });

  it('obs-output: le operazioni mostrate seguono il target', () => {
    const v = openView(U.obsOutput);
    const ops = () => v.el('sf-output-action').children.map((o) => o.value);
    expect(ops()).toEqual(['start', 'stop', 'toggle']);
    v.el('sf-target').value = 'replay';
    v.el('sf-target').dispatch('change');
    expect(ops()).toEqual(['save']);
    expect(v.ws.messages().filter((m) => m.event === 'setSettings').at(-1)?.payload).toEqual({ target: 'replay', action: 'save' });
  });

  it('rimozione credenziali: doppio clic entro la finestra di conferma', () => {
    const v = openView(U.status);
    const btn = v.el('sf-clear-credentials');
    btn.dispatch('click');
    expect(btn.textContent).toBe('Conferma rimozione');
    v.clock.advance(5000);
    expect(btn.textContent).toBe('Rimuovi credenziali');
    btn.dispatch('click');
    btn.dispatch('click');
    expect(v.ws.messages().filter((m) => m.payload?.type === 'clearCredentials')).toHaveLength(1);
  });

  it('regressione: campo chiave svuotato anche se la validazione fallisce, alla chiusura del socket e quando il PI è nascosto', () => {
    const v = openView(U.status);
    v.el('sf-api-key').value = SYNTHETIC_KEY;
    v.el('sf-config').dispatch('submit'); // URL mancante: nessun invio
    expect(v.el('sf-api-key').value).toBe('');
    expect(v.ws.sent.join('')).not.toContain(SYNTHETIC_KEY);
    expect(v.el('sf-err-baseUrl').hidden).toBe(false);

    v.el('sf-label').value = 'Hid';
    v.el('sf-label').dispatch('input');
    v.el('sf-api-key').value = SYNTHETIC_KEY;
    v.doc.visibilityState = 'hidden';
    for (const fn of v.doc.listeners.get('visibilitychange') ?? []) fn();
    expect(v.el('sf-api-key').value).toBe('');
    expect(v.ws.messages().filter((m) => m.event === 'setSettings').map((m) => m.payload)).toEqual([{ label: 'Hid' }]);

    v.el('sf-api-key').value = SYNTHETIC_KEY;
    v.ws.emit('close');
    expect(v.el('sf-api-key').value).toBe('');
    expect(v.el('sf-socket').textContent).toBe('Connessione con Stream Deck chiusa');
    expect(v.el('sf-save-config').disabled).toBe(true);
  });

  it('regressione: «Aggiorna stato» disattivato durante un\'operazione', () => {
    const v = openView(U.status);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: optionsMsg() });
    expect(v.el('sf-refresh').disabled).toBe(false);
    v.el('sf-config').dispatch('submit');
    expect(v.el('sf-refresh').disabled).toBe(true);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true } });
    expect(v.el('sf-refresh').disabled).toBe(false);
  });

  it('regressione: URL e opt-in HTTP disattivati durante un\'operazione', () => {
    const v = openView(U.status);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: optionsMsg() });
    expect(v.el('sf-base-url').disabled).toBe(false);
    v.el('sf-config').dispatch('submit');
    expect(v.el('sf-base-url').disabled).toBe(true);
    expect(v.el('sf-insecure-lan').disabled).toBe(true);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true } });
    // R2: ancora bloccati fino allo stato autorevole.
    expect(v.el('sf-base-url').disabled).toBe(true);
    expect(v.el('sf-insecure-lan').disabled).toBe(true);
    expect(v.el('sf-save-config').disabled).toBe(true);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    expect(v.el('sf-base-url').disabled).toBe(false);
    expect(v.el('sf-insecure-lan').disabled).toBe(false);
    expect(v.el('sf-save-config').disabled).toBe(false);
  });

  it('R2 (vista): stato autorevole perso → campi riattivati dal fallback', () => {
    const v = openView(U.status);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: optionsMsg() });
    v.el('sf-config').dispatch('submit');
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'saveConfig', ok: true, keyId: KEY_ID, configured: true } });
    v.clock.advance(Ctl.STATUS_FALLBACK_MS - 1);
    expect(v.el('sf-base-url').disabled).toBe(true);
    v.clock.advance(1);
    expect(v.el('sf-base-url').disabled).toBe(false);
    expect(v.el('sf-save-config').disabled).toBe(false);
  });

  it('R1 (vista): con lateOp un esito di altro tipo non nasconde l\'avviso di blocco', () => {
    const v = openView(U.status);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: optionsMsg() });
    v.el('sf-config').dispatch('submit');
    v.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    const blockText = v.el('sf-config-notice').textContent;
    expect(blockText).toContain('Nuove modifiche bloccate');
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'clearCredentials', ok: true, keyId: null, configured: false } });
    expect(v.el('sf-config-notice').textContent).toBe(blockText);
    expect(v.el('sf-config-notice').hidden).toBe(false);
    expect(v.el('sf-save-config').disabled).toBe(true);
    expect(v.el('sf-clear-credentials').disabled).toBe(true);
    expect(v.el('sf-general-notice').textContent).toBe('Esito non atteso ricevuto: rimozione credenziali (riuscito)');
  });

  it('regressione: campo chiave svuotato anche su errore del socket', () => {
    const v = openView(U.status);
    v.el('sf-api-key').value = SYNTHETIC_KEY;
    v.ws.emit('error');
    expect(v.el('sf-api-key').value).toBe('');
    expect(v.el('sf-save-config').disabled).toBe(true);
  });

  it('timeout: pulsanti di salvataggio e rimozione disattivati finché non arriva l\'esito tardivo', () => {
    const v = openView(U.status);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg() });
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: optionsMsg() });
    v.el('sf-config').dispatch('submit');
    v.clock.advance(Ctl.MUTATION_TIMEOUT_MS);
    expect(v.el('sf-save-config').disabled).toBe(true);
    expect(v.el('sf-clear-credentials').disabled).toBe(true);
    expect(v.el('sf-refresh').disabled).toBe(false);
    expect(v.el('sf-base-url').disabled).toBe(false);
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: { type: 'operationResult', op: 'saveConfig', ok: false, code: 'timeout', message: 'Server lento' } });
    expect(v.el('sf-save-config').disabled).toBe(false);
    expect(v.el('sf-config-notice').textContent).toBe('Esito tardivo — Salvataggio non riuscito: Server lento');
  });

  it('chiusura del PI: salva le modifiche, chiude il socket e svuota il campo chiave', () => {
    const v = openView(U.obsMute);
    v.el('sf-input-name').value = 'Mic';
    v.el('sf-input-name').dispatch('input');
    v.el('sf-api-key').value = SYNTHETIC_KEY;
    v.fire('pagehide');
    expect(v.ws.closed).toBe(true);
    expect(v.el('sf-api-key').value).toBe('');
    expect(v.ws.messages().filter((m) => m.event === 'setSettings').map((m) => m.payload)).toEqual([{ inputName: 'Mic', mode: 'toggle' }]);
    expect(v.ws.sent.join('')).not.toContain(SYNTHETIC_KEY);
  });

  it('nuova connessione: la sessione precedente viene chiusa e i suoi messaggi ignorati', () => {
    const v = openView(U.obsScene, { sceneName: 'Old' });
    v.connect('28197', 'pi-uuid-2', 'registerPropertyInspector', '{}', JSON.stringify({ action: U.obsMute, context: 'ctx-2', payload: { settings: { inputName: 'Mic' } } }));
    expect(v.ws.closed).toBe(true);
    const ws2 = must(FakeWebSocket.instances[1], 'WebSocket');
    ws2.open();
    v.ws.receive({ event: 'sendToPropertyInspector', context: CTX, payload: statusMsg({ connectedKeyName: 'stale' }) });
    expect(v.el('sf-st-key').textContent).toBe('—');
    expect(v.el('sf-fields-obs-mute').hidden).toBe(false);
    expect(v.el('sf-fields-obs-scene').hidden).toBe(true);
    expect(v.el('sf-input-name').value).toBe('Mic');
  });
});

// ---------------------------------------------------------------------------
// Analisi statica dei file UI
// ---------------------------------------------------------------------------

describe('Inspector UI — vincoli statici di sicurezza', () => {
  const scripts = ['inspector.js', 'inspector-controller.js'].map((f) => [f, readUi(f)] as const);

  it('nessuna API DOM/JS dinamica o di storage, nessuna rete oltre al WebSocket locale', () => {
    const forbidden = [
      /\binnerHTML\b/,
      /\bouterHTML\b/,
      /insertAdjacentHTML/,
      /document\.write/,
      /\beval\s*\(/,
      /\bnew\s+Function\b/,
      /\bFunction\s*\(/,
      /setTimeout\(\s*['"`]/,
      /localStorage|sessionStorage|indexedDB|document\.cookie/,
      /setGlobalSettings|getGlobalSettings/,
      /\bfetch\s*\(|XMLHttpRequest|EventSource|sendBeacon|importScripts/,
      /console\./,
      /openUrl/,
    ];
    for (const [name, src] of scripts) {
      for (const re of forbidden) expect(re.test(src), `${name}: ${re}`).toBe(false);
    }
    expect(VIEW_JS.match(/new win\.WebSocket\(/g)).toHaveLength(1);
    expect(VIEW_JS).toContain('`ws://127.0.0.1:${portText}`');
  });

  it('HTML: CSP restrittiva, nessuno script o stile inline, nessun gestore inline, risorse locali', () => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(HTML)?.[1];
    expect(csp).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src ws://127.0.0.1:*; base-uri 'none'; form-action 'none'",
    );
    expect(HTML).not.toMatch(/\son[a-z]+=/i);
    expect(HTML).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(HTML).not.toMatch(/\sstyle=/);
    expect(HTML).not.toMatch(/<style/);
    expect(HTML).not.toMatch(/https?:\/\/(?!streamforge\.local:3000")/);
    expect([...HTML.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1])).toEqual([
      'inspector-core.js',
      'inspector-controller.js',
      'inspector.js',
    ]);
    expect(HTML).toMatch(/<input type="password" id="sf-api-key" autocomplete="new-password"/);
  });

  it('manifest: PropertyInspectorPath per le cinque azioni, nient\'altro cambiato', () => {
    const manifest = JSON.parse(readFileSync(join(here, '..', 'plugin', 'manifest.json'), 'utf8')) as {
      PropertyInspectorPath?: string;
      Actions: Record<string, unknown>[];
    };
    expect(manifest.PropertyInspectorPath).toBeUndefined();
    expect(manifest.Actions.map((a) => a.UUID)).toEqual(Object.values(U));
    for (const a of manifest.Actions) {
      expect(a.PropertyInspectorPath).toBe('ui/inspector.html');
      expect(Object.keys(a)).toEqual(['UUID', 'Name', 'Tooltip', 'Icon', 'Controllers', 'DisableAutomaticStates', 'UserTitleEnabled', 'PropertyInspectorPath', 'States']);
    }
  });
});
