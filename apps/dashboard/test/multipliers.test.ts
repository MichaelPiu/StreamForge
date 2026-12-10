import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_COMMUNITY_SETTINGS, MULTIPLIER_ROLES, MULTIPLIER_SOURCES, type MultiplierRole, type MultiplierSettings, type MultiplierWindow } from '@streamforge/shared';
import {
  EMPTY_WINDOW,
  MAX_WINDOWS,
  ROLE_LABEL,
  SOURCE_LABEL,
  draftFromWindow,
  formatFactor,
  localDateTimeToMs,
  msToLocalDateTime,
  multipliersPayload,
  parseFactor,
  previewFactor,
  previewPoints,
  readMultipliers,
  removeWindow,
  upsertWindow,
  windowFromDraft,
} from '../src/lib/multipliers.ts';
// Il motore vero (Step 4.3.1): l'anteprima deve dare lo stesso fattore.
import { multiplierFor } from '../../server/src/modules/community/service.ts';

// Fase 4 — Step 4.3.2: sezione «Moltiplicatori» della pagina Community (logica pura).

const prevTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Europe/Rome';
});
afterAll(() => {
  process.env.TZ = prevTz;
});

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 5, 18);
const win = (o: Partial<MultiplierWindow> = {}): MultiplierWindow => ({ id: 'w1', name: 'Maratona', start: T0 - HOUR, end: T0 + HOUR, factor: 2, sources: [], ...o });
const on = (o: Partial<MultiplierSettings> = {}): MultiplierSettings => ({ enabled: true, maxMultiplier: 10, roles: {}, windows: [], ...o });
const FORBIDDEN = ['bits', 'donation', 'superchat', 'sub', 'resub', 'gift_sub', 'giftSub', 'membership', 'channel_points', 'channelPoints'];

describe('impostazioni lette dal server', () => {
  it('impostazioni vecchie senza sezione multipliers: default spenti', () => {
    const old = structuredClone(DEFAULT_COMMUNITY_SETTINGS) as Partial<typeof DEFAULT_COMMUNITY_SETTINGS>;
    delete old.multipliers;
    expect(readMultipliers(old)).toEqual({ enabled: false, maxMultiplier: 3, roles: {}, windows: [] });
    expect(readMultipliers(undefined)).toEqual(DEFAULT_COMMUNITY_SETTINGS.multipliers);
    expect(readMultipliers({ multipliers: null })).toEqual(DEFAULT_COMMUNITY_SETTINGS.multipliers);
    // La copia non condivide oggetti con i default.
    readMultipliers(undefined).windows.push(win());
    expect(DEFAULT_COMMUNITY_SETTINGS.multipliers.windows).toEqual([]);
  });

  it('valori estranei ignorati: fonti non ammesse e ruoli sconosciuti', () => {
    const m = readMultipliers({ multipliers: { enabled: true, maxMultiplier: 4, roles: { vip: 2, admin: 5, subscriber: 1 } as never, windows: [win({ sources: ['bits', 'raid', 'donation'] as never })] } });
    expect(m.roles).toEqual({ vip: 2 });
    expect(m.windows[0]!.sources).toEqual(['raid']);
  });
});

describe('fonti e ruoli selezionabili', () => {
  it('solo chat, follow e raid; nessuna fonte a pagamento', () => {
    expect(Object.keys(SOURCE_LABEL)).toEqual(['chat', 'follow', 'raid']);
    expect([...MULTIPLIER_SOURCES]).toEqual(['chat', 'follow', 'raid']);
    for (const f of FORBIDDEN) {
      expect(Object.keys(SOURCE_LABEL)).not.toContain(f);
      expect(MULTIPLIER_SOURCES as readonly string[]).not.toContain(f);
    }
    expect(Object.keys(ROLE_LABEL)).toEqual([...MULTIPLIER_ROLES]);
  });

  it('una fonte non ammessa non passa né dalla bozza né dal payload', () => {
    const r = windowFromDraft({ ...EMPTY_WINDOW, name: 'W', start: '2026-12-05T10:00', end: '2026-12-05T12:00', sources: ['bits', 'follow', 'superchat'] as never });
    expect('window' in r && r.window.sources).toEqual(['follow']);
    const p = multipliersPayload(on({ windows: [win({ sources: ['gift_sub', 'chat'] as never })] }));
    expect(p.multipliers.windows[0]!.sources).toEqual(['chat']);
  });
});

describe('fattori', () => {
  it('da 1 a 10, virgola o punto, troncati a due decimali', () => {
    expect(parseFactor('1,5')).toBe(1.5);
    expect(parseFactor('2.239')).toBe(2.23);
    expect(parseFactor('10')).toBe(10);
    expect(parseFactor(1)).toBe(1);
    for (const bad of ['0.99', '10.01', '-2', 'abc', '', ' ', 'NaN', 'Infinity']) expect(parseFactor(bad), bad).toBeNull();
    expect(formatFactor(1.5)).toBe('×1,5');
    expect(formatFactor(3)).toBe('×3');
  });
});

