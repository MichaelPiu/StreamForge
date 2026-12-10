import type { ExternalApiClient } from '../api-client.ts';
import { renderKeyView, renderLoadingView, sanitizeRenderText, type ActionView } from '../render.ts';
import type { PluginRuntime } from '../runtime.ts';
import type { StreamDeckStateSnapshot } from '../state.ts';
import {
  BaseAction,
  type ActionExecutionResult,
  type ActionJsonObject,
  type ActionRenderContext,
} from './base-action.ts';

export type ObsMuteMode = 'toggle' | 'mute' | 'unmute';

export type ObsMuteActionSettings = ActionJsonObject & {
  inputName?: string;
  mode: ObsMuteMode;
  label?: string;
};

function sanitizeInputName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 128) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

/**
 * Azione Stream Deck: **OBS Audio Mute** (`obs:control`).
 *
 * - L'API server `/api/ext/v1/obs/mute` espone solo `POST` (`toggle` o `SetInputMute`), senza endpoint di lettura stato mute.
 * - Finchè non arriva una risposta esplicita o un evento dedicato nella sessione attiva, lo stato resta sconosciuto (`null`)
 *   e viene mostrato come tale senza assumere arbitrariamente muted/unmuted.
 */
export class ObsMuteAction extends BaseAction<ObsMuteActionSettings> {
  static readonly UUID = 'com.michaelpiu.streamforge.obs-mute';
  override readonly manifestId = ObsMuteAction.UUID;

  private readonly sessionMuteByInput = new Map<string, boolean>();
  private readonly processedEventKeys = new Set<string>();
  private lastSessionKeyId: string | null = null;
  private lastApiClient: ExternalApiClient | null = null;

  constructor(runtime: PluginRuntime) {
    super(runtime);
  }

