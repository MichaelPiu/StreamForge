import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Layer, OverlayState } from '@streamforge/shared';
import { PREVIEW_STATE, SAMPLE_COMMUNITY } from '../src/doc.ts';
import { createWidget } from '../src/widgets.ts';

// Widget della Community con un DOM minimo: contenuto e aggiornamenti. Aspetto e caratteri sono nelle prove nel browser.

class FakeEl {
  className = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  kids: FakeEl[] = [];
  own = '';
  replaced = 0;
  append(...k: FakeEl[]) { this.kids.push(...k); }
  replaceChildren(...k: FakeEl[]) { this.kids = k; this.replaced++; }
  remove() { this.kids = []; }
  get firstChild() { return this.kids[0] ?? null; }
  set textContent(t: string) { this.own = t; this.kids = []; }
  get textContent(): string { return this.own + this.kids.map((k) => k.textContent).join('|'); }
}
beforeEach(() => void vi.stubGlobal('document', { createElement: () => new FakeEl() }));
afterEach(() => void vi.unstubAllGlobals());

const mount = (widget: Layer['widget'], state: OverlayState) => {
  const host = new FakeEl();
  const w = createWidget(host as unknown as HTMLElement, { style: {}, widget } as Layer, state, { animate: false });
  return { host, w, text: () => host.textContent };
};
const base = (community?: OverlayState['community']): OverlayState => ({ ...PREVIEW_STATE, community });

describe('widget della Community', () => {
  it('anteprima con dati d’esempio: riscatti con esito, saldo e oggetti', () => {
    const r = mount({ type: 'redemptions', max: 5 }, PREVIEW_STATE).text();
    for (const t of ['NovaRay', 'consegnato', 'avviato', 'non consegnato', 'in elaborazione']) expect(r).toContain(t);
    expect(r).not.toMatch(/Twitch|completat/i);
    expect(mount({ type: 'points-balance' }, PREVIEW_STATE).text()).toBe('NovaRay|4820 punti');
    const items = mount({ type: 'inventory-drops', max: 2 }, PREVIEW_STATE).text();
    expect(items).toContain('1 × Chiave dorata');
    expect(items).toContain('3 × Pozione');
    expect(items).not.toContain('Mappa');
  });

  it('modulo spento o nessun dato: «—», senza errori', () => {
    for (const type of ['redemptions', 'points-balance', 'inventory-drops'] as const)
      for (const c of [undefined, { currency: 'punti', redemptions: [], balances: [] }]) expect(mount({ type }, base(c)).text().replaceAll('|', ''), type).toBe('—');
  });

  it('saldo: solo l’utente configurato; senza utente «—», anche se altri saldi ci sono', () => {
    const c = { ...SAMPLE_COMMUNITY, balances: [{ user: 'twitch:zoe', displayName: 'Zoe', points: 7 }] };
    const of = (user?: string) => mount({ type: 'points-balance', user }, base(c)).text();
    expect([of('twitch:Zoe'), of('twitch:altro'), of()]).toEqual(['Zoe|7 punti', '|—', '|—']);
  });

  it('dopo una riconnessione lo stesso stato non ridisegna; uno nuovo sostituisce, senza doppioni', () => {
    const t = mount({ type: 'redemptions', max: 1 }, base(SAMPLE_COMMUNITY));
    const list = t.host.kids[0]!.kids[0]!;
    const drawn = list.replaced;
    t.w.state(base(structuredClone(SAMPLE_COMMUNITY)));
    expect(list.replaced).toBe(drawn);
    t.w.state(base({ ...SAMPLE_COMMUNITY, redemptions: [{ ...SAMPLE_COMMUNITY.redemptions[0]!, displayName: 'Nuova' }, ...SAMPLE_COMMUNITY.redemptions] }));
    expect(t.text()).toContain('Nuova');
    expect(t.text()).not.toContain('NovaRay');
    t.w.state(base(undefined));
    expect(t.text()).not.toContain('Nuova');
  });
});
