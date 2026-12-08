import type { CommandRunner } from '../exec.ts';
import type { BridgePlatform } from '../protocol.ts';
import { createLinuxAdapter } from './linux.ts';
import { createMacOsAdapter } from './macos.ts';
import type { OsAdapter } from './types.ts';
import { createWindowsAdapter } from './windows.ts';

export type { OsAdapter };

export function createAdapter(platform: BridgePlatform, runner: CommandRunner): OsAdapter {
  if (platform === 'darwin') return createMacOsAdapter(runner);
  if (platform === 'win32') return createWindowsAdapter(runner);
  return createLinuxAdapter(runner);
}

export function detectPlatform(raw: NodeJS.Platform = process.platform): BridgePlatform {
  if (raw === 'darwin' || raw === 'win32' || raw === 'linux') return raw;
  return 'linux';
}
