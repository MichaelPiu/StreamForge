import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENTER_PRESETS, LOOP_PRESETS, OVERLAY_PROTOCOL_VERSION, STYLE_LABELS, CATEGORY_LABELS, type OverlayDoc, type OverlayDto, type OverlayServerMessage } from '@streamforge/shared';
import { TEMPLATES } from '../../../packages/overlay-runtime/src/templates/index.ts';
import { enterFrames, exitFrames, loopFrames } from '../../../packages/overlay-runtime/src/anim.ts';
import { fillText, SAMPLE_EVENTS, SAMPLE_STATE } from '../../../packages/overlay-runtime/src/doc.ts';
import { frameCsp } from '../../../packages/overlay-runtime/src/custom-frame.ts';
import { cleanDoc } from '../src/modules/overlays/doc-validate.ts';
import { readZip, writeZip } from '../src/core/zip.ts';
import { FILE_CSP, isDocumentMime } from '../src/modules/overlays/studio.ts';
import { RawOverlayClient, type Session, type TestServer, call, cleanup, login, startServer, testEvent } from './helpers.ts';

let s: TestServer;
let sess: Session;

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a50000000049454e44ae426082', 'hex');

async function upload(path: string, data: Buffer) {
  const res = await fetch(`${s.base}${path}`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' }, body: data });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function create(body: Record<string, unknown>) {
  const r = await call<{ id: string }>(s.base, sess, 'POST', '/api/v1/studio/overlays', body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const list = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
  return list.body.find((o) => o.id === r.body.id)!;
}
const tokenOf = (url: string) => url.split('/').pop()!;

beforeAll(async () => {
  s = await startServer();
  sess = await login(s.base);
});
afterAll(async () => {
  await s.close();
  cleanup(s.dataDir);
});

describe('libreria dei template', () => {
  it('almeno 30 template, tutti i 20 stili e tutte le tipologie richieste', () => {
    expect(TEMPLATES.length).toBeGreaterThanOrEqual(30);
    expect(new Set(TEMPLATES.map((t) => t.meta.style))).toEqual(new Set(Object.keys(STYLE_LABELS)));
    const cats = new Set(TEMPLATES.map((t) => t.meta.category));
    for (const c of Object.keys(CATEGORY_LABELS)) expect(cats.has(c as never), c).toBe(true);
    expect(new Set(TEMPLATES.map((t) => t.meta.id)).size).toBe(TEMPLATES.length);
  });

  it('nessun duplicato “ricolorato”: ogni template ha una struttura di livelli diversa', () => {
    const shape = (d: OverlayDoc) => JSON.stringify(d.layers.map(function sig(l): unknown {
      return [l.kind, Math.round(l.w / 10), Math.round(l.h / 10), l.anim.enter.preset, l.children?.map(sig)];
    }));
    const shapes = TEMPLATES.map((t) => shape(t.build()));
    expect(new Set(shapes).size).toBe(TEMPLATES.length);
  });

  it('ogni template supera la validazione del server senza perdere livelli', () => {
    for (const t of TEMPLATES) {
      const d = t.build();
      const c = cleanDoc(d);
      const count = (ls: OverlayDoc['layers']): number => ls.reduce((n, l) => n + 1 + count(l.children ?? []), 0);
      expect(count(c.layers), t.meta.id).toBe(count(d.layers));
      expect(c.width, t.meta.id).toBe(t.meta.aspect === '9:16' ? 1080 : t.meta.aspect === '1:1' ? 1080 : 1920);
    }
  });

  it('tutte le animazioni producono fotogrammi validi (entrata, permanenza, uscita)', () => {
    for (const p of ENTER_PRESETS) {
      for (const k of [0, 1, 2]) {
        expect(Array.isArray(enterFrames(p, k)), p).toBe(true);
        expect(Array.isArray(exitFrames(p, k)), p).toBe(true);
      }
    }
    for (const p of LOOP_PRESETS) expect(Array.isArray(loopFrames(p, 1)), p).toBe(true);
    for (const f of enterFrames('spring-pop', 1)) expect(f.offset === undefined || (Number(f.offset) >= 0 && Number(f.offset) <= 1)).toBe(true);
  });

  it('segnaposti dei testi con dati d’esempio', () => {
    expect(fillText('{{label}} · {{user}} {{amount}} {{months}} {{var.nowPlaying}} {{session.follows}}', { event: SAMPLE_EVENTS.resub, state: SAMPLE_STATE })).toBe('Rinnovo abbonamento · LunaByte  12 Neon Horizon — Synth Trail 37');
    expect(fillText('{{amount}}', { event: SAMPLE_EVENTS.donation })).toMatch(/25,00/);
  });
});

describe('overlay dello studio', () => {
  it('crea da template, salva il documento e lo invia subito alla Browser Source', async () => {
    const o = await create({ name: 'Glass', mode: 'studio', templateId: 'liquid-glass-follow' });
    expect(o.mode).toBe('studio');
    const c = new RawOverlayClient(`${s.wsBase}/ws/overlay`);
    await c.opened();
    c.send({ type: 'hello', protocol: OVERLAY_PROTOCOL_VERSION, token: tokenOf(o.url!), lastSeq: null });
    await c.waitFor((x) => x.messages.some((m) => m.type === 'config'));
    const cfg = c.messages.find((m) => m.type === 'config') as Extract<OverlayServerMessage, { type: 'config' }>;
    expect(cfg.mode).toBe('studio');
    expect(cfg.doc?.layers.length).toBeGreaterThan(0);

    const info = await call<{ doc: OverlayDoc; revision: number }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${o.id}`);
    const doc = { ...info.body.doc, alertDurationMs: 3333 };
    const put = await call<{ revision: number }>(s.base, sess, 'PUT', `/api/v1/studio/overlays/${o.id}/doc`, { doc, revision: info.body.revision });
    expect(put.status).toBe(200);
    await c.waitFor((x) => x.messages.filter((m) => m.type === 'config').length === 2);
    expect((c.messages.filter((m) => m.type === 'config').pop() as Extract<OverlayServerMessage, { type: 'config' }>).doc?.alertDurationMs).toBe(3333);
    // Modifica concorrente con una revisione vecchia: rifiutata, niente sovrascritture silenziose.
    expect((await call(s.base, sess, 'PUT', `/api/v1/studio/overlays/${o.id}/doc`, { doc, revision: info.body.revision })).status).toBe(409);

    // Gli eventi arrivano agli overlay dello studio; i widget ricevono lo stato aggiornato.
    await call(s.base, sess, 'POST', '/api/v1/events/test', testEvent({ type: 'follow', displayName: 'Nuovo' }));
    await c.waitFor((x) => x.events().some((e) => e.payload.displayName === 'Nuovo') && x.messages.some((m) => m.type === 'state'));
    // Test del singolo overlay: alert senza passare dall'event log.
    const t = await call<{ delivered: number }>(s.base, sess, 'POST', `/api/v1/studio/overlays/${o.id}/test`, { type: 'sub', displayName: 'Solo qui', extra: { months: 3 } });
    expect(t.body.delivered).toBe(1);
    await c.waitFor((x) => x.messages.some((m) => m.type === 'event' && m.payload.type === 'sf.alert'));
    c.close();
  });

  it('risorse: tipo verificato dal contenuto, deduplicazione, accesso solo con token valido', async () => {
    const bad = await upload('/api/v1/studio/assets?name=finto.png', Buffer.from('<html><script>x</script></html>'));
    expect(bad.status).toBe(400);
    const exe = await upload('/api/v1/studio/assets?name=virus.exe', Buffer.from('MZ....'));
    expect(exe.status).toBe(400);
    const ok = await upload('/api/v1/studio/assets?name=punto.png', PNG);
    expect(ok.status).toBe(201);
    const again = await upload('/api/v1/studio/assets?name=altro-nome.png', PNG);
    expect(again.status).toBe(200);
    const id = (ok.body.asset as { id: string }).id;
    expect((again.body.asset as { id: string }).id).toBe(id);
    const o = await create({ name: 'Con immagine', mode: 'studio' });
    const media = await fetch(`${s.base}/overlay/media/${tokenOf(o.url!)}/${id}`);
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('image/png');
    expect(media.headers.get('content-security-policy')).toContain('sandbox');
    expect(media.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(`${s.base}/overlay/media/${'x'.repeat(43)}/${id}`)).status).toBe(404);
    expect((await fetch(`${s.base}/api/v1/studio/assets/${id}/raw`)).status).toBe(401);
    expect((await fetch(`${s.base}/api/v1/studio/assets?name=x.png`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: PNG })).status).toBe(401);
  });

  it('export .sf-overlay → import → revisione → installazione: documento identico', async () => {
    const asset = (await upload('/api/v1/studio/assets?name=logo.png', PNG)).body.asset as { id: string };
    const src = await create({ name: 'Da esportare', mode: 'studio', templateId: 'neon-sign-follow' });
    const info = await call<{ doc: OverlayDoc; revision: number }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${src.id}`);
    const doc = { ...info.body.doc, layers: [...info.body.doc.layers, { id: 'logo1', name: 'Logo', kind: 'image', x: 10, y: 10, w: 100, h: 100, rotation: 15, opacity: 0.8, visible: true, locked: false, style: { objectFit: 'contain' }, anim: info.body.doc.layers[0]!.anim, bind: { show: 'always', events: [] }, src: `asset:${asset.id}` }], variables: [{ key: 'v', label: 'V', type: 'text', value: 'ciao' }] } as OverlayDoc;
    await call(s.base, sess, 'PUT', `/api/v1/studio/overlays/${src.id}/doc`, { doc });
    const saved = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${src.id}`)).body.doc;

    const exp = await fetch(`${s.base}/api/v1/studio/export`, { method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ overlayIds: [src.id], name: 'Pacchetto test', author: 'Tester', license: 'CC-BY-4.0', version: '1.2.3' }) });
    expect(exp.status).toBe(200);
    const zip = Buffer.from(await exp.arrayBuffer());
    const entries = readZip(zip);
    const manifest = JSON.parse(entries.find((e) => e.path === 'manifest.json')!.data.toString()) as { format: string; assets: { sha256: string }[]; license: string };
    expect(manifest.format).toBe('streamforge.sf-overlay');
    expect(manifest.license).toBe('CC-BY-4.0');
    expect(manifest.assets).toHaveLength(1);

    const imp = await upload('/api/v1/studio/import?name=pacchetto.sf-overlay', zip);
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    const pid = imp.body.packageId as string;
    // Prima dell'approvazione non si installa.
    expect((await call(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/install`)).status).toBe(409);
    await call(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/review`, { status: 'approved', grantedHosts: [] });
    const inst = await call<{ overlays: string[] }>(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/install`);
    expect(inst.status).toBe(201);
    const back = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${inst.body.overlays[0]}`)).body.doc;
    // Le risorse sono deduplicate (stesso contenuto = stessa risorsa): il documento torna identico.
    expect(back).toEqual(saved);
  });

  it('pacchetto alterato (hash diverso) o con risorsa che è codice: rifiutato', async () => {
    const good = writeZip([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'streamforge.sf-overlay', formatVersion: 1, name: 'x', version: '1.0.0', author: 'a', license: 'MIT', overlays: [{ name: 'o', mode: 'studio', doc: 'overlays/01.json' }], assets: [{ path: 'assets/a.png', name: 'a.png', mime: 'image/png', sha256: '0'.repeat(64) }], packages: [] })) },
      { path: 'assets/a.png', data: PNG },
      { path: 'overlays/01.json', data: Buffer.from('{"layers":[]}') },
    ]);
    const r = await upload('/api/v1/studio/import?name=x.sf-overlay', good);
    expect(r.status).toBe(400);
    expect(String(r.body.message)).toMatch(/hash/);
    const newer = writeZip([{ path: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'streamforge.sf-overlay', formatVersion: 99 })) }]);
    expect(String((await upload('/api/v1/studio/import?name=y.sf-overlay', newer)).body.message)).toMatch(/più recente/);
    expect((await upload('/api/v1/studio/import?name=z.zip', Buffer.from('PK\u0003\u0004 non è uno zip'))).status).toBe(400);
  });

  it('widget StreamElements: shim di compatibilità, avvisi onesti, nessuna rete senza permesso', async () => {
    const zip = writeZip([
      { path: 'mio-widget/widget.html', data: Buffer.from('<div class="a">{{titolo}}</div><img src="https://cdn.example.com/x.png">') },
      { path: 'mio-widget/widget.css', data: Buffer.from('.a{color:{{colore}}}') },
      { path: 'mio-widget/widget.js', data: Buffer.from("window.addEventListener('onEventReceived', function (obj) { $('.a').text(obj.detail.event.name); fetch('https://api.example.com/x'); });") },
      { path: 'mio-widget/widget.json', data: Buffer.from(JSON.stringify({ titolo: { type: 'text', value: 'Ciao' }, colore: { type: 'colorpicker', value: '#ff0000' }, sfondo: { type: 'image-input', value: 'https://cdn.example.com/bg.png' } })) },
    ]);
    const r = await upload('/api/v1/studio/import?name=mio-widget.zip', zip);
    expect(r.status).toBe(200);
    expect((r.body.summary as { format: string }).format).toBe('zip-streamelements');
    const pid = r.body.packageId as string;
    const p = await call<{ hosts: string[]; warnings: string[]; reviewToken: string }>(s.base, sess, 'GET', `/api/v1/studio/packages/${pid}`);
    expect(p.body.hosts).toEqual(expect.arrayContaining(['api.example.com', 'cdn.example.com']));
    expect(p.body.warnings.join(' ')).toMatch(/jQuery/);
    expect(p.body.warnings.join(' ')).toMatch(/sfondo/);
    // Anteprima di revisione: rete sempre bloccata, sandbox.
    const prev = await fetch(`${s.base}/overlay/review/${p.body.reviewToken}`);
    expect(prev.status).toBe(200);
    const csp = prev.headers.get('content-security-policy')!;
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain('sandbox allow-scripts');
    const html = await prev.text();
    expect(html).toContain('onWidgetLoad');
    expect(html).toContain('Ciao');
    // Si possono concedere solo domini richiesti dal pacchetto.
    const rev = await call<{ grantedHosts: string[] }>(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/review`, { status: 'approved', grantedHosts: ['api.example.com', 'altro.example'] });
    expect(rev.body.grantedHosts).toEqual(['api.example.com']);
    const inst = await call<{ overlays: string[] }>(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/install`);
    const list = await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays');
    const o = list.body.find((x) => x.id === inst.body.overlays[0])!;
    const doc = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${o.id}`)).body.doc;
    const frame = await fetch(`${s.base}/overlay/custom/${tokenOf(o.url!)}/${doc.layers[0]!.id}`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get('content-security-policy')).toContain('connect-src https://api.example.com');
  });

  it('pagina HTML importata: file del pacchetto solo con token e solo se approvato, niente path traversal', async () => {
    const zip = writeZip([
      { path: 'sito/index.html', data: Buffer.from('<link rel="stylesheet" href="s.css"><img src="img/a.png"><script src="app.js"></script>') },
      { path: 'sito/s.css', data: Buffer.from('body{color:red}') },
      { path: 'sito/app.js', data: Buffer.from('document.body.dataset.ok=1') },
      { path: 'sito/img/a.png', data: PNG },
    ]);
    const r = await upload('/api/v1/studio/import?name=sito.zip', zip);
    const pid = r.body.packageId as string;
    const p = await call<{ reviewToken: string }>(s.base, sess, 'GET', `/api/v1/studio/packages/${pid}`);
    const tok = p.body.reviewToken;
    expect((await fetch(`${s.base}/overlay/pkg/${tok}/${pid}/app.js`)).status).toBe(200);
    expect((await fetch(`${s.base}/overlay/pkg/${tok}/${pid}/..%2F..%2Fstreamforge.db`)).status).toBe(404);
    expect((await fetch(`${s.base}/overlay/pkg/${'x'.repeat(43)}/${pid}/app.js`)).status).toBe(404);
    await call(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/review`, { status: 'rejected', grantedHosts: [] });
    expect((await call(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/install`)).status).toBe(409);
  });

  it('file serviti: stessa CSP isolata per ogni tipo; le pagine HTML dei pacchetti solo dentro il frame', async () => {
    const zip = writeZip([
      { path: 'w/index.html', data: Buffer.from('<div id="w">widget</div><script src="app.js"></script>') },
      { path: 'w/altra.html', data: Buffer.from('<p>seconda pagina</p><script src="app.js"></script>') },
      { path: 'w/app.js', data: Buffer.from('document.getElementById("w").dataset.ok=1') },
      { path: 'w/s.css', data: Buffer.from('#w{color:red}') },
      { path: 'w/a.png', data: PNG },
    ]);
    const r = await upload('/api/v1/studio/import?name=w.zip', zip);
    const pid = r.body.packageId as string;
    const review = (await call<{ reviewToken: string }>(s.base, sess, 'GET', `/api/v1/studio/packages/${pid}`)).body.reviewToken;
    const isolated = (res: Response) => {
      const csp = res.headers.get('content-security-policy') ?? '';
      expect(csp).toMatch(/(^|;\s*)sandbox(\s*;|$)/);
      expect(csp).not.toContain('allow-scripts');
      expect(csp).toContain("default-src 'none'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    };
    const check = async (tok: string) => {
      for (const f of ['index.html', 'altra.html', 'INDEX.HTML', 'index.html?x=1', 'index.html%00']) expect((await fetch(`${s.base}/overlay/pkg/${tok}/${pid}/${f}`)).status, f).toBe(404);
      for (const f of ['app.js', 's.css', 'a.png']) {
        const res = await fetch(`${s.base}/overlay/pkg/${tok}/${pid}/${f}`);
        expect(res.status, f).toBe(200);
        expect(res.headers.get('content-type') ?? '').not.toContain('html');
        isolated(res);
      }
    };
    await check(review);
    // Anteprima nella dashboard: frame isolato con il file iniziale incorporato.
    const prev = await fetch(`${s.base}/overlay/review/${review}`);
    expect(prev.status).toBe(200);
    expect(prev.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
    expect(prev.headers.get('content-security-policy')).toContain("frame-src 'none'");
    expect(await prev.text()).toContain('<div id="w">widget</div>');

    await call(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/review`, { status: 'approved', grantedHosts: [] });
    const inst = await call<{ overlays: string[] }>(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/install`);
    const o = (await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body.find((x) => x.id === inst.body.overlays[0])!;
    const tok = tokenOf(o.url!);
    await check(tok);
    // Browser Source (OBS): il frame isolato funziona, con gli script del pacchetto dalla base dei file.
    const doc = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${o.id}`)).body.doc;
    const frame = await fetch(`${s.base}/overlay/custom/${tok}/${doc.layers[0]!.id}`);
    expect(frame.status).toBe(200);
    const fcsp = frame.headers.get('content-security-policy')!;
    expect(fcsp).toContain('sandbox allow-scripts');
    expect(fcsp).not.toContain('allow-same-origin');
    expect(fcsp).toContain("connect-src 'none'");
    const html = await frame.text();
    expect(html).toContain('<div id="w">widget</div>');
    expect(html).toContain(`/overlay/pkg/${tok}/${pid}/`);

    // Risorse della libreria (anteprima dashboard e media per OBS): stessa politica.
    const png = (await upload('/api/v1/studio/assets?name=csp.png', PNG)).body.asset as { id: string };
    isolated(await fetch(`${s.base}/overlay/media/${tok}/${png.id}`));
    isolated(await fetch(`${s.base}/api/v1/studio/assets/${png.id}/raw`, { headers: { cookie: sess.cookie } }));
  });

  // F-01: il frame inserisce <base href> verso la cartella del pacchetto, ma la CSP aveva
  // base-uri 'none' e il browser lo ignorava: i percorsi relativi (app.js, s.css, a.png) non si
  // caricavano. Ora base-uri ammette solo quella cartella; sandbox e il resto della CSP invariati.
  it('F-01: base-uri limitato alla cartella del pacchetto; i percorsi relativi risolvono nei file del pacchetto', async () => {
    const zip = writeZip([
      { path: 'cartella con spazi/index.html', data: Buffer.from('<div id="w">rel</div><link rel="stylesheet" href="s.css"><img src="a.png"><script src="app.js"></script>') },
      { path: 'cartella con spazi/app.js', data: Buffer.from('document.getElementById("w").dataset.ok=1') },
      { path: 'cartella con spazi/s.css', data: Buffer.from('#w{font-size:11px}') },
      { path: 'cartella con spazi/a.png', data: PNG },
    ]);
    const r = await upload('/api/v1/studio/import?name=rel.zip', zip);
    const pid = r.body.packageId as string;
    await call(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/review`, { status: 'approved', grantedHosts: [] });
    const inst = await call<{ overlays: string[] }>(s.base, sess, 'POST', `/api/v1/studio/packages/${pid}/install`);
    const o = (await call<OverlayDto[]>(s.base, sess, 'GET', '/api/v1/overlays')).body.find((x) => x.id === inst.body.overlays[0])!;
    const tok = tokenOf(o.url!);
    const doc = (await call<{ doc: OverlayDoc }>(s.base, sess, 'GET', `/api/v1/studio/overlays/${o.id}`)).body.doc;
    const frame = await fetch(`${s.base}/overlay/custom/${tok}/${doc.layers[0]!.id}`);
    expect(frame.status).toBe(200);
    const csp = frame.headers.get('content-security-policy')!;
    const base = /<base href="([^"]+)">/.exec(await frame.text())?.[1];
    // L'importazione toglie la cartella radice comune: la base è la radice del pacchetto, senza spazi grezzi.
    expect(base!.startsWith(`${s.base}/overlay/pkg/${tok}/${pid}/`)).toBe(true);
    expect(base).not.toMatch(/\s/);
    // base-uri è esattamente la cartella del pacchetto, non l'origine né un'altra cartella.
    expect(csp).toContain(`base-uri ${base}`);
    expect(csp).not.toContain("base-uri 'none'");
    expect(csp).not.toMatch(/base-uri [^;]*\*/);
    // Isolamento invariato.
    for (const d of ['sandbox allow-scripts', "default-src 'none'", "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "form-action 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toContain('allow-same-origin');
    // I percorsi relativi, risolti sulla base, sono i file del pacchetto (serviti isolati).
    for (const f of ['app.js', 's.css', 'a.png']) {
      const res = await fetch(new URL(f, base));
      expect(res.status, f).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain('sandbox');
    }
  });

  it('F-01: senza pacchetto, o con una base non valida, base-uri resta none', () => {
    const code = { html: '<p>x</p>', css: '', js: '', fields: {} } as unknown as Parameters<typeof frameCsp>[0]['code'];
    expect(frameCsp({ code, packageBase: null, allowHosts: [], nonce: 'n' }, 'http://h:1')).toContain("base-uri 'none'");
    for (const bad of ["http://h:1/overlay/pkg/t/p/a b/", 'http://h:1/x;script-src *', "http://h:1/'unsafe-inline'/"])
      expect(frameCsp({ code, packageBase: bad, allowHosts: [], nonce: 'n' }, 'http://h:1')).toContain("base-uri 'none'");
  });

  it('tipi che il browser aprirebbe come documento', () => {
    for (const m of ['text/html', 'TEXT/HTML; charset=utf-8', 'application/xhtml+xml', 'text/xml', 'application/xml']) expect(isDocumentMime(m), m).toBe(true);
    for (const m of ['text/javascript', 'text/css', 'image/svg+xml', 'image/png', 'application/json', 'text/plain']) expect(isDocumentMime(m), m).toBe(false);
    expect(FILE_CSP).toMatch(/sandbox$/);
  });

  it('file singoli: immagini nella libreria, SVG sanificato, tipi sconosciuti rifiutati', async () => {
    const svg = await upload('/api/v1/studio/import?name=icona.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="1"/></svg>'));
    expect(svg.body.kind).toBe('assets');
    const id = (svg.body.assets as { id: string }[])[0]!.id;
    const raw = await fetch(`${s.base}/api/v1/studio/assets/${id}/raw`, { headers: { cookie: sess.cookie } });
    expect(await raw.text()).not.toContain('onload');
    expect((await upload('/api/v1/studio/import?name=prog.exe', Buffer.from('MZ'))).status).toBe(400);
    // File oltre il limite: il server risponde 413 leggendo solo Content-Length, senza attendere il corpo.
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${s.base}/api/v1/studio/import?name=big.zip`);
      const req = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'POST', headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream', 'content-length': String(61 * 1024 * 1024) } }, (res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
        req.destroy();
      });
      req.on('error', (e) => ((e as NodeJS.ErrnoException).code === 'ECONNRESET' || (e as NodeJS.ErrnoException).code === 'EPIPE' ? undefined : reject(e)));
      req.write(Buffer.alloc(1024));
    });
    expect(status).toBe(413);
  });
});
