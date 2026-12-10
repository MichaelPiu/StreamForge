import {
  SingletonAction,
  type DidReceiveSettingsEvent,
  type KeyAction,
  type KeyDownEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
} from '@elgato/streamdeck';
import { ExternalApiError, type ExternalApiClient } from '../api-client.ts';
import { renderConnectionStateView, renderScopeMissingView, sanitizeRenderText, type ActionView } from '../render.ts';
import type { PluginRuntime } from '../runtime.ts';
import { sanitizeDiagnosticMessage, type StreamDeckStateSnapshot } from '../state.ts';

export type ActionJsonPrimitive = boolean | number | string | null | undefined;
export type ActionJsonValue = ActionJsonPrimitive | ActionJsonObject | ActionJsonValue[];
export type ActionJsonObject = {
  [key: string]: ActionJsonValue;
};

export interface ActionExecutionResult {
  readonly ok: boolean;
  readonly feedback?: string;
}

export interface ActionRenderContext<TSettings extends ActionJsonObject> {
  readonly id: string;
  readonly settings: TSettings;
  readonly snapshot: StreamDeckStateSnapshot;
  readonly isLoading: boolean;
  readonly feedback: string | null;
}

interface VisibleContext<TSettings extends ActionJsonObject> {
  readonly action: KeyAction<TSettings>;
  settings: TSettings;
  feedback: string | null;
}

/** Traduce gli errori provenienti dal client REST o dalla runtime in messaggi sicuri e comprensibili. */
export function translateActionError(err: unknown): string {
  if (err instanceof ExternalApiError) {
    switch (err.code) {
      case 'unauthorized':
        return 'Chiave non valida o revocata';
      case 'forbidden':
        return err.serverCode === 'scope' ? 'Scope insufficiente' : 'Accesso negato';
      case 'rate_limited':
        return 'Limite richieste superato';
      case 'obs_unavailable':
        return 'OBS non collegato';
      case 'not_found':
        return 'Risorsa non trovata';
      case 'invalid_input':
        return 'Parametri non validi';
      case 'timeout':
        return 'Timeout richiesta';
      case 'network_error':
        return 'Errore di rete';
      case 'aborted':
        return 'Operazione annullata';
      case 'missing_credentials':
        return 'Chiave API assente';
      case 'transport_error':
        return 'Trasporto non consentito';
      case 'server_error':
        return 'Errore server';
      case 'invalid_response':
        return 'Risposta non valida';
    }
  }
  if (err instanceof Error) {
    const clean = sanitizeDiagnosticMessage(err.message);
    return sanitizeRenderText(clean, 24) || 'Errore operazione';
  }
  return 'Errore operazione';
}

function summarizeNotConnectedFeedback(snapshot: StreamDeckStateSnapshot): string {
  switch (snapshot.connectionStatus) {
    case 'unauthorized':
      return 'Chiave non valida';
    case 'rate_limited':
      return 'Limite richieste';
    case 'connecting':
    case 'authenticating':
      return 'Connessione in corso';
    case 'reconnecting':
      return 'Riconnessione in corso';
    case 'error':
      return snapshot.lastError?.message
        ? sanitizeRenderText(snapshot.lastError.message, 20)
        : 'Errore connessione';
    case 'disconnected':
    default:
      return 'Server disconnesso';
  }
}

/**
 * Classe base condivisa per tutte le azioni Stream Deck di StreamForge (Fase 3, Step 3.3c.2).
 *
 * - Estende `SingletonAction` (SDK Elgato v2) senza decoratori sperimentali.
 * - Utilizza esclusivamente la `PluginRuntime` condivisa (nessuna connessione REST/WS autonoma).
 * - Mantiene una sola subscription a `runtime.state` condivisa fra tutti i contesti visibili.
 * - Previene richieste duplicate concorrenti per lo stesso tasto (`inFlightContexts`).
 */
export abstract class BaseAction<TSettings extends ActionJsonObject> extends SingletonAction<TSettings> {
  abstract override readonly manifestId: string;

  protected readonly runtime: PluginRuntime;
  private readonly visibleContexts = new Map<string, VisibleContext<TSettings>>();
  private readonly inFlightTokens = new Map<string, symbol>();
  private stateUnsub: (() => void) | null = null;
  private disposed = false;

