import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OVERLAY_PROTOCOL_VERSION, v020Losses, type Layer, type OverlayDoc, type OverlayDto } from '@streamforge/shared';
import { TEMPLATES } from '../../../packages/overlay-runtime/src/templates/index.ts';
import { compileKeyframes, resolveKeyframes } from '../../../packages/overlay-runtime/src/keyframes.ts';
import { loopFrames, OVERLAY_LOOPS } from '../../../packages/overlay-runtime/src/anim.ts';
import { buildFrameHtml } from '../../../packages/overlay-runtime/src/custom-frame.ts';
import { cleanDoc } from '../src/modules/overlays/doc-validate.ts';
import { seWarnings } from '../src/modules/overlays/packages.ts';
import { readZip } from '../src/core/zip.ts';
import { cleanDoc as cleanDoc020 } from './fixtures/v020-doc-validate.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer } from './helpers.ts';

// M5 — formato degli overlay: fotogrammi chiave, nuovi widget e opzioni, compatibilità con la 0.2.0
// (decisione C2: nessuna perdita silenziosa), estensioni dello shim StreamElements (C8).

const base = TEMPLATES[0]!.build();
const layerOf = (over: Partial<Layer>): Layer => ({ ...JSON.parse(JSON.stringify(base.layers[0]!)), id: 'x1', name: 'X', kind: 'shape', ...over }) as Layer;

/** Documento che usa ogni funzione nuova di M5. */
export function allM5Doc(): OverlayDoc {
  const d = JSON.parse(JSON.stringify(base)) as OverlayDoc;
  const anim = d.layers[0]!.anim;
  d.layers.push(
    layerOf({ id: 'kf', name: 'Fotogrammi', keyframes: [{ at: 0, x: 0, opacity: 0 }, { at: 400, x: 120, easing: 'cubic-bezier(.2,.8,.2,1)' }, { at: 1200, x: 0, scale: 1.4, rotation: 20, opacity: 1, easing: 'steps(4, end)' }], keyframesLoop: true }),
    layerOf({ id: 'gl', name: 'Vetro', anim: { ...anim, loop: { preset: 'glass-reflection', durationMs: 4000, delayMs: 0, intensity: 1 } } }),
    layerOf({ id: 'ts', name: 'Supporter', kind: 'widget', widget: { type: 'top-supporters', period: 'week', max: 5, animate: 'none' } }),
    layerOf({ id: 'sl', name: 'Social', kind: 'widget', widget: { type: 'social-links', max: 4 } }),
    layerOf({ id: 'gs', name: 'Obiettivo', kind: 'widget', widget: { type: 'goal', goalId: '01GOALSTUDIO0000000000000A', animate: 'count-up' } }),
  );
  return d;
}

describe('fotogrammi chiave (runtime)', () => {
  it('valori mancanti interpolati o tenuti; offset, andamenti, ripetizione e velocità', () => {
    const r = resolveKeyframes([{ at: 0, x: 0 }, { at: 500, y: 10 }, { at: 1000, x: 100, y: 30 }]);
    expect(r[1]).toMatchObject({ at: 500, x: 50, y: 10, scale: 1, rotation: 0, opacity: 1 });
    expect(r[0]).toMatchObject({ y: 10 });
    const c = compileKeyframes({ keyframes: [{ at: 200, opacity: 0, easing: 'ease-in' }, { at: 1000, opacity: 1 }], rotation: 10, opacity: 0.5, keyframesLoop: true }, 2)!;
    expect(c.duration).toBe(500);
    expect(c.iterations).toBe(Infinity);
    expect(c.frames[0]).toMatchObject({ offset: 0, opacity: 0 });
    expect(c.frames[1]).toMatchObject({ offset: 0.2, easing: 'ease-in', opacity: 0 });
    expect(c.frames.at(-1)).toMatchObject({ offset: 1, opacity: 0.5, transform: 'translate(0px, 0px) rotate(10deg) scale(1)' });
    expect(compileKeyframes({ keyframes: [{ at: 0, x: 1 }], rotation: 0, opacity: 1 })).toBeNull();
    expect(compileKeyframes({ keyframes: [], rotation: 0, opacity: 1 })).toBeNull();
  });

  it('glass-reflection è un effetto di permanenza sovrapposto (CSS, nessun fotogramma sul contenuto)', () => {
    expect(OVERLAY_LOOPS.has('glass-reflection')).toBe(true);
    expect(loopFrames('glass-reflection', 1)).toEqual([]);
  });
});

