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

export type StatusActionSettings = ActionJsonObject & {
  label?: string;
};

function normalizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = sanitizeRenderText(raw, 16);
  return clean.length > 0 ? clean : undefined;
}

/**
 * Azione Stream Deck: **StreamForge Status** (`status:read`).
 *
 * - Mostra lo stato sintetico di connessione, server e OBS.
 * - `onKeyDown` esegue esclusivamente un refresh non distruttivo (`GET /api/ext/v1/status`).
 */
export class StreamForgeStatusAction extends BaseAction<StatusActionSettings> {
  static readonly UUID = 'com.michaelpiu.streamforge.status';
  override readonly manifestId = StreamForgeStatusAction.UUID;

  constructor(runtime: PluginRuntime) {
    super(runtime);
  }

  protected override normalizeSettings(raw: unknown): StatusActionSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const obj = raw as Record<string, unknown>;
    const label = normalizeLabel(obj.label);
    return label ? { label } : {};
  }

  protected override getRequiredControlScopes(): readonly string[] {
    return ['status:read'];
  }

  protected override renderView(ctx: ActionRenderContext<StatusActionSettings>): ActionView {
    const baseLabel = ctx.settings.label ?? 'StreamForge';
    const fallback = this.renderFallbackState(ctx, baseLabel, 'status:read');
    if (fallback) {
      return fallback;
    }

    if (ctx.isLoading) {
      return renderLoadingView(baseLabel, 'Aggiorno stato');
    }

    if (ctx.feedback) {
      return renderKeyView({
        badge: 'STATUS',
        label: baseLabel,
        subtitle: ctx.feedback,
        title: baseLabel,
        tone: 'warning',
      });
    }

    const snap = ctx.snapshot;
    if (snap.isSyncing && !snap.serverStatus) {
      return renderKeyView({
        badge: 'SYNC',
        label: baseLabel,
        subtitle: 'Sincronizzo...',
        title: baseLabel,
        tone: 'loading',
      });
    }

    const obs = snap.obsStatus ?? snap.serverStatus?.obs;
    const versionSub = snap.serverVersion ? `v${snap.serverVersion}` : 'Online';

    if (obs?.streaming) {
      return renderKeyView({
        badge: 'LIVE',
        label: ctx.settings.label ?? 'OBS LIVE',
        subtitle: obs.recording ? 'Stream + Rec' : (obs.currentScene ?? versionSub),
        title: ctx.settings.label ?? 'LIVE',
        tone: 'live',
      });
    }

    if (obs?.recording) {
      return renderKeyView({
        badge: obs.recordingPaused ? 'PAUSA' : 'REC',
        label: ctx.settings.label ?? 'OBS REC',
        subtitle: obs.currentScene ?? versionSub,
        title: ctx.settings.label ?? 'REC',
        tone: obs.recordingPaused ? 'warning' : 'danger',
      });
    }

    if (obs && !obs.connected) {
      return renderKeyView({
        badge: 'ONLINE',
        label: baseLabel,
        subtitle: 'OBS offline',
        title: baseLabel,
        tone: 'warning',
      });
    }

    return renderKeyView({
      badge: 'ONLINE',
      label: baseLabel,
      subtitle: obs?.currentScene ?? versionSub,
      title: baseLabel,
      tone: 'ok',
    });
  }

  protected override async executeKeyDown(
    _ctx: ActionRenderContext<StatusActionSettings>,
    apiClient: ExternalApiClient,
  ): Promise<ActionExecutionResult> {
    const status = await apiClient.getStatus();
    if (!this.isSessionActive(apiClient)) {
      return { ok: false, feedback: 'Sessione chiusa' };
    }
    this.runtime.state.setServerStatus(status, { syncObs: true });
    return { ok: true };
  }

  protected override onStateUpdated(_snapshot: StreamDeckStateSnapshot): void {
    // Nessuno stato locale derivato richiesto.
  }
}