describe('fuso locale del browser → ms UTC', () => {
  it('conversione e ritorno, ora solare e legale', () => {
    expect(localDateTimeToMs('2026-12-05T19:00')).toBe(Date.UTC(2026, 11, 5, 18));
    expect(localDateTimeToMs('2026-07-01T12:30')).toBe(Date.UTC(2026, 6, 1, 10, 30));
    expect(msToLocalDateTime(Date.UTC(2026, 11, 5, 18))).toBe('2026-12-05T19:00');
    for (const t of [Date.UTC(2026, 0, 1), Date.UTC(2026, 6, 15, 7, 45), Date.UTC(2026, 9, 25, 3)]) expect(localDateTimeToMs(msToLocalDateTime(t))).toBe(t);
  });

  it('date non valide, inesistenti o nel salto dell’ora legale', () => {
    for (const bad of ['', '2026-02-30T10:00', '2026-13-01T10:00', '2026-12-05T24:00', '2026-12-05T10:60', '05/12/2026 10:00', '2026-12-05', '2026-03-29T02:30', '1969-12-31T23:00']) {
      expect(localDateTimeToMs(bad), bad).toBeNull();
    }
    // Ora ripetuta d'autunno: vale la prima occorrenza (ora legale, UTC+2).
    expect(localDateTimeToMs('2026-10-25T02:30')).toBe(Date.UTC(2026, 9, 25, 0, 30));
  });
});

describe('finestre: creazione, modifica, eliminazione', () => {
  const draft = { ...EMPTY_WINDOW, name: '  Maratona ‮ di  Natale ', start: '2026-12-05T18:00', end: '2026-12-06T02:00', factor: '1,5', sources: ['raid' as const] };

  it('creazione: nome ripulito, date UTC, fattore numerico', () => {
    const r = windowFromDraft(draft);
    expect(r).toEqual({ window: { id: '', name: 'Maratona di Natale', start: Date.UTC(2026, 11, 5, 17), end: Date.UTC(2026, 11, 6, 1), factor: 1.5, sources: ['raid'] } });
  });

  it('errori della bozza', () => {
    expect(windowFromDraft({ ...draft, name: ' \u0000 ' })).toEqual({ error: 'Dai un nome alla finestra' });
    expect('error' in windowFromDraft({ ...draft, start: '2026-02-30T10:00' })).toBe(true);
    expect('error' in windowFromDraft({ ...draft, end: '' })).toBe(true);
    expect(windowFromDraft({ ...draft, end: draft.start })).toEqual({ error: 'La fine deve essere successiva all’inizio' });
    expect(windowFromDraft({ ...draft, factor: '11' })).toEqual({ error: 'Il fattore va da 1 a 10' });
    expect(windowFromDraft({ ...draft, factor: '0,5' })).toEqual({ error: 'Il fattore va da 1 a 10' });
  });

  it('aggiunta con id unico, modifica sul posto, eliminazione', () => {
    const a = upsertWindow([], (windowFromDraft(draft) as { window: MultiplierWindow }).window);
    if ('error' in a) throw new Error(a.error);
    const b = upsertWindow(a.windows, { ...a.windows[0]!, id: '', name: 'Seconda' });
    if ('error' in b) throw new Error(b.error);
    expect(b.windows.map((w) => w.id)).toEqual(['w1', 'w2']);
    // Riapertura in modifica: il ritorno alla bozza conserva tutti i valori.
    const reopened = draftFromWindow(b.windows[0]!);
    expect(reopened).toEqual({ id: 'w1', name: 'Maratona di Natale', start: '2026-12-05T18:00', end: '2026-12-06T02:00', factor: '1.5', sources: ['raid'] });
    const edited = windowFromDraft({ ...reopened, factor: '3', sources: [] });
    const c = upsertWindow(b.windows, (edited as { window: MultiplierWindow }).window);
    if ('error' in c) throw new Error(c.error);
    expect(c.windows).toHaveLength(2);
    expect(c.windows[0]).toMatchObject({ id: 'w1', factor: 3, sources: [] });
    expect(removeWindow(c.windows, 'w1').map((w) => w.id)).toEqual(['w2']);
    // Dopo un'eliminazione il nuovo id non collide.
    const d = upsertWindow(removeWindow(c.windows, 'w1'), { ...c.windows[0]!, id: '' });
    expect('windows' in d && d.windows.map((w) => w.id)).toEqual(['w2', 'w3']);
  });

  it('al massimo 20 finestre; la modifica di una esistente resta possibile', () => {
    let list: MultiplierWindow[] = [];
    for (let i = 0; i < MAX_WINDOWS; i++) {
      const r = upsertWindow(list, win({ id: '', name: `F${i}` }));
      if ('error' in r) throw new Error(r.error);
      list = r.windows;
    }
    expect(list).toHaveLength(20);
    expect(upsertWindow(list, win({ id: '', name: 'Ventunesima' }))).toEqual({ error: 'Al massimo 20 finestre' });
    const edit = upsertWindow(list, { ...list[5]!, factor: 4 });
    expect('windows' in edit && edit.windows[5]!.factor).toBe(4);
    expect(multipliersPayload(on({ windows: [...list, ...list] })).multipliers.windows).toHaveLength(20);
  });
});

