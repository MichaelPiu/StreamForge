import type { CommandRunner } from '../exec.ts';
import type { BridgeAppEntry, BridgeAudioDevice, BridgeMediaAction, BridgeWindowInfo } from '../protocol.ts';
import { defaultProcessName, type OsAdapter } from './types.ts';

/**
 * Adattatore Linux: utilizza esclusivamente strumenti di sistema con argomenti fissi e shell: false
 * (`pactl`, `wmctrl`, `xdotool`, `playerctl`, `notify-send`, `spd-say`, `xprintidle`, `ps`, `pkill`).
 * Ogni identificativo di sink/finestra è validato da regex e gli argomenti liberi sono sempre preceduti da `--`.
 */

const SINK_RE = /^(@DEFAULT_SINK@|[A-Za-z0-9_.:-]+)$/;
const WINDOW_ID_RE = /^0x[0-9a-fA-F]{1,16}$/;

const PLAYERCTL_CMD: Readonly<Record<BridgeMediaAction, string>> = {
  play_pause: 'play-pause',
  next: 'next',
  previous: 'previous',
  stop: 'stop',
};

const PACTL_ENV: Record<string, string> = { LC_ALL: 'C', LANG: 'C' };

/**
 * Parsing deterministico dell'output di `pactl get-sink-mute`.
 * Con LC_ALL=C l'output è "Mute: yes/no", ma gestisce anche output localizzati (es. "Muto: sì").
 */
export function parsePactlMute(stdout: string): boolean {
  const afterColon = stdout.split(':').slice(1).join(':').trim().toLowerCase();
  const token = (afterColon || stdout.trim().toLowerCase()).split(/\s+/)[0] ?? '';
  if (['yes', 'sì', 'si', 'ja', 'oui', 'sí', 'true', '1'].includes(token)) return true;
  if (['no', 'nein', 'non', 'false', '0'].includes(token)) return false;
  return /\b(yes|sì|si|ja|oui|sí)\b/i.test(stdout);
}

function validSink(device?: string): string {
  const s = (device ?? '').trim() || '@DEFAULT_SINK@';
  if (!SINK_RE.test(s) || s.startsWith('-')) throw new Error('Nome dispositivo audio (sink) non valido');
  return s;
}

function assertZero(cmd: string, res: { exitCode: number; stderr: string }): void {
  if (res.exitCode !== 0) throw new Error(`${cmd} terminato con codice ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`);
}

