import { describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, PRESENCE_LIMITS, type PresenceSettings } from '@streamforge/shared';
import {
  PRESENCE_FIELDS,
  fieldError,
  parsePresenceField,
  pointsPerHour,
  presenceDirty,
  presenceErrors,
  presenceFromDraft,
  presencePayload,
  readPresence,
  textFromPresence,
  type PresenceField,
} from '../src/lib/presence.ts';
// La validazione vera del server (Step 4.4.2): ciò che la dashboard accetta deve arrivare invariato.
import { cleanPresence } from '../../server/src/modules/community/module.ts';

// Fase 4 — Step 4.4.4: sezione «Permanenza in chat» della pagina Community (logica pura).

const D = DEFAULT_COMMUNITY_SETTINGS.presence;
const ALL: PresenceField[] = ['idleMin', 'pointsPerBlock', 'liveCap', 'dailyCap'];

describe('lettura delle impostazioni', () => {
  it('default spenta con i valori approvati; impostazioni senza sezione o vuote → default', () => {
    expect(D).toEqual({ enabled: false, idleMin: 10, blockMin: 5, pointsPerBlock: 1, liveCap: 60, dailyCap: 120 });
    for (const s of [undefined, null, {}, { presence: null }, { presence: {} }]) expect(readPresence(s as never)).toEqual(D);
  });

  it('valori salvati letti così come sono; fuori intervallo o non interi → default del campo', () => {
    const p: PresenceSettings = { enabled: true, idleMin: 30, blockMin: 5, pointsPerBlock: 100, liveCap: 100_000, dailyCap: 1 };
    expect(readPresence({ presence: p })).toEqual(p);
    expect(readPresence({ presence: { enabled: 'true' as never, idleMin: 31, pointsPerBlock: 0, liveCap: 1.5, dailyCap: Number.NaN, blockMin: 9 } })).toEqual(D);
  });
});

describe('validazione dei campi', () => {
  it('intervalli coerenti con PRESENCE_LIMITS', () => {
    expect(PRESENCE_FIELDS.map((f) => [f.key, f.min, f.max])).toEqual([
      ['idleMin', 1, 30],
      ['pointsPerBlock', 1, 100],
      ['liveCap', 1, 100_000],
      ['dailyCap', 1, 100_000],
    ]);
    expect(PRESENCE_LIMITS.blockMin).toBe(5);
  });

  it('valori ai limiti accettati, appena fuori rifiutati', () => {
    for (const f of PRESENCE_FIELDS) {
      expect(parsePresenceField(f.key, String(f.min))).toBe(f.min);
      expect(parsePresenceField(f.key, String(f.max))).toBe(f.max);
      expect(parsePresenceField(f.key, String(f.min - 1))).toBeNull();
      expect(parsePresenceField(f.key, String(f.max + 1))).toBeNull();
    }
  });

  it('testi non validi: vuoto, decimali, segni, esponenti, lettere', () => {
    for (const t of ['', ' ', '1.5', '1,5', '-3', '+3', '1e2', '0x10', 'dieci', '10 min', 'Infinity', '12345678'])
      expect(parsePresenceField('dailyCap', t), t).toBeNull();
  });

  it('spazi attorno e separatore delle migliaia ammessi; «1.5» non diventa 15', () => {
    expect(parsePresenceField('idleMin', ' 7 ')).toBe(7);
    expect(parsePresenceField('liveCap', '100.000')).toBe(100_000);
    expect(parsePresenceField('dailyCap', '2.500')).toBe(2500);
    expect(parsePresenceField('idleMin', '1.5')).toBeNull();
    expect(parsePresenceField('liveCap', '100.00')).toBeNull();
  });

  it('errori per campo e messaggio in italiano', () => {
    const t = { ...textFromPresence(D), idleMin: '45', liveCap: 'x' };
    expect(presenceErrors(t)).toEqual(['idleMin', 'liveCap']);
    expect(presenceFromDraft(true, t)).toBeNull();
    expect(fieldError('liveCap')).toBe('Numero intero da 1 a 100.000');
    expect(fieldError('idleMin')).toBe('Numero intero da 1 a 30');
  });
});

describe('bozza, modifica e salvataggio', () => {
  it('modifica di tutti i campi → corpo con la sola sezione presence', () => {
    const p = presenceFromDraft(true, { idleMin: '15', pointsPerBlock: '3', liveCap: '200', dailyCap: '400' })!;
    expect(p).toEqual({ enabled: true, idleMin: 15, blockMin: 5, pointsPerBlock: 3, liveCap: 200, dailyCap: 400 });
    const body = presencePayload(p);
    expect(Object.keys(body)).toEqual(['presence']);
    expect(body.presence).toEqual({ enabled: true, idleMin: 15, pointsPerBlock: 3, liveCap: 200, dailyCap: 400 });
  });

  it('modifiche non salvate: interruttore, ogni campo, anche con testo non valido; ripristino → pulita', () => {
    const t = textFromPresence(D);
    expect(presenceDirty(D, false, t)).toBe(false);
    expect(presenceDirty(D, true, t)).toBe(true);
    for (const k of ALL) {
      expect(presenceDirty(D, false, { ...t, [k]: '7' })).toBe(true);
      expect(presenceDirty(D, false, { ...t, [k]: 'abc' })).toBe(true);
    }
    // «Annulla modifiche» ricarica i testi dai valori salvati.
    expect(presenceDirty(D, D.enabled, textFromPresence(D))).toBe(false);
  });

  it('accettato dalla dashboard → identico dopo la validazione del server', () => {
    const cases: PresenceSettings[] = [
      D,
      { enabled: true, idleMin: 1, blockMin: 5, pointsPerBlock: 1, liveCap: 1, dailyCap: 1 },
      { enabled: true, idleMin: 30, blockMin: 5, pointsPerBlock: 100, liveCap: 100_000, dailyCap: 100_000 },
      { enabled: false, idleMin: 12, blockMin: 5, pointsPerBlock: 4, liveCap: 250, dailyCap: 90 },
    ];
    for (const p of cases) {
      const round = presenceFromDraft(p.enabled, textFromPresence(p))!;
      expect(round).toEqual(p);
      expect(cleanPresence(presencePayload(round).presence, D)).toEqual(p);
    }
  });

  it('punti l’ora per l’anteprima: 12 blocchi da 5 minuti', () => {
    expect(pointsPerHour({ pointsPerBlock: 1 })).toBe(12);
    expect(pointsPerHour({ pointsPerBlock: 100 })).toBe(1200);
  });
});
