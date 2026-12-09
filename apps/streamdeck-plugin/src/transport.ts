import { isIP } from 'node:net';

/**
 * Policy di trasporto per il plugin Stream Deck (Fase 3, Step 3.3a).
 *
 * - `https://` e `wss://` sono sempre ammessi verso host validi.
 * - `http://` e `ws://` sono ammessi di default solo su loopback (localhost, 127.0.0.0/8, ::1, IPv4-mapped loopback).
 * - `http://` e `ws://` verso host LAN privati (RFC 1918, ULA/link-local, .local/.lan/.home.arpa)
 *   richiedono opt-in esplicito `allowInsecureLan: true` e producono un warning chiaro.
 * - Host remoti pubblici (es. `localhost.evil.example`, IP pubblici) e host non classificabili
 *   vengono sempre rifiutati su trasporto non cifrato.
 */

export const INSECURE_LAN_WARNING =
  'Connessione HTTP/WS non cifrata verso un host LAN: la chiave API e i comandi transitano in chiaro sulla rete locale. Preferire HTTPS/WSS appena disponibile.';

export type TransportHostClass = 'loopback' | 'private_lan' | 'public_remote' | 'unclassifiable';

export type TransportErrorCode =
  | 'malformed_url'
  | 'embedded_credentials'
  | 'unsupported_protocol'
  | 'insecure_lan_requires_opt_in'
  | 'insecure_remote_host'
  | 'unclassifiable_host';

export interface TransportPolicyOptions {
  allowInsecureLan?: boolean;
}

export type TransportValidationResult =
  | {
      ok: true;
      httpUrl: string;
      wsUrl: string;
      hostClass: TransportHostClass;
      encrypted: boolean;
      warning?: string;
    }
  | {
      ok: false;
      code: TransportErrorCode;
      message: string;
      hostClass?: TransportHostClass;
    };

const VALID_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const LAN_SUFFIXES = ['.local', '.lan', '.home.arpa'] as const;
const FQDN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function stripBrackets(hostname: string): string {
  const h = hostname.trim().toLowerCase();
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

/** Estrae i 4 ottetti IPv4 se `host` è IPv4 o IPv4-mapped IPv6 (`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy`). */
function extractIpv4Octets(bare: string): [number, number, number, number] | null {
  if (isIP(bare) === 4) {
    const parts = bare.split('.').map(Number);
    return parts.length === 4 ? [parts[0]!, parts[1]!, parts[2]!, parts[3]!] : null;
  }
  const dotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (dotted && isIP(bare) === 6) {
    return [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])];
  }
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(bare);
  if (hexMapped && isIP(bare) === 6) {
    const hi = parseInt(hexMapped[1]!, 16);
    const lo = parseInt(hexMapped[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

/** Riconosce rigorosamente solo host loopback (mai `hostname.includes('localhost')`). */
export function isLoopbackHost(hostname: string): boolean {
  const bare = stripBrackets(hostname);
  if (!bare) return false;
  if (bare === 'localhost') return true;
  if (isIP(bare) === 6) {
    if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  }
  const v4 = extractIpv4Octets(bare);
  if (v4) return v4[0] === 127;
  return false;
}

/** Riconosce indirizzi LAN privati (RFC 1918, link-local, IPv6 ULA/link-local, suffissi mDNS/LAN). */
export function isPrivateLanHost(hostname: string): boolean {
  const bare = stripBrackets(hostname);
  if (!bare || isLoopbackHost(bare)) return false;

  const v4 = extractIpv4Octets(bare);
  if (v4) {
    const [a, b] = v4;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    return false;
  }

  if (isIP(bare) === 6) {
    // IPv6 ULA (fc00::/7) o link-local (fe80::/10)
    if (/^f[cd][0-9a-f]{2}:/i.test(bare)) return true;
    if (/^fe[89ab][0-9a-f]:/i.test(bare)) return true;
    return false;
  }

  return LAN_SUFFIXES.some((s) => bare.endsWith(s) && bare.length > s.length && !bare.startsWith('.'));
}

export function classifyTransportHost(hostname: string): TransportHostClass {
  const bare = stripBrackets(hostname);
  if (!bare) return 'unclassifiable';
  if (isLoopbackHost(bare)) return 'loopback';
  if (isPrivateLanHost(bare)) return 'private_lan';
  if (isIP(bare) === 4 || isIP(bare) === 6) {
    // IPv4 0.0.0.0 o :: non sono host di destinazione validi/classificabili come remoti.
    if (bare === '0.0.0.0' || bare === '::') return 'unclassifiable';
    return 'public_remote';
  }
  if (FQDN_RE.test(bare)) return 'public_remote';
  return 'unclassifiable';
}

export function validateTransportUrl(rawUrl: string, options: TransportPolicyOptions = {}): TransportValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    return { ok: false, code: 'malformed_url', message: 'URL del server mancante o vuoto' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, code: 'malformed_url', message: 'URL del server non valido' };
  }

  if (!VALID_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, code: 'unsupported_protocol', message: `Protocollo non supportato: ${parsed.protocol}` };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, code: 'embedded_credentials', message: 'Le credenziali incorporate nell URL non sono consentite' };
  }

  if (!parsed.hostname) {
    return { ok: false, code: 'malformed_url', message: 'Hostname mancante nell URL' };
  }

  const hostClass = classifyTransportHost(parsed.hostname);
  const encrypted = parsed.protocol === 'https:' || parsed.protocol === 'wss:';

  if (!encrypted) {
    if (hostClass === 'unclassifiable') {
      return {
        ok: false,
        code: 'unclassifiable_host',
        hostClass,
        message: 'Host non classificabile come loopback o LAN privata: usare HTTPS/WSS',
      };
    }
    if (hostClass === 'public_remote') {
      return {
        ok: false,
        code: 'insecure_remote_host',
        hostClass,
        message: 'Trasporto HTTP/WS non cifrato vietato verso host remoti: usare HTTPS/WSS',
      };
    }
    if (hostClass === 'private_lan' && options.allowInsecureLan !== true) {
      return {
        ok: false,
        code: 'insecure_lan_requires_opt_in',
        hostClass,
        message: 'Connessione HTTP/WS verso LAN privata richiede opt-in esplicito allowInsecureLan',
      };
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const httpProto = encrypted ? 'https:' : 'http:';
  const wsProto = encrypted ? 'wss:' : 'ws:';
  const httpUrl = `${httpProto}//${parsed.host}${cleanPath}`;
  const wsUrl = `${wsProto}//${parsed.host}${cleanPath}`;

  return {
    ok: true,
    httpUrl,
    wsUrl,
    hostClass,
    encrypted,
    ...(!encrypted && hostClass === 'private_lan' ? { warning: INSECURE_LAN_WARNING } : {}),
  };
}
