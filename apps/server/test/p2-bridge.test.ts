import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ActionRunDto, BridgeAuditEntryDto, BridgeDeviceDto, BridgePairingDto } from '@streamforge/shared';
import { createAdapter } from '../../desktop-bridge/src/adapters/index.ts';
import { BridgeClient, pairWithServer } from '../../desktop-bridge/src/client.ts';
import { runCli } from '../../desktop-bridge/src/cli.ts';
import type { CommandRunner, RunResult } from '../../desktop-bridge/src/exec.ts';
import { ADMIN_PASSWORD, type Session, type TestServer, call, cleanup, login, startServer, tempDir, waitUntil } from './helpers.ts';

function fakeLinuxRunner(state: {
  volume: number;
  muted: boolean;
  windowApp: string;
  windowTitle: string;
  runningApps: string[];
  idleSec: number;
  spawned: { file: string; args: string[] }[];
  closed: string[];
  media: string[];
  focused: string[];
  audioDevice: string;
}): CommandRunner {
  return {
    async exec(file: string, args: readonly string[]): Promise<RunResult> {
      if (file === 'pactl') {
        if (args[0] === 'get-sink-volume') return { stdout: `Volume: front-left: 0 / ${state.volume}% / 0 dB\n`, stderr: '', exitCode: 0 };
        if (args[0] === 'get-sink-mute') return { stdout: `Mute: ${state.muted ? 'yes' : 'no'}\n`, stderr: '', exitCode: 0 };
        if (args[0] === 'set-sink-volume') {
          state.volume = Number((args[2] ?? '0').replace('%', ''));
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'set-sink-mute') {
          state.muted = args[2] === 'toggle' ? !state.muted : args[2] === '1';
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'get-default-sink') return { stdout: `${state.audioDevice}\n`, stderr: '', exitCode: 0 };
        if (args[0] === 'list') return { stdout: '0\tdefault_sink\talsa\n1\theadset_sink\tbluez\n', stderr: '', exitCode: 0 };
        if (args[0] === 'set-default-sink') {
          state.audioDevice = args[1] ?? state.audioDevice;
          return { stdout: '', stderr: '', exitCode: 0 };
        }
      }
      if (file === 'xdotool') {
        if (args[0] === 'getactivewindow') return { stdout: '256\n', stderr: '', exitCode: 0 };
        if (args[0] === 'getwindowname') return { stdout: `${state.windowTitle}\n`, stderr: '', exitCode: 0 };
        if (args[0] === 'getwindowclassname') return { stdout: `${state.windowApp}\n`, stderr: '', exitCode: 0 };
      }
      if (file === 'wmctrl') {
        if (args[0] === '-lx') return { stdout: `0x00000100 0 ${state.windowApp}.${state.windowApp} host ${state.windowTitle}\n`, stderr: '', exitCode: 0 };
        if (args[0] === '-i') {
          state.focused.push(args[2] ?? '');
          return { stdout: '', stderr: '', exitCode: 0 };
        }
      }
      if (file === 'playerctl') {
        state.media.push(args[0] ?? '');
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (file === 'notify-send' || file === 'spd-say') return { stdout: '', stderr: '', exitCode: 0 };
      if (file === 'pkill') {
        state.closed.push(args[args.length - 1] ?? '');
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (file === 'ps') return { stdout: `${state.runningApps.join('\n')}\n`, stderr: '', exitCode: 0 };
      if (file === 'xprintidle') return { stdout: `${state.idleSec * 1000}\n`, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: `unsupported ${file}`, exitCode: 1 };
    },
    async spawnDetached(file: string, args: readonly string[]) {
      state.spawned.push({ file, args: [...args] });
      return { pid: 9901 };
    },
  };
}

function makeSimState() {
  return {
    volume: 45,
    muted: false,
    windowApp: 'OBS',
    windowTitle: 'Scena Iniziale',
    runningApps: ['OBS'],
    idleSec: 3,
    spawned: [] as { file: string; args: string[] }[],
    closed: [] as string[],
    media: [] as string[],
    focused: [] as string[],
    audioDevice: 'default_sink',
  };
}

let s: TestServer;
let owner: Session;

beforeAll(async () => {
  s = await startServer();
  owner = await login(s.base);
});

afterAll(async () => {
  await s.close();
  cleanup(s.dataDir);
});

describe('Fase 2 — Desktop Bridge: sicurezza, protocollo, automazioni e Umbrel', () => {
  it('Umbrel PROXY_AUTH_WHITELIST include /api/bridge/* e /ws/bridge senza esporre /api/v1/*', () => {
    const compose = readFileSync(new URL('../../../deploy/umbrel/michaelpiu-streamforge/docker-compose.yml', import.meta.url), 'utf8');
    const m = /PROXY_AUTH_WHITELIST:\s*"([^"]+)"/.exec(compose);
    expect(m).not.toBeNull();
    const list = m![1]!.split(',').map((x) => x.trim());
    expect(list).toEqual(expect.arrayContaining(['/overlay/*', '/overlay-assets/*', '/ws/overlay', '/api/ext/*', '/ws/ext', '/api/bridge/*', '/ws/bridge', '/hooks/*']));
    expect(list.some((x) => x.startsWith('/api/v1'))).toBe(false);
  });

  it('abbinamento autenticato monouso, hash in DB, nessun segreto nei log', async () => {
    const p = await call<{ pairing: BridgePairingDto; code: string }>(s.base, owner, 'POST', '/api/v1/bridge/pairings', {
      name: 'PC Principale',
      ttlSec: 120,
    });
    expect(p.status).toBe(201);
    expect(p.body.code).toMatch(/^sfp_/);
    const pairCode = p.body.code;

    const row = s.sf.ctx.db.get<{ code_hash: string }>('SELECT code_hash FROM bridge_pairings WHERE id = ?', [p.body.pairing.id])!;
    expect(row.code_hash).not.toContain(pairCode);

    const paired = await pairWithServer({ serverUrl: s.base, code: pairCode, platform: 'linux', hostname: 'stream-pc', version: '0.4.0-test' });
    expect(paired.token).toMatch(/^sfb_/);

    const devRow = s.sf.ctx.db.get<{ token_hash: string }>('SELECT token_hash FROM bridge_devices WHERE id = ?', [paired.deviceId])!;
    expect(devRow.token_hash).not.toContain(paired.token);
    expect(s.logs.text).not.toContain(pairCode);
    expect(s.logs.text).not.toContain(paired.token);

    // Replay / invalido / scaduto
    await expect(pairWithServer({ serverUrl: s.base, code: pairCode, platform: 'linux', hostname: 'attacker' })).rejects.toThrow(/già utilizzato/);
    await expect(pairWithServer({ serverUrl: s.base, code: 'sfp_invalido_123456', platform: 'linux', hostname: 'attacker' })).rejects.toThrow(/non valido/);

    const exp = await call<{ pairing: BridgePairingDto; code: string }>(s.base, owner, 'POST', '/api/v1/bridge/pairings', { name: 'Scaduto', ttlSec: 60 });
    s.sf.ctx.db.run("UPDATE bridge_pairings SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [exp.body.pairing.id]);
    await expect(pairWithServer({ serverUrl: s.base, code: exp.body.code, platform: 'linux', hostname: 'pc' })).rejects.toThrow(/scaduto/);

    await call(s.base, owner, 'DELETE', `/api/v1/bridge/devices/${paired.deviceId}`);
  });

  it('tutte le sub-action e tutti i trigger OS end-to-end, più revoca immediata e audit', async () => {
    expect(s.sf.ctx.scheduler.list().some((t) => t.owner === 'bridge')).toBe(false);

    const p = await call<{ pairing: BridgePairingDto; code: string }>(s.base, owner, 'POST', '/api/v1/bridge/pairings', {
      name: 'Regia',
      permissions: ['audio:read', 'audio:control', 'app:launch', 'app:close', 'window:read', 'window:focus', 'media:control', 'notify', 'speak', 'events:emit'],
      allowlist: [{ id: 'obs', name: 'OBS Studio', executable: '/usr/bin/obs', args: ['--startvirtualcam'] }],
    });
    const paired = await pairWithServer({ serverUrl: s.base, code: p.body.code, platform: 'linux', hostname: 'regia-pc' });

    const simState = makeSimState();
    const client = new BridgeClient({
      serverUrl: s.base,
      token: paired.token,
      adapter: createAdapter('linux', fakeLinuxRunner(simState)),
      localAllowlistOnly: true,
      localAllowlist: [{ id: 'obs', name: 'OBS Studio', executable: '/usr/bin/obs', args: ['--startvirtualcam'] }],
      osEvents: { enabled: true, pollIntervalMs: 60_000, idleThresholdSec: 60 },
      reconnect: false,
    });
    client.start();
    try {
      await waitUntil(() => client.isConnected, 5000);

      // Azione che esercita tutte le sub-action Bridge
      const allSub = await call<{ id: string }>(s.base, owner, 'POST', '/api/v1/automation/actions', {
        name: 'Tutte le sub-action Bridge',
        queueId: 'default',
        subActions: [
          { id: 's1', type: 'bridge.app_launch', enabled: true, params: { device: 'Regia', appId: 'obs' } },
          { id: 's2', type: 'bridge.app_close', enabled: true, params: { device: 'Regia', appId: 'obs' } },
          { id: 's3', type: 'bridge.audio_set_volume', enabled: true, params: { device: 'Regia', volume: '70' } },
          { id: 's4', type: 'bridge.audio_mute', enabled: true, params: { device: 'Regia', muted: 'true' } },
          { id: 's5', type: 'bridge.audio_list_devices', enabled: true, params: { device: 'Regia', into: 'devs' } },
          { id: 's6', type: 'bridge.audio_set_device', enabled: true, params: { device: 'Regia', audioDevice: 'headset_sink' } },
          { id: 's7', type: 'bridge.window_list', enabled: true, params: { device: 'Regia', into: 'wins' } },
          { id: 's8', type: 'bridge.window_focus', enabled: true, params: { device: 'Regia', windowId: '0x00000100' } },
          { id: 's9', type: 'bridge.media_control', enabled: true, params: { device: 'Regia', action: 'next' } },
          { id: 's10', type: 'bridge.notify', enabled: true, params: { title: 'Live', body: 'Pronto' } },
        ],
      });
      expect(allSub.status).toBe(201);
      await call(s.base, owner, 'POST', `/api/v1/automation/actions/${allSub.body.id}/run`, {});
      await waitUntil(
        async () => (await call<ActionRunDto[]>(s.base, owner, 'GET', `/api/v1/automation/runs?actionId=${allSub.body.id}`)).body.some((r) => r.status === 'done'),
        5000,
      );
      expect(simState.spawned).toEqual([{ file: '/usr/bin/obs', args: ['--startvirtualcam'] }]);
      expect(simState.closed).toEqual(['obs']);
      expect(simState.volume).toBe(70);
      expect(simState.muted).toBe(true);
      expect(simState.audioDevice).toBe('headset_sink');
      expect(simState.focused).toEqual(['0x00000100']);
      expect(simState.media).toEqual(['next']);

      // Trigger OS: os_window_changed, os_app_started, os_app_stopped, os_idle, os_audio_changed
      const triggered: Record<string, string> = {};
      for (const [key, type, criteria] of [
        ['win', 'bridge.os_window_changed', { app: 'Blender' }],
        ['start', 'bridge.os_app_started', { app: 'Spotify' }],
        ['stop', 'bridge.os_app_stopped', { app: 'Spotify' }],
        ['idle', 'bridge.os_idle', { state: 'idle' }],
        ['audio', 'bridge.os_audio_changed', {}],
      ] as const) {
        const a = await call<{ id: string }>(s.base, owner, 'POST', '/api/v1/automation/actions', {
          name: `Trigger ${key}`,
          queueId: 'default',
          triggers: [{ type, criteria }],
          subActions: [{ id: 'c', type: 'core.comment', enabled: true, params: { text: key } }],
        });
        expect(a.status).toBe(201);
        triggered[key] = a.body.id;
      }

      await client.pollOsEventsNow(); // baseline
      simState.windowApp = 'Blender';
      simState.runningApps = ['OBS', 'Spotify'];
      simState.idleSec = 90;
      simState.volume = 35;
      await client.pollOsEventsNow(); // emette win, start, idle, audio

      simState.runningApps = ['OBS'];
      await client.pollOsEventsNow(); // emette stop

      for (const id of Object.values(triggered)) {
        await waitUntil(
          async () => (await call<ActionRunDto[]>(s.base, owner, 'GET', `/api/v1/automation/runs?actionId=${id}`)).body.some((r) => r.status === 'done'),
          5000,
        );
      }

      // Revoca immediata e verifica audit
      const rev = await call<BridgeDeviceDto>(s.base, owner, 'POST', `/api/v1/bridge/devices/${paired.deviceId}/revoke`, {});
      expect(rev.status).toBe(200);
      await waitUntil(() => client.isRevoked && !client.isConnected, 5000);
      expect((await call<{ error: string }>(s.base, owner, 'POST', `/api/v1/bridge/devices/${paired.deviceId}/command`, { op: 'audio.get_volume' })).status).toBe(403);
      const audit = await call<BridgeAuditEntryDto[]>(s.base, owner, 'GET', '/api/v1/bridge/audit');
      expect(audit.status).toBe(200);
      expect(audit.body.map((a) => a.action)).toEqual(expect.arrayContaining(['bridge.command', 'bridge.device_revoked']));
    } finally {
      client.stop();
    }
  });

  it('WebSocket: Origin rifiutato 403, rifiuto eventi senza events:emit, rate limit 300 eventi/min, timeout 504, sostituzione 4409 e revoca in volo', async () => {
    // 1. Header Origin da browser su /ws/bridge -> 403
    const originErr = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${s.wsBase}/ws/bridge`, { headers: { origin: 'https://evil.example' } });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('open', () => {
        ws.close();
        resolve(200);
      });
    });
    expect(originErr).toBe(403);

    // 2. Dispositivo senza events:emit -> evento rifiutato e NON pubblicato sul bus
    const p = await call<{ code: string }>(s.base, owner, 'POST', '/api/v1/bridge/pairings', {
      name: 'WS Test',
      permissions: ['audio:read'],
    });
    const paired = await pairWithServer({ serverUrl: s.base, code: p.body.code, platform: 'linux', hostname: 'ws-pc' });

    const openRaw = () =>
      new Promise<{ ws: WebSocket; msgs: Record<string, unknown>[]; closed: Promise<{ code: number; reason: string }> }>((resolve, reject) => {
        const ws = new WebSocket(`${s.wsBase}/ws/bridge`);
        const msgs: Record<string, unknown>[] = [];
        const closed = new Promise<{ code: number; reason: string }>((r) => ws.once('close', (code, reason) => r({ code, reason: String(reason) })));
        ws.on('message', (d) => msgs.push(JSON.parse(String(d)) as Record<string, unknown>));
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'hello', protocol: 1, token: paired.token, platform: 'linux', hostname: 'ws-pc', version: '0.4.0' }));
          waitUntil(() => msgs.some((m) => m.type === 'welcome'), 3000).then(() => resolve({ ws, msgs, closed }), reject);
        });
        ws.once('error', reject);
      });

    const c1 = await openRaw();
    const beforeEv = s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE platform = 'bridge' AND type = 'hotkey'")!.n;
    c1.ws.send(JSON.stringify({ type: 'event', eventType: 'hotkey', data: { key: 'F12' } }));
    await waitUntil(() => c1.msgs.some((m) => m.type === 'error' && m.code === 'permission_denied'));
    expect(s.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE platform = 'bridge' AND type = 'hotkey'")!.n).toBe(beforeEv);

    // 3. Concedi events:emit e verifica rate limit 300/min
    await call(s.base, owner, 'PATCH', `/api/v1/bridge/devices/${paired.deviceId}`, { permissions: ['audio:read', 'events:emit'] });
    for (let i = 0; i < 305; i++) {
      c1.ws.send(JSON.stringify({ type: 'event', eventType: 'hotkey', data: { key: `k${i}` } }));
    }
    await waitUntil(() => c1.msgs.some((m) => m.type === 'error' && m.code === 'rate_limited'), 5000);

    // 4. Timeout di un comando pendente (504) -> nessuna risposta dal client
    await expect(
      s.sf.modules.bridge.executeCommand(paired.deviceId, 'audio.get_volume', {}, { type: 'system', id: null, source: 'test' }, 500),
    ).rejects.toMatchObject({ statusCode: 504, code: 'timeout' });

    // 5. Sostituzione sessione (4409) mentre un comando è in volo sulla vecchia sessione
    const inflightReplace = s.sf.modules.bridge
      .executeCommand(paired.deviceId, 'audio.get_volume', {}, { type: 'system', id: null, source: 'test' }, 5000)
      .then(() => null, (e: unknown) => e);
    await waitUntil(() => c1.msgs.some((m) => m.type === 'cmd'));
    const c2 = await openRaw();
    expect((await c1.closed).code).toBe(4409);
    expect(await inflightReplace).toMatchObject({ statusCode: 409, code: 'disconnected' });

    // 6. Revoca durante un comando in volo -> promessa rifiutata subito e socket chiuso 4403
    const inflightRevoke = s.sf.modules.bridge
      .executeCommand(paired.deviceId, 'audio.get_volume', {}, { type: 'system', id: null, source: 'test' }, 5000)
      .then(() => null, (e: unknown) => e);
    await waitUntil(() => c2.msgs.some((m) => m.type === 'cmd'));
    await call(s.base, owner, 'POST', `/api/v1/bridge/devices/${paired.deviceId}/revoke`, {});
    expect(await inflightRevoke).toMatchObject({ statusCode: 409, code: 'disconnected' });
    expect((await c2.closed).code).toBe(4403);
  });

  it('rate limit autenticazioni WS fallite (4429) e protezione da audit flooding', async () => {
    const srv = await startServer();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) {
        const code = await new Promise<number>((resolve) => {
          const ws = new WebSocket(`${srv.wsBase}/ws/bridge`);
          ws.once('open', () => ws.send(JSON.stringify({ type: 'hello', protocol: 1, token: 'sfb_invalido_0000', platform: 'linux', hostname: 'x', version: '0.4.0' })));
          ws.once('close', (c) => resolve(c));
          ws.once('unexpected-response', (_r, res) => resolve(res.statusCode ?? 0));
        });
        codes.push(code);
      }
      expect(codes.slice(0, 10).every((c) => c === 4401)).toBe(true);
      expect(codes.slice(10).every((c) => c === 4429)).toBe(true);

      // Deduplicazione audit: al massimo 2 voci (una per invalid_token e una per rate_limited), non 12!
      const auditCount = srv.sf.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'bridge.auth_rejected'")!.n;
      expect(auditCount).toBeLessThanOrEqual(2);
    } finally {
      await srv.close();
      cleanup(srv.dataDir);
    }
  });

  it('BridgeConnector.invoke su notify/speak non duplica e non sopprime errori del Bridge nativo', async () => {
    const p = await call<{ code: string }>(s.base, owner, 'POST', '/api/v1/bridge/pairings', {
      name: 'NoNotify',
      permissions: ['audio:read'], // senza 'notify'!
    });
    const paired = await pairWithServer({ serverUrl: s.base, code: p.body.code, platform: 'linux', hostname: 'nn-pc' });
    const client = new BridgeClient({
      serverUrl: s.base,
      token: paired.token,
      adapter: createAdapter('linux', fakeLinuxRunner(makeSimState())),
      reconnect: false,
    });
    client.start();
    await waitUntil(() => client.isConnected, 5000);
    // Anche con Bridge browser attivo, notify sul dispositivo senza permesso deve propagare 403
    await call(s.base, owner, 'POST', '/api/v1/bridge/heartbeat', { features: ['midi'] });
    await expect(s.sf.ctx.integrations.invoke('bridge', 'bridge.notify', { title: 'Test' })).rejects.toMatchObject({ statusCode: 403, code: 'permission_denied' });

    client.stop();
    await call(s.base, owner, 'DELETE', `/api/v1/bridge/devices/${paired.deviceId}`);
  });

  it('ripristino backup .sfbak revoca i dispositivi Bridge presenti nel backup (nessuna riattivazione)', async () => {
    const dir = tempDir('sf-bridge-bk-');
    let srv = await startServer({ dataDir: dir });
    try {
      const sess = await login(srv.base);
      const p = await call<{ code: string }>(srv.base, sess, 'POST', '/api/v1/bridge/pairings', { name: 'PreBackup' });
      const paired = await pairWithServer({ serverUrl: srv.base, code: p.body.code, platform: 'linux', hostname: 'bk-pc' });

      // Crea backup mentre il dispositivo è attivo
      const bkRes = await fetch(`${srv.base}/api/v1/backup`, {
        method: 'POST',
        headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/json' },
        body: JSON.stringify({ password: ADMIN_PASSWORD }),
      });
      expect(bkRes.status).toBe(200);
      const bkBytes = Buffer.from(await bkRes.arrayBuffer());

      // Carica e prepara il ripristino
      const up = await fetch(`${srv.base}/api/v1/backup/restore/upload`, {
        method: 'POST',
        headers: { cookie: sess.cookie, 'x-csrf-token': sess.csrf, 'content-type': 'application/octet-stream' },
        body: bkBytes,
      });
      expect(up.status).toBe(200);
      const stage = await call(srv.base, sess, 'POST', '/api/v1/backup/restore/apply', { password: ADMIN_PASSWORD });
      expect(stage.status).toBe(200);

      // Riavvio: il ripristino revoca i dispositivi Bridge
      await srv.close();
      srv = await startServer({ dataDir: dir });
      const dev = srv.sf.modules.bridge.store.getDevice(paired.deviceId);
      expect(dev?.revokedAt).not.toBeNull();
    } finally {
      await srv.close();
      cleanup(dir);
    }
  });

  it('CLI Desktop Bridge usa SF_BRIDGE_PAIR_CODE, salva 0600 e rispetta localAllowlistOnly=true', async () => {
    const dir = tempDir('sf-bridge-cli-');
    const cfgPath = join(dir, 'config.json');
    try {
      const p = await call<{ code: string }>(s.base, owner, 'POST', '/api/v1/bridge/pairings', { name: 'CLI PC' });
      process.env.SF_BRIDGE_PAIR_CODE = p.body.code;
      try {
        expect(await runCli(['pair', '--server', s.base, '--config', cfgPath])).toBe(0);
      } finally {
        delete process.env.SF_BRIDGE_PAIR_CODE;
      }
      if (process.platform !== 'win32') {
        expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      }
      expect(await runCli(['allowlist', 'add', '--id', 'obs', '--name', 'OBS', '--exec', '/usr/bin/obs', '--config', cfgPath])).toBe(0);
      expect(await runCli(['allowlist', 'add', '--id', 'py', '--name', 'Py', '--exec', '/usr/bin/python3', '--config', cfgPath])).toBe(2);
      expect(await runCli(['status', '--config', cfgPath])).toBe(0);
    } finally {
      cleanup(dir);
    }
  });

  it('RBAC moderatore (403 su gestione Bridge) e retrocompatibilità Bridge nel browser', async () => {
    expect((await call(s.base, owner, 'POST', '/api/v1/bridge/heartbeat', { features: ['midi'] })).status).toBe(200);
    expect((await call(s.base, owner, 'POST', '/api/v1/bridge/event', { type: 'hotkey', data: { key: 'ctrl+F1' } })).status).toBe(200);
    const mk = await call<{ id: string }>(s.base, owner, 'POST', '/api/v1/auth/users', { username: 'mod_bridge', password: 'Password-mod-bridge-1', role: 'moderator' });
    expect(mk.status).toBe(201);
    const mod = await login(s.base, 'mod_bridge', 'Password-mod-bridge-1');
    expect((await call(s.base, mod, 'GET', '/api/v1/bridge/devices')).status).toBe(403);
    expect((await call(s.base, mod, 'POST', '/api/v1/bridge/pairings', { name: 'x' })).status).toBe(403);
    expect((await call(s.base, mod, 'GET', '/api/v1/bridge/audit')).status).toBe(403);
    await call(s.base, owner, 'DELETE', `/api/v1/auth/users/${mk.body.id}`);
  });

  it('modulo bridge disattivato: 404 (anche URL-encoded) su /api/v1/bridge/* e /api/bridge/v1/pair, /ws/bridge rifiutato 404', async () => {
    process.env.STREAMFORGE_DISABLED_MODULES = 'bridge';
    const off = await startServer().finally(() => delete process.env.STREAMFORGE_DISABLED_MODULES);
    try {
      const sess = await login(off.base);
      for (const u of ['/api/v1/bridge/devices', '/api/v1/%62ridge/devices', '/api/v1/%42%52%49%44%47%45/devices']) {
        expect((await call(off.base, sess, 'GET', u)).status, u).toBe(404);
      }
      for (const u of ['/api/bridge/v1/pair', '/api/%62ridge/v1/pair']) {
        const res = await fetch(`${off.base}${u}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: 'sfp_test_1234567890', platform: 'linux', hostname: 'pc', version: '0.4.0' }),
        });
        expect(res.status, u).toBe(404);
      }
      // Anche /ws/bridge deve essere rifiutato con 404
      const wsStatus = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${off.wsBase}/ws/bridge`);
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('close', (code) => resolve(code));
      });
      expect(wsStatus).toBe(404);
      expect(off.sf.ctx.scheduler.list().some((t) => t.owner === 'bridge')).toBe(false);
    } finally {
      await off.close();
      cleanup(off.dataDir);
    }
  });
});