  protected override normalizeSettings(raw: unknown): ObsMuteActionSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { mode: 'toggle' };
    }
    const obj = raw as Record<string, unknown>;
    const inputName = sanitizeInputName(obj.inputName);
    const mode: ObsMuteMode = obj.mode === 'mute' || obj.mode === 'unmute' ? obj.mode : 'toggle';
    const label = typeof obj.label === 'string' && obj.label.trim().length > 0
      ? sanitizeRenderText(obj.label, 16)
      : undefined;

    return {
      ...(inputName ? { inputName } : {}),
      mode,
      ...(label ? { label } : {}),
    };
  }

  protected override getRequiredControlScopes(): readonly string[] {
    return ['obs:control'];
  }

  protected override onStateUpdated(snapshot: StreamDeckStateSnapshot): void {
    this.syncSessionCache(snapshot);
  }

  protected override renderView(ctx: ActionRenderContext<ObsMuteActionSettings>): ActionView {
    this.syncSessionCache(ctx.snapshot);

    const inputName = ctx.settings.inputName;
    const displayLabel = ctx.settings.label ?? inputName ?? 'Audio OBS';

    const fallback = this.renderFallbackState(ctx, displayLabel);
    if (fallback) {
      return fallback;
    }

    if (!this.hasScope(ctx.snapshot, 'obs:control')) {
      return renderKeyView({
        badge: 'NO SCOPE',
        label: displayLabel,
        subtitle: 'Serve obs:control',
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (ctx.isLoading) {
      return renderLoadingView(displayLabel, 'Aggiorno audio');
    }

    if (ctx.feedback) {
      return renderKeyView({
        badge: 'ERRORE',
        label: displayLabel,
        subtitle: ctx.feedback,
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (!inputName) {
      return renderKeyView({
        badge: 'AUDIO',
        label: 'Configura',
        subtitle: 'Nome sorgente',
        title: 'Audio?',
        tone: 'warning',
      });
    }

    if (ctx.snapshot.obsStatus && !ctx.snapshot.obsStatus.connected) {
      return renderKeyView({
        badge: 'OBS OFF',
        label: displayLabel,
        subtitle: 'OBS disconnesso',
        title: displayLabel,
        tone: 'warning',
      });
    }

    const muted = this.resolveMuteState(inputName, ctx.snapshot);
    if (muted === null) {
      return renderKeyView({
        badge: 'MUTE ?',
        label: displayLabel,
        subtitle: 'Stato ignoto',
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (muted) {
      return renderKeyView({
        badge: 'MUTED',
        label: displayLabel,
        subtitle: 'Audio disattivo',
        title: displayLabel,
        tone: 'danger',
      });
    }

    return renderKeyView({
      badge: 'AUDIO ON',
      label: displayLabel,
      subtitle: 'Audio attivo',
      title: displayLabel,
      tone: 'ok',
    });
  }

  protected override async executeKeyDown(
    ctx: ActionRenderContext<ObsMuteActionSettings>,
    apiClient: ExternalApiClient,
    snapshot: StreamDeckStateSnapshot,
  ): Promise<ActionExecutionResult> {
    const inputName = ctx.settings.inputName;
    if (!inputName) {
      return { ok: false, feedback: 'Sorgente non configurata' };
    }

    if (snapshot.obsStatus && !snapshot.obsStatus.connected) {
      return { ok: false, feedback: 'OBS non collegato' };
    }

    const explicitMuted = ctx.settings.mode === 'mute'
      ? true
      : ctx.settings.mode === 'unmute'
        ? false
        : undefined;

    const res = await apiClient.setObsMute(inputName, explicitMuted);
    if (!this.isSessionActive(apiClient)) {
      return { ok: false, feedback: 'Sessione chiusa' };
    }
    this.syncSessionCache(this.runtime.state.getSnapshot());
    this.sessionMuteByInput.set(res.inputName, res.muted);
    return { ok: true };
  }

  override dispose(): void {
    this.sessionMuteByInput.clear();
    this.processedEventKeys.clear();
    this.lastApiClient = null;
    super.dispose();
  }

  private markEventsProcessed(snapshot: StreamDeckStateSnapshot): void {
    for (const ev of snapshot.recentEvents) {
      this.processedEventKeys.add(ev.dedupKey);
    }
    if (this.processedEventKeys.size > 512) {
      const activeKeys = new Set(snapshot.recentEvents.map((e) => e.dedupKey));
      for (const k of this.processedEventKeys) {
        if (!activeKeys.has(k)) {
          this.processedEventKeys.delete(k);
        }
      }
    }
  }

  private syncSessionCache(snapshot: StreamDeckStateSnapshot): void {
    const connected = snapshot.connectionStatus === 'connected';
    const obsOffline = snapshot.obsStatus?.connected === false;
    const currentClient = this.runtime.connectionManager.currentApiClient;
    const sessionActive = connected && !obsOffline && currentClient !== null;

    if (!sessionActive) {
      this.sessionMuteByInput.clear();
      this.markEventsProcessed(snapshot);
      this.lastSessionKeyId = snapshot.keyId;
      this.lastApiClient = currentClient;
      return;
    }

    const sessionChanged =
      (this.lastApiClient !== null && currentClient !== this.lastApiClient)
      || snapshot.keyId !== this.lastSessionKeyId;

    if (sessionChanged) {
      this.sessionMuteByInput.clear();
      this.markEventsProcessed(snapshot);
      this.lastSessionKeyId = snapshot.keyId;
      this.lastApiClient = currentClient;
      return;
    }

    this.lastSessionKeyId = snapshot.keyId;
    this.lastApiClient = currentClient;

    // Elabora esclusivamente gli eventi nuovi mai processati in questa sessione (cursore dedupKey).
    for (const ev of snapshot.recentEvents) {
      if (this.processedEventKeys.has(ev.dedupKey)) continue;
      this.processedEventKeys.add(ev.dedupKey);

      if (ev.platform !== 'obs' && !ev.type.startsWith('obs:')) continue;
      if (ev.type !== 'input_mute_changed' && ev.type !== 'obs:input_mute_changed') continue;
      const raw = ev.payload;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const data = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : obj;
      const name = typeof data.inputName === 'string' ? data.inputName.trim() : '';
      if (name && typeof data.muted === 'boolean') {
        this.sessionMuteByInput.set(name, data.muted);
      } else if (name && typeof data.inputMuted === 'boolean') {
        this.sessionMuteByInput.set(name, data.inputMuted);
      }
    }

    if (this.processedEventKeys.size > 512) {
      const activeKeys = new Set(snapshot.recentEvents.map((e) => e.dedupKey));
      for (const k of this.processedEventKeys) {
        if (!activeKeys.has(k)) {
          this.processedEventKeys.delete(k);
        }
      }
    }
  }

  private resolveMuteState(inputName: string, snapshot: StreamDeckStateSnapshot): boolean | null {
    if (snapshot.connectionStatus !== 'connected') {
      return null;
    }
    const cached = this.sessionMuteByInput.get(inputName);
    return typeof cached === 'boolean' ? cached : null;
  }
}
