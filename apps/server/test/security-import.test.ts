import { describe, expect, it } from 'vitest';
import { crc32, deflateRawSync } from 'node:zlib';
import { ZipError, readZip, safeEntryPath, writeZip } from '../src/core/zip.ts';
import { ContentError, classify, hostsOf, sanitizeSvg, scanCode } from '../src/core/content.ts';
import { cleanDoc, DocError } from '../src/modules/overlays/doc-validate.ts';
import { checkQuery } from '../../../packages/overlay-runtime/src/providers.ts';
import { applyFields, buildFrameHtml, frameCsp } from '../../../packages/overlay-runtime/src/custom-frame.ts';

// Archivio ZIP costruito a mano, per simulare file malevoli che writeZip non produrrebbe mai.
function rawZip(entries: { name: string; data: Buffer; method?: 0 | 8; declaredSize?: number; symlink?: boolean; crc?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const body = e.method === 8 ? deflateRawSync(e.data) : e.data;
    const crc = e.crc ?? crc32(e.data) >>> 0;
    const size = e.declaredSize ?? e.data.length;
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(e.method ?? 0, 8);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(body.length, 18);
    loc.writeUInt32LE(size, 22);
    loc.writeUInt16LE(name.length, 26);
    locals.push(loc, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4);
    cen.writeUInt16LE(e.method ?? 0, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(size, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(((e.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38);
    cen.writeUInt32LE(off, 42);
    central.push(cen, name);
    off += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a50000000049454e44ae426082', 'hex');

describe('ZIP sicuro', () => {
  it('scrive e rilegge un archivio identico (round trip)', () => {
    const z = writeZip([{ path: 'manifest.json', data: Buffer.from('{"a":1}') }, { path: 'assets/x.png', data: PNG }, { path: 'big.txt', data: Buffer.alloc(50_000, 97) }]);
    const back = readZip(z);
    expect(back.map((e) => e.path)).toEqual(['manifest.json', 'assets/x.png', 'big.txt']);
    expect(back[1]!.data.equals(PNG)).toBe(true);
    expect(back[2]!.data.length).toBe(50_000);
  });

  it('rifiuta ZIP Slip, percorsi assoluti, backslash e caratteri di controllo', () => {
    for (const name of ['../evil.js', 'a/../../evil.js', '/etc/passwd', 'C:/x.js', 'a\\b.js', 'a\u0000b']) {
      expect(() => readZip(rawZip([{ name, data: Buffer.from('x') }])), name).toThrow(ZipError);
    }
    expect(safeEntryPath('./a/./b.png')).toBe('a/b.png');
  });

  it('rifiuta link simbolici, duplicati (anche per maiuscole), CRC errato', () => {
    expect(() => readZip(rawZip([{ name: 'link', data: Buffer.from('/etc/passwd'), symlink: true }]))).toThrow(/simbolico/);
    expect(() => readZip(rawZip([{ name: 'A.png', data: PNG }, { name: 'a.png', data: PNG }]))).toThrow(/duplicato/);
    expect(() => readZip(rawZip([{ name: 'a.txt', data: Buffer.from('ciao'), crc: 1234 }]))).toThrow(/CRC/);
  });

  it('blocca zip bomb: rapporto di compressione e dimensione dichiarata falsa', () => {
    const zeros = Buffer.alloc(5 * 1024 * 1024);
    expect(() => readZip(rawZip([{ name: 'bomb.txt', data: zeros, method: 8 }]))).toThrow(/compressione/);
    // Dimensione dichiarata più piccola del contenuto reale: la decompressione si ferma e fallisce.
    expect(() => readZip(rawZip([{ name: 'liar.txt', data: Buffer.alloc(4000, 65), method: 8, declaredSize: 100 }]), { maxEntries: 10, maxEntryBytes: 1e6, maxTotalBytes: 1e6, maxRatio: 10_000 })).toThrow(ZipError);
  });

  it('applica i limiti di numero e dimensione dei file', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `f${i}.txt`, data: Buffer.from('x') }));
    expect(() => readZip(rawZip(many), { maxEntries: 10, maxEntryBytes: 1e6, maxTotalBytes: 1e6, maxRatio: 100 })).toThrow(/Troppi/);
    expect(() => readZip(rawZip([{ name: 'a.txt', data: Buffer.alloc(2000, 65) }]), { maxEntries: 10, maxEntryBytes: 1000, maxTotalBytes: 1e6, maxRatio: 100 })).toThrow(/grande/);
  });
});

describe('Contenuti importati', () => {
  it('il tipo deve corrispondere al contenuto, non all’estensione', () => {
    expect(classify('x.png', PNG).mime).toBe('image/png');
    expect(() => classify('finto.png', Buffer.from('<script>alert(1)</script>'))).toThrow(ContentError);
    expect(() => classify('x.exe', Buffer.from('MZ'))).toThrow(/non supportato/);
    expect(() => classify('script.js', PNG)).toThrow(/binari/);
  });

  it('SVG: rimuove script, gestori di eventi, foreignObject e riferimenti esterni', () => {
    const r = sanitizeSvg('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><foreignObject><iframe src="https://evil"/></foreignObject><image href="https://evil.example/x.png"/><a href="javascript:alert(3)"><rect width="1" height="1" style="fill:url(https://evil/x)"/></a><circle r="2"/></svg>');
    expect(r.svg).not.toMatch(/script|onload|foreignObject|evil|javascript/i);
    expect(r.svg).toContain('<circle');
    expect(r.removed.length).toBeGreaterThan(3);
  });

  it('rileva URL esterni, API di rete e codice dinamico senza eseguirli', () => {
    const f = scanCode('w.js', "fetch('https://api.evil.example/x');\nconst w = new WebSocket('wss://x.example');\neval('1');\nlocalStorage.x=1; // http://www.w3.org/2000/svg");
    const kinds = f.map((x) => x.kind);
    expect(kinds).toContain('network-api');
    expect(kinds).toContain('dynamic-code');
    expect(kinds).toContain('storage');
    expect(hostsOf(f)).toEqual(['api.evil.example', 'x.example']);
  });

  it('documento overlay: proprietà sconosciute scartate, CSS pericoloso e sorgenti esterne rimossi', () => {
    const d = cleanDoc({ layers: [{ kind: 'image', name: 'x', src: 'https://evil.example/a.png', style: { fill: 'url(https://evil)', color: 'red;}body{x', fontSize: 99999 }, evil: true }, { kind: 'svg', name: 's', svg: '<svg><script>x</script><rect/></svg>' }, { kind: 'nope' }] });
    expect(d.layers).toHaveLength(2);
    expect(d.layers[0]!.src).toBeUndefined();
    expect(d.layers[0]!.style.fill).toBeUndefined();
    expect(d.layers[0]!.style.color).toBeUndefined();
    expect(d.layers[0]!.style.fontSize).toBe(600);
    expect((d.layers[0] as unknown as Record<string, unknown>).evil).toBeUndefined();
    expect(d.layers[1]!.svg).not.toContain('script');
    expect(() => cleanDoc({ layers: Array.from({ length: 401 }, () => ({ kind: 'shape' })) })).toThrow(DocError);
  });

  it('richieste di GIF: blocklist, allowlist, URL e lunghezza', () => {
    const rules = { blocklist: ['brutto', 'parola vietata'], allowlist: [], maxLength: 20 };
    expect(checkQuery('gatto  ballerino', rules)).toEqual({ ok: true, query: 'gatto ballerino' });
    expect(checkQuery('BRUTTO cane', rules).ok).toBe(false);
    expect(checkQuery('una parola vietata qui', { ...rules, maxLength: 50 }).ok).toBe(false);
    expect(checkQuery('x'.repeat(21), rules).ok).toBe(false);
    expect(checkQuery('https://evil.example', rules).ok).toBe(false);
    expect(checkQuery('cane', { ...rules, allowlist: ['gatto'] }).ok).toBe(false);
  });

  it('pagina del codice personalizzato: sandbox, nessuna rete di default, campi neutralizzati', () => {
    const opts = { code: { html: '<p>{{t}}</p>', css: 'p{color:{{c}}}', js: 'const v="{{t}}"', fields: { t: { type: 'text', value: '"><script>x</script>' }, c: { type: 'colorpicker', value: 'red;}body{background:url(x)' } }, compat: 'streamelements' as const }, packageBase: null, allowHosts: [], nonce: 'n' };
    const csp = frameCsp(opts, 'http://h:1');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).not.toContain('allow-same-origin');
    const html = buildFrameHtml(opts);
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('SE_API');
    expect(applyFields('{{c}}', opts.code.fields, 'css')).not.toMatch(/[;{}]/);
    expect(frameCsp({ ...opts, allowHosts: ['api.example.com'] }, 'http://h:1')).toContain('connect-src https://api.example.com');
  });
});
