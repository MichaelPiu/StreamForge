// Aggiornamento da una versione pubblicata al commit corrente e rollback con processi locali (stessa
// macchina, build native): la versione di partenza scrive i dati, la candidata migra il database, la
// versione di partenza si rifiuta di partire sul database migrato, la copia pre-migration la riporta ai
// dati di prima. Le verifiche sono quelle di upgrade-check.mjs (partenza 0.2.0) o di
// upgrade-check-0.3.0.mjs (partenza 0.3.0), usati anche dentro umbrelOS da umbrel-update.yml.
//
//   SF_BASE_SERVER_DIR=/percorso/v0.2.0/apps/server node scripts/upgrade-local.mjs
//   SF_OLD_VERSION=0.3.0 SF_BASE_SERVER_DIR=/percorso/v0.3.0/apps/server node scripts/upgrade-local.mjs

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const oldDir = process.env.SF_BASE_SERVER_DIR && resolve(process.env.SF_BASE_SERVER_DIR);
if (!oldDir) {
  console.error('SF_BASE_SERVER_DIR mancante (build della versione di partenza)');
  process.exit(2);
}
const newDir = fileURLToPath(new URL('../apps/server/', import.meta.url));
const OLD = process.env.SF_OLD_VERSION ?? '0.2.0';
const check = fileURLToPath(new URL(OLD === '0.3.0' ? './upgrade-check-0.3.0.mjs' : './upgrade-check.mjs', import.meta.url));
const PORT = Number(process.env.SF_UPGRADE_PORT ?? 39982);
const PASSWORD = 'aggiornamento-password-123';
const data = mkdtempSync(join(tmpdir(), 'sf-upgrade-'));
const state = join(data, '..', `${data.split('/').pop()}-state.json`);
const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: data, ADMIN_PASSWORD: PASSWORD, PUBLIC_DIR: 'dist/public', LOG_LEVEL: 'info' };

let current = null;
let allOut = '';
function start(cwd, label) {
  const p = spawn(process.execPath, ['dist/main.js'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', (d) => ((p.out += d), (allOut += d)));
  p.stderr.on('data', (d) => ((p.out += d), (allOut += d)));
  p.exited = new Promise((r) => p.once('exit', (code) => r(code)));
  p.label = label;
  current = p;
  return p;
}
async function stop(p) {
  p.kill('SIGTERM');
  const code = await p.exited;
  if (code !== 0) throw new Error(`${p.label}: uscita ${code}\n${p.out.slice(-2000)}`);
}
function phase(name) {
  return new Promise((res, rej) => {
    const c = spawn(process.execPath, [check, name, state], { env: { ...process.env, SF_BASE: `http://127.0.0.1:${PORT}`, SF_PASSWORD: PASSWORD, SF_DB: join(data, 'streamforge.db') }, stdio: 'inherit' });
    c.once('exit', (code) => (code === 0 ? res() : rej(new Error(`fase ${name}: uscita ${code}`))));
  });
}

try {
  console.log(`— ${OLD}: dati di partenza`);
  let p = start(oldDir, OLD);
  await phase('seed');
  await stop(p);

  console.log('— candidata: aggiornamento (migrazioni con copia automatica)');
  p = start(newDir, 'candidata');
  await phase('upgraded');
  await stop(p);
  const pre = readdirSync(join(data, 'backups')).filter((f) => /^pre-migration-.*\.db$/.test(f)).sort();
  if (!pre.length) throw new Error('nessuna copia pre-migration');
  console.log(`✓ copia pre-migration: backups/${pre.at(-1)}`);

  console.log('— candidata: riavvio');
  p = start(newDir, 'candidata (riavvio)');
  await phase('restarted');
  await stop(p);

  console.log(`— rollback, passo 1: la ${OLD} sul database migrato`);
  // Il file principale deve restare identico; aprire il database in WAL può creare un -wal vuoto (nessun dato).
  const hash = () => {
    const wal = join(data, 'streamforge.db-wal');
    const walBytes = existsSync(wal) ? readFileSync(wal).length : 0;
    return `${createHash('sha256').update(readFileSync(join(data, 'streamforge.db'))).digest('hex')} wal:${walBytes}B`;
  };
  const before = hash();
  p = start(oldDir, `${OLD} su database migrato`);
  const code = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r('ancora in esecuzione'), 15_000))]);
  if (code === 0 || code === 'ancora in esecuzione' || !/versione più recente/.test(p.out)) {
    if (code === 'ancora in esecuzione') await stop(p).catch(() => {});
    throw new Error(`la ${OLD} non si è rifiutata di partire sul database migrato (${code})\n${p.out.slice(-1500)}`);
  }
  if (hash() !== before) throw new Error(`la ${OLD} ha modificato il database migrato: ${before} → ${hash()}`);
  console.log(`✓ la ${OLD} si rifiuta di partire sul database migrato (uscita ${code}); file del database identico (sha256), nessun dato nel WAL`);

  console.log('— rollback, passo 2: copia pre-migration (ROLLBACK.md, punto B)');
  const aside = join(data, 'backups', `rollback-${Date.now()}`);
  mkdirSync(aside);
  for (const f of ['streamforge.db', 'streamforge.db-wal', 'streamforge.db-shm']) if (existsSync(join(data, f))) renameSync(join(data, f), join(aside, f));
  copyFileSync(join(data, 'backups', pre.at(-1)), join(data, 'streamforge.db'));
  p = start(oldDir, `${OLD} dopo il rollback`);
  await phase('rolled-back');
  console.log('— R2: ripristino del .sfbak fatto prima dell’aggiornamento (riavvio nello stesso processo)');
  await phase('sfbak-restore');
  await stop(p);

  console.log('— R2: copia pre-migration mancante: database vuoto, stessa cartella keys/, ripristino del .sfbak');
  const aside2 = join(data, 'backups', `no-copy-${Date.now()}`);
  mkdirSync(aside2);
  for (const f of ['streamforge.db', 'streamforge.db-wal', 'streamforge.db-shm']) if (existsSync(join(data, f))) renameSync(join(data, f), join(aside2, f));
  p = start(oldDir, `${OLD} su database vuoto`);
  await phase('no-copy');
  await stop(p);

  console.log('— SR-10: .sfbak della versione di partenza ripristinato sulla candidata (database vuoto, stessa cartella keys/)');
  const aside3 = join(data, 'backups', `forward-${Date.now()}`);
  mkdirSync(aside3);
  for (const f of ['streamforge.db', 'streamforge.db-wal', 'streamforge.db-shm']) if (existsSync(join(data, f))) renameSync(join(data, f), join(aside3, f));
  p = start(newDir, 'candidata su database vuoto');
  await phase('sfbak-forward');
  await stop(p);

  // Nessun processo ha scritto la password nei propri log (stdout e stderr di tutte le fasi).
  if (allOut.includes(PASSWORD) || allOut.includes('non-è-la-password')) throw new Error('una password compare nei log del server');
  console.log(`✓ nessuna password nei log dei server (${allOut.length} caratteri controllati)`);
  console.log('Aggiornamento e rollback locali superati');
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  if (current && current.exitCode === null && current.signalCode === null) {
    current.kill('SIGKILL');
    await current.exited;
  }
  rmSync(data, { recursive: true, force: true });
  rmSync(state, { force: true });
}