describe('validazione dei campi M5', () => {
  it('fotogrammi: limitati, ordinati, un solo fotogramma per istante, andamenti solo da elenco chiuso', () => {
    const d = cleanDoc({
      ...base,
      layers: [
        layerOf({
          keyframes: [
            { at: 900, x: 99_999, easing: 'url(javascript:alert(1))' },
            { at: 100, opacity: 7, easing: 'var(--x)' },
            { at: 100, opacity: 0.5 },
            { at: -50, scale: -2, rotation: 99_999, easing: 'ease-out' },
            { at: 'x', x: 1 },
            ...Array.from({ length: 40 }, (_, i) => ({ at: 2000 + i, x: i })),
          ] as never,
          keyframesLoop: true,
        }),
      ],
    } as OverlayDoc);
    const k = d.layers[0]!.keyframes!;
    expect(k.length).toBeLessThanOrEqual(32);
    expect(k[0]).toEqual({ at: 0, scale: 0, rotation: 3600, easing: 'ease-out' });
    expect(k[1]).toEqual({ at: 100, opacity: 1 });
    expect(k.find((f) => f.at === 900)).toEqual({ at: 900, x: 10_000 });
    expect(k.every((f, i) => i === 0 || f.at > k[i - 1]!.at)).toBe(true);
    expect(d.layers[0]!.keyframesLoop).toBe(true);
    const plain = cleanDoc({ ...base, layers: [layerOf({ keyframesLoop: true })] } as OverlayDoc);
    expect(plain.layers[0]!.keyframes).toBeUndefined();
    expect(plain.layers[0]!.keyframesLoop).toBeUndefined();
  });

  it('nuovi widget e opzioni conservati; valori non validi scartati', () => {
    const d = cleanDoc(allM5Doc());
    const by = (id: string) => d.layers.find((l) => l.id === id)!;
    expect(by('ts').widget).toEqual({ type: 'top-supporters', period: 'week', max: 5, animate: 'none' });
    expect(by('sl').widget).toEqual({ type: 'social-links', max: 4 });
    expect(by('gs').widget).toMatchObject({ type: 'goal', goalId: '01GOALSTUDIO0000000000000A', animate: 'count-up' });
    expect(by('gl').anim.loop.preset).toBe('glass-reflection');
    const bad = cleanDoc({ ...base, layers: [layerOf({ kind: 'widget', widget: { type: 'goal', goalId: '../x', animate: 'boom', period: 'year' } as never })] } as OverlayDoc);
    expect(bad.layers[0]!.widget).toEqual({ type: 'goal' });
  });
});

/** Livelli che la 0.2.0 vedrebbe diversi dalla 0.3.0 (confronto dei due validatori). */
function changedIn020(doc: OverlayDoc): Set<string> {
  const now = cleanDoc(doc);
  const old = cleanDoc020(doc);
  const out = new Set<string>();
  const index = (ls: Layer[], m = new Map<string, Layer>()) => {
    for (const l of ls) {
      m.set(l.id, l);
      if (l.children) index(l.children, m);
    }
    return m;
  };
  const a = index(now.layers);
  const b = index(old.layers);
  for (const [id, l] of a) {
    const strip = (x: Layer | undefined) => (x ? JSON.stringify({ ...x, children: undefined }) : '');
    if (strip(l) !== strip(b.get(id))) out.add(l.name || l.id);
  }
  return out;
}

