import type { CommandRunner } from '../exec.ts';
import type { BridgeAppEntry, BridgeAudioDevice, BridgeMediaAction, BridgeWindowInfo } from '../protocol.ts';
import { defaultProcessName, type OsAdapter } from './types.ts';

/**
 * Adattatore Windows: utilizza esclusivamente PowerShell con script statici incorporati
 * e `shell: false`. Tutti i dati dinamici vengono passati tramite variabili d'ambiente
 * `SF_ARG_*`: nessuna interpolazione nel comando PowerShell.
 */

const PS_BASE_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const;

const PS_AUDIO_TYPE = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int _0(); int _1(); int _2(); int _3();
  int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
  int _5();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int _7(); int _8(); int _9(); int _10();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
  int GetMute(out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref Guid id, int clsCtx, IntPtr activationParams, out IAudioEndpointVolume aev); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int _0(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
public static class SfAudio {
  static IAudioEndpointVolume Ep() {
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice dev; en.GetDefaultAudioEndpoint(0, 1, out dev);
    Guid g = typeof(IAudioEndpointVolume).GUID;
    IAudioEndpointVolume ep; dev.Activate(ref g, 23, IntPtr.Zero, out ep);
    return ep;
  }
  public static string Get() {
    var ep = Ep(); float v; bool m;
    ep.GetMasterVolumeLevelScalar(out v); ep.GetMute(out m);
    return ((int)Math.Round(v * 100)) + "," + (m ? "true" : "false");
  }
  public static void SetVol(int pct) { Ep().SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100.0f, Guid.Empty); }
  public static string SetMute(string mode) {
    var ep = Ep(); bool m; ep.GetMute(out m);
    bool next = mode == "toggle" ? !m : (mode == "true");
    ep.SetMute(next, Guid.Empty);
    return next ? "true" : "false";
  }
}
"@ -ErrorAction SilentlyContinue
`;

const PS_GET_VOLUME = `${PS_AUDIO_TYPE}
[SfAudio]::Get()`;

const PS_SET_VOLUME = `${PS_AUDIO_TYPE}
[SfAudio]::SetVol([int]$env:SF_ARG_VOL)`;

const PS_SET_MUTE = `${PS_AUDIO_TYPE}
[SfAudio]::SetMute($env:SF_ARG_MUTE)`;

const PS_CLOSE_APP = `
$procs = Get-Process -Name $env:SF_ARG_PROC -ErrorAction Stop
foreach ($p in $procs) {
  if (-not $p.CloseMainWindow()) { $p.Kill() }
}`;

const PS_LIST_AUDIO = `
if (Get-Command Get-AudioDevice -ErrorAction SilentlyContinue) {
  Get-AudioDevice -List | ForEach-Object {
    [PSCustomObject]@{ id = $_.ID; name = $_.Name; isDefault = [bool]$_.Default; kind = $(if ($_.Type -eq 'Recording') { 'input' } else { 'output' }) }
  } | ConvertTo-Json -Compress
} else {
  throw "Modulo PowerShell AudioDeviceCmdlets richiesto per elencare i dispositivi audio WASAPI su Windows"
}`;

const PS_SET_AUDIO_DEVICE = `
if (Get-Command Set-AudioDevice -ErrorAction SilentlyContinue) {
  $d = Get-AudioDevice -List | Where-Object { $_.ID -eq $env:SF_ARG_DEV -or $_.Name -eq $env:SF_ARG_DEV } | Select-Object -First 1
  if (-not $d) { throw "Dispositivo audio non trovato" }
  Set-AudioDevice -Index $d.Index | Out-Null
} else {
  throw "Modulo PowerShell AudioDeviceCmdlets richiesto per cambiare dispositivo audio su Windows"
}`;

const PS_ACTIVE_WINDOW = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class SfWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@ -ErrorAction SilentlyContinue
$h = [SfWin]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][SfWin]::GetWindowText($h, $sb, 512)
$pidOut = 0
[void][SfWin]::GetWindowThreadProcessId($h, [ref]$pidOut)
$proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
[PSCustomObject]@{ windowId = ("0x{0:X}" -f $h.ToInt64()); app = ($proc.ProcessName); title = $sb.ToString() } | ConvertTo-Json -Compress`;

const PS_LIST_WINDOWS = `
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object {
  [PSCustomObject]@{ windowId = ("0x{0:X}" -f $_.MainWindowHandle.ToInt64()); app = $_.ProcessName; title = $_.MainWindowTitle }
} | ConvertTo-Json -Compress`;

