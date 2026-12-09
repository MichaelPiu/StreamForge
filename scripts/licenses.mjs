// Inventario delle dipendenze e avvisi di terze parti, generati da package-lock.json.
//
//   node scripts/licenses.mjs          rigenera docs/DEPENDENCIES.md e THIRD_PARTY_NOTICES.md
//   node scripts/licenses.mjs --check  fallisce se i file non sono aggiornati o se una
//                                      dipendenza distribuita ha una licenza non ammessa
//
// "Distribuita" = non solo di sviluppo: finisce nell'immagine Docker (node_modules del
// server) o dentro i bundle della dashboard e dell'overlay. Per queste il testo completo
// della licenza va riportato in THIRD_PARTY_NOTICES.md, perché i bundle non contengono i
// file LICENSE originali.

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
const check = process.argv.includes('--check');

/** Licenze permissive compatibili con la distribuzione sotto MIT. */
const ALLOWED_DISTRIBUTED = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'OFL-1.1']);
/** Strumenti di sviluppo: non distribuiti, ma una licenza copyleft forte va comunque segnalata. */
const ALLOWED_DEV = new Set([...ALLOWED_DISTRIBUTED, 'MPL-2.0', 'CC-BY-4.0', 'Python-2.0', 'CC0-1.0', 'Unlicense']);

const MIT_BODY = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/**
 * Pochi pacchetti MIT non includono il file LICENSE: il testo standard viene ricostruito
 * con l'autore dichiarato in package.json (indirizzo email escluso), ed è marcato come tale.
 */
function reconstructMit(license, manifest) {
  if (license !== 'MIT') return null;
  // Pacchetti del monorepo facebook/react senza LICENSE proprio (es. react-compiler-runtime):
  // vale il file LICENSE del repository, identico a quello distribuito con "react".
  const repo = typeof manifest.repository === 'string' ? manifest.repository : (manifest.repository?.url ?? '');
  if (!manifest.author && /github\.com\/facebook\/react(\.git)?$/.test(repo)) {
    const reactLicense = join(root, 'node_modules', 'react', 'LICENSE');
    if (existsSync(reactLicense)) return `${readFileSync(reactLicense, 'utf8').trim()}\n\n(LICENSE of the facebook/react repository: the package declares "MIT" in package.json and ships no LICENSE file of its own)`;
  }
  if (!manifest.author) return null;
  const author = (typeof manifest.author === 'string' ? manifest.author : manifest.author.name).replace(/\s*<[^>]*>/, '').replace(/\s*\([^)]*\)/, '').trim();
  return `MIT License (text reconstructed: the package declares "MIT" in package.json but ships no LICENSE file)\n\nCopyright (c) ${author}\n\n${MIT_BODY}`;
}

// Dipendenze di sviluppo incorporate nell'immagine dal bundle del server (esbuild e copia del
// file WASM, vedi apps/server/build.mjs): non sono in node_modules di produzione ma sono distribuite.
const BUNDLED_IN_IMAGE = new Set(['quickjs-emscripten-core', '@jitl/quickjs-wasmfile-release-sync', '@jitl/quickjs-ffi-types']);

const pkgs = [];
for (const [path, meta] of Object.entries(lock.packages)) {
  if (!path.includes('node_modules/')) continue;
  const name = path.split('node_modules/').pop();
  if (name.startsWith('@streamforge/')) continue;
  const dir = join(root, path);
  let manifest = {};
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    // Dipendenze facoltative per altre piattaforme (es. binari esbuild per Linux) non sono installate qui.
  }
  const license = typeof meta.license === 'string' ? meta.license : (manifest.license ?? 'UNKNOWN');
  const licenseFile = existsSync(dir) ? readdirSync(dir).find((f) => /^(licen[cs]e|copying|notice)(\.|$|-)/i.test(f)) : undefined;
  pkgs.push({
    name,
    version: meta.version,
    license,
    dev: Boolean(meta.dev) && !BUNDLED_IN_IMAGE.has(name),
    optional: Boolean(meta.optional || meta.devOptional),
    installed: existsSync(dir),
    repo: typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url,
    licenseText: licenseFile ? readFileSync(join(dir, licenseFile), 'utf8').replace(/\r\n/g, '\n').trim() : reconstructMit(license, manifest),
  });
}

