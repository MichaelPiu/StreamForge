import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_LEDGER_FILTERS, ledgerRange, ledgerUrl, ledgerUserKey, localDayStart } from '../src/lib/ledger-filters.ts';

// Fase 4 — Step 4.2: filtri della scheda Registro (date locali → millisecondi UTC, URL della richiesta).

const prevTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Europe/Rome';
});
afterAll(() => {
  process.env.TZ = prevTz;
});

const params = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);

describe('date del selettore', () => {
  it('mezzanotte locale, giorno intero incluso, anche al cambio dell’ora legale', () => {
    expect(localDayStart('2026-01-10')).toBe(Date.UTC(2026, 0, 9, 23));
    // 29 marzo 2026: in Italia il giorno dura 23 ore.
    const r = ledgerRange({ from: '2026-03-29', to: '2026-03-29' });
    expect(r).toEqual({ from: Date.UTC(2026, 2, 28, 23), to: Date.UTC(2026, 2, 29, 22) });
    expect(r.to! - r.from!).toBe(23 * 3_600_000);
    // 25 ottobre 2026: 25 ore.
    const o = ledgerRange({ from: '2026-10-25', to: '2026-10-25' });
    expect(o.to! - o.from!).toBe(25 * 3_600_000);
  });

  it('date non valide o invertite', () => {
    expect(localDayStart('2026-02-30')).toBeNull();
    expect(localDayStart('10/01/2026')).toBeNull();
    expect(ledgerRange({ from: '2026-02-30', to: '' }).error).toBeTruthy();
    expect(ledgerRange({ from: '2026-01-11', to: '2026-01-10' }).error).toBeTruthy();
    expect(ledgerRange({ from: '2026-01-10', to: '2026-01-10' }).error).toBeUndefined();
    expect(ledgerRange({ from: '', to: '' })).toEqual({ from: undefined, to: undefined });
  });
});

describe('URL della richiesta', () => {
  it('senza filtri: solo il limite, come la dashboard 0.3.0', () => {
    expect(params(ledgerUrl(EMPTY_LEDGER_FILTERS))).toEqual({ limit: '100' });
  });

  it('tutti i filtri e il cursore', () => {
    const p = params(ledgerUrl({ user: ' Anna ', currency: 'xp', kind: 'earn', from: '2026-01-10', to: '2026-01-11' }, '01ABC'));
    expect(p).toEqual({ limit: '100', user: 'twitch:anna', currency: 'xp', kind: 'earn', from: String(Date.UTC(2026, 0, 9, 23)), to: String(Date.UTC(2026, 0, 11, 23)), before: '01ABC' });
  });

  it('utente con piattaforma esplicita e caratteri da codificare', () => {
    expect(ledgerUserKey('youtube:Bob')).toBe('youtube:bob');
    expect(ledgerUserKey('  ')).toBe('');
    expect(params(ledgerUrl({ ...EMPTY_LEDGER_FILTERS, user: 'a&b=c' })).user).toBe('twitch:a&b=c');
  });
});
