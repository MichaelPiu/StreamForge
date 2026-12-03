import { describe, expect, it } from 'vitest';
import { SE_STORE_MAX_BYTES, SE_STORE_MAX_KEYS, seStoreHandler } from '../src/se-store.ts';

// SR-09: l'archivio SE_API.store della pagina overlay accetta solo gli iframe dei widget del
// documento e limita chiavi e byte per livello.
function setup() {
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  const widgetA = { name: 'frame A' };
  const widgetB = { name: 'frame B' };
  const notified: string[] = [];
  const h = seStoreHandler({
    storage,
    frameLayer: (src) => (src === widgetA ? 'layerA' : src === widgetB ? 'layerB' : null),
    notify: (key) => notified.push(key),
  });
  const set = (source: unknown, key: string, value: unknown) => h({ source, data: { type: 'streamforge:store:set', key, value } });
  return { mem, widgetA, widgetB, notified, set };
}

describe('SR-09: archivio dei widget compatibili StreamElements', () => {
  it('messaggio da una finestra non registrata ignorato; da un widget accettato e inoltrato', () => {
    const t = setup();
    expect(t.set({ name: 'altra finestra' }, 'k', 1)).toBe('ignored');
    expect(t.set(null, 'k', 1)).toBe('ignored');
    expect(t.mem.size).toBe(0);
    expect(t.notified).toEqual([]);
    expect(t.set(t.widgetA, 'punteggio', { v: 3 })).toBe('ok');
    expect(t.mem.get('streamforge:se:punteggio')).toBe('{"v":3}');
    expect(t.notified).toEqual(['punteggio']);
  });

  it('chiave oltre il limite per livello rifiutata; aggiornare una chiave esistente resta possibile; altri livelli indipendenti', () => {
    const t = setup();
    for (let i = 0; i < SE_STORE_MAX_KEYS; i++) expect(t.set(t.widgetA, `k${i}`, i)).toBe('ok');
    expect(t.set(t.widgetA, 'unaInPiu', 1)).toBe('too_many_keys');
    expect(t.mem.has('streamforge:se:unaInPiu')).toBe(false);
    expect(t.set(t.widgetA, 'k5', 'nuovo')).toBe('ok');
    expect(t.set(t.widgetB, 'altroLivello', 1)).toBe('ok');
  });

  it('byte per livello limitati; valore troppo grande rifiutato (non troncato in JSON non valido)', () => {
    const t = setup();
    expect(t.set(t.widgetA, 'grande', 'x'.repeat(200_000))).toBe('too_large');
    expect(t.mem.has('streamforge:se:grande')).toBe(false);
    const chunk = 'y'.repeat(90_000);
    let ok = 0;
    for (let i = 0; i < 20; i++) if (t.set(t.widgetA, `c${i}`, chunk) === 'ok') ok++;
    expect(ok).toBe(Math.floor(SE_STORE_MAX_BYTES / (chunk.length + 2)));
    for (const [k, v] of t.mem) if (k.startsWith('streamforge:se:c')) expect(() => JSON.parse(v)).not.toThrow();
  });

  it('messaggi malformati ignorati', () => {
    const t = setup();
    const h = seStoreHandler({ storage: null, frameLayer: () => 'l', notify: () => {} });
    for (const data of [null, 'testo', { type: 'altro' }, { type: 'streamforge:store:set', key: 'a b' }, { type: 'streamforge:store:set', key: 'x'.repeat(65) }, { type: 'streamforge:store:set', key: 1 }])
      expect(h({ source: t.widgetA, data })).toBe('ignored');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(h({ source: t.widgetA, data: { type: 'streamforge:store:set', key: 'c', value: cyclic } })).toBe('ignored');
  });
});
