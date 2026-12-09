import { MacOsCredentialStore } from './macos.ts';
import { nodeCommandRunner } from './runner.ts';
import { type CommandRunner, type CredentialStore } from './types.ts';
import { UnsupportedCredentialStore } from './unsupported.ts';
import { WindowsCredentialStore } from './windows.ts';

export * from './types.ts';
export { MacOsCredentialStore } from './macos.ts';
export { WindowsCredentialStore } from './windows.ts';
export { UnsupportedCredentialStore } from './unsupported.ts';
export { nodeCommandRunner } from './runner.ts';

export interface CreateCredentialStoreOptions {
  platform?: NodeJS.Platform | string;
  runner?: CommandRunner;
  timeoutMs?: number;
}

export function createCredentialStore(options: CreateCredentialStoreOptions = {}): CredentialStore {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? nodeCommandRunner;
  if (platform === 'darwin') {
    return new MacOsCredentialStore(runner, options.timeoutMs);
  }
  if (platform === 'win32') {
    return new WindowsCredentialStore(runner, options.timeoutMs);
  }
  return new UnsupportedCredentialStore(platform);
}
