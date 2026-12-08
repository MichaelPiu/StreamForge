import { isSea } from 'node:sea';
import { createAdapter, detectPlatform } from './adapters/index.ts';
import { BridgeClient, pairWithServer } from './client.ts';
import { INSECURE_LAN_WARNING, defaultConfigPath, isInsecureRemoteUrl, loadConfig, normalizeServerUrl, saveConfig } from './config.ts';
import { nodeCommandRunner } from './exec.ts';
import { validateAppEntry } from './policy.ts';
import { BRIDGE_VERSION } from './protocol.ts';

function usage(): string {
  return `StreamForge Desktop Bridge ${BRIDGE_VERSION}
Servizio locale senza porte in ascolto (connessione in uscita verso StreamForge).

Uso:
  SF_BRIDGE_PAIR_CODE=sfp_... streamforge-bridge pair --server <url> [--config <file>] [--allow-insecure-lan] [--allow-server-allowlist]
  streamforge-bridge run [--config <file>] [--allow-insecure-lan] [--allow-server-allowlist] [--os-events]
  streamforge-bridge status [--config <file>]
  streamforge-bridge allowlist list [--config <file>]
  streamforge-bridge allowlist add --id <id> --name <nome> --exec <percorso> [--arg <val>] [--process <nome>] [--config <file>]
  streamforge-bridge allowlist remove --id <id> [--config <file>]
  streamforge-bridge --version | --help

Sicurezza:
  - Per impostazione predefinita sono attivi localAllowlistOnly=true e il blocco di http:///ws:// verso host remoti.
  - Passa il codice di abbinamento tramite SF_BRIDGE_PAIR_CODE invece di --code per evitare la cronologia shell.
`;
}

