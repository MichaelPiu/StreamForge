import { execFile, spawn } from 'node:child_process';

/**
 * Astrazione dell'esecuzione di strumenti di sistema senza shell (shell: false).
 * In produzione usa node:child_process (execFile / spawn); nei test viene sostituita
 * da un simulatore dell'OS per macOS, Windows e Linux.
 */

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ExecOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
}

export interface CommandRunner {
  exec(file: string, args: readonly string[], opts?: ExecOptions): Promise<RunResult>;
  spawnDetached(file: string, args: readonly string[]): Promise<{ pid?: number }>;
}

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_BUFFER = 512 * 1024;

export const nodeCommandRunner: CommandRunner = {
  exec(file, args, opts = {}) {
    return new Promise<RunResult>((resolve, reject) => {
      const env = opts.env ? { ...process.env, ...opts.env } : process.env;
      execFile(
        file,
        [...args],
        {
          shell: false,
          timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: MAX_BUFFER,
          windowsHide: true,
          env,
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code;
          if (typeof code === 'number') return resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: code });
          if (code === 'ENOENT') return reject(new Error(`Strumento di sistema non trovato: ${file}`));
          return reject(new Error(`Esecuzione di ${file} fallita: ${err.message}`));
        },
      );
    });
  },

  spawnDetached(file, args) {
    return new Promise<{ pid?: number }>((resolve, reject) => {
      const child = spawn(file, [...args], {
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(`Avvio di ${file} fallito: ${err.message}`));
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve({ pid: child.pid });
      });
    });
  },
};
