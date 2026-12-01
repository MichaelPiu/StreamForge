import { createHash } from 'node:crypto';
import type { CompatLoss, Layer, OverlayDoc, OverlayMode } from '@streamforge/shared';
import { DEFAULT_ZIP_LIMITS, ZipError, readZip, writeZip, type ZipEntry } from '../../core/zip.ts';
import { ContentError, classify, extOf, hostsOf, sanitizeSvg, scanCode, type CodeFinding } from '../../core/content.ts';
import { cleanDoc, docAssets, docPackages, DocError } from './doc-validate.ts';
import type { StudioStore } from './studio-store.ts';

/**
 * Importazione ed esportazione di overlay.
 *
 * Formati importabili (parser dedicati, vedi docs/OVERLAY_IMPORT_EXPORT.md):
 *   .sf-overlay        archivio nativo (manifest + documenti + risorse + codice)
 *   .zip HTML/CSS/JS   sito statico con index.html (diventa un livello di codice in sandbox)
 *   .zip widget SE     cartella widget.html/.css/.js/.json (convenzione del repository pubblico
 *                      StreamElements/widgets) o file html/css/js/fields(.json)
 *   .json widget SE    oggetto { html, css, js, fields } copiato dall'editor
 *   .html              pagina singola (codice in sandbox)
 *   immagini/SVG/audio/video/font   risorse singole (nessun codice: niente revisione)
 *
 * Niente viene eseguito durante l'importazione: il pacchetto resta "in revisione" con l'elenco
 * dei file, degli URL esterni e delle API di rete trovate; solo dopo l'approvazione l'utente
 * lo installa come overlay.
 */

export const SF_FORMAT = 'streamforge.sf-overlay';
export const SF_FORMAT_VERSION = 1;
export const MAX_UPLOAD_BYTES = 60 * 1024 * 1024;

export class ImportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ManifestOverlay {
  name: string;
  mode: OverlayMode;
  doc: string;
  templateId?: string | null;
}

export interface SfManifest {
  format: typeof SF_FORMAT;
  formatVersion: number;
  name: string;
  version: string;
  author: string;
  license: string;
  source?: string;
  attribution?: string;
  description?: string;
  createdWith?: string;
  createdAt?: string;
  overlays: ManifestOverlay[];
  assets: { path: string; name: string; mime: string; sha256: string; author?: string | null; license?: string | null }[];
  packages: { ref: string; path: string; entry: string | null; compat: 'none' | 'streamelements'; name: string }[];
  dependencies?: { fonts?: string[]; externalHosts?: string[] };
  permissions?: { network?: string[] };
  preview?: string | null;
  /** M5: compatibilità con le versioni precedenti (informativa). */
  compatibility?: { fullFidelityFrom: string; lossesIn020: { feature: string; label: string; layers: string[] }[] };
}

export interface ImportResult {
  kind: 'package' | 'assets';
  packageId?: string;
  assets?: { id: string; name: string; mime: string; duplicate: boolean }[];
  summary?: ReviewSummary;
}

export interface ReviewSummary {
  format: string;
  name: string;
  files: number;
  bytes: number;
  findings: CodeFinding[];
  hosts: string[];
  overlays: number;
  warnings: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CODE_EXT = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'txt', 'md']);

function json(e: ZipEntry | undefined, what: string): unknown {
  if (!e) throw new ImportError('missing', `File mancante: ${what}`);
  try {
    return JSON.parse(e.data.toString('utf8'));
  } catch {
    throw new ImportError('corrupt', `JSON non valido: ${what}`);
  }
}