// Una sola riga per nome@versione (npm può installare la stessa versione in più cartelle).
const uniq = [...new Map(pkgs.map((p) => [`${p.name}@${p.version}`, p])).values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const distributed = uniq.filter((p) => !p.dev);
const dev = uniq.filter((p) => p.dev);

const problems = [];
for (const p of distributed) {
  if (!ALLOWED_DISTRIBUTED.has(p.license)) problems.push(`${p.name}@${p.version}: licenza "${p.license}" non ammessa per una dipendenza distribuita`);
  if (p.installed && !p.licenseText) problems.push(`${p.name}@${p.version}: nessun file di licenza nel pacchetto`);
}
for (const p of dev) if (!ALLOWED_DEV.has(p.license)) problems.push(`${p.name}@${p.version} (sviluppo): licenza "${p.license}" da valutare`);

const count = (list) => Object.entries(list.reduce((acc, p) => ((acc[p.license] = (acc[p.license] ?? 0) + 1), acc), {})).sort((a, b) => b[1] - a[1]);
const row = (p) => `| ${p.name} | ${p.version} | ${p.license} |${p.optional ? ' facoltativa (binario per piattaforma)' : ''} |`;

const inventory = `# Inventario delle dipendenze

> File generato da \`node scripts/licenses.mjs\` a partire da \`package-lock.json\`. Non modificarlo a mano.
> In CI \`node scripts/licenses.mjs --check\` fallisce se è disallineato o se compare una licenza non ammessa.

Runtime: Node.js ${lock.packages['']?.engines?.node ?? ''} (vedi \`.node-version\`). Il codice originale di StreamForge è distribuito con licenza MIT (\`LICENSE\`); queste dipendenze mantengono le proprie licenze.

## Riepilogo

| | Pacchetti | Licenze |
|---|---|---|
| Distribuite (immagine Docker, bundle di dashboard e overlay) | ${distributed.length} | ${count(distributed).map(([l, n]) => `${l} ${n}`).join(', ')} |
| Solo sviluppo e build | ${dev.length} | ${count(dev).map(([l, n]) => `${l} ${n}`).join(', ')} |

Licenze ammesse per le dipendenze distribuite: ${[...ALLOWED_DISTRIBUTED].join(', ')}. Nessuna dipendenza distribuita è copyleft. Licenze MPL-2.0 solo tra gli strumenti di build, che non finiscono nell'immagine né nei bundle: ${[...new Set(dev.filter((p) => p.license === 'MPL-2.0').map((p) => p.name))].join(', ') || 'nessuna'}.

## Componenti che non vengono da npm

| Componente | Licenza | Dove |
|---|---|---|
| Node.js (runtime nell'immagine \`node:26-alpine\`) | MIT, più le licenze delle librerie incluse (OpenSSL Apache-2.0, SQLite di pubblico dominio, …): file \`LICENSE\` di Node nell'immagine | Immagine Docker |
| Alpine Linux (base dell'immagine) | Licenze dei singoli pacchetti (musl MIT, BusyBox GPL-2.0, …), distribuiti come immagine ufficiale non modificata | Immagine Docker |
| twitch-first-chat | MIT, \`third_party/twitch-first-chat/LICENSE\` | Nessun file copiato finora: solo schemi (\`docs/REUSE_LOG.md\`) |

## Dipendenze distribuite

| Pacchetto | Versione | Licenza | Note |
|---|---|---|---|
${distributed.map(row).join('\n')}

## Dipendenze di sviluppo e build

| Pacchetto | Versione | Licenza | Note |
|---|---|---|---|
${dev.map(row).join('\n')}
`;

// Avvisi: testo completo per ogni licenza distinta, con l'elenco dei pacchetti che la usano.
const groups = new Map();
for (const p of distributed) {
  const text = p.licenseText ?? `(${p.license}: il pacchetto non include un file di licenza)`;
  const g = groups.get(text) ?? [];
  g.push(p);
  groups.set(text, g);
}
const notices = `# Third-party notices

StreamForge is distributed under the MIT License (see \`LICENSE\`). It includes the
third-party software listed below, each under its own license. This file is generated by
\`node scripts/licenses.mjs\` from \`package-lock.json\`; do not edit it by hand.

The Docker image also contains Node.js and Alpine Linux from the official \`node:26-alpine\`
image, unmodified; their licenses are included in that image.

${[...groups.entries()]
  .map(([text, list]) => `---\n\n## ${list.map((p) => `${p.name}@${p.version}`).join(', ')}\n\nLicense: ${[...new Set(list.map((p) => p.license))].join(', ')}\n\n\`\`\`text\n${text}\n\`\`\``)
  .join('\n\n')}
`;

const targets = [
  [join(root, 'docs/DEPENDENCIES.md'), inventory],
  [join(root, 'THIRD_PARTY_NOTICES.md'), notices],
];

if (check) {
  for (const [file, content] of targets) {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) problems.push(`${file.replace(root, '')} non aggiornato: esegui "node scripts/licenses.mjs"`);
  }
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`Licenze verificate: ${distributed.length} distribuite, ${dev.length} di sviluppo.`);
} else {
  for (const [file, content] of targets) writeFileSync(file, content);
  console.log(`Scritti docs/DEPENDENCIES.md e THIRD_PARTY_NOTICES.md (${distributed.length} distribuite, ${dev.length} di sviluppo).`);
  if (problems.length) console.warn(`Attenzione:\n${problems.join('\n')}`);
}