const PS_FOCUS_WINDOW = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SfFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@ -ErrorAction SilentlyContinue
$target = Get-Process | Where-Object {
  $_.MainWindowHandle -ne 0 -and (
    ($env:SF_ARG_WID -and (("0x{0:X}" -f $_.MainWindowHandle.ToInt64()) -ieq $env:SF_ARG_WID)) -or
    (-not $env:SF_ARG_WID -and (-not $env:SF_ARG_APP -or $_.ProcessName.IndexOf($env:SF_ARG_APP, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -and (-not $env:SF_ARG_TITLE -or $_.MainWindowTitle.IndexOf($env:SF_ARG_TITLE, [System.StringComparison]::OrdinalIgnoreCase) -ge 0))
  )
} | Select-Object -First 1
if ($target) {
  [void][SfFocus]::ShowWindow($target.MainWindowHandle, 9)
  [void][SfFocus]::SetForegroundWindow($target.MainWindowHandle)
  "focused"
} else { "not_found" }`;

const PS_MEDIA = `
Add-Type @"
using System.Runtime.InteropServices;
public static class SfMedia {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, int extra);
}
"@ -ErrorAction SilentlyContinue
$vk = switch ($env:SF_ARG_ACTION) {
  "play_pause" { 0xB3 }
  "next"       { 0xB0 }
  "previous"   { 0xB1 }
  "stop"       { 0xB2 }
  default      { throw "Azione media non valida" }
}
[SfMedia]::keybd_event([byte]$vk, 0, 0, 0)
[SfMedia]::keybd_event([byte]$vk, 0, 2, 0)`;

const PS_NOTIFY = `
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $escTitle = [System.Security.SecurityElement]::Escape($env:SF_ARG_TITLE)
  $escBody = [System.Security.SecurityElement]::Escape($env:SF_ARG_BODY)
  $xml.LoadXml("<toast><visual><binding template='ToastText02'><text id='1'>$escTitle</text><text id='2'>$escBody</text></binding></visual></toast>")
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("StreamForge").Show($toast)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  $n = New-Object System.Windows.Forms.NotifyIcon
  $n.Icon = [System.Drawing.SystemIcons]::Information
  $n.BalloonTipTitle = $env:SF_ARG_TITLE
  $n.BalloonTipText = $env:SF_ARG_BODY
  $n.Visible = $true
  $n.ShowBalloonTip(4000)
  Start-Sleep -Milliseconds 4000
  $n.Dispose()
}`;

const PS_SPEAK = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.Speak($env:SF_ARG_TEXT)`;

const PS_RUNNING_APPS = `
Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty ProcessName -Unique`;

