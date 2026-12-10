/**
 * Avvisi di licenza per il pacchetto .streamDeckPlugin (Fase 3, Step 3.4.1).
 *
 * L'elenco dei pacchetti di terze parti non è scritto a mano: si ricava dal metafile di esbuild,
 * cioè dai moduli il cui codice finisce davvero in bin/plugin.js. Le dipendenze solo di sviluppo
 * (@elgato/cli, esbuild, @types/*) non compaiono nel metafile e quindi non vengono incluse.
 * Per ogni pacchetto si riportano nome, versione, licenza dichiarata e il testo integrale del suo
 * file di licenza; la build fallisce se un pacchetto incluso non ha un file di licenza.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

// Solo i nomi canonici: si escludono copie come «LICENSE 2» create dai servizi di sincronizzazione.
const LICENSE_FILE_RE = /^(?:licen[cs]e|copying)(?:\.(?:md|txt|markdown))?$/i;
const NOTICE_FILE_RE = /^notice(?:\.(?:md|txt))?$/i;
const SEPARATOR = '='.repeat(72);
const RULE = '-'.repeat(72);

/** Directory dei pacchetti di node_modules presenti nel bundle, come percorsi assoluti. */
export function bundledPackageDirs(metafile, workingDir) {
  const dirs = new Set();
  for (const output of Object.values(metafile.outputs)) {
    for (const input of Object.keys(output.inputs)) {
      const normalized = input.replaceAll('\\', '/');
      const idx = normalized.lastIndexOf('node_modules/');
      if (idx === -1) continue;
      const rest = normalized.slice(idx + 'node_modules/'.length).split('/');
      const nameParts = rest[0].startsWith('@') ? rest.slice(0, 2) : rest.slice(0, 1);
      const rel = normalized.slice(0, idx) + 'node_modules/' + nameParts.join('/');
      dirs.add(isAbsolute(rel) ? rel : resolve(workingDir, rel));
    }
  }
  return [...dirs];
}

function pickFile(dir, re) {
  const matches = readdirSync(dir).filter((f) => re.test(f)).sort();
  return matches.length > 0 ? join(dir, matches[0]) : null;
}

function repositoryUrl(pkg) {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (typeof repo !== 'string') return null;
  const url = repo.replace(/^git\+/, '').replace(/\.git$/, '');
  return /^https:\/\//.test(url) ? url : null;
}

/** Legge nome, versione, licenza e testi per ogni pacchetto incluso. */
export function collectBundledPackages(metafile, workingDir) {
  const packages = new Map();
  for (const dir of bundledPackageDirs(metafile, workingDir)) {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const key = `${pkg.name}@${pkg.version}`;
    if (packages.has(key)) continue;
    const license = typeof pkg.license === 'string' ? pkg.license : null;
    const licenseFile = pickFile(dir, LICENSE_FILE_RE);
    if (!license || !licenseFile) {
      throw new Error(`[streamdeck:notices] ${key}: licenza o file di licenza mancante, pacchetto non distribuibile`);
    }
    const noticeFile = pickFile(dir, NOTICE_FILE_RE);
    packages.set(key, {
      name: pkg.name,
      version: pkg.version,
      license,
      repository: repositoryUrl(pkg),
      licenseText: readFileSync(licenseFile, 'utf8'),
      noticeText: noticeFile && existsSync(noticeFile) ? readFileSync(noticeFile, 'utf8') : null,
    });
  }
  return [...packages.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

const withNewline = (text) => (text.endsWith('\n') ? text : text + '\n');

/** Testo di THIRD_PARTY_NOTICES.txt: deterministico, senza percorsi né dati dell'ambiente di build. */
export function renderNotices(packages, { pluginName, pluginVersion }) {
  const lines = [
    'THIRD-PARTY SOFTWARE NOTICES',
    `${pluginName} ${pluginVersion}`,
    '',
    'bin/plugin.js includes code from the following third-party packages.',
    'Each package is distributed under the license reproduced in full below.',
    '',
    ...packages.map((p) => `- ${p.name} ${p.version} (${p.license})`),
    '',
  ];
  let text = lines.join('\n');
  for (const p of packages) {
    text += `${SEPARATOR}\n${p.name} ${p.version}\nLicense: ${p.license}\n`;
    if (p.repository) text += `Source: ${p.repository}\n`;
    text += `${RULE}\n${withNewline(p.licenseText)}`;
    if (p.noticeText) text += `${RULE}\nNOTICE\n${withNewline(p.noticeText)}`;
  }
  return text + `${SEPARATOR}\n`;
}