describe('payload di salvataggio', () => {
  it('solo la sezione multipliers, ruoli a ×1 omessi', () => {
    const m = on({ maxMultiplier: 4, roles: { vip: 2, moderator: 1 }, windows: [win()] });
    const p = multipliersPayload(m);
    expect(Object.keys(p)).toEqual(['multipliers']);
    expect(p.multipliers).toEqual({ enabled: true, maxMultiplier: 4, roles: { vip: 2 }, windows: [win()] });
  });

  it('stato spento conservato', () => {
    expect(multipliersPayload(DEFAULT_COMMUNITY_SETTINGS.multipliers)).toEqual({ multipliers: { enabled: false, maxMultiplier: 3, roles: {}, windows: [] } });
  });
});

describe('anteprima', () => {
  it('spenti o default: ×1', () => {
    expect(previewFactor(DEFAULT_COMMUNITY_SETTINGS.multipliers, { roles: ['vip'], source: 'chat', at: T0 }).hundredths).toBe(100);
    expect(previewFactor(on({ enabled: false, roles: { vip: 5 }, windows: [win({ factor: 5 })] }), { roles: ['vip'], source: 'chat', at: T0 }).hundredths).toBe(100);
  });

  it('massimo tra i ruoli × massimo tra le finestre, limite globale', () => {
    const m = on({ maxMultiplier: 4, roles: { vip: 1.5, subscriber: 2 }, windows: [win({ factor: 1.5, name: 'A' }), win({ id: 'w2', factor: 1.8, name: 'B' }), win({ id: 'w3', factor: 9, name: 'Futura', start: T0 + HOUR, end: T0 + 2 * HOUR })] });
    expect(previewFactor(m, { roles: ['vip', 'subscriber'], source: 'chat', at: T0 })).toEqual({ hundredths: 360, role: 'subscriber', window: 'B', capped: false });
    expect(previewFactor({ ...m, maxMultiplier: 3 }, { roles: ['vip', 'subscriber'], source: 'chat', at: T0 })).toEqual({ hundredths: 300, role: 'subscriber', window: 'B', capped: true });
    // Follow e raid non portano ruoli: conta solo la finestra.
    expect(previewFactor(m, { roles: ['subscriber'], source: 'follow', at: T0 })).toMatchObject({ hundredths: 180, role: null });
    expect(previewPoints(5, { hundredths: 360, role: null, window: null, capped: false })).toBe(18);
  });

  it('confini e fonti della finestra', () => {
    const m = on({ windows: [win({ start: T0, end: T0 + HOUR, sources: ['raid'] })] });
    expect(previewFactor(m, { roles: [], source: 'raid', at: T0 }).hundredths).toBe(200);
    expect(previewFactor(m, { roles: [], source: 'raid', at: T0 + HOUR - 1 }).hundredths).toBe(200);
    expect(previewFactor(m, { roles: [], source: 'raid', at: T0 + HOUR }).hundredths).toBe(100);
    expect(previewFactor(m, { roles: [], source: 'raid', at: T0 - 1 }).hundredths).toBe(100);
    expect(previewFactor(m, { roles: [], source: 'chat', at: T0 }).hundredths).toBe(100);
    expect(previewFactor(m, { roles: [], source: 'bits' as never, at: T0 }).hundredths).toBe(100);
  });

  it('stesso fattore del motore del server su casi generati', () => {
    let x = 12345;
    const rnd = (n: number) => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0), x % n);
    const factors = [1, 1.01, 1.1, 1.25, 1.29, 1.5, 2, 2.5, 3.33, 7, 10];
    for (let i = 0; i < 500; i++) {
      const roles: MultiplierSettings['roles'] = {};
      for (const r of MULTIPLIER_ROLES) if (rnd(2)) roles[r] = factors[rnd(factors.length)]!;
      const windows = Array.from({ length: rnd(4) }, (_, j) => {
        const start = T0 + (rnd(5) - 2) * HOUR;
        return win({ id: `w${j}`, name: `W${j}`, start, end: start + (1 + rnd(3)) * HOUR, factor: factors[rnd(factors.length)]!, sources: MULTIPLIER_SOURCES.filter(() => rnd(2) === 1) });
      });
      const m = on({ enabled: rnd(5) > 0, maxMultiplier: factors[rnd(factors.length)]!, roles, windows });
      const source = MULTIPLIER_SOURCES[rnd(3)]!;
      const userRoles = MULTIPLIER_ROLES.filter(() => rnd(2) === 1) as MultiplierRole[];
      const at = T0 + (rnd(7) - 3) * HOUR + rnd(2) * (HOUR - 1);
      const type = source === 'chat' ? 'chat_message' : source;
      // Sul server i ruoli arrivano solo con i messaggi in chat.
      const server = multiplierFor({ type, receivedAt: new Date(at).toISOString(), data: source === 'chat' ? { roles: userRoles } : {} }, m);
      const ui = previewFactor(m, { roles: userRoles, source, at });
      expect(ui.hundredths, `caso ${i}`).toBe(server.hundredths);
    }
  });
});
