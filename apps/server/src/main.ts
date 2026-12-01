import { loadConfig } from './core/config.ts';
import { LogRing, createLogger } from './core/logger.ts';
import { buildApp, type StreamForge } from './app.ts';

const config = loadConfig();
const logRing = new LogRing();
const log = createLogger({ level: config.logLevel, ring: logRing });

process.on('unhandledRejection', (err) => log.error({ err }, 'Promise rifiutata non gestita'));

/**
 * Uscita dopo lo svuotamento di stdout. Quando stdout è una pipe (Docker, Umbrel) le
 * scritture sono asincrone: process.exit() immediato può perdere le ultime righe di log
 * (trovato dalla CI: "Arresto completato" mancante in modo intermittente).
 */
function exitAfterFlush(code: number): void {
  const t = setTimeout(() => process.exit(code), 1000);
  t.unref();
  process.stdout.write('', () => process.exit(code));
}

/**
 * Una sola raccolta completa della memoria qualche secondo dopo l'avvio (e dopo ogni
 * ricostruzione dell'app). A riposo il server non ha più timer periodici: senza attività V8
 * non esegue da solo una raccolta completa, e la memoria temporanea dell'avvio (migrazioni,
 * template, compilazione) resterebbe occupata. Attiva solo con --expose-gc (immagine Docker); facoltativa: senza il flag non cambia nulla
 * del funzionamento, solo la RSS a riposo (verificato in CI con scripts/smoke-nogc.mjs).
 */
function settleMemory(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc !== 'function') return;
  const t = setTimeout(() => {
    try {
      gc();
    } catch {
      /* solo ottimizzazione: senza raccolta il server funziona identico */
    }
  }, 5000);
  t.unref();
}

let current: StreamForge | null = null;
let stopping = false;

const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'Arresto in corso');
  // Umbrel concede ~10 s prima di SIGKILL (stop_grace_period): restiamo ampiamente sotto.
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref();
  await current?.close();
  log.info('Arresto completato');
  exitAfterFlush(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Ciclo di vita: un modulo può chiedere un riavvio (es. ripristino di un backup); l'app viene
// chiusa e ricostruita nello stesso processo, senza dipendere dalla restart policy di Docker.
try {
  for (;;) {
    current = await buildApp(config, { log, logRing });
    await current.listen();
    settleMemory();
    const reason = await current.restartRequested;
    if (stopping) break;
    log.info({ reason }, 'Riavvio del server');
    await current.close();
  }
} catch (err) {
  log.fatal({ err }, 'Avvio fallito');
  exitAfterFlush(1);
}
