import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isInsecureRemoteUrl, isLoopbackHost, loadConfig, normalizeServerUrl, saveConfig, toWebSocketUrl } from '../src/config.ts';
import { nodeCommandRunner } from '../src/exec.ts';
import { BridgePolicyEngine, PolicyError, isForbiddenExecutable, validateAppEntry } from '../src/policy.ts';

describe('Desktop Bridge: validazione allowlist, symlink, processName e policy', () => {
  it('accetta voci allowlist valide e processName coerenti con l’eseguibile', () => {
    expect(validateAppEntry({ id: 'obs', name: 'OBS Studio', executable: '/Applications/OBS.app', processName: 'OBS' })).toEqual({
      ok: true,
      entry: { id: 'obs', name: 'OBS Studio', executable: '/Applications/OBS.app', processName: 'OBS' },
    });
    expect(validateAppEntry({ id: 'obs_mac', name: 'OBS', executable: 'OBS.app', args: ['--startreplaybuffer'] })).toEqual({
      ok: true,
      entry: { id: 'obs_mac', name: 'OBS', executable: 'OBS.app', args: ['--startreplaybuffer'] },
    });
    expect(validateAppEntry({ id: 'obs-win', name: 'OBS', executable: 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe', processName: 'obs64' })).toEqual({
      ok: true,
      entry: { id: 'obs-win', name: 'OBS', executable: 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe', processName: 'obs64' },
    });
    expect(validateAppEntry({ id: 'vlc', name: 'VLC', executable: '/usr/bin/vlc', args: ['--quiet'] })).toEqual({
      ok: true,
      entry: { id: 'vlc', name: 'VLC', executable: '/usr/bin/vlc', args: ['--quiet'] },
    });
  });

  it('rifiuta shell, interpreti (anche con versioni), launcher, downloader, traversal e processName estranei', () => {
    const forbidden = [
      '/bin/sh',
      '/bin/bash',
      '/bin/zsh',
      'C:\\Windows\\System32\\cmd.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      '/usr/local/bin/pwsh7.4',
      '/usr/bin/osascript',
      '/usr/bin/sudo',
      '/usr/bin/env',
      '/usr/bin/python',
      '/usr/bin/python3',
      '/usr/bin/python3.12',
      'C:\\Python312\\python3.12.exe',
      '/usr/local/bin/node',
      '/usr/local/bin/node26',
      '/usr/bin/perl5.34',
      '/usr/bin/ruby3.2',
      '/usr/bin/php8.3',
      '/usr/bin/lua5.4',
      '/usr/bin/open',
      '/usr/bin/xdg-open',
      'C:\\Windows\\System32\\rundll32.exe',
      'C:\\Windows\\System32\\regsvr32.exe',
      '/usr/bin/curl',
      '/usr/bin/wget',
      'C:\\Windows\\System32\\mshta.exe',
    ];
    for (const executable of forbidden) {
      expect(isForbiddenExecutable(executable), executable).toBe(true);
      expect(validateAppEntry({ id: 'bad', name: 'Bad', executable }).ok, executable).toBe(false);
    }

    // Percorsi non validi
    expect(validateAppEntry({ id: 'rel', name: 'Rel', executable: './obs' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'trav', name: 'Trav', executable: '/usr/bin/../../bin/vlc' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'ctrl', name: 'Ctrl', executable: '/usr/bin/vlc\nwhoami' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'BAD ID', name: 'Bad', executable: '/usr/bin/vlc' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'args', name: 'Args', executable: '/usr/bin/vlc', args: Array.from({ length: 17 }, () => 'x') }).ok).toBe(false);

    // Tentativi di chiudere processi estranei o critici tramite processName
    expect(validateAppEntry({ id: 'vlc', name: 'VLC', executable: '/usr/bin/vlc', processName: 'explorer' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'vlc', name: 'VLC', executable: '/usr/bin/vlc', processName: 'systemd' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'vlc', name: 'VLC', executable: '/usr/bin/vlc', processName: 'obs64' }).ok).toBe(false);
    expect(validateAppEntry({ id: 'vlc', name: 'VLC', executable: '/usr/bin/vlc', processName: 'WindowServer' }).ok).toBe(false);
  });

  it('localAllowlistOnly è true per impostazione predefinita e risolve i symlink reali prima di autorizzare', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-bridge-sym-'));
    try {
      // Default: localAllowlistOnly = true -> ignora allowlist dal server
      const defPolicy = new BridgePolicyEngine();
      defPolicy.applyServerPolicy(['app:launch'], [{ id: 'remote_obs', name: 'OBS', executable: '/usr/bin/obs' }]);
      expect(() => defPolicy.authorize('app.launch', { appId: 'remote_obs' })).toThrow(/allowlist/);

      // Symlink reale verso /bin/sh: bloccato dopo realpathSync!
      const evilLink = join(dir, 'my-harmless-game');
      const goodFile = join(dir, 'stream-tool');
      writeFileSync(goodFile, '#!/bin/true\n');
      if (process.platform !== 'win32') {
        symlinkSync('/bin/sh', evilLink);
        const policy = new BridgePolicyEngine({
          localAllowlist: [
            { id: 'evil', name: 'Gioco', executable: evilLink },
            { id: 'good', name: 'Tool', executable: goodFile },
          ],
        });
        policy.applyServerPolicy(['app:launch'], []);
        expect(() => policy.authorize('app.launch', { appId: 'evil' })).toThrow(/vietato/);
        const ok = policy.authorize('app.launch', { appId: 'good' });
        expect(ok.op).toBe('app.launch');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rifiuta operazioni arbitrarie, permessi mancanti, app fuori allowlist e contrabbando di parametri', () => {
    const policy = new BridgePolicyEngine({
      localAllowlistOnly: false,
      localAllowedPermissions: ['app:launch', 'audio:read', 'audio:control', 'window:read'],
    });
    policy.applyServerPolicy(
      ['app:launch', 'app:close', 'audio:read', 'audio:control'],
      [{ id: 'obs', name: 'OBS', executable: '/usr/bin/obs' }],
    );

    expect(() => policy.authorize('shell.exec', { cmd: 'whoami' })).toThrowError(PolicyError);
    expect(() => policy.authorize('app.close', { appId: 'obs' })).toThrow(/Permesso/);
    expect(policy.authorize('app.launch', { appId: 'obs' })).toEqual({
      op: 'app.launch',
      entry: { id: 'obs', name: 'OBS', executable: '/usr/bin/obs' },
    });
    expect(() => policy.authorize('app.launch', { appId: 'calc' })).toThrow(/allowlist/);
    expect(() => policy.authorize('app.launch', { appId: 'obs', executable: '/bin/sh', args: ['-c', 'id'] })).toThrow(/Parametri arbitrari/);
  });

  it('policy di trasporto: consente http/ws solo su loopback, rifiuta host remoti senza --allow-insecure-lan', () => {
    // Loopback riconosciuti
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.0.0.2', '127.255.255.254', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
    // Host non loopback (inclusi trucchi testuali)
    for (const h of ['localhost.evil.com', '127.0.0.1.evil.com', 'my-localhost', 'umbrel.local', '192.168.1.10', '10.0.0.5', '128.0.0.1', 'example.com', '::2', 'fe80::1']) {
      expect(isLoopbackHost(h), h).toBe(false);
    }

    // Loopback http -> ws consentito di default
    expect(toWebSocketUrl('http://127.0.0.1:3990')).toBe('ws://127.0.0.1:3990/ws/bridge');
    expect(toWebSocketUrl('http://localhost:3990')).toBe('ws://localhost:3990/ws/bridge');
    expect(toWebSocketUrl('http://[::1]:3990')).toBe('ws://[::1]:3990/ws/bridge');

    // Remoto https -> wss consentito di default
    expect(toWebSocketUrl('https://umbrel.tailnet.ts.net')).toBe('wss://umbrel.tailnet.ts.net/ws/bridge');
    expect(isInsecureRemoteUrl('https://umbrel.tailnet.ts.net')).toBe(false);

    // Remoto http -> RIFIUTATO senza allowInsecureLan
    expect(() => normalizeServerUrl('http://umbrel.local:3990')).toThrow(/--allow-insecure-lan/);
    expect(() => toWebSocketUrl('http://192.168.1.50:3990')).toThrow(/--allow-insecure-lan/);
    expect(() => normalizeServerUrl('http://localhost.evil.com:3990')).toThrow(/--allow-insecure-lan/);

    // Remoto http -> consentito solo con opt-in esplicito allowInsecureLan: true
    expect(toWebSocketUrl('http://umbrel.local:3990', { allowInsecureLan: true })).toBe('ws://umbrel.local:3990/ws/bridge');
    expect(isInsecureRemoteUrl('http://umbrel.local:3990')).toBe(true);
    expect(isInsecureRemoteUrl('http://127.0.0.1:3990')).toBe(false);

    // Credenziali nell'URL sempre rifiutate
    expect(() => normalizeServerUrl('https://user:pass@umbrel.example')).toThrow(/credenziali/);
  });

  it('saveConfig scrive in modo atomico con permessi 0600 e preserva localAllowlistOnly=true di default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-bridge-cfg-'));
    const cfgPath = join(dir, 'config.json');
    try {
      saveConfig(cfgPath, {
        serverUrl: 'https://sf.example',
        deviceId: '01TEST',
        name: 'PC',
        token: 'sfb_test_token',
      });
      if (process.platform !== 'win32') {
        expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      }
      const loaded = loadConfig(cfgPath)!;
      expect(loaded.localAllowlistOnly).toBe(true);
      expect(loaded.allowInsecureLan).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('nodeCommandRunner reale: esegue processi innocui con shell: false e applica il timeout', async () => {
    // Argomento con metacaratteri shell: con shell: false viene stampato letteralmente, mai interpretato
    const payload = 'hello; echo INJECTED && whoami $(id)';
    const ok = await nodeCommandRunner.exec(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', payload]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe(payload);

    // Timeout reale su processo lento
    await expect(
      nodeCommandRunner.exec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 150 }),
    ).rejects.toThrow(/fallita/);
  });
});
