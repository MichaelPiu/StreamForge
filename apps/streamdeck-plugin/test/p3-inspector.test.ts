import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import '../plugin/ui/inspector-core.js';
import { ObsMuteAction } from '../src/actions/obs-mute.ts';
import { ObsOutputAction } from '../src/actions/obs-output.ts';
import { ObsSceneAction } from '../src/actions/obs-scene.ts';
import { RunStreamForgeAction } from '../src/actions/run-action.ts';
import { StreamForgeStatusAction } from '../src/actions/status.ts';
import type { CredentialStore } from '../src/credentials/types.ts';
import { PropertyInspectorBridge, type PiOutboundMessage } from '../src/pi-bridge.ts';
import { sanitizeRenderText as pluginSanitizeRenderText } from '../src/render.ts';
import { PluginRuntime } from '../src/runtime.ts';
import { parseApiKey } from '../src/settings.ts';
import { validateTransportUrl } from '../src/transport.ts';

// ---------------------------------------------------------------------------
// Tipi del namespace esposto dallo script classico
// ---------------------------------------------------------------------------

type Json = unknown;
type FieldError = { field: string; code: string; message: string; row?: number };
type RequestResult =
  | { ok: true; msg: Record<string, unknown> }
  | { ok: false; op: string; code: string; message: string };

interface InspectorCore {
  ACTION_UUIDS: Record<'status' | 'obsScene' | 'obsOutput' | 'obsMute' | 'runAction', string>;
  LABEL_MAX: number;
  OBS_NAME_MAX: number;
  ACTION_ID_MAX: number;
  MAX_ACTION_ARGS: number;
  OBS_OUTPUT_TARGETS: readonly string[];
  OBS_OUTPUT_ACTIONS: Record<string, readonly string[]>;
  OBS_MUTE_MODES: readonly string[];
  EMPTY_OPTIONS: Record<string, unknown>;
  sanitizeRenderText(raw: string, maxLen?: number): string;
  validatePiRequest(raw: Json): RequestResult;
  buildClearCredentialsMessage(): Record<string, unknown>;
  buildGetConnectionStatusMessage(): Record<string, unknown>;
  buildGetOptionsMessage(): Record<string, unknown>;
  validateBaseUrl(raw: Json): { ok: true; baseUrl: string; encrypted: boolean } | { ok: false; code: string; message: string };
  validateApiKeyInput(raw: Json): { ok: true; provided: boolean; keyId?: string } | { ok: false; code: string; message: string };
  buildSaveConfigMessage(form: Json): { ok: true; msg: Record<string, unknown> } | { ok: false; errors: FieldError[] };
  normalizeActionSettings(uuid: Json, raw: Json): Record<string, unknown> | null;
  buildActionSettings(uuid: Json, form: Json): { ok: true; settings: Record<string, unknown> } | { ok: false; errors: FieldError[] };
  rowsToArgs(rows: Json): { ok: true; args?: Record<string, unknown> } | { ok: false; errors: FieldError[] };
  argsToRows(args: Json): { key: string; type: string; value: string }[] | null;
  normalizeOptionsMessage(raw: Json): {
    connected: boolean;
    obsConnected: boolean;
    currentScene: string | null;
    scenes: { name: string; index: number; selectable: boolean }[];
    actions: { id: string; name: string; group: string; enabled: boolean; selectable: boolean }[];
  } | null;
}

const core = (globalThis as unknown as { StreamForgeInspectorCore: InspectorCore }).StreamForgeInspectorCore;

// Valori sintetici, mai realistici.
const KEY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SYNTHETIC_KEY = `sfk_${KEY_ID}_syntheticSecretTokenValue0123456789abcdef`;

// ---------------------------------------------------------------------------
// Classi reali del plugin per i confronti di parità
// ---------------------------------------------------------------------------

function makeRuntime(): PluginRuntime {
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
    uiAdapter: { sendToPropertyInspector: async () => {} },
    credentialStore: store,
  });
}

const runtime = makeRuntime();
type Normalizer = (raw: unknown) => Record<string, unknown>;
function classNormalizer(action: object): Normalizer {
  const fn = (action as { normalizeSettings(raw: unknown): Record<string, unknown> }).normalizeSettings;
  return (raw) => fn.call(action, raw);
}
const CLASS_NORMALIZERS: Record<string, Normalizer> = {
  [StreamForgeStatusAction.UUID]: classNormalizer(new StreamForgeStatusAction(runtime)),
  [ObsSceneAction.UUID]: classNormalizer(new ObsSceneAction(runtime)),
  [ObsOutputAction.UUID]: classNormalizer(new ObsOutputAction(runtime)),
  [ObsMuteAction.UUID]: classNormalizer(new ObsMuteAction(runtime)),
  [RunStreamForgeAction.UUID]: classNormalizer(new RunStreamForgeAction(runtime)),
};
const ALL_UUIDS = Object.keys(CLASS_NORMALIZERS);

/** Esito del bridge reale per un messaggio grezzo, nella stessa forma di `validatePiRequest`. */
async function bridgeOutcome(raw: unknown): Promise<RequestResult> {
  const sent: PiOutboundMessage[] = [];
  let saved: Record<string, unknown> | null = null;
  let called: string | null = null;
  const bridge = new PropertyInspectorBridge(
    { sendToPropertyInspector: async (m) => void sent.push(m) },
    {
      saveConfig: async (input) => {
        saved = { type: 'saveConfig', ...input };
        return { ok: true, keyId: null, configured: false };
      },
      clearCredentials: async () => {
        called = 'clearCredentials';
        return { ok: true, keyId: null, configured: false };
      },
      getSanitizedStatus: () => {
        called ??= 'getConnectionStatus';
        return { type: 'connectionStatus' } as never;
      },
      getSanitizedOptions: () => {
        called = 'getOptions';
        return { type: 'options' } as never;
      },
    },
  );
  await bridge.handleMessage(raw);
  if (saved) return { ok: true, msg: saved };
  if (called) return { ok: true, msg: { type: called } };
  const err = sent[0] as unknown as { op: string; code: string; message: string };
  return { ok: false, op: err.op, code: err.code, message: err.message };
}