describe('compatibilità con la 0.2.0 (validatore reale della 0.2.0)', () => {
  it('un documento con tutte le funzioni M5 si importa nella 0.2.0 senza errori; ogni differenza è dichiarata', () => {
    const doc = allM5Doc();
    expect(() => cleanDoc020(doc)).not.toThrow();
    const changed = changedIn020(doc);
    const declared = new Set(v020Losses([doc]).flatMap((l) => l.layers));
    expect([...changed].sort()).toEqual(['Fotogrammi', 'Obiettivo', 'Social', 'Supporter', 'Vetro']);
    for (const name of changed) expect(declared.has(name), name).toBe(true);
    expect(v020Losses([doc]).map((l) => l.feature).sort()).toEqual(['animate-none', 'glass-reflection', 'goal-studio', 'keyframes', 'social-links', 'top-supporters']);
  });

  it('ogni template: nessuna differenza non dichiarata tra 0.2.0 e 0.3.0', () => {
    for (const t of TEMPLATES) {
      const doc = t.build();
      const changed = changedIn020(doc);
      const declared = new Set(v020Losses([doc]).flatMap((l) => l.layers));
      for (const name of changed) expect(declared.has(name), `${t.meta.id}: ${name}`).toBe(true);
    }
  });
});

describe('estensioni dello shim StreamElements (C8)', () => {
  it('la pagina del widget gestisce widget-button, event:skip e bot:counter; gli altri restano dichiarati non supportati', () => {
    const html = buildFrameHtml({ code: { html: '', css: '', js: '', compat: 'streamelements', fields: { go: { type: 'button', label: 'Vai', value: 'ok' } } }, packageBase: null, allowHosts: [], nonce: 'n' });
    for (const s of ["listener:'widget-button'", "listener:'event:skip'", "listener:'bot:counter'", "streamforge:widget-button", "streamforge:skip"]) expect(html).toContain(s);
    const w = seWarnings({ html: '', js: "if(obj.detail.listener==='delete-messages'||obj.detail.listener==='bot:counter'||obj.detail.listener==='event:skip'||obj.detail.listener==='widget-button'||l==='alertService:toggleSound'){}", fields: {} });
    expect(w.some((x) => x.includes('delete-message'))).toBe(true);
    expect(w.some((x) => x.includes('alertService:toggleSound'))).toBe(true);
    expect(w.some((x) => x.startsWith('bot:counter'))).toBe(true);
    expect(w.some((x) => x.startsWith('event:skip'))).toBe(true);
    expect(w.some((x) => x.startsWith('widget-button'))).toBe(true);
  });
});

