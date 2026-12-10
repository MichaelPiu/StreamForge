import type { ExternalApiClient, ObsOutputAction as ClientObsOutputAction, ObsOutputTarget } from '../api-client.ts';
import { renderKeyView, renderLoadingView, sanitizeRenderText, type ActionView } from '../render.ts';
import type { PluginRuntime } from '../runtime.ts';
import type { StreamDeckStateSnapshot } from '../state.ts';
import {
  BaseAction,
  type ActionExecutionResult,
  type ActionJsonObject,
  type ActionRenderContext,
} from './base-action.ts';

/**
 * Allowlist chiusa allineata a `apps/server/src/modules/extapi/obs.ts`:
 * - `stream`: `start`, `stop`, `toggle`
 * - `record`: `start`, `stop`, `toggle`, `pause`, `resume`
 * - `replay`: esclusivamente `save` (`SaveReplayBuffer`); start/stop/toggle replay non sono esposti dal server.
 */
const ALLOWED_ACTIONS_BY_TARGET: Readonly<Record<ObsOutputTarget, readonly ClientObsOutputAction[]>> = {
  stream: ['start', 'stop', 'toggle'],
  record: ['start', 'stop', 'toggle', 'pause', 'resume'],
  replay: ['save'],
};

export type ObsOutputActionSettings = ActionJsonObject & {
  target: ObsOutputTarget;
  action: ClientObsOutputAction;
  label?: string;
  invalidReason?: string;
};

function defaultActionForTarget(target: ObsOutputTarget): ClientObsOutputAction {
  return target === 'replay' ? 'save' : 'toggle';
}

function targetDisplayName(target: ObsOutputTarget): string {
  switch (target) {
    case 'stream':
      return 'Streaming';
    case 'record':
      return 'Record';
    case 'replay':
      return 'Save Replay';
  }
}

/**
 * Azione Stream Deck: **OBS Stream / Record / Replay** (`obs:read` + `obs:control`).
 *
 * Limite documentato del contratto server (`apps/server/src/modules/extapi/obs.ts`):
 * - Per `replay` il server espone solo `action: 'save'` (`SaveReplayBuffer`) oltre allo stato `replayBuffer`.
 *   Operazioni `start`/`stop`/`toggle` sul replay buffer non sono supportate e vengono rifiutate esplicitamente.
 */
export class ObsOutputAction extends BaseAction<ObsOutputActionSettings> {
  static readonly UUID = 'com.michaelpiu.streamforge.obs-output';
  override readonly manifestId = ObsOutputAction.UUID;

  constructor(runtime: PluginRuntime) {
    super(runtime);
  }

