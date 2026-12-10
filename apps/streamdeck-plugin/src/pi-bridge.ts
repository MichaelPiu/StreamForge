import type { ExtActionSummary } from './api-client.ts';
import {
  sanitizeDiagnosticMessage,
  type ConnectionStatus,
  type SanitizedConnectionError,
} from './state.ts';

export interface PiSaveConfigRequest {
  readonly type: 'saveConfig';
  readonly baseUrl: string;
  readonly allowInsecureLan: boolean;
  readonly apiKey?: string;
}

export interface PiClearCredentialsRequest {
  readonly type: 'clearCredentials';
}

export interface PiGetConnectionStatusRequest {
  readonly type: 'getConnectionStatus';
}

export interface PiGetOptionsRequest {
  readonly type: 'getOptions';
}

export type PiInboundMessage =
  | PiSaveConfigRequest
  | PiClearCredentialsRequest
  | PiGetConnectionStatusRequest
  | PiGetOptionsRequest;

export interface PiConnectionStatusMessage {
  readonly type: 'connectionStatus';
  readonly configured: boolean;
  readonly baseUrl: string;
  readonly allowInsecureLan: boolean;
  readonly keyId: string | null;
  readonly connectionStatus: ConnectionStatus;
  readonly isSyncing: boolean;
  readonly connectedKeyName: string | null;
  readonly serverVersion: string | null;
  readonly scopes: readonly string[];
  readonly nextRetryAtMs: number | null;
  readonly lastSnapshotAtMs: number | null;
  readonly lastError: SanitizedConnectionError | null;
}

export interface PiOptionsMessage {
  readonly type: 'options';
  readonly connected: boolean;
  readonly obsConnected: boolean;
  readonly currentScene: string | null;
  readonly scenes: readonly { readonly name: string; readonly index: number }[];
  readonly actions: readonly ExtActionSummary[];
}

export type PiOperationResultMessage =
  | {
      readonly type: 'operationResult';
      readonly op: 'saveConfig' | 'clearCredentials';
      readonly ok: true;
      readonly keyId: string | null;
      readonly configured: boolean;
    }
  | {
      readonly type: 'operationResult';
      readonly op: 'saveConfig' | 'clearCredentials' | 'unknown';
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

export type PiOutboundMessage =
  | PiConnectionStatusMessage
  | PiOptionsMessage
  | PiOperationResultMessage;

export interface PiUiAdapter {
  sendToPropertyInspector(payload: PiOutboundMessage): Promise<void>;
}

export interface PiRuntimeHooks {
  saveConfig(input: {
    baseUrl: string;
    allowInsecureLan: boolean;
    apiKey?: string;
  }): Promise<
    | { ok: true; keyId: string | null; configured: boolean }
    | { ok: false; code: string; message: string }
  >;
  clearCredentials(): Promise<
    | { ok: true; keyId: null; configured: false }
    | { ok: false; code: string; message: string }
  >;
  getSanitizedStatus(): PiConnectionStatusMessage;
  getSanitizedOptions(): PiOptionsMessage;
}

const ALLOWED_SAVE_CONFIG_KEYS = new Set(['type', 'baseUrl', 'allowInsecureLan', 'apiKey']);

function parseInboundMessage(raw: unknown):
  | { ok: true; msg: PiInboundMessage }
  | { ok: false; op: 'saveConfig' | 'clearCredentials' | 'unknown'; code: string; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, op: 'unknown', code: 'invalid_message', message: 'Messaggio Property Inspector non valido' };
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== 'string') {
    return { ok: false, op: 'unknown', code: 'invalid_message', message: 'Tipo messaggio Property Inspector mancante' };
  }

  switch (type) {
    case 'saveConfig': {
      for (const k of Object.keys(obj)) {
        if (!ALLOWED_SAVE_CONFIG_KEYS.has(k)) {
          return { ok: false, op: 'saveConfig', code: 'invalid_message', message: 'Proprietà non ammessa in saveConfig' };
        }
      }
      if (typeof obj.baseUrl !== 'string') {
        return { ok: false, op: 'saveConfig', code: 'invalid_url', message: 'URL StreamForge mancante o non valido' };
      }
      if (obj.allowInsecureLan !== undefined && typeof obj.allowInsecureLan !== 'boolean') {
        return { ok: false, op: 'saveConfig', code: 'invalid_message', message: 'Parametro allowInsecureLan non valido' };
      }
      if (obj.apiKey !== undefined && typeof obj.apiKey !== 'string') {
        return { ok: false, op: 'saveConfig', code: 'invalid_api_key', message: 'Formato chiave API non valido' };
      }
      const trimmedKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
      return {
        ok: true,
        msg: {
          type: 'saveConfig',
          baseUrl: obj.baseUrl.trim(),
          allowInsecureLan: obj.allowInsecureLan === true,
          ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
        },
      };
    }
    case 'clearCredentials': {
      if (Object.keys(obj).length !== 1) {
        return { ok: false, op: 'clearCredentials', code: 'invalid_message', message: 'Parametri non ammessi in clearCredentials' };
      }
      return { ok: true, msg: { type: 'clearCredentials' } };
    }
    case 'getConnectionStatus': {
      if (Object.keys(obj).length !== 1) {
        return { ok: false, op: 'unknown', code: 'invalid_message', message: 'Parametri non ammessi in getConnectionStatus' };
      }
      return { ok: true, msg: { type: 'getConnectionStatus' } };
    }
    case 'getOptions': {
      if (Object.keys(obj).length !== 1) {
        return { ok: false, op: 'unknown', code: 'invalid_message', message: 'Parametri non ammessi in getOptions' };
      }
      return { ok: true, msg: { type: 'getOptions' } };
    }
    default:
      return { ok: false, op: 'unknown', code: 'unknown_message', message: 'Operazione Property Inspector non supportata' };
  }
}

