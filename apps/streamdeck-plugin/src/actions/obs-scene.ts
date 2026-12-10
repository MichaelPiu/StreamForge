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

export type ObsSceneActionSettings = ActionJsonObject & {
  sceneName?: string;
  label?: string;
};

function sanitizeObsName(raw: unknown, maxLen = 128): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > maxLen) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

/**
 * Azione Stream Deck: **OBS Switch Scene** (`obs:read` + `obs:control`).
 *
 * - Mostra la scena configurata e indica se è attiva su OBS.
 * - Gestisce scene assenti/rimosse da OBS e scope insufficienti.
 */
export class ObsSceneAction extends BaseAction<ObsSceneActionSettings> {
  static readonly UUID = 'com.michaelpiu.streamforge.obs-scene';
  override readonly manifestId = ObsSceneAction.UUID;

  constructor(runtime: PluginRuntime) {
    super(runtime);
  }

  protected override normalizeSettings(raw: unknown): ObsSceneActionSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const obj = raw as Record<string, unknown>;
    const sceneName = sanitizeObsName(obj.sceneName, 128);
    const label = typeof obj.label === 'string' && obj.label.trim().length > 0
      ? sanitizeRenderText(obj.label, 16)
      : undefined;
    return {
      ...(sceneName ? { sceneName } : {}),
      ...(label ? { label } : {}),
    };
  }

  protected override getRequiredControlScopes(): readonly string[] {
    return ['obs:control'];
  }

  protected override renderView(ctx: ActionRenderContext<ObsSceneActionSettings>): ActionView {
    const targetScene = ctx.settings.sceneName;
    const displayLabel = ctx.settings.label ?? targetScene ?? 'Scena OBS';

    const fallback = this.renderFallbackState(ctx, displayLabel, 'obs:read');
    if (fallback) {
      return fallback;
    }

    if (!this.hasScope(ctx.snapshot, 'obs:control')) {
      return renderKeyView({
        badge: 'SOLO LETT.',
        label: displayLabel,
        subtitle: 'Serve obs:control',
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (ctx.isLoading) {
      return renderLoadingView(displayLabel, 'Cambio scena');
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

    if (!targetScene) {
      return renderKeyView({
        badge: 'SCENA',
        label: 'Configura',
        subtitle: 'Seleziona scena',
        title: 'Scena?',
        tone: 'warning',
      });
    }

    const snap = ctx.snapshot;
    if (snap.obsStatus && !snap.obsStatus.connected) {
      return renderKeyView({
        badge: 'OBS OFF',
        label: displayLabel,
        subtitle: 'OBS disconnesso',
        title: displayLabel,
        tone: 'warning',
      });
    }

    const currentScene = snap.obsScenes?.currentScene ?? snap.obsStatus?.currentScene ?? null;
    const sceneList = snap.obsScenes?.scenes ?? null;
    if (sceneList && !sceneList.some((s) => s.name === targetScene)) {
      return renderKeyView({
        badge: 'ASSENTE',
        label: displayLabel,
        subtitle: 'Scena non trovata',
        title: displayLabel,
        tone: 'warning',
      });
    }

    const isActive = currentScene === targetScene;
    return renderKeyView({
      badge: isActive ? 'ATTIVA' : 'SCENA',
      label: displayLabel,
      subtitle: isActive ? 'In onda' : (currentScene ?? 'Pronta'),
      title: displayLabel,
      tone: isActive ? 'active' : 'neutral',
    });
  }

  protected override async executeKeyDown(
    ctx: ActionRenderContext<ObsSceneActionSettings>,
    apiClient: ExternalApiClient,
    snapshot: StreamDeckStateSnapshot,
  ): Promise<ActionExecutionResult> {
    const sceneName = ctx.settings.sceneName;
    if (!sceneName) {
      return { ok: false, feedback: 'Scena non configurata' };
    }

    if (snapshot.obsStatus && !snapshot.obsStatus.connected) {
      return { ok: false, feedback: 'OBS non collegato' };
    }

    if (snapshot.obsScenes && !snapshot.obsScenes.scenes.some((s) => s.name === sceneName)) {
      return { ok: false, feedback: 'Scena non disponibile' };
    }

    const res = await apiClient.selectObsScene(sceneName);
    if (!this.isSessionActive(apiClient)) {
      return { ok: false, feedback: 'Sessione chiusa' };
    }
    const existingScenes = this.runtime.state.getSnapshot().obsScenes?.scenes ?? [];
    this.runtime.state.setObsScenes({
      currentScene: res.sceneName,
      scenes: [...existingScenes],
    });
    return { ok: true };
  }
}