function stripMessage(r: RequestResult): unknown {
  return r.ok ? { ok: true, msg: { ...r.msg } } : { ok: false, op: r.op, code: r.code, message: r.message };
}

function deepFreezeCopy<T>(v: T): T {
  return structuredClone(v);
}

// ---------------------------------------------------------------------------
// Corpus di input per i confronti di parità
// ---------------------------------------------------------------------------

const LABELS: unknown[] = [
  undefined, null, 1, true, {}, [], '', '   ', 'Live', '  Live  ', 'a\tb\nc', 'x'.repeat(16), 'x'.repeat(17),
  'é'.repeat(17), '😀'.repeat(16), '😀'.repeat(17), '\u0001\u0002', 'tok sfk_abc', 'Bearer abc', 'a  b',
  '\ud800lone', 'ab cd ef gh ij kl', 'abcdefghijklmno p', '\ufeffLive\u3000', 'a\u2028b', 'x\u0085y\u009f', '\udc00',
  'Bearer\u0001abc', 'Bearer\u007fx', 'pre\u0000Bearer\u001fz', 'x sfk_\u0001', 'sfk_\u0001abc',
];
const NAMES: unknown[] = [
  undefined, null, 5, false, {}, '', '   ', 'Scene', '  Scene  ', 'Sc\u0001ene', 'Sc\u007fene', 'a'.repeat(128),
  'a'.repeat(129), ` ${'a'.repeat(128)} `, '😀'.repeat(64), '😀'.repeat(65), 'Camera <b>&"', '\u00a0Scene\ufeff',
  'x\u0085y', '\ud800', 'Sc\u2028ene',
];
const ACTION_IDS: unknown[] = [
  undefined, null, 0, '', '   ', 'act-1', '  act-1 ', 'a'.repeat(100), 'a'.repeat(101), 'x\ny', [], 'Avvia intro',
];
const TARGETS: unknown[] = [undefined, null, 'stream', 'record', 'replay', 'Stream', 'other', 1];
const OUTPUT_ACTIONS: unknown[] = [undefined, null, 'start', 'stop', 'toggle', 'pause', 'resume', 'save', 'START', 'restart', 2];
const MODES: unknown[] = [undefined, null, 'toggle', 'mute', 'unmute', 'Mute', 'off', 1];
const ARGS: unknown[] = [
  undefined, null, 'x', 1, [], [1], {}, { a: 'x' }, { a: 1, b: true, c: 'y' }, { a: Number.NaN }, { a: Number.POSITIVE_INFINITY },
  { a: Number.NEGATIVE_INFINITY }, { a: null }, { a: undefined }, { a: { b: 1 } }, { a: [1] }, { '1a': 1 }, { 'a-b': 1 },
  { [`a${'b'.repeat(39)}`]: 1 }, { [`a${'b'.repeat(40)}`]: 1 }, { _x: 1 }, JSON.parse('{"__proto__": 1}'),
  { constructor: 1 }, { prototype: 1 }, Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i])),
  Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i])), { a: -0 }, { a: 1e308 }, { a: '' },
  { a: new Date(0) },
];

class SettingsLike {
  label = 'Classe';
  sceneName = 'S';
  inputName = 'I';
  actionId = 'a';
}
function withInheritedLabel(): object {
  return Object.create({ label: 'Ereditata', sceneName: 'S', actionId: 'x' }) as object;
}
function nullProto(entries: Record<string, unknown>): object {
  return Object.assign(Object.create(null) as object, entries);
}
const EDGE_SHAPES: unknown[] = [
  new Date(0), new Map([['label', 'm']]), new SettingsLike(), withInheritedLabel(), nullProto({ label: 'np', mode: 'mute', target: 'record' }),
  { [Symbol('label')]: 'sym', label: 'ok' }, Object.defineProperty({}, 'label', { value: 'hidden', enumerable: false }),
  // eslint-disable-next-line no-sparse-arrays
  [, 1], { args: new Map([['a', 1]]) }, { args: new Date(0) }, { args: nullProto({ a: 1 }) }, { args: new SettingsLike() },
  // eslint-disable-next-line no-sparse-arrays
  { args: [, 1] }, { args: { [Symbol('a')]: 1 } }, { actionId: 'a', args: { hasOwnProperty: 1, toString: 'x' } },
];