  constructor(runtime: PluginRuntime) {
    super();
    this.runtime = runtime;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  getVisibleContextCount(): number {
    return this.visibleContexts.size;
  }

  override async onWillAppear(ev: WillAppearEvent<TSettings>): Promise<void> {
    if (this.disposed || !ev.action.isKey()) return;

    const settings = this.normalizeSettings(ev.payload.settings);
    const entry: VisibleContext<TSettings> = {
      action: ev.action,
      settings,
      feedback: null,
    };
    this.visibleContexts.set(ev.action.id, entry);
    this.ensureStateSubscription();
    await this.renderContext(entry, this.runtime.state.getSnapshot());
  }

  override async onWillDisappear(ev: WillDisappearEvent<TSettings>): Promise<void> {
    this.visibleContexts.delete(ev.action.id);
    this.inFlightTokens.delete(ev.action.id);
    if (this.visibleContexts.size === 0) {
      this.teardownStateSubscription();
    }
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<TSettings>): Promise<void> {
    if (this.disposed || !ev.action.isKey()) return;

    const existing = this.visibleContexts.get(ev.action.id);
    if (!existing) {
      return;
    }

    existing.settings = this.normalizeSettings(ev.payload.settings);
    existing.feedback = null;
    await this.renderContext(existing, this.runtime.state.getSnapshot());
  }

  override async onKeyDown(ev: KeyDownEvent<TSettings>): Promise<void> {
    if (this.disposed) return;

    const id = ev.action.id;
    if (this.inFlightTokens.has(id)) {
      return;
    }

    const normalized = this.normalizeSettings(ev.payload.settings);
    const visibleAtStart = this.visibleContexts.get(id);
    const ctxEntry: VisibleContext<TSettings> = visibleAtStart ?? {
      action: ev.action,
      settings: normalized,
      feedback: null,
    };
    ctxEntry.settings = normalized;

    const snapshot = this.runtime.state.getSnapshot();
    const apiClient = this.runtime.connectionManager.currentApiClient;
    if (snapshot.connectionStatus !== 'connected' || !apiClient) {
      ctxEntry.feedback = summarizeNotConnectedFeedback(snapshot);
      if (visibleAtStart && this.visibleContexts.get(id) === visibleAtStart) {
        await this.renderContext(visibleAtStart, snapshot);
        await this.safeShowAlert(ev.action);
      } else if (!visibleAtStart) {
        await this.safeShowAlert(ev.action);
      }
      return;
    }

    const missingScope = this.getMissingScope(snapshot, this.getRequiredControlScopes(normalized));
    if (missingScope) {
      ctxEntry.feedback = `Serve ${missingScope}`;
      if (visibleAtStart && this.visibleContexts.get(id) === visibleAtStart) {
        await this.renderContext(visibleAtStart, snapshot);
        await this.safeShowAlert(ev.action);
      } else if (!visibleAtStart) {
        await this.safeShowAlert(ev.action);
      }
      return;
    }

    const token = Symbol('inflight');
    this.inFlightTokens.set(id, token);
    ctxEntry.feedback = null;
    if (visibleAtStart && this.visibleContexts.get(id) === visibleAtStart) {
      await this.renderContext(visibleAtStart, snapshot);
    }

    try {
      const result = await this.executeKeyDown(
        {
          id,
          settings: normalized,
          snapshot,
          isLoading: true,
          feedback: null,
        },
        apiClient,
        snapshot,
      );

      const isStillActiveRequest =
        !this.disposed
        && this.inFlightTokens.get(id) === token
        && (visibleAtStart === undefined || this.visibleContexts.get(id) === visibleAtStart);

      if (!isStillActiveRequest) return;

      if (result.ok) {
        ctxEntry.feedback = null;
        await this.safeShowOk(ev.action);
      } else {
        ctxEntry.feedback = result.feedback ? sanitizeRenderText(result.feedback, 24) : 'Operazione non riuscita';
        await this.safeShowAlert(ev.action);
      }
    } catch (err: unknown) {
      const isStillActiveRequest =
        !this.disposed
        && this.inFlightTokens.get(id) === token
        && (visibleAtStart === undefined || this.visibleContexts.get(id) === visibleAtStart);

      if (!isStillActiveRequest) return;

      ctxEntry.feedback = translateActionError(err);
      await this.safeShowAlert(ev.action);
    } finally {
      if (this.inFlightTokens.get(id) === token) {
        this.inFlightTokens.delete(id);
      }
      if (
        !this.disposed
        && visibleAtStart !== undefined
        && this.visibleContexts.get(id) === visibleAtStart
        && !this.inFlightTokens.has(id)
      ) {
        await this.renderContext(visibleAtStart, this.runtime.state.getSnapshot());
      }
    }
  }

  /** Rilascia in modo idempotente subscription e contesti visibili. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.teardownStateSubscription();
    this.visibleContexts.clear();
    this.inFlightTokens.clear();
  }

  /** Verifica che la sessione della runtime sia ancora attiva sullo stesso client API. */
  protected isSessionActive(apiClient: ExternalApiClient): boolean {
    if (this.disposed || this.runtime.isDisposed) {
      return false;
    }
    if (this.runtime.connectionManager.currentApiClient !== apiClient) {
      return false;
    }
    return this.runtime.state.getSnapshot().connectionStatus === 'connected';
  }

  protected hasScope(snapshot: StreamDeckStateSnapshot, scope: string): boolean {
    return snapshot.scopes.includes(scope);
  }

  protected getMissingScope(snapshot: StreamDeckStateSnapshot, required: readonly string[]): string | null {
    for (const scope of required) {
      if (!this.hasScope(snapshot, scope)) {
        return scope;
      }
    }
    return null;
  }

  protected renderFallbackState(
    ctx: ActionRenderContext<TSettings>,
    actionLabel: string,
    requiredReadScope?: string,
  ): ActionView | null {
    const connView = renderConnectionStateView(ctx.snapshot, {
      actionLabel,
      loading: ctx.isLoading,
    });
    if (connView) {
      return connView;
    }
    if (requiredReadScope && !this.hasScope(ctx.snapshot, requiredReadScope)) {
      return renderScopeMissingView(actionLabel, requiredReadScope);
    }
    return null;
  }

  protected abstract normalizeSettings(raw: unknown): TSettings;
  protected abstract getRequiredControlScopes(settings: TSettings): readonly string[];
  protected abstract renderView(ctx: ActionRenderContext<TSettings>): ActionView;
  protected abstract executeKeyDown(
    ctx: ActionRenderContext<TSettings>,
    apiClient: ExternalApiClient,
    snapshot: StreamDeckStateSnapshot,
  ): Promise<ActionExecutionResult>;

  protected onStateUpdated(_snapshot: StreamDeckStateSnapshot): void {
    // Hook opzionale per sottoclassi con stato derivato locale (es. mute audio).
  }

  private ensureStateSubscription(): void {
    if (this.stateUnsub || this.disposed) return;
    this.stateUnsub = this.runtime.state.subscribe((snapshot) => {
      if (this.disposed) return;
      this.onStateUpdated(snapshot);
      for (const entry of this.visibleContexts.values()) {
        if (!this.inFlightTokens.has(entry.action.id)) {
          entry.feedback = null;
        }
        void this.renderContext(entry, snapshot);
      }
    });
  }

  private teardownStateSubscription(): void {
    if (!this.stateUnsub) return;
    try {
      this.stateUnsub();
    } catch {
      /* ignore */
    }
    this.stateUnsub = null;
  }

  private async renderContext(entry: VisibleContext<TSettings>, snapshot: StreamDeckStateSnapshot): Promise<void> {
    if (this.disposed) return;
    const view = this.renderView({
      id: entry.action.id,
      settings: entry.settings,
      snapshot,
      isLoading: this.inFlightTokens.has(entry.action.id),
      feedback: entry.feedback,
    });
    await this.safeSetView(entry.action, view);
  }

  private async safeSetView(action: KeyAction<TSettings>, view: ActionView): Promise<void> {
    try {
      await action.setImage(view.image);
    } catch {
      /* Tasto scomparso o disconnesso durante il rendering */
    }
    try {
      await action.setTitle(view.title);
    } catch {
      /* Tasto scomparso o disconnesso durante il rendering */
    }
  }

  private async safeShowOk(action: KeyAction<TSettings>): Promise<void> {
    try {
      await action.showOk();
    } catch {
      /* ignore */
    }
  }

  private async safeShowAlert(action: KeyAction<TSettings>): Promise<void> {
    try {
      await action.showAlert();
    } catch {
      /* ignore */
    }
  }
}
