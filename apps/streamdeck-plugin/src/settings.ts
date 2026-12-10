import { CredentialStoreError, validateKeyId, validateSecret } from './credentials/types.ts';
import { validateTransportUrl, type TransportErrorCode } from './transport.ts';

/**
 * Configurazione globale non sensibile persistita nelle GlobalSettings del plugin Elgato (Fase 3, Step 3.3c.1).
 *
 * Vincolo di sicurezza: nessun segreto (`apiKey`, `secret`, `token`) deve mai comparire qui.
 * Il segreto completo viene salvato esclusivamente nel `CredentialStore` nativo del sistema operativo.
 */
export interface PluginGlobalSettings {
  readonly baseUrl: string;
  readonly keyId: string | null;
  readonly allowInsecureLan: boolean;
}

export const EMPTY_GLOBAL_SETTINGS: PluginGlobalSettings = Object.freeze({
  baseUrl: '',
  keyId: null,
  allowInsecureLan: false,
});

export interface ParsedApiKey {
  readonly keyId: string;
  readonly fullKey: string;
}

export type GlobalSettingsErrorCode =
  | 'invalid_settings'
  | 'invalid_url'
  | 'invalid_key_id'
  | 'transport_error';

export type GlobalSettingsValidationResult =
  | { readonly ok: true; readonly settings: PluginGlobalSettings; readonly configured: boolean }
  | { readonly ok: false; readonly code: GlobalSettingsErrorCode; readonly message: string };

export type ApiKeyParseResult =
  | { readonly ok: true; readonly parsed: ParsedApiKey }
  | { readonly ok: false; readonly code: 'invalid_api_key'; readonly message: string };

/** Formato canonico della chiave API esterna StreamForge: `sfk_<ULID 26 char>_<segreto 40-64 char>`. */
const API_KEY_RE = /^sfk_([0-9A-HJKMNP-TV-Z]{26})_([A-Za-z0-9_-]{40,64})$/;

/**
 * Valida una chiave API StreamForge senza includere mai il valore nei messaggi diagnostici.
 */
export function parseApiKey(raw: unknown): ApiKeyParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'invalid_api_key', message: 'Chiave API mancante o non valida' };
  }
  const trimmed = raw.trim();
  const match = API_KEY_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      code: 'invalid_api_key',
      message: 'Formato chiave API non valido: atteso sfk_<ULID>_<segreto>',
    };
  }
  const keyId = match[1]!;
  try {
    validateKeyId(keyId);
    validateSecret(trimmed);
  } catch (err: unknown) {
    const message = err instanceof CredentialStoreError ? err.message : 'Chiave API non valida';
    return { ok: false, code: 'invalid_api_key', message };
  }
  return { ok: true, parsed: { keyId, fullKey: trimmed } };
}

/**
 * Valida e normalizza le `GlobalSettings` grezze provenienti dall'app Stream Deck.
 *
 * - Scarta silenziosamente eventuali campi extra (inclusi eventuali campi sensibili).
 * - Applica `validateTransportUrl()` senza fallback HTTP non sicuri.
 */
export function parseGlobalSettings(raw: unknown): GlobalSettingsValidationResult {
  if (raw === undefined || raw === null) {
    return { ok: true, settings: EMPTY_GLOBAL_SETTINGS, configured: false };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_settings', message: 'Impostazioni globali non valide' };
  }

  const obj = raw as Record<string, unknown>;

  if (obj.allowInsecureLan !== undefined && typeof obj.allowInsecureLan !== 'boolean') {
    return { ok: false, code: 'invalid_settings', message: 'Parametro allowInsecureLan non valido' };
  }
  const allowInsecureLan = obj.allowInsecureLan === true;

  if (obj.baseUrl !== undefined && typeof obj.baseUrl !== 'string') {
    return { ok: false, code: 'invalid_url', message: 'URL StreamForge non valido' };
  }
  const rawBaseUrl = typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '';

  if (obj.keyId !== undefined && obj.keyId !== null && typeof obj.keyId !== 'string') {
    return { ok: false, code: 'invalid_key_id', message: 'Identificativo chiave API non valido' };
  }
  const rawKeyId = typeof obj.keyId === 'string' ? obj.keyId.trim() : '';
  let keyId: string | null = null;
  if (rawKeyId.length > 0) {
    try {
      keyId = validateKeyId(rawKeyId);
    } catch {
      return { ok: false, code: 'invalid_key_id', message: 'keyId non valido: atteso ULID a 26 caratteri' };
    }
  }

  if (rawBaseUrl.length === 0) {
    return {
      ok: true,
      settings: Object.freeze({ baseUrl: '', keyId, allowInsecureLan }),
      configured: false,
    };
  }

  const urlCheck = validateTransportUrl(rawBaseUrl, { allowInsecureLan });
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: classifyUrlErrorCode(urlCheck.code),
      message: urlCheck.message,
    };
  }

  return {
    ok: true,
    settings: Object.freeze({
      baseUrl: urlCheck.httpUrl,
      keyId,
      allowInsecureLan,
    }),
    configured: keyId !== null,
  };
}

export function classifyUrlErrorCode(code: TransportErrorCode): 'invalid_url' | 'transport_error' {
  if (
    code === 'malformed_url'
    || code === 'embedded_credentials'
    || code === 'unsupported_protocol'
    || code === 'unclassifiable_host'
  ) {
    return 'invalid_url';
  }
  return 'transport_error';
}

/** Restituisce un payload plain contenente solo i 3 campi non sensibili ammessi in GlobalSettings. */
export function toSafeGlobalSettingsPayload(settings: PluginGlobalSettings): PluginGlobalSettings {
  return {
    baseUrl: settings.baseUrl,
    keyId: settings.keyId,
    allowInsecureLan: settings.allowInsecureLan,
  };
}

export function areGlobalSettingsEqual(a: PluginGlobalSettings, b: PluginGlobalSettings): boolean {
  return a.baseUrl === b.baseUrl && a.keyId === b.keyId && a.allowInsecureLan === b.allowInsecureLan;
}
