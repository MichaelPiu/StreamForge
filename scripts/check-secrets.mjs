// Controllo dei segreti prima di un commit o in CI.
//
//   node scripts/check-secrets.mjs            file che git includerebbe (tracciati + nuovi non ignorati)
//   node scripts/check-secrets.mjs --history  anche ogni versione di ogni file nella cronologia git
//
// Fallisce se trova file che non devono mai finire nel repository (database, chiavi,
// backup, .env) o contenuti che somigliano a credenziali reali. Le password di test
// usate dalle suite automatiche sono valori fittizi e restano ammesse.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });

const FORBIDDEN_FILES = [
  /(^|\/)\.env(\.|$)(?!example$)/,
  /\.(key|pem|p12|pfx|sfbak|db|db-wal|db-shm|sqlite3?)$/i,
  /(^|\/)\.data\//,
  /(^|\/)keys\//,
  /(^|\/)recovery[^/]*\.txt$/i,
  /(^|\/)node_modules\//,
];

const PATTERNS = [
  ['token GitHub', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['token GitHub (fine-grained)', /\bgithub_pat_[A-Za-z0-9_]{60,}\b/],
  ['chiave privata', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/],
  ['chiave AWS', /\bAKIA[0-9A-Z]{16}\b/],
  ['token Slack', /\bxox[abpors]-[A-Za-z0-9-]{10,}\b/],
  ['chiave Google API', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['token OAuth Twitch in chat', /\boauth:[a-z0-9]{30}\b/],
  // Formato della recovery key di StreamForge (11 gruppi da 5 caratteri base32).
  ['recovery key StreamForge', /\b[0-9A-HJKMNP-TV-Z]{5}(?:-[0-9A-HJKMNP-TV-Z]{5}){10}\b/],
  ['segreto assegnato', /\b(?:client_secret|api_key|apikey|access_token|refresh_token)\s*[:=]\s*["'][A-Za-z0-9_\-./+=]{16,}["']/i],
];

/** Valori fittizi documentati nei test e negli esempi. */
const ALLOW = [/^(?:X{5}-){10}X{5}$/, /ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567-89ABC-DEFGH-JKMNP-QRSTV-WXYZ0/];

const problems = [];
const scan = (label, text) => {
  for (const [name, re] of PATTERNS) {
    const m = text.match(re);
    if (m && !ALLOW.some((a) => a.test(m[0]))) problems.push(`${label}: possibile ${name} (${m[0].slice(0, 12)}…)`);
  }
};

const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
for (const f of files) {
  if (FORBIDDEN_FILES.some((re) => re.test(f))) {
    problems.push(`${f}: file che non deve essere nel repository`);
    continue;
  }
  let buf;
  try {
    buf = readFileSync(`${root}/${f}`);
  } catch {
    continue; // eliminato nell'area di lavoro
  }
  if (buf.includes(0)) continue; // binario (immagini, font)
  scan(f, buf.toString('utf8'));
}

if (process.argv.includes('--history')) {
  let hasCommits = true;
  try {
    git('rev-parse', '--verify', 'HEAD');
  } catch {
    hasCommits = false;
  }
  if (hasCommits) {
    for (const f of git('log', '--all', '--name-only', '--pretty=format:').split('\n').filter(Boolean)) {
      if (FORBIDDEN_FILES.some((re) => re.test(f))) problems.push(`cronologia: ${f} è stato committato in passato`);
    }
    scan('cronologia', git('log', '--all', '-p', '--no-color'));
  }
}

if (problems.length) {
  console.error(`Controllo segreti FALLITO:\n${[...new Set(problems)].join('\n')}`);
  process.exit(1);
}
console.log(`Controllo segreti superato: ${files.length} file${process.argv.includes('--history') ? ' + cronologia' : ''}.`);