function corpusFor(uuid: string): unknown[] {
  const base: unknown[] = [undefined, null, 'str', 42, true, [], [1, 2], ...EDGE_SHAPES];
  const out: unknown[] = [...base];
  for (const label of LABELS) out.push({ label });
  switch (uuid) {
    case StreamForgeStatusAction.UUID:
      out.push({ label: 'ok', extra: 'campo estraneo' });
      break;
    case ObsSceneAction.UUID:
      for (const sceneName of NAMES) out.push({ sceneName }, { sceneName, label: 'L' });
      break;
    case ObsOutputAction.UUID:
      for (const target of TARGETS) for (const action of OUTPUT_ACTIONS) out.push({ target, action }, { target, action, label: 'L' });
      out.push({ target: 'stream', action: 'toggle', invalidReason: 'iniettato' });
      break;
    case ObsMuteAction.UUID:
      for (const inputName of NAMES) for (const mode of MODES) out.push({ inputName, mode });
      break;
    case RunStreamForgeAction.UUID:
      for (const actionId of ACTION_IDS) for (const args of ARGS) out.push({ actionId, args });
      out.push({ actionId: 'a', invalidReason: 'iniettato' });
      break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

describe('Step 3.3c.3b.2 — inspector-core.js', () => {
  describe('namespace e isolamento', () => {
    it('espone un namespace congelato e non riconfigurabile, senza riferimenti a DOM, storage o rete', async () => {
      expect(core).toBeDefined();
      expect(Object.isFrozen(core)).toBe(true);
      expect(Object.isFrozen(core.ACTION_UUIDS)).toBe(true);
      const desc = Object.getOwnPropertyDescriptor(globalThis, 'StreamForgeInspectorCore');
      expect(desc?.writable).toBe(false);
      expect(desc?.configurable).toBe(false);

      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const src = readFileSync(fileURLToPath(new URL('../plugin/ui/inspector-core.js', import.meta.url)), 'utf8');
      for (const forbidden of ['innerHTML', 'eval(', 'new Function', 'localStorage', 'sessionStorage', 'document.', 'window.', 'fetch(', 'XMLHttpRequest', 'WebSocket', 'http://', 'https://', 'import(', 'require(', 'console.']) {
        expect(src.includes(forbidden), `contiene ${forbidden}`).toBe(false);
      }
      expect(/^\s*(import|export)\s/m.test(src)).toBe(false);
    });

    it('gli UUID coincidono con quelli delle classi e del manifest', async () => {
      const { readFileSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const manifest = JSON.parse(
        readFileSync(fileURLToPath(new URL('../plugin/manifest.json', import.meta.url)), 'utf8'),
      ) as { Actions: { UUID: string }[] };
      expect(Object.values(core.ACTION_UUIDS).sort()).toEqual(ALL_UUIDS.sort());
      expect(Object.values(core.ACTION_UUIDS).sort()).toEqual(manifest.Actions.map((a) => a.UUID).sort());
    });
  });

  describe('A. messaggi verso il plugin (parità con pi-bridge.ts)', () => {
    const MESSAGES: unknown[] = [
      undefined, null, 'getOptions', 1, [], [{ type: 'getOptions' }], {}, { type: 1 }, { type: null }, { type: 'nonEsiste' },
      { type: 'getOptions' }, { type: 'getOptions', x: 1 }, { type: 'getConnectionStatus' }, { type: 'getConnectionStatus', extra: true },
      { type: 'clearCredentials' }, { type: 'clearCredentials', apiKey: SYNTHETIC_KEY },
      { type: 'saveConfig' }, { type: 'saveConfig', baseUrl: 1 }, { type: 'saveConfig', baseUrl: null },
      { type: 'saveConfig', baseUrl: '  https://sf.example.test  ' },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: true },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: 'true' },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: null },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', apiKey: 123 },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', apiKey: '' },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', apiKey: '   ' },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', apiKey: `  ${SYNTHETIC_KEY}  ` },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', apiKey: 'non-una-chiave' },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', keyId: KEY_ID },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', apiKey: SYNTHETIC_KEY, secret: 'x' },
      { type: 'saveConfig', baseUrl: '' },
      { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: undefined, apiKey: undefined },
    ];

    it('validatePiRequest produce lo stesso esito (messaggio normalizzato oppure op/code) del bridge reale', async () => {
      for (const raw of MESSAGES) {
        const expected = await bridgeOutcome(raw);
        expect(stripMessage(core.validatePiRequest(raw)), JSON.stringify(raw ?? null)).toEqual(stripMessage(expected));
      }
    });

    it('i messaggi costruiti dal core superano il bridge reale senza modifiche', async () => {
      const built = [
        core.buildClearCredentialsMessage(),
        core.buildGetConnectionStatusMessage(),
        core.buildGetOptionsMessage(),
        (core.buildSaveConfigMessage({ baseUrl: 'https://sf.example.test', allowInsecureLan: false, apiKey: SYNTHETIC_KEY }) as { msg: Record<string, unknown> }).msg,
        (core.buildSaveConfigMessage({ baseUrl: 'http://192.168.1.10:8787', allowInsecureLan: true, apiKey: '' }) as { msg: Record<string, unknown> }).msg,
      ];
      for (const msg of built) {
        const out = await bridgeOutcome(structuredClone(msg));
        expect(out.ok).toBe(true);
        expect((out as { msg: unknown }).msg).toEqual({ ...msg });
      }
    });

    it('gli errori non contengono mai la chiave API', () => {
      const bad = [
        { type: 'saveConfig', baseUrl: 1, apiKey: SYNTHETIC_KEY },
        { type: 'saveConfig', baseUrl: 'x', apiKey: SYNTHETIC_KEY, extra: 1 },
        { type: 'clearCredentials', apiKey: SYNTHETIC_KEY },
      ];
      for (const raw of bad) {
        const r = core.validatePiRequest(raw);
        expect(r.ok).toBe(false);
        expect(JSON.stringify(r)).not.toContain(KEY_ID);
        expect(JSON.stringify(r)).not.toContain('syntheticSecret');
      }
    });
  });

  describe('B. configurazione globale', () => {
    it('validateBaseUrl concorda con la parte sintattica di validateTransportUrl', () => {
      const SYNTAX_CODES = new Set(['malformed_url', 'unsupported_protocol', 'embedded_credentials']);
      const urls: unknown[] = [
        undefined, null, 1, '', '   ', 'not a url', 'ftp://sf.example.test', 'file:///etc/hosts', 'javascript:alert(1)',
        'https://user:pw@sf.example.test', 'https://:pw@sf.example.test', 'https://sf.example.test', '  https://sf.example.test/base/  ',
        'http://127.0.0.1:8787', 'http://192.168.1.10:8787', 'ws://localhost:1', 'wss://sf.example.test', 'http://sf.example.test',
        'https://[::1]:8443', 'data:text/plain,x',
      ];
      for (const u of urls) {
        const coreResult = core.validateBaseUrl(u);
        if (typeof u !== 'string') {
          expect(coreResult.ok).toBe(false);
          continue;
        }
        const plugin = validateTransportUrl(u, { allowInsecureLan: true });
        const pluginSyntaxFail = !plugin.ok && SYNTAX_CODES.has(plugin.code);
        expect(coreResult.ok, u).toBe(!pluginSyntaxFail);
        if (!coreResult.ok) expect(coreResult.code).toBe('invalid_url');
      }
      expect(core.validateBaseUrl('  https://sf.example.test/base/  ')).toEqual({ ok: true, baseUrl: 'https://sf.example.test/base/', encrypted: true });
      expect(core.validateBaseUrl('http://127.0.0.1:8787')).toEqual({ ok: true, baseUrl: 'http://127.0.0.1:8787', encrypted: false });
      expect(core.validateBaseUrl('wss://sf.example.test')).toMatchObject({ ok: true, encrypted: true });
      for (const bad of ['http://', 'https://sf example.test', 'https://']) {
        expect(core.validateBaseUrl(bad).ok, bad).toBe(false);
      }
    });

    it('validateApiKeyInput: omessa e vuota non sostituiscono, valida espone solo il keyId, mai il segreto', () => {
      expect(core.validateApiKeyInput(undefined)).toEqual({ ok: true, provided: false });
      expect(core.validateApiKeyInput(null)).toEqual({ ok: true, provided: false });
      expect(core.validateApiKeyInput('')).toEqual({ ok: true, provided: false });
      expect(core.validateApiKeyInput('   ')).toEqual({ ok: true, provided: false });
      expect(core.validateApiKeyInput(`  ${SYNTHETIC_KEY} `)).toEqual({ ok: true, provided: true, keyId: KEY_ID });
      for (const bad of [123, {}, 'sfk_corta', `${SYNTHETIC_KEY}!`, SYNTHETIC_KEY.replace('sfk_', 'sfx_'), `sfk_${KEY_ID}_${'a'.repeat(39)}`, `sfk_${KEY_ID}_${'a'.repeat(65)}`]) {
        const r = core.validateApiKeyInput(bad);
        expect(r.ok).toBe(false);
        expect(JSON.stringify(r)).not.toContain(KEY_ID);
        expect(JSON.stringify(r)).not.toContain('syntheticSecret');
      }
    });

    it('validateApiKeyInput concorda con parseApiKey del plugin sulle chiavi non vuote', () => {
      const keys = [
        SYNTHETIC_KEY, ` ${SYNTHETIC_KEY} `, `sfk_${KEY_ID}_${'a'.repeat(40)}`, `sfk_${KEY_ID}_${'a'.repeat(64)}`,
        `sfk_${KEY_ID}_${'a'.repeat(39)}`, `sfk_${KEY_ID}_${'a'.repeat(65)}`, `sfk_${KEY_ID.toLowerCase()}_${'a'.repeat(40)}`,
        `sfk_${KEY_ID.slice(0, 25)}I_${'a'.repeat(40)}`, `sfk_${KEY_ID}_${'a'.repeat(39)}+`, 'sfk__', 'x',
      ];
      for (const k of keys) {
        const plugin = parseApiKey(k);
        const c = core.validateApiKeyInput(k);
        expect(c.ok, k.slice(0, 12)).toBe(plugin.ok);
        if (plugin.ok && c.ok) expect(c.keyId).toBe(plugin.parsed.keyId);
      }
    });

    it('buildSaveConfigMessage: chiave inclusa solo se presente, errori per campo senza segreti', () => {
      const withKey = core.buildSaveConfigMessage({ baseUrl: ' https://sf.example.test ', allowInsecureLan: false, apiKey: ` ${SYNTHETIC_KEY} ` });
      expect(withKey).toEqual({ ok: true, msg: { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: false, apiKey: SYNTHETIC_KEY } });

      for (const apiKey of [undefined, '', '   ']) {
        const r = core.buildSaveConfigMessage({ baseUrl: 'https://sf.example.test', apiKey });
        expect(r).toEqual({ ok: true, msg: { type: 'saveConfig', baseUrl: 'https://sf.example.test', allowInsecureLan: false } });
        expect('apiKey' in (r as { msg: object }).msg).toBe(false);
      }

      const bad = core.buildSaveConfigMessage({ baseUrl: 'ftp://x', allowInsecureLan: 'yes', apiKey: `${SYNTHETIC_KEY}!` });
      expect(bad.ok).toBe(false);
      expect((bad as { errors: FieldError[] }).errors.map((e) => e.field).sort()).toEqual(['allowInsecureLan', 'apiKey', 'baseUrl']);
      // Il messaggio può indicare il formato atteso (sfk_<ULID>_<segreto>) ma mai il valore inserito.
      expect(JSON.stringify(bad)).not.toContain(KEY_ID);
      expect(JSON.stringify(bad)).not.toContain('syntheticSecret');

      for (const form of [undefined, null, 'x', []]) {
        expect(core.buildSaveConfigMessage(form).ok).toBe(false);
      }
    });

    it('il messaggio saveConfig è l\'unico output che contiene la chiave; nessun output di azione la contiene', () => {
      for (const uuid of ALL_UUIDS) {
        const r = core.buildActionSettings(uuid, { label: SYNTHETIC_KEY, apiKey: SYNTHETIC_KEY, sceneName: 'S', target: 'stream', action: 'toggle' });
        expect(JSON.stringify(r)).not.toContain('sfk_');
        expect(JSON.stringify(r)).not.toContain('apiKey');
      }
    });
  });

  describe('C. normalizzazione delle azioni (parità con le classi)', () => {
    it('sanitizeRenderText coincide con render.ts', () => {
      for (const raw of LABELS.filter((l): l is string => typeof l === 'string')) {
        for (const max of [1, 2, 16, 18, 100]) {
          expect(core.sanitizeRenderText(raw, max)).toBe(pluginSanitizeRenderText(raw, max));
        }
        expect(core.sanitizeRenderText(raw)).toBe(pluginSanitizeRenderText(raw));
      }
    });

    for (const uuid of ALL_UUIDS) {
      it(`normalizeActionSettings coincide con normalizeSettings della classe: ${uuid}`, () => {
        const cases = corpusFor(uuid);
        expect(cases.length).toBeGreaterThan(20);
        for (const raw of cases) {
          // Istantanea fedele anche per chiavi Symbol, proprietà non enumerabili, prototipi e Map.
          const before = inspect(raw, { depth: 6, showHidden: true });
          const expected = CLASS_NORMALIZERS[uuid]!(raw);
          const actual = core.normalizeActionSettings(uuid, raw);
          expect(actual, JSON.stringify(raw ?? null)).toEqual(expected);
          // Idempotenza (la classe stessa) e nessuna mutazione dell'input.
          expect(core.normalizeActionSettings(uuid, actual)).toEqual(CLASS_NORMALIZERS[uuid]!(actual));
          expect(inspect(raw, { depth: 6, showHidden: true })).toBe(before);
        }
      });
    }

    it('punto fisso su tutto il corpus: ogni impostazione accettata da buildActionSettings è invariata per la classe', () => {
      let accepted = 0;
      for (const uuid of ALL_UUIDS) {
        for (const raw of corpusFor(uuid)) {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const src = raw as Record<string, unknown>;
          const rows = core.argsToRows(src.args);
          const form = { ...src, ...(rows ? { argRows: rows } : {}) };
          const r = core.buildActionSettings(uuid, form);
          if (!r.ok) continue;
          accepted++;
          expect('invalidReason' in r.settings).toBe(false);
          expect(CLASS_NORMALIZERS[uuid]!(r.settings), `${uuid} ${JSON.stringify(form)}`).toEqual(r.settings);
        }
      }
      expect(accepted).toBeGreaterThan(50);
    });

    it('senza String.prototype.toWellFormed le etichette restano un punto fisso del plugin (Node 24)', () => {
      const proto = String.prototype as unknown as { toWellFormed?: () => string };
      const originalDescriptor = Object.getOwnPropertyDescriptor(String.prototype, 'toWellFormed');
      let built: ReturnType<InspectorCore['buildActionSettings']>;
      let sanitized: string;
      let fallbackCases: boolean[] | undefined;
      const originalToWellFormed = (String.prototype as unknown as { toWellFormed: () => string }).toWellFormed;
      try {
        delete proto.toWellFormed;
        expect(typeof proto.toWellFormed).toBe('undefined');
        sanitized = core.sanitizeRenderText('a\ud800b\udc00c', 16);
        fallbackCases = ['😀x\ud800', '\udc00😀', '\ud800\ud800\udc00', 'ok', '\udbff'].map(
          (t) => core.sanitizeRenderText(t, 100) === originalToWellFormed.call(t),
        );
        built = core.buildActionSettings(core.ACTION_UUIDS.status, { label: 'x\ud800y' });
      } finally {
        // Ripristino esatto del descrittore originale (non enumerabile), o rimozione se non esisteva.
        if (originalDescriptor) {
          Object.defineProperty(String.prototype, 'toWellFormed', originalDescriptor);
        } else {
          delete proto.toWellFormed;
        }
      }
      expect(Object.getOwnPropertyDescriptor(String.prototype, 'toWellFormed')).toEqual(originalDescriptor);
      expect(sanitized).toBe('a\ufffdb\ufffdc');
      expect(fallbackCases).toEqual([true, true, true, true, true]);
      expect(sanitized).toBe(pluginSanitizeRenderText('a\ud800b\udc00c', 16));
      expect(built.ok).toBe(true);
      const settings = (built as { settings: Record<string, unknown> }).settings;
      expect(settings).toEqual({ label: 'x\ufffdy' });
      expect(CLASS_NORMALIZERS[StreamForgeStatusAction.UUID]!(settings)).toEqual(settings);
    });

    it('normalizeActionSettings restituisce null per UUID sconosciuti', () => {
      for (const u of [undefined, null, '', 'com.michaelpiu.streamforge.other', 'constructor', '__proto__', 'toString']) {
        expect(core.normalizeActionSettings(u, {})).toBeNull();
      }
    });

    it('tutte le combinazioni target/action OBS: valide solo quelle ammesse, replay limitato a save', () => {
      const allowed: Record<string, string[]> = {
        stream: ['start', 'stop', 'toggle'],
        record: ['start', 'stop', 'toggle', 'pause', 'resume'],
        replay: ['save'],
      };
      expect(core.OBS_OUTPUT_ACTIONS).toEqual(allowed);
      for (const target of TARGETS) {
        for (const action of OUTPUT_ACTIONS) {
          const r = core.buildActionSettings(core.ACTION_UUIDS.obsOutput, { target, action });
          const valid = typeof target === 'string' && target in allowed && typeof action === 'string' && allowed[target]!.includes(action);
          expect(r.ok, `${String(target)}/${String(action)}`).toBe(valid);
          if (r.ok) {
            expect(r.settings).toEqual({ target, action });
            expect(CLASS_NORMALIZERS[ObsOutputAction.UUID]!(r.settings)).toEqual(r.settings);
          } else if (target === 'replay') {
            expect(r.errors[0]).toMatchObject({ field: 'action', code: 'replay_save_only' });
          }
        }
      }
    });

    it('buildActionSettings produce sempre un punto fisso del normalizer della classe, senza invalidReason', () => {
      const forms: [string, Record<string, unknown>][] = [
        [core.ACTION_UUIDS.status, {}],
        [core.ACTION_UUIDS.status, { label: '  Live  ' }],
        [core.ACTION_UUIDS.status, { label: 'x'.repeat(16) }],
        [core.ACTION_UUIDS.status, { label: '😀'.repeat(16) }],
        [core.ACTION_UUIDS.obsScene, { sceneName: '  Scena 1 ', label: 'Cam' }],
        [core.ACTION_UUIDS.obsScene, { sceneName: 'a'.repeat(128) }],
        [core.ACTION_UUIDS.obsScene, { sceneName: '' }],
        [core.ACTION_UUIDS.obsMute, { inputName: 'Mic', mode: 'mute' }],
        [core.ACTION_UUIDS.obsMute, { inputName: '', mode: 'unmute' }],
        [core.ACTION_UUIDS.obsMute, { inputName: 'Mic' }],
        [core.ACTION_UUIDS.runAction, { actionId: ' act-1 ', argRows: [{ key: 'a', type: 'number', value: '2' }] }],
        [core.ACTION_UUIDS.runAction, { actionId: 'a'.repeat(100), argRows: [] }],
        [core.ACTION_UUIDS.runAction, {}],
      ];
      for (const [uuid, form] of forms) {
        const before = structuredClone(form);
        const r = core.buildActionSettings(uuid, form);
        expect(r.ok, JSON.stringify(form)).toBe(true);
        if (!r.ok) continue;
        expect('invalidReason' in r.settings).toBe(false);
        expect(CLASS_NORMALIZERS[uuid]!(r.settings)).toEqual(r.settings);
        expect(core.normalizeActionSettings(uuid, r.settings)).toEqual(r.settings);
        expect(Object.isFrozen(r.settings)).toBe(true);
        expect(form).toEqual(before);
      }
      expect((core.buildActionSettings(core.ACTION_UUIDS.obsMute, { inputName: 'Mic' }) as { settings: unknown }).settings).toEqual({ inputName: 'Mic', mode: 'toggle' });
    });

    it('limiti di lunghezza: rifiutati invece di essere troncati o scartati in silenzio', () => {
      const cases: [string, Record<string, unknown>, string, string][] = [
        [core.ACTION_UUIDS.status, { label: 'x'.repeat(17) }, 'label', 'label_too_long'],
        [core.ACTION_UUIDS.status, { label: '😀'.repeat(17) }, 'label', 'label_too_long'],
        [core.ACTION_UUIDS.status, { label: 5 }, 'label', 'invalid_label'],
        [core.ACTION_UUIDS.obsScene, { sceneName: 'a'.repeat(129) }, 'sceneName', 'too_long'],
        [core.ACTION_UUIDS.obsScene, { sceneName: 'a\u0001b' }, 'sceneName', 'control_chars'],
        [core.ACTION_UUIDS.obsScene, { sceneName: 3 }, 'sceneName', 'invalid_value'],
        [core.ACTION_UUIDS.obsMute, { inputName: 'a'.repeat(129) }, 'inputName', 'too_long'],
        [core.ACTION_UUIDS.obsMute, { inputName: 'Mic', mode: 'off' }, 'mode', 'invalid_mode'],
        [core.ACTION_UUIDS.runAction, { actionId: 'a'.repeat(101) }, 'actionId', 'too_long'],
        [core.ACTION_UUIDS.runAction, { actionId: 'a\u007fb' }, 'actionId', 'control_chars'],
        [core.ACTION_UUIDS.obsOutput, { target: 'other', action: 'start' }, 'target', 'invalid_target'],
        [core.ACTION_UUIDS.obsOutput, { target: 'stream', action: 'pause' }, 'action', 'invalid_action'],
      ];
      for (const [uuid, form, field, code] of cases) {
        const r = core.buildActionSettings(uuid, form);
        expect(r.ok, JSON.stringify(form)).toBe(false);
        expect((r as { errors: FieldError[] }).errors).toContainEqual(expect.objectContaining({ field, code }));
      }
      // Ai limiti esatti: accettati.
      expect(core.buildActionSettings(core.ACTION_UUIDS.obsMute, { inputName: 'a'.repeat(128) }).ok).toBe(true);
      expect(core.buildActionSettings(core.ACTION_UUIDS.runAction, { actionId: 'a'.repeat(100) }).ok).toBe(true);
    });

    it('valori che sembrano chiavi o token rifiutati in tutti i campi testuali salvati (secret_like)', () => {
      const secrets = [SYNTHETIC_KEY, `prefisso ${SYNTHETIC_KEY}`, 'sfk_x', 'Bearer abc', 'bearer   abc'];
      // Token separati da caratteri di controllo: etichetta e valori testuali degli argomenti (i nomi li rifiutano già).
      for (const secret of [
        'Bearer\u0001abc', 'Bearer\u007fx', 'x\u0000Bearer\u001fz', 'sfk_\u0001abc', 'x sfk_\u0001',
        `sfk_\u0001${KEY_ID}_syntheticSecretTokenValue0123456789abcdef`,
      ]) {
        for (const [uuid, form, field] of [
          [core.ACTION_UUIDS.status, { label: secret }, 'label'],
          [core.ACTION_UUIDS.runAction, { actionId: 'a', argRows: [{ key: 'k', type: 'string', value: secret }] }, 'argRows.value'],
        ] as [string, Record<string, unknown>, string][]) {
          const r = core.buildActionSettings(uuid, form);
          expect(r.ok, JSON.stringify(secret)).toBe(false);
          expect((r as { errors: FieldError[] }).errors).toContainEqual(expect.objectContaining({ field, code: 'secret_like' }));
        }
      }
      for (const secret of secrets) {
        const cases: [string, Record<string, unknown>, string][] = [
          [core.ACTION_UUIDS.status, { label: secret }, 'label'],
          [core.ACTION_UUIDS.obsScene, { sceneName: secret }, 'sceneName'],
          [core.ACTION_UUIDS.obsMute, { inputName: secret }, 'inputName'],
          [core.ACTION_UUIDS.runAction, { actionId: secret }, 'actionId'],
          [core.ACTION_UUIDS.runAction, { actionId: 'a', argRows: [{ key: 'k', type: 'string', value: secret }] }, 'argRows.value'],
        ];
        for (const [uuid, form, field] of cases) {
          const r = core.buildActionSettings(uuid, form);
          expect(r.ok, `${field} ${secret.slice(0, 8)}`).toBe(false);
          expect((r as { errors: FieldError[] }).errors).toContainEqual(expect.objectContaining({ field, code: 'secret_like' }));
          expect(JSON.stringify(r)).not.toContain(KEY_ID);
          expect(JSON.stringify(r)).not.toContain('syntheticSecret');
        }
      }
      // Testo innocuo con parole simili resta accettato.
      expect(core.buildActionSettings(core.ACTION_UUIDS.status, { label: 'Bearer' }).ok).toBe(true);
      expect(core.buildActionSettings(core.ACTION_UUIDS.obsScene, { sceneName: 'sfk' }).ok).toBe(true);
    });

    it('etichetta composta solo da caratteri non ammessi: errore esplicito, non rimozione silenziosa', () => {
      const r = core.buildActionSettings(core.ACTION_UUIDS.status, { label: '\u0001\u0002' });
      expect(r.ok).toBe(false);
      expect((r as { errors: FieldError[] }).errors[0]).toMatchObject({ field: 'label', code: 'invalid_label' });
      expect(core.buildActionSettings(core.ACTION_UUIDS.status, { label: '   ' })).toEqual({ ok: true, settings: {} });
    });

    it('buildActionSettings rifiuta UUID sconosciuti e form non oggetto', () => {
      expect(core.buildActionSettings('com.altro', {}).ok).toBe(false);
      expect(core.buildActionSettings('__proto__', {}).ok).toBe(false);
      for (const form of [undefined, null, 'x', 1, []]) {
        expect(core.buildActionSettings(core.ACTION_UUIDS.status, form).ok).toBe(false);
      }
    });
  });

  describe('D. editor argomenti Run Action', () => {
    it('righe vuote ignorate; nessuna riga o solo righe vuote → nessun args', () => {
      expect(core.rowsToArgs(undefined)).toEqual({ ok: true });
      expect(core.rowsToArgs([])).toEqual({ ok: true });
      expect(core.rowsToArgs([{ key: '', type: 'string', value: '' }, { key: '  ', type: 'number', value: '   ' }, {}])).toEqual({ ok: true });
    });

    it('stringhe, numeri finiti e booleani convertiti correttamente', () => {
      const r = core.rowsToArgs([
        { key: 'testo', type: 'string', value: '  conserva spazi ' },
        { key: 'vuoto', type: 'string', value: '' },
        { key: 'n', type: 'number', value: ' -1.5e3 ' },
        { key: 'z', type: 'number', value: '0' },
        { key: 'b1', type: 'boolean', value: 'true' },
        { key: 'b2', type: 'boolean', value: false },
      ]);
      expect(r).toEqual({ ok: true, args: { testo: '  conserva spazi ', vuoto: '', n: -1500, z: 0, b1: true, b2: false } });
    });

    it('NaN, Infinity e numeri non decimali rifiutati', () => {
      for (const value of ['NaN', 'Infinity', '-Infinity', '1e999', '0x10', '1,5', '', 'abc', '1 2', '+', '.']) {
        const r = core.rowsToArgs([{ key: 'n', type: 'number', value }]);
        expect(r.ok, value).toBe(false);
        expect((r as { errors: FieldError[] }).errors[0]).toMatchObject({ field: 'value', code: 'invalid_number' });
      }
      expect(core.rowsToArgs([{ key: 'n', type: 'number', value: Number.NaN }]).ok).toBe(false);
    });

    it('booleani non validi, tipi sconosciuti, chiavi mancanti, non valide, proibite e duplicate rifiutati', () => {
      const bad: [unknown, string][] = [
        [{ key: 'b', type: 'boolean', value: 'yes' }, 'invalid_boolean'],
        [{ key: 'b', type: 'boolean', value: 'TRUE' }, 'invalid_boolean'],
        [{ key: 'o', type: 'object', value: '{}' }, 'invalid_type'],
        [{ key: 's', type: 'string', value: 5 }, 'invalid_value'],
        [{ key: '', type: 'string', value: 'x' }, 'missing_key'],
        [{ key: '1a', type: 'string', value: 'x' }, 'invalid_key'],
        [{ key: 'a-b', type: 'string', value: 'x' }, 'invalid_key'],
        [{ key: `a${'b'.repeat(40)}`, type: 'string', value: 'x' }, 'invalid_key'],
        [{ key: '__proto__', type: 'string', value: 'x' }, 'invalid_key'],
        [{ key: 'constructor', type: 'string', value: 'x' }, 'invalid_key'],
        [{ key: 'prototype', type: 'string', value: 'x' }, 'invalid_key'],
        ['non oggetto', 'invalid_row'],
      ];
      for (const [row, code] of bad) {
        const r = core.rowsToArgs([row]);
        expect(r.ok, JSON.stringify(row)).toBe(false);
        expect((r as { errors: FieldError[] }).errors[0]!.code).toBe(code);
      }
      const dup = core.rowsToArgs([{ key: 'a', type: 'string', value: '1' }, { key: 'a', type: 'string', value: '2' }]);
      expect((dup as { errors: FieldError[] }).errors).toContainEqual(expect.objectContaining({ row: 1, code: 'duplicate_key' }));
      expect(core.rowsToArgs('x').ok).toBe(false);
      // Nessun trim implicito della chiave.
      const spaced = core.rowsToArgs([{ key: ' a ', type: 'string', value: 'x' }]);
      expect((spaced as { errors: FieldError[] }).errors[0]).toMatchObject({ field: 'key', code: 'invalid_key' });
      // Valori non testuali ostili: nessuna eccezione, errore strutturato.
      const hostile = { toString() { throw new Error('boom'); } };
      expect(() => core.rowsToArgs([{ key: '', type: 'string', value: hostile }])).not.toThrow();
      expect(core.rowsToArgs([{ key: '', type: 'string', value: hostile }]).ok).toBe(false);
      expect(core.rowsToArgs([{ key: 'k', type: 'number', value: hostile }]).ok).toBe(false);
      expect(core.rowsToArgs([{ key: 1, type: 'string', value: 'x' }]).ok).toBe(false);
      // Chiave al limite: 40 caratteri.
      expect(core.rowsToArgs([{ key: `a${'b'.repeat(39)}`, type: 'string', value: 'x' }]).ok).toBe(true);
    });

    it('massimo 50 argomenti; 50 accettati, 51 rifiutati; righe vuote non contano', () => {
      const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `k${i}`, type: 'number', value: String(i) }));
      expect(core.rowsToArgs([...rows(50), { key: '', type: 'string', value: '' }]).ok).toBe(true);
      const r = core.rowsToArgs(rows(51));
      expect(r.ok).toBe(false);
      expect((r as { errors: FieldError[] }).errors).toContainEqual(expect.objectContaining({ code: 'too_many_args' }));
    });

    it('gli args prodotti passano invariati dal normalizer della classe Run Action', () => {
      const r = core.rowsToArgs([
        { key: 'a', type: 'string', value: 'x' },
        { key: 'b', type: 'number', value: '3.25' },
        { key: 'c', type: 'boolean', value: 'false' },
      ]);
      expect(r.ok).toBe(true);
      const settings = { actionId: 'act', args: (r as { args: Record<string, unknown> }).args };
      expect(CLASS_NORMALIZERS[RunStreamForgeAction.UUID]!(settings)).toEqual(settings);
    });

    it('argsToRows: round-trip con rowsToArgs; null per args non validi', () => {
      const args = { s: 'testo', n: -2.5, big: 1e21, t: true, f: false };
      const rows = core.argsToRows(args)!;
      expect(rows).toEqual([
        { key: 's', type: 'string', value: 'testo' },
        { key: 'n', type: 'number', value: '-2.5' },
        { key: 'big', type: 'number', value: '1e+21' },
        { key: 't', type: 'boolean', value: 'true' },
        { key: 'f', type: 'boolean', value: 'false' },
      ]);
      expect(core.rowsToArgs(rows)).toEqual({ ok: true, args });
      expect(core.argsToRows(undefined)).toEqual([]);
      expect(core.argsToRows({})).toEqual([]);
      for (const bad of [{ a: Number.NaN }, { a: { b: 1 } }, { a: [1] }, { '1a': 1 }, 'x', []]) {
        expect(core.argsToRows(bad)).toBeNull();
      }
    });

    it('buildActionSettings Run Action riporta gli errori delle righe con prefisso argRows', () => {
      const r = core.buildActionSettings(core.ACTION_UUIDS.runAction, { actionId: 'a', argRows: [{ key: 'x', type: 'number', value: 'NaN' }] });
      expect(r.ok).toBe(false);
      expect((r as { errors: FieldError[] }).errors[0]).toMatchObject({ field: 'argRows.value', code: 'invalid_number', row: 0 });
    });
  });

  describe('E. opzioni dal plugin', () => {
    it('messaggi non validi → null; opzioni vuote di default disponibili', () => {
      for (const raw of [undefined, null, 'x', [], {}, { type: 'connectionStatus' }, { type: 'Options' }]) {
        expect(core.normalizeOptionsMessage(raw)).toBeNull();
      }
      expect(core.EMPTY_OPTIONS).toEqual({ connected: false, obsConnected: false, currentScene: null, scenes: [], actions: [] });
      expect(core.normalizeOptionsMessage({ type: 'options' })).toEqual(core.EMPTY_OPTIONS);
    });

    it('scarta voci malformate senza inventare dati e segnala i nomi non salvabili', () => {
      const raw = {
        type: 'options',
        connected: 'yes',
        obsConnected: true,
        currentScene: 7,
        scenes: [
          { name: 'Main', index: 0 },
          { name: 'Main', index: 3 },
          { name: '  Spazi  ', index: 1 },
          { name: 'a'.repeat(129), index: 2 },
          { name: 'ok', index: 1.5 },
          { name: 5, index: 4 },
          null,
          'Scene',
          { index: 5 },
        ],
        actions: [
          { id: 'a1', name: 'Intro', group: 'G', enabled: true },
          { id: 'a1', name: 'Dup', group: 'G', enabled: false },
          { id: ' a2', name: 'Spazio', group: 'G', enabled: false },
          { id: 'a3', name: 'Senza gruppo', enabled: true },
          { id: 'a4', name: 'Flag', group: 'G', enabled: 'true' },
          { id: 4, name: 'Num', group: 'G', enabled: true },
          [],
        ],
      };
      const before = structuredClone(raw);
      const r = core.normalizeOptionsMessage(raw)!;
      expect(r).toEqual({
        connected: false,
        obsConnected: true,
        currentScene: null,
        scenes: [
          { name: 'Main', index: 0, selectable: true },
          { name: '  Spazi  ', index: 1, selectable: false },
          { name: 'a'.repeat(129), index: 2, selectable: false },
        ],
        actions: [
          { id: 'a1', name: 'Intro', group: 'G', enabled: true, selectable: true },
          { id: ' a2', name: 'Spazio', group: 'G', enabled: false, selectable: false },
        ],
      });
      expect(raw).toEqual(before);
      expect(Object.isFrozen(r.scenes[0])).toBe(true);
    });

    it('scenes/actions mancanti o non array → liste vuote; i nomi non vengono alterati (resa sicura con textContent)', () => {
      const r = core.normalizeOptionsMessage({ type: 'options', connected: true, scenes: 'x', actions: { 0: {} } })!;
      expect(r.scenes).toEqual([]);
      expect(r.actions).toEqual([]);
      const html = '<img src=x onerror=alert(1)>';
      const r2 = core.normalizeOptionsMessage({ type: 'options', scenes: [{ name: html, index: 0 }], actions: [] })!;
      expect(r2.scenes[0]!.name).toBe(html);
    });
  });

  describe('assenza di mutazioni e output congelati', () => {
    it('nessuna funzione modifica gli argomenti ricevuti', () => {
      const inputs = {
        req: { type: 'saveConfig', baseUrl: ' https://sf.example.test ', apiKey: ` ${SYNTHETIC_KEY} ` },
        form: { baseUrl: ' https://sf.example.test ', allowInsecureLan: true, apiKey: '' },
        rows: [{ key: ' a ', type: 'number', value: ' 1 ' }, { key: '', type: 'string', value: '' }],
        args: { a: 1, b: 'x' },
        options: { type: 'options', scenes: [{ name: 'S', index: 0 }], actions: [] },
        action: { actionId: ' a ', args: { x: 1 }, label: '  L  ' },
      };
      const snapshot = deepFreezeCopy(inputs);
      core.validatePiRequest(inputs.req);
      core.buildSaveConfigMessage(inputs.form);
      core.rowsToArgs(inputs.rows);
      core.argsToRows(inputs.args);
      core.normalizeOptionsMessage(inputs.options);
      core.normalizeActionSettings(core.ACTION_UUIDS.runAction, inputs.action);
      core.buildActionSettings(core.ACTION_UUIDS.runAction, { ...inputs.action, argRows: inputs.rows });
      expect(inputs).toEqual(snapshot);
      // Nessun oggetto del chiamante viene congelato (nemmeno annidato).
      const owned: object[] = [
        inputs.req, inputs.form, inputs.rows, ...inputs.rows, inputs.args, inputs.options, inputs.options.scenes,
        ...inputs.options.scenes, inputs.options.actions, inputs.action, inputs.action.args,
      ];
      for (const o of owned) expect(Object.isFrozen(o)).toBe(false);
    });

    it('funziona anche con input congelati e i risultati sono congelati', () => {
      const frozen = Object.freeze({ actionId: 'a', args: Object.freeze({ x: 1 }) });
      const r = core.normalizeActionSettings(core.ACTION_UUIDS.runAction, frozen)!;
      expect(Object.isFrozen(r)).toBe(true);
      expect(Object.isFrozen(r.args)).toBe(true);
      expect(r.args).not.toBe(frozen.args);
      const ok = core.validatePiRequest({ type: 'getOptions' });
      expect(Object.isFrozen(ok)).toBe(true);
      const save = core.validatePiRequest({ type: 'saveConfig', baseUrl: 'https://sf.example.test' });
      expect(Object.isFrozen(save)).toBe(true);
      const built = core.buildSaveConfigMessage({ baseUrl: 'https://sf.example.test' });
      expect(Object.isFrozen(built)).toBe(true);
      expect(Object.isFrozen((built as { msg: object }).msg)).toBe(true);
      expect(Object.isFrozen(core.validatePiRequest)).toBe(true);
    });
  });
});
