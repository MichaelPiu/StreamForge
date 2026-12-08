import { describe, expect, it } from 'vitest';
import { createAdapter } from '../src/adapters/index.ts';
import { parsePactlMute } from '../src/adapters/linux.ts';
import type { CommandRunner, ExecOptions, RunResult } from '../src/exec.ts';
import { OsEventWatcher } from '../src/watcher.ts';

interface Call {
  kind: 'exec' | 'spawn';
  file: string;
  args: string[];
  env?: Record<string, string>;
}

/** Simulatore OS deterministico: registra ogni invocazione e risponde come gli strumenti reali. */
function makeSimulator(handler: (file: string, args: readonly string[], env?: Record<string, string>) => RunResult | Promise<RunResult>) {
  const calls: Call[] = [];
  const runner: CommandRunner = {
    async exec(file: string, args: readonly string[], opts?: ExecOptions): Promise<RunResult> {
      calls.push({ kind: 'exec', file, args: [...args], env: opts?.env });
      return handler(file, args, opts?.env);
    },
    async spawnDetached(file: string, args: readonly string[]): Promise<{ pid?: number }> {
      calls.push({ kind: 'spawn', file, args: [...args] });
      return { pid: 4242 };
    },
  };
  return { calls, runner };
}

describe('Adattatore macOS (simulatore OS)', () => {
  it('esegue app, audio, finestre, media (JXA HID NSSystemDefined, non key code), notifiche, voce e sonde OS', async () => {
    let volume = 40;
    let muted = false;
    const sim = makeSimulator((file, args) => {
      if (file === 'open') return { stdout: '', stderr: '', exitCode: 0 };
      if (file === 'say') return { stdout: '', stderr: '', exitCode: 0 };
      if (file === 'SwitchAudioSource') return { stdout: '', stderr: '', exitCode: 0 };
      if (file === 'system_profiler') {
        return {
          stdout: JSON.stringify({
            SPAudioDataType: [
              {
                _items: [
                  { _name: 'MacBook Speakers', coreaudio_device_output: 2, coreaudio_default_audio_output_device: 'spaudio_yes' },
                  { _name: 'USB Mic', coreaudio_device_input: 1 },
                ],
              },
            ],
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      if (file === 'ioreg') return { stdout: '    "HIDIdleTime" = 45000000000\n', stderr: '', exitCode: 0 };
      if (file === 'osascript') {
        if (args[0] === '-l' && args[1] === 'JavaScript') {
          const jxa = args[3] ?? '';
          expect(jxa).toContain("ObjC.import('AppKit')");
          expect(jxa).toContain('otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2');
          expect(jxa).toContain('CGEventPost');
          expect(jxa).not.toContain('key code');
          expect(args[4]).toBe('--');
          return { stdout: 'ok\n', stderr: '', exitCode: 0 };
        }
        const script = args[1] ?? '';
        const sep = args.indexOf('--');
        const argv = sep >= 0 ? args.slice(sep + 1) : [];
        if (script.includes('get volume settings') && !script.includes('output muted nextState')) {
          return { stdout: `${volume},${muted}\n`, stderr: '', exitCode: 0 };
        }
        if (script.includes('set volume output volume')) {
          volume = Number(argv[0]);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (script.includes('output muted nextState')) {
          muted = argv[0] === 'toggle' ? !muted : argv[0] === 'true';
          return { stdout: `${muted}\n`, stderr: '', exitCode: 0 };
        }
        if (script.includes('front window of frontApp')) return { stdout: 'OBS\nScena Live\n', stderr: '', exitCode: 0 };
        if (script.includes('AXRaise')) return { stdout: 'focused\n', stderr: '', exitCode: 0 };
        if (script.includes('every window of p')) return { stdout: 'OBS\tScena Live\nSafari\tStreamForge\n', stderr: '', exitCode: 0 };
        if (script.includes('tell application appName to quit')) return { stdout: '', stderr: '', exitCode: 0 };
        if (script.includes('display notification')) return { stdout: '', stderr: '', exitCode: 0 };
        if (script.includes('every application process')) return { stdout: 'OBS\nFinder\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 };
    });

    const mac = createAdapter('darwin', sim.runner);
    expect(await mac.launchApp({ id: 'obs', name: 'OBS', executable: '/Applications/OBS.app', args: ['--minimized'] })).toEqual({ launched: true, appId: 'obs' });
    expect(await mac.launchApp({ id: 'bin', name: 'Bin', executable: '/usr/local/bin/tool' })).toEqual({ launched: true, appId: 'bin', pid: 4242 });
    expect(await mac.closeApp({ id: 'obs', name: 'OBS', executable: '/Applications/OBS.app' })).toEqual({ closed: true, appId: 'obs' });
    expect(await mac.getVolume()).toEqual({ volume: 40, muted: false });
    expect(await mac.setVolume(75)).toEqual({ volume: 75 });
    expect(await mac.setMute('toggle')).toEqual({ muted: true });
    expect((await mac.listAudioDevices()).devices).toHaveLength(2);
    expect(await mac.setAudioDevice('MacBook Speakers')).toEqual({ device: 'MacBook Speakers' });
    await expect(mac.setAudioDevice('-malicious')).rejects.toThrow(/non valido/);
    expect(await mac.getActiveWindow()).toEqual({ app: 'OBS', title: 'Scena Live' });
    expect((await mac.listWindows()).windows).toHaveLength(2);
    expect(await mac.focusWindow({ app: 'OBS', title: 'Scena' })).toEqual({ focused: true });

    // Controllo media: JXA HID NSSystemDefined, mai System Events key code
    for (const act of ['play_pause', 'next', 'previous', 'stop'] as const) {
      expect(await mac.mediaControl(act)).toEqual({ ok: true, action: act });
      const last = sim.calls[sim.calls.length - 1]!;
      expect(last.args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
      expect(last.args[5]).toBe(act);
    }

    expect(await mac.speak('Ciao chat')).toEqual({ sent: true });
    expect(await mac.getRunningApps()).toEqual(['OBS', 'Finder']);
    expect(await mac.getIdleSeconds()).toBe(45);

    // Anti-injection AppleScript: l'input ostile non entra mai nel sorgente -e, solo dopo --
    const hostile = '"; do shell script "whoami" #';
    await mac.notify(hostile, 'corpo');
    const notifyCall = sim.calls[sim.calls.length - 1]!;
    expect(notifyCall.args[1]).not.toContain('whoami');
    expect(notifyCall.args[2]).toBe('--');
    expect(notifyCall.args[3]).toBe(hostile);
  });
});

describe('Adattatore Windows (simulatore OS)', () => {
  it('usa script PowerShell statici, confronto letterale IndexOf, TickCount64, AudioDeviceCmdlets e pollSnapshot unico', async () => {
    let volume = 50;
    let muted = false;
    let hasAudioCmdlets = true;
    const sim = makeSimulator((file, args, env) => {
      expect(file).toBe('powershell.exe');
      expect(args.slice(0, 5)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
      const script = args[5] ?? '';
      if (script.includes('SfSnap')) {
        expect(script).toContain('TickCount64');
        return {
          stdout: JSON.stringify({
            window: { windowId: '0x1A2B', app: 'obs64', title: 'OBS 31' },
            apps: ['obs64', 'chrome'],
            idleSec: 42,
            audio: `${volume},${muted}`,
          }),
          stderr: '',
          exitCode: 0,
        };
      }
      if (script.includes('[SfAudio]::Get()')) return { stdout: `${volume},${muted}\r\n`, stderr: '', exitCode: 0 };
      if (script.includes('[SfAudio]::SetVol')) {
        volume = Number(env?.SF_ARG_VOL);
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (script.includes('[SfAudio]::SetMute')) {
        muted = env?.SF_ARG_MUTE === 'toggle' ? !muted : env?.SF_ARG_MUTE === 'true';
        return { stdout: `${muted}\r\n`, stderr: '', exitCode: 0 };
      }
      if (script.includes('Get-AudioDevice -List') && !script.includes('Set-AudioDevice')) {
        if (!hasAudioCmdlets) return { stdout: '', stderr: 'Modulo PowerShell AudioDeviceCmdlets richiesto', exitCode: 1 };
        return {
          stdout: JSON.stringify([
            { id: '{0.0.0.00000000}.{111}', name: 'Headset', isDefault: true, kind: 'output' },
            { id: '{0.0.1.00000000}.{222}', name: 'USB Mic', isDefault: false, kind: 'input' },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      if (script.includes('Set-AudioDevice')) return { stdout: '', stderr: '', exitCode: 0 };
      if (script.includes('GetForegroundWindow')) {
        return { stdout: JSON.stringify({ windowId: '0x1A2B', app: 'obs64', title: 'OBS 31' }), stderr: '', exitCode: 0 };
      }
      if (script.includes('SetForegroundWindow')) {
        // Verifica assenza wildcard -like (usa IndexOf letterale)
        expect(script).not.toContain('-like');
        expect(script).toContain('IndexOf');
        return { stdout: 'focused\r\n', stderr: '', exitCode: 0 };
      }
      if (script.includes('MainWindowTitle')) {
        return { stdout: JSON.stringify([{ windowId: '0x1A2B', app: 'obs64', title: 'OBS 31' }]), stderr: '', exitCode: 0 };
      }
      if (script.includes('SfMedia')) return { stdout: '', stderr: '', exitCode: 0 };
      if (script.includes('ToastNotificationManager')) {
        // Fallback NotifyIcon attende 4000 ms (non 300 ms)
        expect(script).toContain('Start-Sleep -Milliseconds 4000');
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (script.includes('SpeechSynthesizer')) return { stdout: '', stderr: '', exitCode: 0 };
      if (script.includes('CloseMainWindow')) return { stdout: '', stderr: '', exitCode: 0 };
      if (script.includes('ExpandProperty ProcessName')) return { stdout: 'obs64\r\nchrome\r\n', stderr: '', exitCode: 0 };
      if (script.includes('[SfIdle]::Seconds()')) {
        expect(script).toContain('TickCount64');
        return { stdout: '120\r\n', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 1 };
    });

    const win = createAdapter('win32', sim.runner);
    expect(await win.launchApp({ id: 'obs', name: 'OBS', executable: 'C:\\OBS\\obs64.exe' })).toEqual({ launched: true, appId: 'obs', pid: 4242 });
    expect(await win.closeApp({ id: 'obs', name: 'OBS', executable: 'C:\\OBS\\obs64.exe' })).toEqual({ closed: true, appId: 'obs' });
    expect(await win.getVolume()).toEqual({ volume: 50, muted: false });
    expect(await win.setVolume(80)).toEqual({ volume: 80 });
    expect(await win.setMute(true)).toEqual({ muted: true });
    expect((await win.listAudioDevices()).devices).toEqual([
      { id: '{0.0.0.00000000}.{111}', name: 'Headset', isDefault: true, kind: 'output' },
      { id: '{0.0.1.00000000}.{222}', name: 'USB Mic', isDefault: false, kind: 'input' },
    ]);
    hasAudioCmdlets = false;
    await expect(win.listAudioDevices()).rejects.toThrow(/AudioDeviceCmdlets/);

    expect(await win.setAudioDevice('DEV1')).toEqual({ device: 'DEV1' });
    expect(await win.getActiveWindow()).toEqual({ windowId: '0x1A2B', app: 'obs64', title: 'OBS 31' });
    expect((await win.listWindows()).windows).toHaveLength(1);
    expect(await win.focusWindow({ app: 'obs*', title: '[Live]' })).toEqual({ focused: true });
    expect(await win.mediaControl('next')).toEqual({ ok: true, action: 'next' });
    expect(await win.getRunningApps()).toEqual(['obs64', 'chrome']);
    expect(await win.getIdleSeconds()).toBe(120);

    // pollSnapshot esegue 1 sola invocazione PowerShell
    const beforeCalls = sim.calls.length;
    const snap = await win.pollSnapshot!();
    expect(sim.calls.length - beforeCalls).toBe(1);
    expect(snap).toEqual({
      window: { windowId: '0x1A2B', app: 'obs64', title: 'OBS 31' },
      apps: ['obs64', 'chrome'],
      idleSec: 42,
      audio: { volume: 80, muted: true },
    });

    // Anti-injection PowerShell
    const hostile = '$(Start-Process calc.exe); Remove-Item C:\\';
    await win.notify(hostile, 'test');
    const notifyCall = sim.calls[sim.calls.length - 1]!;
    expect(notifyCall.args[5]).not.toContain('calc.exe');
    expect(notifyCall.env?.SF_ARG_TITLE).toBe(hostile);
  });
});

describe('Adattatore Linux (simulatore OS + localizzazione pactl)', () => {
  it('imposta LC_ALL=C su pactl e gestisce correttamente anche output localizzati (Muto: sì)', async () => {
    expect(parsePactlMute('Mute: yes\n')).toBe(true);
    expect(parsePactlMute('Mute: no\n')).toBe(false);
    expect(parsePactlMute('Muto: sì\n')).toBe(true);
    expect(parsePactlMute('Muto: no\n')).toBe(false);
    expect(parsePactlMute('Stumm: ja\n')).toBe(true);
    expect(parsePactlMute('Muet : oui\n')).toBe(true);
    expect(parsePactlMute('Silenciado: sí\n')).toBe(true);

    let volume = 65;
    let muted = false;
    let localizedOutput = false;
    const sim = makeSimulator((file, args, env) => {
      if (file === 'pkill') return { stdout: '', stderr: '', exitCode: 0 };
      if (file === 'pactl') {
        expect(env?.LC_ALL).toBe('C');
        expect(env?.LANG).toBe('C');
        if (args[0] === 'get-sink-volume') return { stdout: `Volume: front-left: 42000 /  ${volume}% / -10 dB\n`, stderr: '', exitCode: 0 };
        if (args[0] === 'get-sink-mute') {
          if (localizedOutput) return { stdout: `Muto: ${muted ? 'sì' : 'no'}\n`, stderr: '', exitCode: 0 };
          return { stdout: `Mute: ${muted ? 'yes' : 'no'}\n`, stderr: '', exitCode: 0 };
        }
        if (args[0] === 'set-sink-volume') {
          volume = Number((args[2] ?? '0').replace('%', ''));
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'set-sink-mute') {
          muted = args[2] === 'toggle' ? !muted : args[2] === '1';
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (args[0] === 'get-default-sink') return { stdout: 'alsa_output.pci\n', stderr: '', exitCode: 0 };
        if (args[0] === 'list') return { stdout: '0\talsa_output.pci\tmodule-alsa\n1\tbluez_sink.headset\tmodule-bluez\n', stderr: '', exitCode: 0 };
        if (args[0] === 'set-default-sink') return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (file === 'xdotool') {
        if (args[0] === 'getactivewindow') return { stdout: '67108865\n', stderr: '', exitCode: 0 };
        if (args[0] === 'getwindowname') return { stdout: 'OBS Studio\n', stderr: '', exitCode: 0 };
        if (args[0] === 'getwindowclassname') return { stdout: 'obs\n', stderr: '', exitCode: 0 };
      }
      if (file === 'wmctrl') {
        if (args[0] === '-lx') return { stdout: '0x04000001  0 obs.obs               pc OBS Studio\n0x04000002  0 firefox.Navigator     pc StreamForge\n', stderr: '', exitCode: 0 };
        if (args[0] === '-i') return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (file === 'playerctl' || file === 'notify-send' || file === 'spd-say') return { stdout: '', stderr: '', exitCode: 0 };
      if (file === 'ps') return { stdout: 'obs\nfirefox\nobs\n', stderr: '', exitCode: 0 };
      if (file === 'xprintidle') return { stdout: '90500\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: 'unexpected', exitCode: 1 };
    });

    const linux = createAdapter('linux', sim.runner);
    expect(await linux.launchApp({ id: 'obs', name: 'OBS', executable: '/usr/bin/obs' })).toEqual({ launched: true, appId: 'obs', pid: 4242 });
    expect(await linux.closeApp({ id: 'obs', name: 'OBS', executable: '/usr/bin/obs' })).toEqual({ closed: true, appId: 'obs' });
    expect(await linux.getVolume()).toEqual({ volume: 65, muted: false });
    expect(await linux.setVolume(30)).toEqual({ volume: 30 });
    expect(await linux.setMute('toggle')).toEqual({ muted: true });

    // Verifica parsing anche con output localizzato italiano ("Muto: sì")
    localizedOutput = true;
    expect(await linux.getVolume()).toEqual({ volume: 30, muted: true });
    expect(await linux.setMute(false)).toEqual({ muted: false });

    expect((await linux.listAudioDevices()).devices).toHaveLength(2);
    expect(await linux.setAudioDevice('bluez_sink.headset')).toEqual({ device: 'bluez_sink.headset' });
    await expect(linux.setAudioDevice('-s; rm -rf /')).rejects.toThrow(/non valido/);
    expect(await linux.getActiveWindow()).toEqual({ windowId: '0x4000001', app: 'obs', title: 'OBS Studio' });
    expect((await linux.listWindows()).windows).toHaveLength(2);
    expect(await linux.focusWindow({ app: 'Navigator' })).toEqual({ focused: true });
    await expect(linux.focusWindow({ windowId: '--evil' })).rejects.toThrow(/windowId/);
    expect(await linux.mediaControl('previous')).toEqual({ ok: true, action: 'previous' });
    expect(await linux.notify('--urgency=critical', 'test')).toEqual({ sent: true });
    expect(await linux.speak('--rate=100', 'it-IT')).toEqual({ sent: true });
    expect(await linux.getRunningApps()).toEqual(['obs', 'firefox']);
    expect(await linux.getIdleSeconds()).toBe(90);
  });
});

describe('OsEventWatcher: eventi OS al cambiamento di stato', () => {
  it('emette window_changed, app_started, app_stopped, idle e audio_changed solo sui cambiamenti', async () => {
    let win = { app: 'OBS', title: 'Live' };
    let apps = ['OBS'];
    let idleSec = 5;
    let vol = { volume: 50, muted: false };
    let allowed = true;
    const emitted: { type: string; data: Record<string, unknown> }[] = [];

    const fakeAdapter = {
      platform: 'linux' as const,
      getActiveWindow: async () => win,
      getRunningApps: async () => apps,
      getIdleSeconds: async () => idleSec,
      getVolume: async () => vol,
    } as unknown as ReturnType<typeof createAdapter>;

    const watcher = new OsEventWatcher({
      adapter: fakeAdapter,
      idleThresholdSec: 60,
      canEmit: () => allowed,
      emit: (type, data) => emitted.push({ type, data }),
    });

    await watcher.tick();
    expect(emitted).toEqual([]);

    win = { app: 'Firefox', title: 'Dashboard' };
    apps = ['OBS', 'Spotify'];
    idleSec = 75;
    vol = { volume: 80, muted: true };
    await watcher.tick();
    expect(emitted.map((e) => e.type)).toEqual(['os.window_changed', 'os.app_started', 'os.idle', 'os.audio_changed']);

    emitted.length = 0;
    apps = ['OBS'];
    idleSec = 2;
    await watcher.tick();
    expect(emitted.map((e) => e.type)).toEqual(['os.app_stopped', 'os.idle']);

    emitted.length = 0;
    allowed = false;
    win = { app: 'VLC', title: 'Video' };
    await watcher.tick();
    expect(emitted).toEqual([]);
  });
});