/** Analizza e salva i file di un pacchetto di codice: tipo verificato, codice scansionato, SVG sanificati. */
function storeFiles(store: StudioStore, entries: ZipEntry[], prefix = ''): { files: { path: string; assetId: string }[]; findings: CodeFinding[]; bytes: number; warnings: string[] } {
  const files: { path: string; assetId: string }[] = [];
  const findings: CodeFinding[] = [];
  const warnings: string[] = [];
  let bytes = 0;
  for (const e of entries) {
    if (prefix && !e.path.startsWith(prefix)) continue;
    const rel = prefix ? e.path.slice(prefix.length) : e.path;
    if (!rel) continue;
    let kind;
    try {
      kind = classify(rel, e.data);
    } catch (err) {
      if (err instanceof ContentError) {
        warnings.push(err.message);
        continue;
      }
      throw err;
    }
    let data = e.data;
    if (kind.cls === 'svg') {
      const clean = sanitizeSvg(data.toString('utf8'));
      if (clean.removed.length) warnings.push(`${rel}: rimossi ${clean.removed.slice(0, 5).join(', ')}`);
      data = Buffer.from(clean.svg, 'utf8');
    }
    if (CODE_EXT.has(extOf(rel))) findings.push(...scanCode(rel, data.toString('utf8')));
    const { asset } = store.putAsset({ name: rel.split('/').pop()!, mime: kind.mime, cls: kind.cls, data, source: 'package' });
    files.push({ path: rel, assetId: asset.id });
    bytes += data.length;
  }
  return { files, findings, bytes, warnings };
}

function summary(format: string, name: string, files: number, bytes: number, findings: CodeFinding[], overlays: number, warnings: string[]): ReviewSummary {
  return { format, name, files, bytes, findings: findings.slice(0, 300), hosts: hostsOf(findings), overlays, warnings: warnings.slice(0, 100) };
}

// --- StreamElements -------------------------------------------------------------

interface SeWidget {
  html: string;
  css: string;
  js: string;
  fields: Record<string, unknown>;
  name: string;
}

function seFromZip(entries: ZipEntry[]): { widget: SeWidget; prefix: string } | null {
  const find = (re: RegExp) => entries.find((e) => re.test(e.path));
  const html = find(/(^|\/)(widget|index)?\.?html?$/i) ?? find(/(^|\/)widget\.html$/i);
  const fields = find(/(^|\/)(widget|fields)\.json$/i);
  if (!html || !fields) return null;
  const prefix = html.path.includes('/') ? html.path.slice(0, html.path.lastIndexOf('/') + 1) : '';
  const txt = (e: ZipEntry | undefined) => (e ? e.data.toString('utf8') : '');
  const f = json(fields, fields.path);
  if (!isObj(f)) throw new ImportError('format', 'FIELDS del widget non validi');
  return {
    prefix,
    widget: {
      html: txt(html),
      css: txt(find(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(widget|style|styles)\\.css$`, 'i')) ?? find(/\.css$/i)),
      js: txt(find(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(widget|script|main)\\.js$`, 'i')) ?? find(/\.js$/i)),
      fields: f,
      name: (prefix.replace(/\/$/, '').split('/').pop() || 'Widget StreamElements').slice(0, 80),
    },
  };
}

function seFieldsToCustom(fields: Record<string, unknown>): NonNullable<Layer['custom']>['fields'] {
  const out: NonNullable<Layer['custom']>['fields'] = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!isObj(v)) continue;
    out[k] = {
      type: String(v.type ?? 'text'),
      ...(typeof v.label === 'string' ? { label: v.label } : {}),
      ...(v.value !== undefined ? { value: v.value } : {}),
      ...(isObj(v.options) ? { options: Object.fromEntries(Object.entries(v.options).map(([a, b]) => [a, String(b)])) } : {}),
      ...(typeof v.min === 'number' ? { min: v.min } : {}),
      ...(typeof v.max === 'number' ? { max: v.max } : {}),
      ...(typeof v.step === 'number' ? { step: v.step } : {}),
      ...(typeof v.group === 'string' ? { group: v.group } : {}),
    };
  }
  return out;
}

