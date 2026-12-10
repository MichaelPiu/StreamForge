/**
 * Step 3.4.1 — contenuto del plugin pronto per il packaging e avvisi di licenza.
 *
 * Esegue il vero build.mjs in una cartella temporanea (senza creare il .streamDeckPlugin: il
 * packaging resta manuale, decisione C dello Step 3.4) e confronta THIRD_PARTY_NOTICES.txt con un
 * inventario indipendente dei pacchetti inclusi nel bundle, ricavato da un secondo metafile esbuild.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error modulo .mjs del build, senza dichiarazioni di tipo
import { NOTICES_FILE, collectBundledPackages } from '../third-party-notices.mjs';

const run = promisify(execFile);
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(pluginRoot, '..', '..');
const SD_DIR = 'com.michaelpiu.streamforge.sdPlugin';
const DEV_ONLY = ['@elgato/cli', 'esbuild', '@types/ws', 'vitest', 'typescript'];

let outDir: string;
let sdDir: string;
let notices: string;

function listFiles(dir: string, base = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? listFiles(full, base) : [relative(base, full).replaceAll('\\', '/')];
  });
}

/** Pacchetti inclusi nel bundle, calcolati in modo indipendente da build.mjs. */
async function independentInventory(): Promise<Map<string, string>> {
  const result = await build({
    entryPoints: [join(pluginRoot, 'src', 'plugin.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    write: false,
    metafile: true,
    outfile: join(outDir, 'inventory.js'),
    absWorkingDir: repoRoot,
    logLevel: 'silent',
  });
  const dirs = new Map<string, string>();
  for (const input of Object.keys(result.metafile.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (!m?.[1]) continue;
    const dir = join(repoRoot, m[1]);
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string };
    dirs.set(pkg.name, dir);
  }
  return dirs;
}

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'sf-sd-pack-'));
  await run(process.execPath, [join(pluginRoot, 'build.mjs'), `--dist-dir=${outDir}`], { cwd: pluginRoot });
  sdDir = join(outDir, SD_DIR);
  notices = readFileSync(join(sdDir, NOTICES_FILE), 'utf8');
}, 60_000);

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

describe('Stream Deck — contenuto del pacchetto e avvisi di licenza', () => {
  it('contiene solo i file attesi: manifest, package.json, bundle, avvisi, immagini e Property Inspector', () => {
    const expected = [
      'manifest.json',
      'package.json',
      'bin/plugin.js',
      NOTICES_FILE,
      ...listFiles(join(pluginRoot, 'plugin')).filter((f) => f !== 'manifest.json'),
    ].sort();
    const actual = listFiles(sdDir).sort();
    expect(actual).toEqual(expected);
    expect(actual.every((f) => /^(manifest\.json|package\.json|THIRD_PARTY_NOTICES\.txt|bin\/plugin\.js|imgs\/.+\.(png|svg)|ui\/inspector[\w-]*\.(html|css|js))$/.test(f))).toBe(true);
    expect(actual.some((f) => /\.(map|ts|mts|cts)$|\.(test|spec)\.|(^|\/)(tests?|src)\//.test(f))).toBe(false);
  });

  it('nessun file contiene percorsi locali, sourcemap o chiavi', () => {
    const forbidden = [repoRoot, pluginRoot, homedir(), outDir].map((p) => p.replaceAll('\\', '/'));
    for (const file of listFiles(sdDir).filter((f) => !f.endsWith('.png'))) {
      const text = readFileSync(join(sdDir, file), 'utf8').replaceAll('\\', '/');
      for (const p of forbidden) expect(text.includes(p), `${file} contiene un percorso locale`).toBe(false);
      expect(text, file).not.toMatch(/sourceMappingURL|sfk_[A-Za-z0-9]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY/);
    }
  });

  it('gli avvisi coprono ogni pacchetto incluso nel bundle con nome, versione e testo integrale della licenza', async () => {
    const inventory = await independentInventory();
    expect(inventory.size).toBeGreaterThan(0);
    const listed = [...notices.matchAll(/^- (\S+) (\S+) \((\S+)\)$/gm)].map((m) => m[1]);
    expect(listed.sort()).toEqual([...inventory.keys()].sort());

    for (const [name, dir] of inventory) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string; license: string };
      expect(notices).toContain(`\n${name} ${pkg.version}\nLicense: ${pkg.license}\n`);
      const licenseText = readFileSync(join(dir, 'LICENSE'), 'utf8');
      expect(licenseText.length).toBeGreaterThan(200);
      expect(notices, `testo di licenza di ${name}`).toContain(licenseText.trimEnd());
    }
  });

  it('non include dipendenze solo di sviluppo e non è vuoto', () => {
    expect(notices.length).toBeGreaterThan(2000);
    expect(notices.startsWith('THIRD-PARTY SOFTWARE NOTICES\n')).toBe(true);
    for (const dev of DEV_ONLY) expect(notices).not.toMatch(new RegExp(`^- ${dev.replace('/', '\\/')} `, 'm'));
  });

  it('la build fallisce se un pacchetto incluso non ha un file di licenza e ignora le copie non canoniche', () => {
    const fake = join(outDir, 'fake');
    const pkgDir = join(fake, 'node_modules', 'senza-licenza');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'senza-licenza', version: '1.0.0', license: 'MIT' }));
    writeFileSync(join(pkgDir, 'LICENSE 2'), 'copia di sincronizzazione');
    const metafile = { outputs: { 'out.js': { inputs: { 'node_modules/senza-licenza/index.js': {} } } } };
    expect(() => collectBundledPackages(metafile, fake)).toThrow(/senza-licenza@1\.0\.0: licenza o file di licenza mancante/);

    writeFileSync(join(pkgDir, 'LICENSE'), 'MIT License\n\nCopyright (c) Test\n');
    const [entry] = collectBundledPackages(metafile, fake);
    expect(entry).toMatchObject({ name: 'senza-licenza', version: '1.0.0', license: 'MIT', licenseText: 'MIT License\n\nCopyright (c) Test\n' });
  });
});
