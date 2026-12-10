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

const ARG_KEY_RE = /^[A-Za-z_]\w{0,39}$/;
const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ACTION_ARGS = 50;

export type RunActionSettings = ActionJsonObject & {
  actionId?: string;
  args?: Record<string, string | number | boolean>;
  label?: string;
  invalidReason?: string;
};

function sanitizeActionId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 100) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return trimmed;
}

function validateArgs(raw: unknown):
  | { ok: true; args?: Record<string, string | number | boolean> }
  | { ok: false; reason: string } {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'Argomenti non validi' };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ACTION_ARGS) {
    return { ok: false, reason: 'Troppi argomenti' };
  }
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of entries) {
    if (FORBIDDEN_ARG_KEYS.has(k) || !ARG_KEY_RE.test(k)) {
      return { ok: false, reason: 'Argomento non valido' };
    }
    if (typeof v === 'string') {
      clean[k] = v;
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        return { ok: false, reason: 'Numero non valido' };
      }
      clean[k] = v;
    } else if (typeof v === 'boolean') {
      clean[k] = v;
    } else {
      return { ok: false, reason: 'Valore non valido' };
    }
  }
  return Object.keys(clean).length > 0 ? { ok: true, args: clean } : { ok: true };
}

/**
 * Azione Stream Deck: **Run StreamForge Action** (`actions:read` + `actions:run`).
 *
 * - Valida identificatore e argomenti prima di invocare `POST /api/ext/v1/actions/:idOrName/run`.
 * - Non consente chiamate arbitrarie né bypass degli scope.
 */
export class RunStreamForgeAction extends BaseAction<RunActionSettings> {
  static readonly UUID = 'com.michaelpiu.streamforge.run-action';
  override readonly manifestId = RunStreamForgeAction.UUID;

  constructor(runtime: PluginRuntime) {
    super(runtime);
  }

  protected override normalizeSettings(raw: unknown): RunActionSettings {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    const obj = raw as Record<string, unknown>;
    const actionId = sanitizeActionId(obj.actionId);
    const label = typeof obj.label === 'string' && obj.label.trim().length > 0
      ? sanitizeRenderText(obj.label, 16)
      : undefined;

    let invalidReason: string | undefined;
    const isUnsetActionId =
      obj.actionId === undefined
      || obj.actionId === null
      || (typeof obj.actionId === 'string' && obj.actionId.trim() === '');
    if (!isUnsetActionId && !actionId) {
      invalidReason = 'ID azione non valido';
    }

    const argsCheck = validateArgs(obj.args);
    if (!argsCheck.ok && !invalidReason) {
      invalidReason = argsCheck.reason;
    }

    return {
      ...(actionId ? { actionId } : {}),
      ...(argsCheck.ok && argsCheck.args ? { args: argsCheck.args } : {}),
      ...(label ? { label } : {}),
      ...(invalidReason ? { invalidReason } : {}),
    };
  }

  protected override getRequiredControlScopes(): readonly string[] {
    return ['actions:run'];
  }

  protected override renderView(ctx: ActionRenderContext<RunActionSettings>): ActionView {
    const actionId = ctx.settings.actionId;
    const matched = actionId
      ? ctx.snapshot.actions.find((a) => a.id === actionId || a.name === actionId)
      : undefined;
    const displayLabel = ctx.settings.label ?? matched?.name ?? actionId ?? 'Azione SF';

    const fallback = this.renderFallbackState(ctx, displayLabel);
    if (fallback) {
      return fallback;
    }

    if (!this.hasScope(ctx.snapshot, 'actions:run')) {
      return renderKeyView({
        badge: 'NO SCOPE',
        label: displayLabel,
        subtitle: 'Serve actions:run',
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (ctx.settings.invalidReason) {
      return renderKeyView({
        badge: 'ERRORE',
        label: displayLabel,
        subtitle: ctx.settings.invalidReason,
        title: displayLabel,
        tone: 'warning',
      });
    }

    if (ctx.isLoading) {
      return renderLoadingView(displayLabel, 'Eseguo azione');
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

    if (!actionId) {
      return renderKeyView({
        badge: 'AZIONE',
        label: 'Configura',
        subtitle: 'Seleziona azione',
        title: 'Azione?',
        tone: 'warning',
      });
    }

    if (this.hasScope(ctx.snapshot, 'actions:read') && ctx.snapshot.lastSnapshotAtMs !== null) {
      if (!matched) {
        return renderKeyView({
          badge: 'ASSENTE',
          label: displayLabel,
          subtitle: 'Azione non trovata',
          title: displayLabel,
          tone: 'warning',
        });
      }
      if (!matched.enabled) {
        return renderKeyView({
          badge: 'DISATTIVA',
          label: displayLabel,
          subtitle: matched.group || 'Disabilitata',
          title: displayLabel,
          tone: 'neutral',
        });
      }
      return renderKeyView({
        badge: 'AZIONE',
        label: displayLabel,
        subtitle: matched.group || 'Pronta',
        title: displayLabel,
        tone: 'active',
      });
    }

    return renderKeyView({
      badge: 'AZIONE',
      label: displayLabel,
      subtitle: 'Esegui',
      title: displayLabel,
      tone: 'active',
    });
  }

  protected override async executeKeyDown(
    ctx: ActionRenderContext<RunActionSettings>,
    apiClient: ExternalApiClient,
    snapshot: StreamDeckStateSnapshot,
  ): Promise<ActionExecutionResult> {
    if (ctx.settings.invalidReason) {
      return { ok: false, feedback: ctx.settings.invalidReason };
    }
    const actionId = ctx.settings.actionId;
    if (!actionId) {
      return { ok: false, feedback: 'Azione non configurata' };
    }

    if (this.hasScope(snapshot, 'actions:read') && snapshot.lastSnapshotAtMs !== null) {
      const matched = snapshot.actions.find((a) => a.id === actionId || a.name === actionId);
      if (!matched) {
        return { ok: false, feedback: 'Azione non trovata' };
      }
      if (!matched.enabled) {
        return { ok: false, feedback: 'Azione disabilitata' };
      }
    }

    await apiClient.runAction(actionId, ctx.settings.args);
    return { ok: true };
  }
}
