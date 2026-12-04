// Bundle del server in ESM (main.js + chunk dei moduli opzionali). Le dipendenze npm restano esterne
// (installate nell'immagine); il pacchetto workspace @streamforge/shared viene incluso.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies).filter((d) => !d.startsWith('@streamforge/'));

// I moduli opzionali (import dinamico in app.ts) diventano chunk separati: il codice di un
// modulo disattivato non viene caricato in memoria.
import { rmSync as rmChunks } from 'node:fs';
rmChunks(new URL('./dist/chunks/', import.meta.url), { recursive: true, force: true });

await build({
  entryPoints: ['src/main.ts'],
  outdir: 'dist',
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  splitting: true,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  sourcemap: true,
  external,
  banner: { js: "import { createRequire as __sfCreateRequire } from 'node:module'; const require = __sfCreateRequire(import.meta.url);" },
  logLevel: 'info',
});

// Sandbox degli script: un bundle autonomo (QuickJS incluso) e il binario WASM, in dist/sandbox/.
// Il processo sandbox legge solo questa cartella (permission model di Node): niente node_modules.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
rmChunks(new URL('./dist/sandbox/', import.meta.url), { recursive: true, force: true });
await build({
  entryPoints: ['src/core/sandbox/runner.ts'],
  outfile: 'dist/sandbox/runner.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  sourcemap: false,
  banner: { js: "import { createRequire as __sfCreateRequire } from 'node:module'; const require = __sfCreateRequire(import.meta.url);" },
  logLevel: 'info',
});
const req = createRequire(import.meta.url);
const wasm = req.resolve('@jitl/quickjs-wasmfile-release-sync/wasm');
mkdirSync(new URL('./dist/sandbox/', import.meta.url), { recursive: true });
copyFileSync(wasm, new URL('./dist/sandbox/quickjs.wasm', import.meta.url));

// Interfaccia web: se dashboard e overlay sono già compilati, vengono copiati accanto al server.
import { cpSync, existsSync, rmSync } from 'node:fs';
const pub = new URL('./dist/public/', import.meta.url);
rmSync(pub, { recursive: true, force: true });
for (const [name, dir] of [['dashboard', '../dashboard/dist'], ['overlay', '../overlay/dist']]) {
  const src = new URL(dir, import.meta.url);
  if (existsSync(src)) cpSync(src, new URL(name, pub), { recursive: true });
  else console.warn(`[build] ${name} non compilato: esegui "npm run build" dalla radice del progetto`);
}
