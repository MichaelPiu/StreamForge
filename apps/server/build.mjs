// Bundle del server in un unico file ESM. Le dipendenze npm restano esterne
// (installate nell'immagine); il pacchetto workspace @streamforge/shared viene incluso.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const external = Object.keys(pkg.dependencies).filter((d) => !d.startsWith('@streamforge/'));

await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node26',
  sourcemap: true,
  external,
  banner: { js: "import { createRequire as __sfCreateRequire } from 'node:module'; const require = __sfCreateRequire(import.meta.url);" },
  logLevel: 'info',
});

// Interfaccia web: se dashboard e overlay sono già compilati, vengono copiati accanto al server.
import { cpSync, existsSync, rmSync } from 'node:fs';
const pub = new URL('./dist/public/', import.meta.url);
rmSync(pub, { recursive: true, force: true });
for (const [name, dir] of [['dashboard', '../dashboard/dist'], ['overlay', '../overlay/dist']]) {
  const src = new URL(dir, import.meta.url);
  if (existsSync(src)) cpSync(src, new URL(name, pub), { recursive: true });
  else console.warn(`[build] ${name} non compilato: esegui "npm run build" dalla radice del progetto`);
}