/**
 * Ponte tipizzato e validato per i messaggi tra Property Inspector e PluginRuntime (Fase 3, Step 3.3c.1).
 *
 * - Non riflette mai segreti in risposte, errori o eccezioni.
 * - Valida strettamente tutti i payload in ingresso.
 */
export class PropertyInspectorBridge {
  private readonly ui: PiUiAdapter;
  private readonly hooks: PiRuntimeHooks;

  constructor(ui: PiUiAdapter, hooks: PiRuntimeHooks) {
    this.ui = ui;
    this.hooks = hooks;
  }

  private async sendSafe(payload: PiOutboundMessage): Promise<void> {
    try {
      await this.ui.sendToPropertyInspector(payload);
    } catch {
      /* Property Inspector chiuso o canale UI non disponibile: non rilanciare né loggare segreti. */
    }
  }

  async handleMessage(raw: unknown): Promise<void> {
    const parsed = parseInboundMessage(raw);
    if (!parsed.ok) {
      await this.sendSafe({
        type: 'operationResult',
        op: parsed.op,
        ok: false,
        code: parsed.code,
        message: sanitizeDiagnosticMessage(parsed.message),
      });
      return;
    }

    const msg = parsed.msg;
    try {
      switch (msg.type) {
        case 'saveConfig': {
          const res = await this.hooks.saveConfig({
            baseUrl: msg.baseUrl,
            allowInsecureLan: msg.allowInsecureLan,
            ...(msg.apiKey !== undefined ? { apiKey: msg.apiKey } : {}),
          });
          if (res.ok) {
            await this.sendSafe({
              type: 'operationResult',
              op: 'saveConfig',
              ok: true,
              keyId: res.keyId,
              configured: res.configured,
            });
          } else {
            await this.sendSafe({
              type: 'operationResult',
              op: 'saveConfig',
              ok: false,
              code: res.code,
              message: sanitizeDiagnosticMessage(res.message),
            });
          }
          await this.sendSafe(this.hooks.getSanitizedStatus());
          return;
        }
        case 'clearCredentials': {
          const res = await this.hooks.clearCredentials();
          if (res.ok) {
            await this.sendSafe({
              type: 'operationResult',
              op: 'clearCredentials',
              ok: true,
              keyId: null,
              configured: false,
            });
          } else {
            await this.sendSafe({
              type: 'operationResult',
              op: 'clearCredentials',
              ok: false,
              code: res.code,
              message: sanitizeDiagnosticMessage(res.message),
            });
          }
          await this.sendSafe(this.hooks.getSanitizedStatus());
          return;
        }
        case 'getConnectionStatus':
          await this.sendSafe(this.hooks.getSanitizedStatus());
          return;
        case 'getOptions':
          await this.sendSafe(this.hooks.getSanitizedOptions());
          return;
      }
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : 'Errore interno durante gestione messaggio PI';
      const op = msg.type === 'saveConfig' || msg.type === 'clearCredentials' ? msg.type : 'unknown';
      await this.sendSafe({
        type: 'operationResult',
        op,
        ok: false,
        code: 'internal_error',
        message: sanitizeDiagnosticMessage(rawMsg),
      });
    }
  }
}