describe('esportazione e controlli dal vivo (server)', () => {
  let s: TestServer;
  let sess: Session;
  beforeAll(async () => {
    s = await startServer();
    sess = await login(s.base);
  });
  afterAll(async () => {
    await s.close();
    cleanup(s.dataDir);
  });
  const create = async (name: string, doc: OverlayDoc) => {
    const r = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/studio/overlays', { name, mode: 'studio', templateId: TEMPLATES[0]!.meta.id });
    expect(r.status).toBe(201);
    expect((await call(s.base, sess, 'PUT', `/api/v1/studio/overlays/${r.body.id}/doc`, { doc })).status).toBe(200);
    return r.body.id;
  };
  const exportRaw = (body: Record<string, unknown>) => fetch(`${s.base}/api/v1/studio/export`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'P', author: 'T', license: 'CC0-1.0', version: '1.0.0', ...body }) });
  const upload = async (data: Buffer) => {
    const res = await fetch(`${s.base}/api/v1/studio/import?name=p.sf-overlay`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' }, body: data });
    return (await res.json()) as { packageId: string };
  };
  const roundTrip = async (ids: string[], ack: boolean) => {
    const exp = await exportRaw({ overlayIds: ids, ...(ack ? { acknowledgeLosses: true } : {}) });
    expect(exp.status).toBe(200);
    const zip = Buffer.from(await exp.arrayBuffer());
    const { packageId } = await upload(zip);
    await call(s.base, sess, 'POST', `/api/v1/studio/packages/${packageId}/review`, { status: 'approved', grantedHosts: [] });
    const inst = await call<{ overlays: string[] }>(s.base, sess, 'POST', `/api/v1/studio/packages/${packageId}/install`);
    expect(inst.status).toBe(201);
    return { zip, overlays: inst.body.overlays };
  };

  it('funzioni M5: esportazione bloccata senza conferma, poi round-trip identico e manifest con la compatibilità', async () => {
    const id = await create('Tutto M5', allM5Doc());
    const saved = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${id}`)).body.doc;
    const check = await call<{ losses: { feature: string }[] }>(s.base, sess, 'POST', '/api/v1/studio/export/check', { overlayIds: [id] });
    expect(check.body.losses.map((l) => l.feature).sort()).toEqual(['animate-none', 'glass-reflection', 'goal-studio', 'keyframes', 'social-links', 'top-supporters']);
    const blocked = await exportRaw({ overlayIds: [id] });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { error: string; losses: unknown[] }).losses).toHaveLength(6);
    const { zip, overlays } = await roundTrip([id], true);
    const manifest = JSON.parse(readZip(zip).find((e) => e.path === 'manifest.json')!.data.toString()) as { formatVersion: number; compatibility?: { fullFidelityFrom: string; lossesIn020: unknown[] } };
    expect(manifest.formatVersion).toBe(1); // la 0.2.0 continua a importarlo
    expect(manifest.compatibility?.fullFidelityFrom).toBe('0.3.0');
    expect(manifest.compatibility?.lossesIn020).toHaveLength(6);
    const back = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${overlays[0]}`)).body.doc;
    expect(back).toEqual(saved);
    const audit = s.sf.ctx.db.get<{ details: string }>("SELECT details FROM audit_log WHERE action = 'overlay.export' ORDER BY rowid DESC LIMIT 1")!;
    expect(JSON.parse(audit.details).v020Losses).toHaveLength(6);
  });

  it('ogni template: round-trip .sf-overlay identico, senza conferma (nessuna funzione M5 nei template della 0.2.0)', async () => {
    for (const t of TEMPLATES) {
      const id = await create(t.meta.id, t.build());
      const saved = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${id}`)).body.doc;
      const needsAck = v020Losses([saved]).length > 0;
      const { overlays } = await roundTrip([id], needsAck);
      const back = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${overlays[0]}`)).body.doc;
      expect(back, t.meta.id).toEqual(saved);
    }
  }, 120_000);

  it('controlli dal vivo: «salta alert» e pulsanti dei widget solo per campi dichiarati "button"', async () => {
    const doc = JSON.parse(JSON.stringify(base)) as OverlayDoc;
    doc.layers.push(layerOf({ id: 'se1', name: 'Widget', kind: 'custom', custom: { html: '<p>x</p>', css: '', js: '', compat: 'streamelements', fields: { go: { type: 'button', label: 'Vai', value: 'ok' }, txt: { type: 'text', value: 'a' } } } }));
    const id = await create('Controlli', doc);
    const list = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
    const o = list.body.find((x) => x.id === id)!;
    const client = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
    await client.opened();
    client.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token: o.url!.split('/').pop()!, lastSeq: null });
    await client.waitFor((x) => x.messages.some((m) => m.type === 'config'));
    const skip = await call<{ delivered: boolean }>(s.base, sess, 'POST', `/api/v1/studio/overlays/${id}/control`, { op: 'skip' });
    expect(skip.status).toBe(200);
    const btn = await call(s.base, sess, 'POST', `/api/v1/studio/overlays/${id}/control`, { op: 'widget-button', layerId: 'se1', field: 'go' });
    expect(btn.status).toBe(200);
    expect((await call(s.base, sess, 'POST', `/api/v1/studio/overlays/${id}/control`, { op: 'widget-button', layerId: 'se1', field: 'txt' })).status).toBe(404);
    expect((await call(s.base, sess, 'POST', `/api/v1/studio/overlays/${id}/control`, { op: 'widget-button', layerId: 'nope', field: 'go' })).status).toBe(404);
    const ctl = (op: string) => (x: RawOverlayClient) => x.messages.some((m) => m.type === 'event' && (m.payload as { control?: { op: string } }).control?.op === op);
    await client.waitFor(ctl('skip'));
    await client.waitFor(ctl('widget-button'));
    client.close();
  });
});
