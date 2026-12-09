import { describe, expect, it } from 'vitest';
import {
  INSECURE_LAN_WARNING,
  classifyTransportHost,
  isLoopbackHost,
  isPrivateLanHost,
  validateTransportUrl,
} from '../src/transport.ts';

describe('Transport policy — classificazione host e loopback', () => {
  it('riconosce rigorosamente localhost, IPv4 loopback, IPv6 ::1 e IPv4-mapped IPv6', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.0.0.2', '127.255.255.254', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '[::ffff:127.0.0.1]', '::ffff:7f00:1']) {
      expect(isLoopbackHost(h), h).toBe(true);
      expect(classifyTransportHost(h), h).toBe('loopback');
    }
  });

  it('non confonde hostname ingannevoli simili a localhost con loopback', () => {
    for (const h of ['localhost.evil.example', '127.0.0.1.evil.example', 'my-localhost.com', 'sub.localhost.example.org', 'localhost1.example.com']) {
      expect(isLoopbackHost(h), h).toBe(false);
      expect(isPrivateLanHost(h), h).toBe(false);
      expect(classifyTransportHost(h), h).toBe('public_remote');
    }
  });

  it('riconosce indirizzi e nomi LAN privati', () => {
    for (const h of ['192.168.1.50', '10.0.0.12', '172.16.5.2', '172.31.255.1', '169.254.1.10', 'fd12::1', '[fe80::1]', '::ffff:192.168.1.20', 'umbrel.local', 'stream.lan', 'box.home.arpa']) {
      expect(isPrivateLanHost(h), h).toBe(true);
      expect(classifyTransportHost(h), h).toBe('private_lan');
    }
    expect(isPrivateLanHost('172.15.0.1')).toBe(false);
    expect(isPrivateLanHost('172.32.0.1')).toBe(false);
    expect(isPrivateLanHost('8.8.8.8')).toBe(false);
  });
});

describe('Transport policy — validateTransportUrl', () => {
  it('accetta http:// e ws:// su loopback senza opt-in', () => {
    for (const u of ['http://localhost:3990', 'ws://127.0.0.1:3990', 'http://[::1]:3990/', 'ws://[::ffff:127.0.0.1]:3990']) {
      const r = validateTransportUrl(u);
      expect(r.ok, u).toBe(true);
      if (r.ok) {
        expect(r.hostClass).toBe('loopback');
        expect(r.encrypted).toBe(false);
        expect(r.warning).toBeUndefined();
      }
    }
  });

  it('accetta https:// e wss:// verso host remoti e converte in modo coerente httpUrl/wsUrl', () => {
    const r1 = validateTransportUrl('https://streamforge.example.com:8443/');
    expect(r1).toEqual({
      ok: true,
      httpUrl: 'https://streamforge.example.com:8443',
      wsUrl: 'wss://streamforge.example.com:8443',
      hostClass: 'public_remote',
      encrypted: true,
    });

    const r2 = validateTransportUrl('wss://localhost.evil.example');
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.encrypted).toBe(true);
      expect(r2.hostClass).toBe('public_remote');
    }
  });

  it('rifiuta http:// e ws:// verso host remoti pubblici anche con allowInsecureLan: true', () => {
    for (const u of ['http://streamforge.example.com', 'ws://localhost.evil.example:3990', 'http://8.8.8.8:3990', 'ws://127.0.0.1.evil.example']) {
      expect(validateTransportUrl(u)).toMatchObject({ ok: false, code: 'insecure_remote_host' });
      expect(validateTransportUrl(u, { allowInsecureLan: true })).toMatchObject({ ok: false, code: 'insecure_remote_host' });
    }
  });

  it('gestisce LAN HTTP/WS: rifiutata di default, ammessa solo con allowInsecureLan: true + warning', () => {
    for (const u of ['http://192.168.1.50:3990', 'ws://umbrel.local:3990', 'http://10.0.0.8:3990']) {
      expect(validateTransportUrl(u)).toMatchObject({ ok: false, code: 'insecure_lan_requires_opt_in', hostClass: 'private_lan' });
      const allowed = validateTransportUrl(u, { allowInsecureLan: true });
      expect(allowed.ok).toBe(true);
      if (allowed.ok) {
        expect(allowed.hostClass).toBe('private_lan');
        expect(allowed.encrypted).toBe(false);
        expect(allowed.warning).toBe(INSECURE_LAN_WARNING);
      }
    }
  });

  it('rifiuta URL malformati, credenziali incorporate, protocolli non supportati e host non classificabili', () => {
    expect(validateTransportUrl('')).toMatchObject({ ok: false, code: 'malformed_url' });
    expect(validateTransportUrl('not a url')).toMatchObject({ ok: false, code: 'malformed_url' });
    expect(validateTransportUrl('https://user:pass@streamforge.example.com')).toMatchObject({ ok: false, code: 'embedded_credentials' });
    expect(validateTransportUrl('http://token@127.0.0.1:3990')).toMatchObject({ ok: false, code: 'embedded_credentials' });
    expect(validateTransportUrl('ftp://127.0.0.1:21')).toMatchObject({ ok: false, code: 'unsupported_protocol' });
    expect(validateTransportUrl('file:///etc/passwd')).toMatchObject({ ok: false, code: 'unsupported_protocol' });
    expect(validateTransportUrl('javascript:alert(1)')).toMatchObject({ ok: false, code: 'unsupported_protocol' });
    expect(validateTransportUrl('http://streamforge:3990', { allowInsecureLan: true })).toMatchObject({ ok: false, code: 'unclassifiable_host' });
    expect(validateTransportUrl('http://0.0.0.0:3990', { allowInsecureLan: true })).toMatchObject({ ok: false, code: 'unclassifiable_host' });
  });
});
