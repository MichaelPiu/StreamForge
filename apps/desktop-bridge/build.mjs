// Build del Desktop Bridge: bundle autonomo CJS (zero dipendenze esterne a runtime)
// e, con `--sea`, generazione dell'eseguibile Node 26 Single Executable Application (D-2).
//
// Uso:
//   node apps/desktop-bridge/build.mjs          solo bundle dist/desktop-bridge.cjs + sea-config.json
//   node apps/desktop-bridge/build.mjs --sea    bundle + eseguibile SEA dist/streamforge-bridge[.exe]

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const distDir = join(dir, 'dist');
const bundlePath = join(distDir, 'desktop-bridge.cjs');
const seaConfigPath = join(distDir, 'sea-config.json');
const binName = process.platform === 'win32' ? 'streamforge-bridge.exe' : 'streamforge-bridge';
const seaOutPath = join(distDir, binName);
const buildSea = process.argv.includes('--sea');

// esbuild è già installato tra le devDependencies del server (nessuna modifica al lockfile).
const req = createRequire(join(dir, '../server/package.json'));
const { build } = req('esbuild');

mkdirSync(distDir, { recursive: true });

await build({
  entryPoints: [join(dir, 'src/cli.ts')],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node26',
  sourcemap: false,
  logLevel: 'info',
  // Verifica D-2: solo moduli built-in `node:*`, nessuna dipendenza npm a runtime.
  plugins: [
    {
      name: 'zero-runtime-deps',
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith('node:')) return { path: args.path, external: true };
          return { errors: [{ text: `Dipendenza esterna vietata nel Desktop Bridge (D-2): ${args.path}` }] };
        });
      },
    },
  ],
});

const seaConfig = {
  main: bundlePath,
  output: seaOutPath,
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
};
writeFileSync(seaConfigPath, `${JSON.stringify(seaConfig, null, 2)}\n`);
console.log(`[bridge:build] Bundle CJS pronto: ${bundlePath}`);

if (buildSea) {
  console.log(`[bridge:build] Generazione eseguibile Node SEA (${process.platform}/${process.arch})...`);
  execFileSync(process.execPath, [`--build-sea=${seaConfigPath}`], { stdio: 'inherit' });
  if (process.platform === 'darwin') {
    try {
      execFileSync('codesign', ['--sign', '-', '--force', seaOutPath], { stdio: 'inherit' });
    } catch {
      console.warn('[bridge:build] Avviso: codesign ad-hoc non eseguito.');
    }
  }
  console.log(`[bridge:build] Eseguibile SEA pronto: ${seaOutPath}`);
}