  protected override normalizeSettings(raw: unknown): ObsOutputActionSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { target: 'stream', action: 'toggle' };
    }
    const obj = raw as Record<string, unknown>;
    const label = typeof obj.label === 'string' && obj.label.trim().length > 0
      ? sanitizeRenderText(obj.label, 16)
      : undefined;

    const rawTarget = obj.target;
    let target: ObsOutputTarget = 'stream';
    let invalidReason: string | undefined;

    if (rawTarget === undefined) {
      target = 'stream';
    } else if (rawTarget === 'stream' || rawTarget === 'record' || rawTarget === 'replay') {
      target = rawTarget;
    } else {
      invalidReason = 'Target non supportato';
    }

    const rawAction = obj.action;
    let action: ClientObsOutputAction = defaultActionForTarget(target);
    if (!invalidReason && rawAction !== undefined) {
      if (
        rawAction === 'start'
        || rawAction === 'stop'
        || rawAction === 'toggle'
        || rawAction === 'pause'
        || rawAction === 'resume'
        || rawAction === 'save'
      ) {
        const allowed = ALLOWED_ACTIONS_BY_TARGET[target];
        if (allowed.includes(rawAction)) {
          action = rawAction;
        } else if (target === 'replay') {
          invalidReason = 'Replay: solo save';
        } else {
          invalidReason = 'Azione non supportata';
        }
      } else {
        invalidReason = 'Azione non valida';
      }
    }

    return {
      target,
      action,
      ...(label ? { label } : {}),
      ...(invalidReason ? { invalidReason } : {}),
    };
  }

  protected override getRequiredControlScopes(): readonly string[] {
    return ['obs:control'];
  }

  protected override renderView(ctx: ActionRenderContext<ObsOutputActionSettings>): ActionView {
    const { target, action, invalidReason } = ctx.settings;
    const displayLabel = ctx.settings.label ?? targetDisplayName(target);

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

    if (invalidReason) {
      return renderKeyView({
        badge: 'NON SUPP.',
        label: displayLabel,
        subtitle: invalidReason,
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (ctx.isLoading) {
      return renderLoadingView(displayLabel, `Invio ${action}`);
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

    const obs = ctx.snapshot.obsStatus;
    if (obs && !obs.connected) {
      return renderKeyView({
        badge: 'OBS OFF',
        label: displayLabel,
        subtitle: 'OBS disconnesso',
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (target === 'stream') {
      const live = obs?.streaming === true;
      return renderKeyView({
        badge: live ? 'LIVE' : 'STREAM',
        label: displayLabel,
        subtitle: live ? 'In diretta' : `Off (${action})`,
        title: live ? 'LIVE' : displayLabel,
        tone: live ? 'live' : 'neutral',
      });
    }

    if (target === 'record') {
      const rec = obs?.recording === true;
      const paused = obs?.recordingPaused === true;
      return renderKeyView({
        badge: rec ? (paused ? 'PAUSA' : 'REC') : 'RECORD',
        label: displayLabel,
        subtitle: rec ? (paused ? 'In pausa' : 'Registrazione') : `Off (${action})`,
        title: rec ? (paused ? 'PAUSA' : 'REC') : displayLabel,
        tone: rec ? (paused ? 'warning' : 'danger') : 'neutral',
      });
    }

    const bufferActive = obs?.replayBuffer === true;
    return renderKeyView({
      badge: 'REPLAY',
      label: displayLabel,
      subtitle: bufferActive ? 'Salva clip' : 'Buffer off',
      title: displayLabel,
      tone: bufferActive ? 'active' : 'neutral',
    });
  }

  protected override async executeKeyDown(
    ctx: ActionRenderContext<ObsOutputActionSettings>,
    apiClient: ExternalApiClient,
    snapshot: StreamDeckStateSnapshot,
  ): Promise<ActionExecutionResult> {
    if (ctx.settings.invalidReason) {
      return { ok: false, feedback: ctx.settings.invalidReason };
    }

    const { target, action } = ctx.settings;
    if (!ALLOWED_ACTIONS_BY_TARGET[target].includes(action)) {
      return { ok: false, feedback: 'Azione non supportata' };
    }

    if (snapshot.obsStatus && !snapshot.obsStatus.connected) {
      return { ok: false, feedback: 'OBS non collegato' };
    }

    const res = await apiClient.controlObsOutput(target, action);
    if (!this.isSessionActive(apiClient)) {
      return { ok: false, feedback: 'Sessione chiusa' };
    }

    const latestObs = this.runtime.state.getSnapshot().obsStatus;
    if (latestObs) {
      if (target === 'stream') {
        const nextStreaming = typeof res.active === 'boolean'
          ? res.active
          : action === 'start'
            ? true
            : action === 'stop'
              ? false
              : !latestObs.streaming;
        this.runtime.state.setObsStatus({ ...latestObs, streaming: nextStreaming });
      } else if (target === 'record') {
        if (action === 'pause') {
          this.runtime.state.setObsStatus({ ...latestObs, recording: true, recordingPaused: true });
        } else if (action === 'resume') {
          this.runtime.state.setObsStatus({ ...latestObs, recording: true, recordingPaused: false });
        } else {
          const nextRecording = typeof res.active === 'boolean'
            ? res.active
            : action === 'start'
              ? true
              : action === 'stop'
                ? false
                : !latestObs.recording;
          this.runtime.state.setObsStatus({
            ...latestObs,
            recording: nextRecording,
            recordingPaused: nextRecording ? latestObs.recordingPaused : false,
          });
        }
      }
    }

    return { ok: true };
  }
}
