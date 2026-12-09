import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_SERVICE_NAME,
  CredentialStoreError,
  MacOsCredentialStore,
  UnsupportedCredentialStore,
  WindowsCredentialStore,
  createCredentialStore,
  nodeCommandRunner,
  validateKeyId,
  validateSecret,
  type CommandResult,
  type CommandRunOptions,
  type CommandRunner,
} from '../src/credentials/index.ts';

const VALID_KEY_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SYNTHETIC_SECRET = 'synthetic-test-secret-with-"quotes"-and-\nnewline-é';

interface RecordedCall {
  file: string;
  args: readonly string[];
  options: CommandRunOptions;
}

/** Simulatore in-memory del comportamento di `/usr/bin/security` (macOS Keychain). */
function createMacMockRunner(overrides?: Partial<{ failNextSetWith: CommandResult; forceResult: CommandResult }>) {
  const vault = new Map<string, string>();
  const calls: RecordedCall[] = [];
  let failNextSet = overrides?.failNextSetWith ?? null;

  const runner: CommandRunner = {
    async exec(file, args, options = {}) {
      calls.push({ file, args: [...args], options });
      if (overrides?.forceResult) return overrides.forceResult;

      if (args[0] === '-i') {
        if (failNextSet) {
          const r = failNextSet;
          failNextSet = null;
          return r;
        }
        const line = (options.stdin ?? '').trim();
        const m = /^add-generic-password -U -s ([^\s]+) -a ([^\s]+) -w ([^\s]+)$/.exec(line);
        if (!m) return { code: 2, stdout: '', stderr: 'syntax error', timedOut: false };
        vault.set(`${m[1]}|${m[2]}`, m[3]!);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }

      if (args[0] === 'find-generic-password') {
        const sIdx = args.indexOf('-s');
        const aIdx = args.indexOf('-a');
        const key = `${args[sIdx + 1]}|${args[aIdx + 1]}`;
        const val = vault.get(key);
        if (val === undefined) return { code: 44, stdout: '', stderr: 'The specified item could not be found', timedOut: false };
        return { code: 0, stdout: args.includes('-w') ? `${val}\n` : 'keychain: "login.keychain-db"\n', stderr: '', timedOut: false };
      }

      if (args[0] === 'delete-generic-password') {
        const sIdx = args.indexOf('-s');
        const aIdx = args.indexOf('-a');
        const key = `${args[sIdx + 1]}|${args[aIdx + 1]}`;
        if (!vault.delete(key)) return { code: 44, stdout: '', stderr: 'The specified item could not be found', timedOut: false };
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }

      return { code: 1, stdout: '', stderr: 'unknown command', timedOut: false };
    },
  };

  return { runner, calls, vault, setFailNextSet: (r: CommandResult) => (failNextSet = r) };
}

/** Simulatore in-memory del comportamento di Windows Credential Manager via PowerShell P/Invoke. */
function createWinMockRunner(overrides?: Partial<{ forceResult: CommandResult }>) {
  const vault = new Map<string, string>();
  const calls: RecordedCall[] = [];

  const runner: CommandRunner = {
    async exec(file, args, options = {}) {
      calls.push({ file, args: [...args], options });
      if (overrides?.forceResult) return overrides.forceResult;
      const script = args[args.length - 1] ?? '';

      const writeM = /::Write\('([^']+)', '([^']+)', \$secret\)/.exec(script);
      if (writeM) {
        vault.set(writeM[1]!, options.stdin ?? '');
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      }
      const readM = /::Read\('([^']+)', \[ref\]\$secret\)/.exec(script);
      if (readM) {
        const val = vault.get(readM[1]!);
        if (val === undefined) return { code: 44, stdout: '', stderr: '', timedOut: false };
        return { code: 0, stdout: val, stderr: '', timedOut: false };
      }
      const existsM = /::Exists\('([^']+)'\)/.exec(script);
      if (existsM) {
        return { code: vault.has(existsM[1]!) ? 0 : 44, stdout: '', stderr: '', timedOut: false };
      }
      const delM = /::Delete\('([^']+)'\)/.exec(script);
      if (delM) {
        return { code: vault.delete(delM[1]!) ? 0 : 44, stdout: '', stderr: '', timedOut: false };
      }
      return { code: 1, stdout: '', stderr: 'unexpected script', timedOut: false };
    },
  };

  return { runner, calls, vault };
}

