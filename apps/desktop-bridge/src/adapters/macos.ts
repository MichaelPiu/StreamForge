import type { CommandRunner } from '../exec.ts';
import type { BridgeAppEntry, BridgeAudioDevice, BridgeMediaAction, BridgeWindowInfo } from '../protocol.ts';
import { defaultProcessName, type OsAdapter } from './types.ts';

/**
 * Adattatore macOS: utilizza esclusivamente strumenti di sistema con argomenti fissi e shell: false.
 * Ogni input dinamico passato a osascript transita attraverso `on run argv` (dopo `--`),
 * mai per interpolazione nel sorgente AppleScript.
 */

const AS_QUIT_APP = `on run argv
  set appName to item 1 of argv
  tell application appName to quit
end run`;

const AS_GET_VOLUME = `set s to get volume settings
return (output volume of s as text) & "," & (output muted of s as text)`;

const AS_SET_VOLUME = `on run argv
  set volume output volume (item 1 of argv as integer)
end run`;

const AS_SET_MUTE = `on run argv
  set mode to item 1 of argv
  set cur to output muted of (get volume settings)
  if mode is "toggle" then
    set nextState to not cur
  else if mode is "true" then
    set nextState to true
  else
    set nextState to false
  end if
  set volume output muted nextState
  return nextState as text
end run`;

const AS_ACTIVE_WINDOW = `tell application "System Events"
  set frontApp to first application process whose frontmost is true
  set appName to name of frontApp
  set winTitle to ""
  try
    set winTitle to name of front window of frontApp
  end try
  return appName & linefeed & winTitle
end tell`;

const AS_LIST_WINDOWS = `tell application "System Events"
  set out to ""
  repeat with p in (every application process whose background only is false)
    set pName to name of p
    try
      repeat with w in (every window of p)
        set wName to name of w
        set out to out & pName & tab & wName & linefeed
      end repeat
    end try
  end repeat
  return out
end tell`;

const AS_FOCUS_WINDOW = `on run argv
  set targetApp to item 1 of argv
  set targetTitle to item 2 of argv
  tell application "System Events"
    repeat with p in (every application process whose background only is false)
      set pName to name of p
      if targetApp is "" or pName contains targetApp then
        if targetTitle is "" then
          set frontmost of p to true
          return "focused"
        end if
        try
          repeat with w in (every window of p)
            if (name of w) contains targetTitle then
              set frontmost of p to true
              perform action "AXRaise" of w
              return "focused"
            end if
          end repeat
        end try
      end if
    end repeat
  end tell
  return "not_found"
end run`;

/**
 * Controllo media macOS via JXA + Objective-C AppKit: invia un vero evento HID
 * NSSystemDefined (type=14, subtype=8) con i codici NX_KEYTYPE_PLAY (16),
 * NX_KEYTYPE_NEXT (17) e NX_KEYTYPE_PREVIOUS (18), keyDown (0x0a) + keyUp (0x0b).
 * Non usa System Events `key code`, che invierebbe caratteri tastiera alla finestra attiva.
 */
const JXA_MEDIA = `ObjC.import('AppKit');
function run(argv) {
  var act = String(argv[0] || '');
  var codes = { play_pause: 16, next: 17, previous: 18, stop: 16 };
  var code = codes[act];
  if (code === undefined) throw new Error('Azione media non valida');
  function post(state) {
    var flags = state << 8;
    var data1 = (code << 16) | flags;
    var ev = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(
      14, $.NSMakePoint(0, 0), flags, 0, 0, null, 8, data1, -1
    );
    $.CGEventPost($.kCGHIDEventTap, ev.CGEvent);
  }
  post(0x0a);
  post(0x0b);
  return 'ok';
}`;

const AS_NOTIFY = `on run argv
  set nTitle to item 1 of argv
  set nBody to item 2 of argv
  display notification nBody with title nTitle
end run`;

const AS_RUNNING_APPS = `tell application "System Events"
  set names to name of every application process whose background only is false
  set AppleScript's text item delimiters to linefeed
  return names as text
end tell`;

const AUDIO_DEVICE_RE = /^[A-Za-z0-9 ._():/-]{1,120}$/;

function assertZero(cmd: string, res: { exitCode: number; stderr: string }): void {
  if (res.exitCode !== 0) throw new Error(`${cmd} terminato con codice ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`);
}

