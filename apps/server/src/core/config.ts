import { resolve } from 'node:path';

export interface Config {
  version: string;
  host: string;
  port: number;
  dataDir: string;
  /** Cartella con dashboard/ e overlay/ compilati. Null = non servire file statici (sviluppo/test). */
  publicDir: string | null;
  logLevel: string;
  /** Password iniziale dell'account owner (su Umbrel: ${APP_PASSWORD}). Usata solo se non esiste nessun utente. */
  adminPassword: string | null;
  adminUsername: string;
  /** Se impostato, la procedura di primo avvio richiede questo codice (installazioni esposte in rete). */
  setupToken: string | null;
  /**
   * Indirizzi dei proxy fidati per X-Forwarded-* (sintassi proxy-addr: IP, CIDR o
   * "loopback", "linklocal", "uniquelocal"), separati da virgola. Vuoto = nessuno.
   * Su Umbrel: "uniquelocal" (app_proxy è nella rete Docker interna e il container
   * non è esposto direttamente alla LAN).
   */
  trustProxy: string[];
  /** Origini aggiuntive ammesse per le richieste della dashboard (es. http://localhost:5173 in sviluppo). */
  extraOrigins: string[];
  /** Limite globale di richieste API per IP al minuto. */
  apiRateLimitPerMinute: number;
  /** Limite di eventi di test al minuto (protegge overlay e code da invii a raffica). */
  testEventsPerMinute: number;
  /** Tetto della memoria WASM del processo sandbox degli script, in MB (24–512). */
  scriptMemoryMb: number;
}

function int(v: string | undefined, def: number, name: string): number {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Variabile ${name} non valida: "${v}"`);
  return n;
}

function str(v: string | undefined): string | null {
  return v === undefined || v.trim() === '' ? null : v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = int(env.PORT, 3990, 'PORT');
  // 0 = porta scelta dal sistema (usato dai test).
  if (port > 65535) throw new Error('PORT fuori intervallo');
  const adminPassword = str(env.ADMIN_PASSWORD);
  return {
    version: env.STREAMFORGE_VERSION ?? '0.3.0-dev',
    host: env.HOST ?? '0.0.0.0',
    port,
    dataDir: resolve(env.DATA_DIR ?? '.data'),
    publicDir: str(env.PUBLIC_DIR) ? resolve(env.PUBLIC_DIR!) : null,
    logLevel: env.LOG_LEVEL ?? 'info',
    adminPassword,
    adminUsername: str(env.ADMIN_USERNAME) ?? 'admin',
    setupToken: str(env.SETUP_TOKEN),
    trustProxy: (env.TRUST_PROXY ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    extraOrigins: (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    apiRateLimitPerMinute: int(env.API_RATE_LIMIT_PER_MINUTE, 600, 'API_RATE_LIMIT_PER_MINUTE'),
    testEventsPerMinute: int(env.TEST_EVENTS_PER_MINUTE, 60, 'TEST_EVENTS_PER_MINUTE'),
    scriptMemoryMb: Math.min(Math.max(int(env.SCRIPT_MEMORY_MB, 64, 'SCRIPT_MEMORY_MB'), 24), 512),
  };
}