describe('CredentialStore — validazione input e factory', () => {
  it('valida rigorosamente keyId (ULID 26 char) e secret', () => {
    expect(validateKeyId(VALID_KEY_ID)).toBe(VALID_KEY_ID);
    for (const bad of ['', 'short', '01ARZ3NDEKTSV4RRFFQ69G5FAV;rm -rf /', '01arz3ndektsv4rrffq69g5fav', '01ARZ3NDEKTSV4RRFFQ69G5FIO', null, 123]) {
      expect(() => validateKeyId(bad)).toThrowError(CredentialStoreError);
      try {
        validateKeyId(bad);
      } catch (e) {
        expect((e as CredentialStoreError).code).toBe('invalid_key_id');
      }
    }

    expect(validateSecret('abc')).toBe('abc');
    expect(validateSecret('a'.repeat(1024))).toHaveLength(1024);
    expect(validateSecret('sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_syntheticSecretTokenValue0123456789abcdef')).toBeTruthy();
    // 600 caratteri 'é' = 1200 byte UTF-8 (> 1024 byte): rifiutato anche se length < 1024.
    for (const badSecret of ['', null, undefined, 'x'.repeat(1025), 'é'.repeat(600)]) {
      expect(() => validateSecret(badSecret)).toThrowError(CredentialStoreError);
      try {
        validateSecret(badSecret);
      } catch (e) {
        expect((e as CredentialStoreError).code).toBe('invalid_secret');
      }
    }
  });

  it('factory seleziona il backend corretto per piattaforma e rifiuta Linux senza fallback', async () => {
    expect(createCredentialStore({ platform: 'darwin' }).backend).toBe('macos-keychain');
    expect(createCredentialStore({ platform: 'win32' }).backend).toBe('windows-credman');

    const linuxStore = createCredentialStore({ platform: 'linux' });
    expect(linuxStore).toBeInstanceOf(UnsupportedCredentialStore);
    expect(linuxStore.backend).toBe('unsupported');
    await expect(linuxStore.set(VALID_KEY_ID, 'synth')).rejects.toMatchObject({ code: 'unsupported_platform' });
    await expect(linuxStore.get(VALID_KEY_ID)).rejects.toMatchObject({ code: 'unsupported_platform' });
    await expect(linuxStore.delete(VALID_KEY_ID)).rejects.toMatchObject({ code: 'unsupported_platform' });
    await expect(linuxStore.has(VALID_KEY_ID)).rejects.toMatchObject({ code: 'unsupported_platform' });
  });
});

describe('MacOsCredentialStore — simulatore /usr/bin/security', () => {
  it('set/get/has/delete, sostituzione atomica (-U) e zero segreti in argv o env', async () => {
    const mock = createMacMockRunner();
    const store = new MacOsCredentialStore(mock.runner);

    expect(await store.has(VALID_KEY_ID)).toBe(false);
    expect(await store.get(VALID_KEY_ID)).toBeNull();
    expect(await store.delete(VALID_KEY_ID)).toBe(false);

    await store.set(VALID_KEY_ID, SYNTHETIC_SECRET);
    expect(await store.has(VALID_KEY_ID)).toBe(true);
    expect(await store.get(VALID_KEY_ID)).toBe(SYNTHETIC_SECRET);

    // Verifica stdin-only e assenza del segreto in argv/env.
    const setCall = mock.calls[3]!;
    expect(setCall.file).toBe('/usr/bin/security');
    expect(setCall.args).toEqual(['-i']);
    expect(JSON.stringify(setCall.args)).not.toContain(SYNTHETIC_SECRET);
    expect(JSON.stringify(setCall.options.env ?? {})).not.toContain(SYNTHETIC_SECRET);
    expect(setCall.options.stdin).toContain(`add-generic-password -U -s ${CREDENTIAL_SERVICE_NAME} -a api-key:${VALID_KEY_ID} -w sfhex:`);
    expect(setCall.options.stdin).not.toContain(SYNTHETIC_SECRET);

    // Sostituzione fallita (validazione > 1024 byte): non invoca il runner e non perde la credenziale precedente.
    const callsBeforeInvalid = mock.calls.length;
    await expect(store.set(VALID_KEY_ID, 'é'.repeat(600))).rejects.toMatchObject({ code: 'invalid_secret' });
    expect(mock.calls.length).toBe(callsBeforeInvalid);
    expect(await store.get(VALID_KEY_ID)).toBe(SYNTHETIC_SECRET);

    // Sostituzione fallita (vault bloccato): non perde la credenziale precedente.
    mock.setFailNextSet({ code: 36, stdout: '', stderr: 'User interaction is not allowed', timedOut: false });
    await expect(store.set(VALID_KEY_ID, 'new-secret-value')).rejects.toMatchObject({ code: 'vault_locked' });
    expect(await store.get(VALID_KEY_ID)).toBe(SYNTHETIC_SECRET);

    // Sostituzione riuscita e cancellazione.
    await store.set(VALID_KEY_ID, 'replaced-secret-value');
    expect(await store.get(VALID_KEY_ID)).toBe('replaced-secret-value');
    expect(await store.delete(VALID_KEY_ID)).toBe(true);
    expect(await store.has(VALID_KEY_ID)).toBe(false);
    expect(await store.get(VALID_KEY_ID)).toBeNull();
  });

  it('classifica timeout, vault bloccato, vault non disponibile, exit inattesi e non espone mai il segreto negli errori', async () => {
    const cases: [CommandResult, string][] = [
      [{ code: null, stdout: '', stderr: '', timedOut: true }, 'timeout'],
      [{ code: 36, stdout: '', stderr: 'errSecInteractionNotAllowed', timedOut: false }, 'vault_locked'],
      [{ code: 51, stdout: '', stderr: 'errSecAuthFailed', timedOut: false }, 'vault_locked'],
      [{ code: null, stdout: '', stderr: '', timedOut: false, spawnErrorCode: 'ENOENT' }, 'vault_unavailable'],
      [{ code: 99, stdout: '', stderr: `leak:${SYNTHETIC_SECRET}`, timedOut: false }, 'io_error'],
    ];

    for (const [forceResult, expectedCode] of cases) {
      const store = new MacOsCredentialStore(createMacMockRunner({ forceResult }).runner);
      try {
        await store.set(VALID_KEY_ID, SYNTHETIC_SECRET);
        expect.unreachable('expected error');
      } catch (e) {
        expect(e).toBeInstanceOf(CredentialStoreError);
        expect((e as CredentialStoreError).code).toBe(expectedCode);
        expect((e as CredentialStoreError).message).not.toContain(SYNTHETIC_SECRET);
      }
    }
  });
});

