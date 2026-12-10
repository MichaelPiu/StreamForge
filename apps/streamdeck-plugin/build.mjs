/**
 * Build e validazione del plugin Stream Deck per StreamForge (Fase 3, Step 3.1).
 *
 *   node build.mjs             compila il bundle Node 24 in dist/com.michaelpiu.streamforge.sdPlugin/
 *   node build.mjs --validate  esegue build + validazione manifest/struttura tramite @elgato/cli
 *   node build.mjs --pack      esegue build + packaging .streamDeckPlugin tramite @elgato/cli
 *   --dist-dir=<cartella>      cartella di output alternativa (usata dai test, al posto di dist/)
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { NOTICES_FILE, collectBundledPackages, renderNotices } from './third-party-notices.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const pluginSrc = join(here, 'plugin');
const distDirArg = process.argv.find((a) => a.startsWith('--dist-dir='));
const distDir = distDirArg ? resolve(distDirArg.slice('--dist-dir='.length)) : join(here, 'dist');
const sdPluginDir = join(distDir, 'com.michaelpiu.streamforge.sdPlugin');
const binDir = join(sdPluginDir, 'bin');

rmSync(sdPluginDir, { recursive: true, force: true });
mkdirSync(binDir, { recursive: true });
cpSync(pluginSrc, sdPluginDir, { recursive: true });

// Il runtime Node 24 di Stream Deck carica bin/plugin.js come modulo ESM grazie a package.json interno.
writeFileSync(join(sdPluginDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');

const result = await build({
  entryPoints: [join(here, 'src', 'plugin.ts')],
  outfile: join(binDir, 'plugin.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: false,
  metafile: true,
  logLevel: 'info',
});

// Avvisi di licenza delle sole dipendenze il cui codice è nel bundle (ricavate dal metafile).
const manifest = JSON.parse(readFileSync(join(sdPluginDir, 'manifest.json'), 'utf8'));
const notices = renderNotices(collectBundledPackages(result.metafile, process.cwd()), {
  pluginName: `${manifest.Name} Stream Deck plugin (${manifest.UUID})`,
  pluginVersion: manifest.Version,
});
writeFileSync(join(sdPluginDir, NOTICES_FILE), notices);

console.log(`[streamdeck:build] Bundle Node 24 pronto: ${sdPluginDir}`);

const runCli = (args) => {
  const cliBin = join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'streamdeck.cmd' : 'streamdeck');
  execFileSync(cliBin, args, { cwd: here, stdio: 'inherit' });
};

if (process.argv.includes('--validate')) {
  runCli(['validate', sdPluginDir]);
}

if (process.argv.includes('--pack')) {
  runCli(['pack', sdPluginDir, '--output', distDir, '--force']);
}
