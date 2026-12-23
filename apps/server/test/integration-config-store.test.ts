import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IntegrationConfigStore } from '../src/integrations/config-store.ts';
import { type TestServer, cleanup, startServer } from './helpers.ts';
import { failWrite } from './twitch-oauth-fixtures.ts';

// Step 4.6.2c.1c — `IntegrationConfigStore.transaction` con store, cifratura e SQLite reali; valori fittizi.
let srv: TestServer;
let cfg: IntegrationConfigStore;
const open = async (dataDir?: string) => {
  srv = await startServer({ dataDir, env: {} });
  cfg = srv.sf.modules.integrations.config;
};
beforeEach(() => open());
afterEach(async () => {
  await srv.close();
  cleanup(srv.dataDir);
});

const save = (v: string) => {
  cfg.setSecret('x', 'access', `${v}-access`);
  cfg.setSecret('x', 'refresh', `${v}-refresh`);
  cfg.set('x', { account: v });
};
const state = () => [cfg.get('x', { account: '' }).account, cfg.secret('x', 'access'), cfg.secret('x', 'refresh')];
const of = (v: string) => [v, `${v}-access`, `${v}-refresh`];
const pause = () => new Promise<void>((r) => setImmediate(r));

describe('IntegrationConfigStore.transaction', () => {
  it('salva tutto, restituisce il valore e resta coerente dopo la riapertura del database', async () => {
    expect(cfg.transaction(() => { save('A'); return { n: 7 }; })).toEqual({ n: 7 });
    expect(cfg.transaction(() => undefined)).toBeUndefined();
    expect(state()).toEqual(of('A'));
    const { dataDir } = srv;
    await srv.close();
    await open(dataDir);
    expect(state()).toEqual(of('A'));
  });

  it('errore della callback: propagato identico, nessuna scrittura; poi si può riprovare', () => {
    save('A');
    const boom = new Error('boom');
    let caught: unknown;
    try {
      cfg.transaction(() => { save('B'); cfg.clear('y'); throw boom; });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(boom);
    expect(state()).toEqual(of('A'));
    cfg.transaction(() => save('B'));
    expect(state()).toEqual(of('B'));
  });

  it('guasto a una qualunque delle scritture, anche di cancellazione: resta lo stato precedente', () => {
    save('A');
    for (const k of [1, 2, 3]) {
      const restore = failWrite(srv.sf.ctx.db, k);
      expect(() => cfg.transaction(() => save('B')), `salvataggio ${k}`).toThrow('guasto simulato');
      restore();
      expect(state()).toEqual(of('A'));
      const again = failWrite(srv.sf.ctx.db, k);
      expect(() => cfg.transaction(() => { cfg.setSecret('x', 'access', null); cfg.setSecret('x', 'refresh', null); cfg.set('x', { account: '' }); }), `cancellazione ${k}`).toThrow('guasto simulato');
      again();
      expect(state()).toEqual(of('A'));
    }
    expect(srv.sf.ctx.db.health.state).toBe('ok');
  });

  it('annidata: un errore interno gestito annulla solo il livello interno, uno esterno annulla tutto', () => {
    cfg.transaction(() => {
      save('A');
      expect(() => cfg.transaction(() => { save('B'); throw new Error('interno'); })).toThrow('interno');
      expect(cfg.transaction(() => { cfg.set('y', { v: 1 }); return 'ok'; })).toBe('ok');
      cfg.set('z', { v: 2 }); // chiuso il livello interno, quello esterno scrive ancora
    });
    expect([state(), cfg.get('y', { v: 0 }).v, cfg.get('z', { v: 0 }).v]).toEqual([of('A'), 1, 2]);
    expect(() => cfg.transaction(() => { cfg.transaction(() => save('C')); throw new Error('esterno'); })).toThrow('esterno');
    expect(state()).toEqual(of('A'));
  });

  it('callback asincrona: rifiutata senza eseguirla', async () => {
    save('A');
    let ran = false;
    // @ts-expect-error il tipo non ammette una Promise
    expect(() => cfg.transaction(async () => { ran = true; save('B'); })).toThrow('solo callback sincrone');
    await pause();
    expect([ran, ...state()]).toEqual([false, ...of('A')]);
  });

  it('callback che restituisce una Promise: annullata, e ciò che ha avviato non scrive più', async () => {
    save('A');
    let late: unknown = null;
    const work = async () => {
      cfg.setSecret('x', 'access', 'prima');
      await pause();
      try {
        cfg.set('x', { account: 'dopo' });
      } catch (e) {
        late = e;
        throw e;
      }
    };
    // @ts-expect-error il tipo non ammette una Promise
    expect(() => cfg.transaction(() => work())).toThrow('solo callback sincrone');
    expect(state()).toEqual(of('A'));
    // stessa regola se la Promise non viene restituita: la parte sincrona è salvata, il resto non può aggiungersi dopo
    let ignored: Promise<void> | undefined;
    cfg.transaction(() => { ignored = work(); });
    await expect(ignored).rejects.toThrow('già conclusa');
    await pause();
    expect(late).toBeInstanceOf(Error);
    expect(state()).toEqual(['A', 'prima', 'A-refresh']);
    cfg.set('x', { account: 'fuori' }); // chi scrive fuori dalla transazione non è toccato
    expect(state()[0]).toBe('fuori');
  });

  it('OBS e YouTube: salvataggi e letture come prima', () => {
    const { obs } = srv.sf.modules.integrations;
    obs.save({ host: '127.0.0.1', port: 4455, enabled: false, password: 'segreta' });
    expect([cfg.get('obs', { port: 0 }).port, cfg.secret('obs', 'password')]).toEqual([4455, 'segreta']);
    cfg.setSecret('youtube', 'refresh', 'yt');
    cfg.clear('obs');
    expect([cfg.secret('obs', 'password'), cfg.secret('youtube', 'refresh')]).toEqual([null, 'yt']);
  });
});