describe('WindowsCredentialStore — simulatore Windows Credential Manager', () => {
  it('set/get/has/delete via CredWriteW/CredReadW/CredDeleteW con segreto solo su stdin', async () => {
    const mock = createWinMockRunner();
    const store = new WindowsCredentialStore(mock.runner);

    expect(await store.has(VALID_KEY_ID)).toBe(false);
    expect(await store.get(VALID_KEY_ID)).toBeNull();
    expect(await store.delete(VALID_KEY_ID)).toBe(false);

    await store.set(VALID_KEY_ID, SYNTHETIC_SECRET);
    expect(await store.has(VALID_KEY_ID)).toBe(true);
    expect(await store.get(VALID_KEY_ID)).toBe(SYNTHETIC_SECRET);

    const setCall = mock.calls[3]!;
    expect(setCall.file).toBe('powershell.exe');
    expect(setCall.args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
    expect(JSON.stringify(setCall.args)).not.toContain(SYNTHETIC_SECRET);
    expect(JSON.stringify(setCall.options.env ?? {})).not.toContain(SYNTHETIC_SECRET);
    expect(setCall.options.stdin).toBe(SYNTHETIC_SECRET);
    const setScript = setCall.args[5]!;
    expect(setScript.indexOf('[Console]::InputEncoding = [System.Text.Encoding]::UTF8')).toBeGreaterThan(-1);
    expect(setScript.indexOf('[Console]::InputEncoding = [System.Text.Encoding]::UTF8')).toBeLessThan(setScript.indexOf('[Console]::In.ReadToEnd()'));

    const getCall = mock.calls[5]!;
    const getScript = getCall.args[5]!;
    expect(getScript.indexOf('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')).toBeGreaterThan(-1);
    expect(getScript.indexOf('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')).toBeLessThan(getScript.indexOf('[Console]::Out.Write($secret)'));

    await store.set(VALID_KEY_ID, 'win-replaced-secret');
    expect(await store.get(VALID_KEY_ID)).toBe('win-replaced-secret');
    expect(await store.delete(VALID_KEY_ID)).toBe(true);
    expect(await store.has(VALID_KEY_ID)).toBe(false);
  });

  it('classifica timeout, Constrained Language Mode / Add-Type bloccato, accesso negato ed exit inattesi senza fallback', async () => {
    const cases: [CommandResult, string][] = [
      [{ code: null, stdout: '', stderr: '', timedOut: true }, 'timeout'],
      [{ code: 50, stdout: '', stderr: 'ConstrainedLanguage', timedOut: false }, 'vault_unavailable'],
      [{ code: null, stdout: '', stderr: '', timedOut: false, spawnErrorCode: 'ENOENT' }, 'vault_unavailable'],
      [{ code: 36, stdout: '', stderr: 'Access denied', timedOut: false }, 'vault_locked'],
      [{ code: 1, stdout: '', stderr: `leak:${SYNTHETIC_SECRET}`, timedOut: false }, 'io_error'],
    ];

    for (const [forceResult, expectedCode] of cases) {
      const store = new WindowsCredentialStore(createWinMockRunner({ forceResult }).runner);
      try {
        await store.set(VALID_KEY_ID, SYNTHETIC_SECRET);
        expect.unreachable('expected error');
      } catch (e) {
        expect(e).toBeInstanceOf(CredentialStoreError);
        expect((e as CredentialStoreError).code).toBe(expectedCode);
        expect((e as CredentialStoreError).message).not.toContain(SYNTHETIC_SECRET);
      }
    }
  });
});

describe('nodeCommandRunner — esecuzione processo reale (shell: false, stdin, timeout)', () => {
  it('passa stdin al processo figlio con shell: false e applica il timeout', async () => {
    const ok = await nodeCommandRunner.exec(
      process.execPath,
      ['-e', 'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write("OK:" + d));'],
      { stdin: 'payload-via-stdin', timeoutMs: 3000 },
    );
    expect(ok.code).toBe(0);
    expect(ok.timedOut).toBe(false);
    expect(ok.stdout).toBe('OK:payload-via-stdin');

    const timed = await nodeCommandRunner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 120 });
    expect(timed.timedOut).toBe(true);
  });
});