const PS_IDLE_SECONDS = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)]
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
public static class SfIdle {
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
  public static uint Seconds() {
    var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
    GetLastInputInfo(ref lii);
    uint now32 = unchecked((uint)(Environment.TickCount64 & 0xFFFFFFFFUL));
    uint elapsedMs = unchecked(now32 - lii.dwTime);
    return elapsedMs / 1000u;
  }
}
"@ -ErrorAction SilentlyContinue
[SfIdle]::Seconds()`;

/** Sonda unica combinata per OsEventWatcher su Windows: 1 solo processo PowerShell invece di 4. */
const PS_POLL_SNAPSHOT = `${PS_AUDIO_TYPE}
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)]
public struct SF_LASTINPUTINFO { public uint cbSize; public uint dwTime; }
public static class SfSnap {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref SF_LASTINPUTINFO plii);
  public static uint IdleSec() {
    var lii = new SF_LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(SF_LASTINPUTINFO)) };
    GetLastInputInfo(ref lii);
    uint now32 = unchecked((uint)(Environment.TickCount64 & 0xFFFFFFFFUL));
    return unchecked(now32 - lii.dwTime) / 1000u;
  }
}
"@ -ErrorAction SilentlyContinue
$h = [SfSnap]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][SfSnap]::GetWindowText($h, $sb, 512)
$pidOut = 0
[void][SfSnap]::GetWindowThreadProcessId($h, [ref]$pidOut)
$fg = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
$apps = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty ProcessName -Unique)
$volRaw = try { [SfAudio]::Get() } catch { "" }
[PSCustomObject]@{
  window = [PSCustomObject]@{ windowId = ("0x{0:X}" -f $h.ToInt64()); app = ($fg.ProcessName); title = $sb.ToString() }
  apps = $apps
  idleSec = [SfSnap]::IdleSec()
  audio = $volRaw
} | ConvertTo-Json -Compress`;

function assertZero(res: { exitCode: number; stderr: string }): void {
  if (res.exitCode !== 0) throw new Error(`PowerShell terminato con codice ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`);
}

export function createWindowsAdapter(runner: CommandRunner): OsAdapter {
  const ps = (script: string, env?: Record<string, string>, timeoutMs?: number) =>
    runner.exec('powershell.exe', [...PS_BASE_ARGS, script], env || timeoutMs ? { ...(env ? { env } : {}), ...(timeoutMs ? { timeoutMs } : {}) } : undefined);

  return {
    platform: 'win32',

    async launchApp(entry: BridgeAppEntry) {
      const { pid } = await runner.spawnDetached(entry.executable, entry.args ?? []);
      return { launched: true, appId: entry.id, ...(pid ? { pid } : {}) };
    },

    async closeApp(entry: BridgeAppEntry) {
      const proc = defaultProcessName(entry);
      const res = await ps(PS_CLOSE_APP, { SF_ARG_PROC: proc });
      assertZero(res);
      return { closed: true, appId: entry.id };
    },

    async getVolume() {
      const res = await ps(PS_GET_VOLUME);
      assertZero(res);
      const [volRaw = '0', muteRaw = 'false'] = res.stdout.trim().split(',');
      return { volume: Math.min(100, Math.max(0, Math.round(Number(volRaw) || 0))), muted: muteRaw.trim().toLowerCase() === 'true' };
    },

    async setVolume(volume) {
      const clamped = Math.min(100, Math.max(0, Math.round(volume)));
      const res = await ps(PS_SET_VOLUME, { SF_ARG_VOL: String(clamped) });
      assertZero(res);
      return { volume: clamped };
    },

    async setMute(muted) {
      const mode = muted === 'toggle' ? 'toggle' : muted ? 'true' : 'false';
      const res = await ps(PS_SET_MUTE, { SF_ARG_MUTE: mode });
      assertZero(res);
      return { muted: res.stdout.trim().toLowerCase() === 'true' };
    },

    async listAudioDevices() {
      const res = await ps(PS_LIST_AUDIO);
      assertZero(res);
      const raw = res.stdout.trim();
      if (!raw) return { devices: [] };
      const parsed = JSON.parse(raw) as Record<string, unknown> | Record<string, unknown>[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const devices: BridgeAudioDevice[] = list
        .map((d) => ({
          id: String(d.id ?? ''),
          name: String(d.name ?? ''),
          isDefault: d.isDefault === true,
          kind: d.kind === 'input' ? ('input' as const) : ('output' as const),
        }))
        .filter((d) => d.id && d.name);
      return { devices };
    },

    async setAudioDevice(device) {
      const res = await ps(PS_SET_AUDIO_DEVICE, { SF_ARG_DEV: device });
      assertZero(res);
      return { device };
    },

    async getActiveWindow() {
      const res = await ps(PS_ACTIVE_WINDOW);
      assertZero(res);
      const raw = res.stdout.trim();
      if (!raw) return null;
      const w = JSON.parse(raw) as { windowId?: string; app?: string; title?: string };
      if (!w.app && !w.title) return null;
      return { ...(w.windowId ? { windowId: w.windowId } : {}), app: String(w.app ?? ''), title: String(w.title ?? '') };
    },

    async listWindows() {
      const res = await ps(PS_LIST_WINDOWS);
      assertZero(res);
      const raw = res.stdout.trim();
      if (!raw) return { windows: [] };
      const parsed = JSON.parse(raw) as BridgeWindowInfo | BridgeWindowInfo[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return {
        windows: list.map((w) => ({
          ...(w.windowId ? { windowId: String(w.windowId) } : {}),
          app: String(w.app ?? ''),
          title: String(w.title ?? ''),
        })),
      };
    },

    async focusWindow(target) {
      const res = await ps(PS_FOCUS_WINDOW, {
        SF_ARG_WID: target.windowId ?? '',
        SF_ARG_APP: target.app ?? '',
        SF_ARG_TITLE: target.title ?? '',
      });
      assertZero(res);
      return { focused: res.stdout.trim() === 'focused' };
    },

    async mediaControl(action: BridgeMediaAction) {
      const res = await ps(PS_MEDIA, { SF_ARG_ACTION: action });
      assertZero(res);
      return { ok: true, action };
    },

    async notify(title, body = '') {
      const res = await ps(PS_NOTIFY, { SF_ARG_TITLE: title, SF_ARG_BODY: body }, 12_000);
      assertZero(res);
      return { sent: true };
    },

    async speak(text) {
      const res = await ps(PS_SPEAK, { SF_ARG_TEXT: text });
      assertZero(res);
      return { sent: true };
    },

    async getRunningApps() {
      const res = await ps(PS_RUNNING_APPS);
      if (res.exitCode !== 0) return [];
      return res.stdout
        .replace(/\r/g, '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    },

    async getIdleSeconds() {
      const res = await ps(PS_IDLE_SECONDS);
      if (res.exitCode !== 0) return null;
      const n = Number(res.stdout.trim());
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
    },

    async pollSnapshot() {
      const res = await ps(PS_POLL_SNAPSHOT);
      assertZero(res);
      const raw = res.stdout.trim();
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { window?: { windowId?: string; app?: string; title?: string }; apps?: string[]; idleSec?: number; audio?: string };
      let audio: { volume: number; muted: boolean } | null = null;
      if (typeof parsed.audio === 'string' && parsed.audio.includes(',')) {
        const [v = '0', m = 'false'] = parsed.audio.split(',');
        audio = { volume: Math.min(100, Math.max(0, Math.round(Number(v) || 0))), muted: m.trim().toLowerCase() === 'true' };
      }
      return {
        window: parsed.window && (parsed.window.app || parsed.window.title)
          ? { ...(parsed.window.windowId ? { windowId: String(parsed.window.windowId) } : {}), app: String(parsed.window.app ?? ''), title: String(parsed.window.title ?? '') }
          : null,
        apps: Array.isArray(parsed.apps) ? parsed.apps.map(String).filter(Boolean) : [],
        idleSec: typeof parsed.idleSec === 'number' && Number.isFinite(parsed.idleSec) ? Math.floor(parsed.idleSec) : null,
        audio,
      };
    },
  };
}