export function createMacOsAdapter(runner: CommandRunner): OsAdapter {
  const osascript = (script: string, args: string[] = []) =>
    runner.exec('osascript', args.length ? ['-e', script, '--', ...args] : ['-e', script]);

  return {
    platform: 'darwin',

    async launchApp(entry: BridgeAppEntry) {
      if (entry.executable.endsWith('.app')) {
        const openArgs = ['-a', entry.executable];
        if (entry.args?.length) openArgs.push('--args', ...entry.args);
        const res = await runner.exec('open', openArgs);
        assertZero('open', res);
        return { launched: true, appId: entry.id };
      }
      const { pid } = await runner.spawnDetached(entry.executable, entry.args ?? []);
      return { launched: true, appId: entry.id, ...(pid ? { pid } : {}) };
    },

    async closeApp(entry: BridgeAppEntry) {
      const proc = defaultProcessName(entry);
      const res = await osascript(AS_QUIT_APP, [proc]);
      if (res.exitCode !== 0) {
        const pk = await runner.exec('pkill', ['-x', '--', proc]);
        assertZero('pkill', pk);
      }
      return { closed: true, appId: entry.id };
    },

    async getVolume() {
      const res = await osascript(AS_GET_VOLUME);
      assertZero('osascript', res);
      const [volRaw = '0', muteRaw = 'false'] = res.stdout.trim().split(',');
      const volume = Math.min(100, Math.max(0, Math.round(Number(volRaw) || 0)));
      return { volume, muted: muteRaw.trim().toLowerCase() === 'true' };
    },

    async setVolume(volume) {
      const clamped = Math.min(100, Math.max(0, Math.round(volume)));
      const res = await osascript(AS_SET_VOLUME, [String(clamped)]);
      assertZero('osascript', res);
      return { volume: clamped };
    },

    async setMute(muted) {
      const mode = muted === 'toggle' ? 'toggle' : muted ? 'true' : 'false';
      const res = await osascript(AS_SET_MUTE, [mode]);
      assertZero('osascript', res);
      return { muted: res.stdout.trim().toLowerCase() === 'true' };
    },

    async listAudioDevices() {
      const res = await runner.exec('system_profiler', ['SPAudioDataType', '-json']);
      assertZero('system_profiler', res);
      const devices: BridgeAudioDevice[] = [];
      try {
        const parsed = JSON.parse(res.stdout) as { SPAudioDataType?: { _items?: Record<string, unknown>[] }[] };
        for (const section of parsed.SPAudioDataType ?? []) {
          for (const item of section._items ?? []) {
            const name = typeof item._name === 'string' ? item._name : '';
            if (!name) continue;
            const hasOut = Number(item.coreaudio_device_output ?? 0) > 0;
            const hasIn = Number(item.coreaudio_device_input ?? 0) > 0;
            if (!hasOut && !hasIn) continue;
            devices.push({
              id: name,
              name,
              isDefault: item.coreaudio_default_audio_output_device === 'spaudio_yes' || item.coreaudio_default_audio_input_device === 'spaudio_yes',
              kind: hasOut ? 'output' : 'input',
            });
          }
        }
      } catch {
        throw new Error('Output di system_profiler non leggibile');
      }
      return { devices };
    },

    async setAudioDevice(device) {
      if (!AUDIO_DEVICE_RE.test(device) || device.startsWith('-')) throw new Error('Nome dispositivo audio non valido');
      const res = await runner.exec('SwitchAudioSource', ['-t', 'output', '-s', device]);
      assertZero('SwitchAudioSource', res);
      return { device };
    },

    async getActiveWindow() {
      const res = await osascript(AS_ACTIVE_WINDOW);
      assertZero('osascript', res);
      const [app = '', title = ''] = res.stdout.replace(/\r/g, '').split('\n');
      if (!app.trim()) return null;
      return { app: app.trim(), title: title.trim() };
    },

    async listWindows() {
      const res = await osascript(AS_LIST_WINDOWS);
      assertZero('osascript', res);
      const windows: BridgeWindowInfo[] = [];
      for (const line of res.stdout.replace(/\r/g, '').split('\n')) {
        if (!line.trim()) continue;
        const [app = '', title = ''] = line.split('\t');
        if (app.trim()) windows.push({ app: app.trim(), title: title.trim() });
      }
      return { windows };
    },

    async focusWindow(target) {
      const res = await osascript(AS_FOCUS_WINDOW, [target.app ?? '', target.title ?? '']);
      assertZero('osascript', res);
      return { focused: res.stdout.trim() === 'focused' };
    },

    async mediaControl(action: BridgeMediaAction) {
      const res = await runner.exec('osascript', ['-l', 'JavaScript', '-e', JXA_MEDIA, '--', action]);
      assertZero('osascript', res);
      return { ok: true, action };
    },

    async notify(title, body = '') {
      const res = await osascript(AS_NOTIFY, [title, body]);
      assertZero('osascript', res);
      return { sent: true };
    },

    async speak(text) {
      const res = await runner.exec('say', ['--', text]);
      assertZero('say', res);
      return { sent: true };
    },

    async getRunningApps() {
      const res = await osascript(AS_RUNNING_APPS);
      if (res.exitCode !== 0) return [];
      return res.stdout
        .replace(/\r/g, '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    },

    async getIdleSeconds() {
      const res = await runner.exec('ioreg', ['-c', 'IOHIDSystem']);
      if (res.exitCode !== 0) return null;
      const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(res.stdout);
      if (!m) return null;
      return Math.floor(Number(m[1]) / 1e9);
    },
  };
}
