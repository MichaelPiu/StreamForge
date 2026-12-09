import { spawn } from 'node:child_process';
import type { CommandResult, CommandRunOptions, CommandRunner } from './types.ts';

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Runner di processi reali con `shell: false`, timeout esplicito e passaggio dati via stdin.
 * Non logga mai stdin, stdout o stderr per evitare qualsiasi esposizione accidentale di segreti.
 */
export const nodeCommandRunner: CommandRunner = {
  exec(file: string, args: readonly string[], options: CommandRunOptions = {}): Promise<CommandResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const finish = (res: CommandResult) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      const child = spawn(file, [...args], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...(options.env ? { env: options.env } : {}),
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {
          /* processo già terminato */
        }
      }, timeoutMs);
      timer.unref();

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (Buffer.byteLength(stdout, 'utf8') < MAX_OUTPUT_BYTES) {
          stdout += chunk;
        }
      });
      child.stderr?.on('data', (chunk: string) => {
        if (Buffer.byteLength(stderr, 'utf8') < MAX_OUTPUT_BYTES) {
          stderr += chunk;
        }
      });

      child.once('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        finish({ code: null, stdout, stderr, timedOut, spawnErrorCode: err.code });
      });

      child.once('close', (code) => {
        clearTimeout(timer);
        finish({ code, stdout, stderr, timedOut });
      });

      if (child.stdin) {
        child.stdin.on('error', () => {
          /* EPIPE se il figlio esce prima di leggere stdin */
        });
        if (options.stdin !== undefined) {
          child.stdin.end(options.stdin, 'utf8');
        } else {
          child.stdin.end();
        }
      }
    });
  },
};