export function createLinuxAdapter(runner: CommandRunner): OsAdapter {
  return {
    platform: 'linux',

    async launchApp(entry: BridgeAppEntry) {
      const { pid } = await runner.spawnDetached(entry.executable, entry.args ?? []);
      return { launched: true, appId: entry.id, ...(pid ? { pid } : {}) };
    },

    async closeApp(entry: BridgeAppEntry) {
      const proc = defaultProcessName(entry);
      const res = await runner.exec('pkill', ['-x', '--', proc]);
      assertZero('pkill', res);
      return { closed: true, appId: entry.id };
    },

    async getVolume(device) {
      const sink = validSink(device);
      const [volRes, muteRes] = await Promise.all([
        runner.exec('pactl', ['get-sink-volume', sink], { env: PACTL_ENV }),
        runner.exec('pactl', ['get-sink-mute', sink], { env: PACTL_ENV }),
      ]);
      assertZero('pactl', volRes);
      assertZero('pactl', muteRes);
      const pct = /(\d{1,3})%/.exec(volRes.stdout);
      const volume = pct ? Math.min(100, Math.max(0, Number(pct[1]))) : 0;
      const muted = parsePactlMute(muteRes.stdout);
      return { volume, muted, ...(device ? { device: sink } : {}) };
    },

    async setVolume(volume, device) {
      const sink = validSink(device);
      const clamped = Math.min(100, Math.max(0, Math.round(volume)));
      const res = await runner.exec('pactl', ['set-sink-volume', sink, `${clamped}%`], { env: PACTL_ENV });
      assertZero('pactl', res);
      return { volume: clamped, ...(device ? { device: sink } : {}) };
    },

    async setMute(muted, device) {
      const sink = validSink(device);
      const arg = muted === 'toggle' ? 'toggle' : muted ? '1' : '0';
      const setRes = await runner.exec('pactl', ['set-sink-mute', sink, arg], { env: PACTL_ENV });
      assertZero('pactl', setRes);
      const readRes = await runner.exec('pactl', ['get-sink-mute', sink], { env: PACTL_ENV });
      assertZero('pactl', readRes);
      return { muted: parsePactlMute(readRes.stdout), ...(device ? { device: sink } : {}) };
    },

    async listAudioDevices() {
      const [defRes, listRes] = await Promise.all([
        runner.exec('pactl', ['get-default-sink'], { env: PACTL_ENV }),
        runner.exec('pactl', ['list', 'short', 'sinks'], { env: PACTL_ENV }),
      ]);
      assertZero('pactl', listRes);
      const defSink = defRes.exitCode === 0 ? defRes.stdout.trim() : '';
      const devices: BridgeAudioDevice[] = [];
      for (const line of listRes.stdout.split('\n')) {
        const cols = line.trim().split(/\t+/);
        const name = cols[1]?.trim();
        if (!name) continue;
        devices.push({ id: name, name, isDefault: name === defSink, kind: 'output' });
      }
      return { devices };
    },

    async setAudioDevice(device) {
      const sink = validSink(device);
      const res = await runner.exec('pactl', ['set-default-sink', sink], { env: PACTL_ENV });
      assertZero('pactl', res);
      return { device: sink };
    },

    async getActiveWindow() {
      const idRes = await runner.exec('xdotool', ['getactivewindow']);
      assertZero('xdotool', idRes);
      const decId = idRes.stdout.trim();
      if (!/^\d+$/.test(decId)) return null;
      const hexId = `0x${Number(decId).toString(16)}`;
      const [nameRes, classRes] = await Promise.all([
        runner.exec('xdotool', ['getwindowname', decId]),
        runner.exec('xdotool', ['getwindowclassname', decId]),
      ]);
      return {
        windowId: hexId,
        app: classRes.exitCode === 0 ? classRes.stdout.trim() : '',
        title: nameRes.exitCode === 0 ? nameRes.stdout.trim() : '',
      };
    },

    async listWindows() {
      const res = await runner.exec('wmctrl', ['-lx']);
      assertZero('wmctrl', res);
      const windows: BridgeWindowInfo[] = [];
      for (const line of res.stdout.split('\n')) {
        const m = /^(0x[0-9a-fA-F]+)\s+-?\d+\s+(\S+)\s+\S+\s*(.*)$/.exec(line.trim());
        if (!m) continue;
        const [, windowId, wmClass, title] = m;
        const app = (wmClass!.split('.').pop() ?? wmClass!).trim();
        windows.push({ windowId: windowId!, app, title: (title ?? '').trim() });
      }
      return { windows };
    },

    async focusWindow(target) {
      if (target.windowId) {
        if (!WINDOW_ID_RE.test(target.windowId)) throw new Error('windowId non valido (atteso 0x...)');
        const res = await runner.exec('wmctrl', ['-i', '-a', target.windowId]);
        return { focused: res.exitCode === 0 };
      }
      const { windows } = await this.listWindows();
      const appNeedle = (target.app ?? '').toLowerCase();
      const titleNeedle = (target.title ?? '').toLowerCase();
      const hit = windows.find(
        (w) => (!appNeedle || w.app.toLowerCase().includes(appNeedle)) && (!titleNeedle || w.title.toLowerCase().includes(titleNeedle)),
      );
      if (!hit?.windowId) return { focused: false };
      const res = await runner.exec('wmctrl', ['-i', '-a', hit.windowId]);
      return { focused: res.exitCode === 0 };
    },

    async mediaControl(action: BridgeMediaAction) {
      const verb = PLAYERCTL_CMD[action];
      const res = await runner.exec('playerctl', [verb]);
      assertZero('playerctl', res);
      return { ok: true, action };
    },

    async notify(title, body = '') {
      const res = await runner.exec('notify-send', ['--', title, body]);
      assertZero('notify-send', res);
      return { sent: true };
    },

    async speak(text, lang) {
      const args: string[] = [];
      if (lang && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(lang)) args.push('-l', lang);
      args.push('--', text);
      const res = await runner.exec('spd-say', args);
      assertZero('spd-say', res);
      return { sent: true };
    },

    async getRunningApps() {
      const res = await runner.exec('ps', ['-eo', 'comm=']);
      if (res.exitCode !== 0) return [];
      return [...new Set(res.stdout.split('\n').map((s) => s.trim()).filter(Boolean))];
    },

    async getIdleSeconds() {
      const res = await runner.exec('xprintidle', []);
      if (res.exitCode !== 0) return null;
      const ms = Number(res.stdout.trim());
      return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : null;
    },
  };
}