function parseFlags(argv: string[]): { flags: Map<string, string[]>; positionals: string[] } {
  const flags = new Map<string, string[]>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags.set(k, [...(flags.get(k) ?? []), v]);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags.set(k, [...(flags.get(k) ?? []), next]);
          i++;
        } else {
          flags.set(k, [...(flags.get(k) ?? []), 'true']);
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

export async function runCli(argv: string[]): Promise<number> {
  const { flags, positionals } = parseFlags(argv);
  const cmd = positionals[0];
  if (flags.has('version') || cmd === 'version') {
    console.log(`streamforge-bridge ${BRIDGE_VERSION}`);
    return 0;
  }
  if (!cmd || flags.has('help') || cmd === 'help') {
    console.log(usage());
    return 0;
  }

  const configPath = flags.get('config')?.[0] ?? defaultConfigPath();

  if (cmd === 'pair') {
    const server = flags.get('server')?.[0];
    const fromEnv = process.env.SF_BRIDGE_PAIR_CODE?.trim();
    const fromFlag = flags.get('code')?.[0]?.trim();
    const code = fromEnv || fromFlag;
    if (!server || !code) {
      console.error('Errore: specifica --server <url> e imposta SF_BRIDGE_PAIR_CODE (consigliato) oppure --code.');
      return 2;
    }
    if (!fromEnv && fromFlag) {
      console.warn('[bridge:warn] Evita --code sulla riga di comando (visibile in ps e cronologia shell): usa SF_BRIDGE_PAIR_CODE.');
    }
    const allowInsecureLan = flags.has('allow-insecure-lan');
    const localAllowlistOnly = !flags.has('allow-server-allowlist');
    const platform = detectPlatform();
    const res = await pairWithServer({
      serverUrl: server,
      code,
      platform,
      allowInsecureLan,
      onWarn: (msg) => console.warn(`[bridge:warn] ${msg}`),
    });
    saveConfig(configPath, {
      serverUrl: normalizeServerUrl(server, { allowInsecureLan }),
      deviceId: res.deviceId,
      name: res.name,
      token: res.token,
      localAllowlistOnly,
      allowInsecureLan,
      localAllowlist: [],
      osEvents: { enabled: false, pollIntervalMs: platform === 'win32' ? 5000 : 2000, idleThresholdSec: 60 },
    });
    console.log(`Abbinamento completato: dispositivo "${res.name}" (${res.deviceId}). Configurazione salvata in ${configPath}`);
    return 0;
  }

  if (cmd === 'status') {
    const cfg = loadConfig(configPath);
    if (!cfg) {
      console.log(`Nessuna configurazione trovata in ${configPath}. Esegui "streamforge-bridge pair".`);
      return 1;
    }
    console.log(
      JSON.stringify(
        {
          version: BRIDGE_VERSION,
          platform: detectPlatform(),
          configPath,
          serverUrl: cfg.serverUrl,
          deviceId: cfg.deviceId,
          name: cfg.name,
          tokenHint: cfg.token.slice(-4),
          localAllowlistOnly: cfg.localAllowlistOnly !== false,
          allowInsecureLan: cfg.allowInsecureLan === true,
          localAllowlistCount: cfg.localAllowlist?.length ?? 0,
          osEvents: cfg.osEvents?.enabled === true,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  if (cmd === 'allowlist') {
    const sub = positionals[1];
    const cfg = loadConfig(configPath);
    if (!cfg) {
      console.error(`Configurazione non trovata in ${configPath}. Abbina prima il dispositivo.`);
      return 1;
    }
    const list = [...(cfg.localAllowlist ?? [])];
    if (sub === 'list') {
      console.log(JSON.stringify(list, null, 2));
      return 0;
    }
    if (sub === 'add') {
      const entryRes = validateAppEntry({
        id: flags.get('id')?.[0],
        name: flags.get('name')?.[0],
        executable: flags.get('exec')?.[0],
        args: flags.get('arg'),
        processName: flags.get('process')?.[0],
      });
      if (!entryRes.ok) {
        console.error(`Errore allowlist: ${entryRes.error}`);
        return 2;
      }
      const next = list.filter((x) => x.id !== entryRes.entry.id);
      next.push(entryRes.entry);
      saveConfig(configPath, { ...cfg, localAllowlist: next });
      console.log(`Aggiunta app locale "${entryRes.entry.id}" (${entryRes.entry.name}).`);
      return 0;
    }
    if (sub === 'remove') {
      const id = flags.get('id')?.[0]?.trim().toLowerCase();
      if (!id) {
        console.error('Specifica --id <id>.');
        return 2;
      }
      const next = list.filter((x) => x.id !== id);
      saveConfig(configPath, { ...cfg, localAllowlist: next });
      console.log(next.length < list.length ? `Rimossa app locale "${id}".` : `App "${id}" non trovata.`);
      return 0;
    }
    console.error('Sottocomando allowlist sconosciuto. Usa: list, add, remove.');
    return 2;
  }

  if (cmd === 'run') {
    const cfg = loadConfig(configPath);
    if (!cfg) {
      console.error(`Configurazione non trovata in ${configPath}. Esegui prima "streamforge-bridge pair".`);
      return 1;
    }
    const platform = detectPlatform();
    const adapter = createAdapter(platform, nodeCommandRunner);
    const localAllowlistOnly = flags.has('allow-server-allowlist') ? false : cfg.localAllowlistOnly !== false;
    const allowInsecureLan = flags.has('allow-insecure-lan') || cfg.allowInsecureLan === true;
    const osEventsEnabled = flags.has('os-events') || cfg.osEvents?.enabled === true;
    if (allowInsecureLan && isInsecureRemoteUrl(cfg.serverUrl)) {
      console.warn(`[bridge:warn] ${INSECURE_LAN_WARNING}`);
    }

    return new Promise<number>((resolve) => {
      const client = new BridgeClient({
        serverUrl: cfg.serverUrl,
        token: cfg.token,
        adapter,
        localAllowlistOnly,
        allowInsecureLan,
        localAllowlist: cfg.localAllowlist,
        allowedPermissions: cfg.allowedPermissions,
        osEvents: {
          enabled: osEventsEnabled,
          pollIntervalMs: cfg.osEvents?.pollIntervalMs ?? (platform === 'win32' ? 5000 : 2000),
          idleThresholdSec: cfg.osEvents?.idleThresholdSec ?? 60,
        },
        onLog: (level, msg) => console[level === 'error' ? 'error' : 'log'](`[bridge:${level}] ${msg}`),
        onRevoked: () => resolve(1),
      });

      const shutdown = () => {
        client.stop();
        resolve(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      client.start();
    });
  }

  console.error(`Comando sconosciuto: ${cmd}\n\n${usage()}`);
  return 2;
}

// Avvio diretto quando eseguito come script o eseguibile SEA.
const runningAsSea = (() => {
  try {
    return isSea();
  } catch {
    return false;
  }
})();

const isDirectRun = (() => {
  if (runningAsSea) return true;
  if (process.env.VITEST) return false;
  const entry = process.argv[1] ?? '';
  return entry.endsWith('cli.ts') || entry.endsWith('desktop-bridge.cjs');
})();

if (isDirectRun) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code;
    },
    (err) => {
      console.error(`[bridge:error] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
}