/** Limiti noti dei widget StreamElements importati (mostrati nella revisione). */
export function seWarnings(w: { html: string; js: string; fields: Record<string, unknown> }): string[] {
  const out: string[] = [];
  const code = `${w.html}\n${w.js}`;
  if (/\$\(|jQuery/.test(code) && !/jquery[^"']*\.js/i.test(w.html)) out.push('Il widget usa jQuery, che StreamElements include di default: StreamForge no. Aggiungi jquery.js al pacchetto (rispettandone la licenza) oppure il widget non funzionerà.');
  if (/SE_API\.counters/.test(code)) out.push('SE_API.counters legge i contatori dalle variabili globali "counter.<nome>" di StreamForge, non dal bot di StreamElements.');
  if (/SE_API\.sanitize/.test(code)) out.push('SE_API.sanitize non applica filtri di moderazione: restituisce il messaggio così com’è.');
  if (/apiToken|kvstore|api\.streamelements\.com/.test(code)) out.push('Il widget chiama le API di StreamElements: senza un account e un token StreamElements quelle parti non funzionano.');
  if (/bot:counter/.test(code)) out.push('bot:counter arriva quando cambia un contatore di StreamForge (variabili "counter.<nome>"), non un contatore del bot di StreamElements.');
  if (/event:skip/.test(code)) out.push('event:skip arriva quando premi «Salta alert» per questo overlay in StreamForge.');
  if (/widget-button/.test(code)) out.push('widget-button: i campi di tipo "button" diventano pulsanti nel pannello del livello dello Studio.');
  if (/delete-messages?\b/.test(code)) out.push('delete-message / delete-messages non arrivano: StreamForge non li inoltra ai widget (non supportati).');
  if (/alertService:toggleSound/.test(code)) out.push('alertService:toggleSound non arriva: non supportato.');
  if (/onSessionUpdate/.test(code)) out.push('onSessionUpdate riceve i totali calcolati da StreamForge (follower, abbonati, donazioni, bits della sessione).');
  for (const [k, v] of Object.entries(w.fields)) {
    if (isObj(v) && typeof v.value === 'string' && /^https?:\/\//.test(v.value)) out.push(`Il campo "${k}" punta a una risorsa esterna (${new URL(v.value).host}): caricala in StreamForge e sostituiscila nella revisione.`);
  }
  return out;
}

// --- Importazione ---------------------------------------------------------------

export function importFile(store: StudioStore, fileName: string, data: Buffer): ImportResult {
  if (data.length > MAX_UPLOAD_BYTES) throw new ImportError('too_large', `File troppo grande (massimo ${MAX_UPLOAD_BYTES / 1048576} MB)`);
  const ext = extOf(fileName);
  const isZip = data.length > 4 && data.readUInt32LE(0) === 0x04034b50;
  if (ext === 'sf-overlay' || ext === 'zip' || isZip) {
    if (!isZip) throw new ImportError('format', 'Il file non è un archivio ZIP valido');
    let entries: ZipEntry[];
    try {
      entries = readZip(data, DEFAULT_ZIP_LIMITS);
    } catch (e) {
      if (e instanceof ZipError) throw new ImportError(`zip_${e.code}`, e.message);
      throw e;
    }
    if (!entries.length) throw new ImportError('empty', 'Archivio vuoto');
    const manifest = entries.find((e) => e.path === 'manifest.json');
    if (manifest) return importSf(store, entries, json(manifest, 'manifest.json'));
    const se = seFromZip(entries);
    if (se && entries.some((e) => /(^|\/)(widget|fields)\.json$/i.test(e.path))) return importSe(store, se.widget, entries, se.prefix, 'zip-streamelements');
    return importWeb(store, entries, fileName);
  }
  if (ext === 'json') {
    let v: unknown;
    try {
      v = JSON.parse(data.toString('utf8'));
    } catch {
      throw new ImportError('corrupt', 'JSON non valido');
    }
    if (isObj(v) && typeof v.html === 'string' && (isObj(v.fields) || typeof v.fields === 'string')) {
      const fields = typeof v.fields === 'string' ? (JSON.parse(v.fields) as Record<string, unknown>) : (v.fields as Record<string, unknown>);
      return importSe(store, { html: v.html, css: String(v.css ?? ''), js: String(v.js ?? ''), fields, name: String(v.name ?? fileName.replace(/\.json$/i, '')) }, [], '', 'json-streamelements');
    }
    if (isObj(v) && v.format === 'streamforge.overlay') {
      const doc = cleanDoc(v);
      const id = store.createPackage({ name: fileName.replace(/\.json$/i, ''), version: '1.0.0', author: '', license: 'sconosciuta', source: null, description: 'Documento overlay importato', format: 'overlay-json', manifest: { overlays: [{ name: fileName, mode: 'studio', doc }] }, findings: [], hosts: [], files: [] });
      return { kind: 'package', packageId: id, summary: summary('overlay-json', fileName, 0, data.length, [], 1, []) };
    }
    throw new ImportError('format', 'JSON non riconosciuto: attesi un widget (html/css/js/fields) o un documento overlay StreamForge');
  }
  if (ext === 'html' || ext === 'htm') return importWeb(store, [{ path: 'index.html', data }], fileName);
  // Risorsa singola
  let kind;
  try {
    kind = classify(fileName, data);
  } catch (e) {
    throw new ImportError('format', e instanceof Error ? e.message : 'Tipo di file non supportato');
  }
  if (!['image', 'video', 'audio', 'font', 'svg'].includes(kind.cls)) throw new ImportError('format', 'Tipo di file non supportato come risorsa');
  let body = data;
  if (kind.cls === 'svg') body = Buffer.from(sanitizeSvg(data.toString('utf8')).svg, 'utf8');
  const r = store.putAsset({ name: fileName.split('/').pop()!.slice(0, 200), mime: kind.mime, cls: kind.cls, data: body, source: 'upload' });
  return { kind: 'assets', assets: [{ id: r.asset.id, name: r.asset.name, mime: r.asset.mime, duplicate: r.duplicate }] };
}

function importWeb(store: StudioStore, entries: ZipEntry[], fileName: string): ImportResult {
  const index = entries.find((e) => /^index\.html?$/i.test(e.path)) ?? entries.find((e) => /\/index\.html?$/i.test(e.path)) ?? entries.find((e) => /\.html?$/i.test(e.path));
  if (!index) throw new ImportError('format', 'Nessun file HTML trovato: serve almeno un index.html');
  const prefix = index.path.includes('/') ? index.path.slice(0, index.path.lastIndexOf('/') + 1) : '';
  const s = storeFiles(store, entries, prefix);
  const entry = index.path.slice(prefix.length);
  const name = fileName.replace(/\.(zip|html?)$/i, '').slice(0, 80) || 'Overlay importato';
  const id = store.createPackage({
    name,
    version: '1.0.0',
    author: '',
    license: 'sconosciuta',
    source: null,
    description: 'Pagina HTML/CSS/JS importata',
    format: entries.length === 1 ? 'html' : 'zip-web',
    manifest: { entry, overlays: [{ name, mode: 'studio', custom: { entry, compat: 'none' } }] },
    findings: s.findings,
    hosts: hostsOf(s.findings),
    files: s.files,
  });
  return { kind: 'package', packageId: id, summary: summary(entries.length === 1 ? 'html' : 'zip-web', name, s.files.length, s.bytes, s.findings, 1, s.warnings) };
}

function importSe(store: StudioStore, w: SeWidget, entries: ZipEntry[], prefix: string, format: string): ImportResult {
  const s = storeFiles(store, entries.filter((e) => !/(^|\/)widget\.(html|css|js|json)$/i.test(e.path)), prefix);
  const findings = [...s.findings, ...scanCode('widget.html', w.html), ...scanCode('widget.js', w.js), ...scanCode('widget.css', w.css)];
  const warnings = [...s.warnings, ...seWarnings(w)];
  const fields = seFieldsToCustom(w.fields);
  const id = store.createPackage({
    name: w.name,
    version: '1.0.0',
    author: String((w.fields.widgetAuthor as { value?: unknown } | undefined)?.value ?? ''),
    license: 'sconosciuta',
    source: null,
    description: 'Widget personalizzato in formato StreamElements (shim di compatibilità)',
    format,
    manifest: { overlays: [{ name: w.name, mode: 'studio', custom: { html: w.html, css: w.css, js: w.js, fields, compat: 'streamelements' } }], warnings },
    findings,
    hosts: hostsOf(findings),
    files: s.files,
  });
  return { kind: 'package', packageId: id, summary: summary(format, w.name, s.files.length + 1, s.bytes + w.html.length + w.css.length + w.js.length, findings, 1, warnings) };
}

function importSf(store: StudioStore, entries: ZipEntry[], raw: unknown): ImportResult {
  if (!isObj(raw) || raw.format !== SF_FORMAT) throw new ImportError('format', 'manifest.json non è di un pacchetto .sf-overlay');
  if (typeof raw.formatVersion !== 'number' || raw.formatVersion > SF_FORMAT_VERSION) throw new ImportError('newer_version', 'Pacchetto creato con una versione più recente di StreamForge: aggiorna prima l’app');
  const m = raw as unknown as SfManifest;
  for (const k of ['name', 'version', 'author', 'license'] as const) if (typeof m[k] !== 'string') throw new ImportError('manifest', `Manifest: campo "${k}" mancante`);
  if (!/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(m.version)) throw new ImportError('manifest', 'Manifest: version deve essere SemVer (es. 1.0.0)');
  if (!Array.isArray(m.overlays) || !m.overlays.length) throw new ImportError('manifest', 'Manifest: nessun overlay');
  if (!Array.isArray(m.assets) || !Array.isArray(m.packages ?? [])) throw new ImportError('manifest', 'Manifest: elenchi non validi');
  const byPath = new Map(entries.map((e) => [e.path, e]));
  // Risorse: il file deve esistere, avere il tipo dichiarato e l'hash dichiarato.
  const assetMap: Record<string, string> = {};
  const warnings: string[] = [];
  const files: { path: string; assetId: string }[] = [];
  let bytes = 0;
  for (const a of m.assets) {
    const e = byPath.get(a.path);
    if (!e) {
      warnings.push(`Risorsa mancante nell'archivio: ${a.path}`);
      continue;
    }
    if (a.sha256 && sha(e.data) !== a.sha256) throw new ImportError('corrupt', `Risorsa danneggiata o modificata (hash diverso): ${a.path}`);
    let kind;
    try {
      kind = classify(a.path, e.data);
    } catch (err) {
      throw new ImportError('format', err instanceof Error ? err.message : String(err));
    }
    if (kind.cls === 'html' || kind.cls === 'js') throw new ImportError('format', `Una risorsa non può essere codice: ${a.path}`);
    const data = kind.cls === 'svg' ? Buffer.from(sanitizeSvg(e.data.toString('utf8')).svg) : e.data;
    const { asset } = store.putAsset({ name: String(a.name ?? a.path).slice(0, 200), mime: kind.mime, cls: kind.cls, data, source: 'package', author: a.author ?? m.author, license: a.license ?? m.license });
    assetMap[a.path] = asset.id;
    files.push({ path: a.path, assetId: asset.id });
    bytes += data.length;
  }
  const findings: CodeFinding[] = [];
  const pkgs: { ref: string; path: string; entry: string | null; compat: string; name: string }[] = [];
  for (const p of m.packages ?? []) {
    if (typeof p.path !== 'string' || p.path.includes('..') || !p.path.endsWith('/')) throw new ImportError('manifest', 'Manifest: percorso di codice non valido');
    const s = storeFiles(store, entries, p.path);
    findings.push(...s.findings.map((f) => ({ ...f, file: p.path + f.file })));
    warnings.push(...s.warnings);
    for (const f of s.files) files.push({ path: p.path + f.path, assetId: f.assetId });
    bytes += s.bytes;
    pkgs.push({ ref: String(p.ref), path: p.path, entry: p.entry ?? null, compat: p.compat === 'streamelements' ? 'streamelements' : 'none', name: String(p.name ?? p.ref) });
  }
  const overlays = m.overlays.map((o) => {
    const docRaw = json(byPath.get(o.doc), o.doc);
    let doc: OverlayDoc;
    try {
      doc = cleanDoc(remapSrc(docRaw, assetMap, Object.fromEntries(pkgs.map((p) => [p.ref, p.path]))));
    } catch (e) {
      if (e instanceof DocError) throw new ImportError('doc', `${o.doc}: ${e.message}`);
      throw e;
    }
    for (const l of collectCustom(doc.layers)) findings.push(...scanCode(`${o.doc}#${l.name}`, `${l.custom!.html}\n${l.custom!.js}\n${l.custom!.css}`));
    const missing = docAssets(doc).filter((id) => !Object.values(assetMap).includes(id));
    if (missing.length) warnings.push(`${o.name}: ${missing.length} risorse citate ma non incluse`);
    return { name: String(o.name ?? 'Overlay').slice(0, 80), mode: (['studio', 'effects', 'events'] as const).find((x) => x === o.mode) ?? 'studio', templateId: o.templateId ?? null, doc };
  });
  const hosts = [...new Set([...hostsOf(findings), ...(m.permissions?.network ?? []).filter((h) => typeof h === 'string')])];
  const id = store.createPackage({
    name: m.name,
    version: m.version,
    author: m.author,
    license: m.license,
    source: typeof m.source === 'string' ? m.source : null,
    description: String(m.description ?? ''),
    format: 'sf-overlay',
    manifest: { overlays, packages: pkgs, attribution: m.attribution ?? null, dependencies: m.dependencies ?? {}, createdWith: m.createdWith ?? null },
    findings,
    hosts,
    files,
  });
  return { kind: 'package', packageId: id, summary: summary('sf-overlay', m.name, files.length, bytes, findings, overlays.length, warnings) };
}

/** Segnaposto del pacchetto in importazione: sostituito con l'id reale all'installazione. */
export const PKG_PLACEHOLDER = '0'.repeat(26);

/**
 * Nei documenti esportati le risorse sono "file:<percorso>" e il codice "packageId: pN":
 * all'importazione diventano "asset:<id>" e il segnaposto del pacchetto, con entry = cartella + file.
 */
function remapSrc(v: unknown, map: Record<string, string>, pkgPaths: Record<string, string> = {}): unknown {
  if (Array.isArray(v)) return v.map((x) => remapSrc(x, map, pkgPaths));
  if (!isObj(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if ((k === 'src' || k === 'alertSound') && typeof x === 'string' && x.startsWith('file:')) out[k] = map[x.slice(5)] ? `asset:${map[x.slice(5)]}` : undefined;
    else out[k] = remapSrc(x, map, pkgPaths);
  }
  if (typeof out.packageId === 'string') {
    const base = pkgPaths[out.packageId];
    if (base !== undefined) {
      out.packageId = PKG_PLACEHOLDER;
      out.entry = `${base}${typeof out.entry === 'string' ? out.entry : 'index.html'}`;
    } else delete out.packageId;
  }
  return out;
}

function collectCustom(ls: Layer[]): Layer[] {
  const out: Layer[] = [];
  for (const l of ls) {
    if (l.kind === 'custom' && l.custom) out.push(l);
    if (l.children) out.push(...collectCustom(l.children));
  }
  return out;
}

// --- Esportazione ---------------------------------------------------------------

export interface ExportItem {
  name: string;
  mode: OverlayMode;
  templateId: string | null;
  doc: OverlayDoc;
}

export function exportSf(store: StudioStore, items: ExportItem[], meta: { name: string; author: string; license: string; version: string; description: string; appVersion: string; losses?: CompatLoss[] }): Buffer {
  const entries: ZipEntry[] = [];
  const assets: SfManifest['assets'] = [];
  const seen = new Map<string, string>();
  const packages: SfManifest['packages'] = [];
  const pkgRemap = new Map<string, string>();
  const assetPath = (id: string): string | null => {
    if (seen.has(id)) return seen.get(id)!;
    const a = store.asset(id);
    const d = store.assetData(id);
    if (!a || !d) return null;
    const ext = a.name.includes('.') ? a.name.split('.').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '') : a.mime.split('/')[1]!.replace('svg+xml', 'svg').replace('mpeg', 'mp3');
    const path = `assets/${d.sha256.slice(0, 16)}.${ext}`;
    seen.set(id, path);
    entries.push({ path, data: d.data });
    assets.push({ path, name: a.name, mime: a.mime, sha256: d.sha256, author: a.author, license: a.license });
    return path;
  };
  const docs = items.map((it, i) => {
    for (const pid of docPackages(it.doc)) {
      if (pkgRemap.has(pid)) continue;
      const p = store.pkg(pid, true);
      if (!p) continue;
      const ref = `p${pkgRemap.size + 1}`;
      pkgRemap.set(pid, ref);
      const base = `code/${ref}/`;
      for (const f of p.files ?? []) {
        if (f.path.startsWith('assets/')) continue;
        const d = store.assetData(f.assetId);
        if (d) entries.push({ path: base + f.path, data: d.data });
      }
      packages.push({ ref, path: base, entry: typeof p.manifest.entry === 'string' ? p.manifest.entry : null, compat: 'none', name: p.name });
    }
    const docOut = JSON.parse(JSON.stringify(it.doc), (k, v) => {
      if ((k === 'src' || k === 'alertSound') && typeof v === 'string' && v.startsWith('asset:')) {
        const p = assetPath(v.slice(6));
        return p ? `file:${p}` : undefined;
      }
      if (k === 'packageId' && typeof v === 'string') return pkgRemap.get(v) ?? undefined;
      return v;
    }) as OverlayDoc;
    const path = `overlays/${String(i + 1).padStart(2, '0')}.json`;
    entries.push({ path, data: Buffer.from(JSON.stringify(docOut, null, 2)) });
    return { name: it.name, mode: it.mode, doc: path, templateId: it.templateId };
  });
  const manifest: SfManifest = {
    format: SF_FORMAT,
    formatVersion: SF_FORMAT_VERSION,
    name: meta.name,
    version: meta.version,
    author: meta.author,
    license: meta.license,
    description: meta.description,
    createdWith: `StreamForge ${meta.appVersion}`,
    createdAt: new Date().toISOString(),
    overlays: docs,
    assets,
    packages,
    dependencies: { fonts: [], externalHosts: [] },
    permissions: { network: [] },
    preview: null,
    // M5 (C2): versione minima per vederli uguali e cosa perde la 0.2.0 (che ignora questo campo).
    ...(meta.losses?.length ? { compatibility: { fullFidelityFrom: '0.3.0', lossesIn020: meta.losses.map((l) => ({ feature: l.feature, label: l.label, layers: l.layers })) } } : {}),
  };
  entries.unshift({ path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  return writeZip(entries);
}

/** Esportazione "solo codice" di un livello personalizzato: index.html autonomo + file del pacchetto. */
export function exportCode(store: StudioStore, layer: Layer): Buffer {
  const c = layer.custom!;
  const entries: ZipEntry[] = [];
  if (c.packageId) {
    const p = store.pkg(c.packageId, true);
    for (const f of p?.files ?? []) {
      const d = store.assetData(f.assetId);
      if (d) entries.push({ path: f.path, data: d.data });
    }
  }
  if (c.html || c.js || c.css) {
    const html = `<!doctype html>\n<html><head><meta charset="utf-8"><style>\n${c.css}\n</style></head><body>\n${c.html}\n<script>\n${c.js}\n</script>\n</body></html>\n`;
    entries.push({ path: entries.some((e) => e.path === 'index.html') ? 'widget.html' : 'index.html', data: Buffer.from(html) });
    if (c.fields && Object.keys(c.fields).length) entries.push({ path: 'fields.json', data: Buffer.from(JSON.stringify(c.fields, null, 2)) });
  }
  return writeZip(entries);
}
