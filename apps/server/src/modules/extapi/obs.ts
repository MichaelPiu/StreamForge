import type { AppContext } from '../../app-context.ts';
import { HttpError } from '../../api/http.ts';

/**
 * Allowlist esplicita delle operazioni OBS esposte all'API esterna (`extapi`, Fase 3 Step 3.2).
 *
 * Non espone MAI `obs.request` generico né accetta `requestType` liberi dal client:
 * ogni operazione esterna è mappata staticamente a una richiesta OBS autorizzata con
 * validazione rigorosa dei parametri e controllo di connessione del connector OBS.
 */

export const OBS_OUTPUT_TARGETS = ['stream', 'record', 'replay'] as const;
export type ObsOutputTarget = (typeof OBS_OUTPUT_TARGETS)[number];

export const OBS_OUTPUT_ACTIONS = ['start', 'stop', 'toggle', 'pause', 'resume', 'save'] as const;
export type ObsOutputAction = (typeof OBS_OUTPUT_ACTIONS)[number];

/** Mappatura chiusa (target, action) → requestType obs-websocket 5.x autorizzato. */
const OUTPUT_REQUEST_MAP: Readonly<Record<ObsOutputTarget, Readonly<Partial<Record<ObsOutputAction, string>>>>> = {
  stream: {
    start: 'StartStream',
    stop: 'StopStream',
    toggle: 'ToggleStream',
  },
  record: {
    start: 'StartRecord',
    stop: 'StopRecord',
    toggle: 'ToggleRecord',
    pause: 'PauseRecord',
    resume: 'ResumeRecord',
  },
  replay: {
    save: 'SaveReplayBuffer',
  },
};

export const OBS_ALLOWED_REQUEST_TYPES = new Set<string>([
  'GetCurrentProgramScene',
  'GetSceneList',
  'GetStreamStatus',
  'GetRecordStatus',
  'GetReplayBufferStatus',
  'SetCurrentProgramScene',
  'SetInputMute',
  'ToggleInputMute',
  'StartStream',
  'StopStream',
  'ToggleStream',
  'StartRecord',
  'StopRecord',
  'ToggleRecord',
  'PauseRecord',
  'ResumeRecord',
  'SaveReplayBuffer',
]);

export interface ObsStatusSnapshot {
  connected: boolean;
  status: string;
  currentScene: string | null;
  streaming: boolean;
  recording: boolean;
  recordingPaused: boolean;
  replayBuffer: boolean;
}

export interface ObsSceneItem {
  name: string;
  index: number;
}

export interface ObsScenesSnapshot {
  currentScene: string | null;
  scenes: ObsSceneItem[];
}

function validateObsName(raw: unknown, label: string): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_input', `${label} non valido`);
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 128) {
    throw new HttpError(400, 'invalid_input', `${label} deve avere tra 1 e 128 caratteri`);
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new HttpError(400, 'invalid_input', `${label} contiene caratteri non ammessi`);
    }
  }
  return trimmed;
}

function obsIntegrationStatus(ctx: AppContext): { connected: boolean; status: string } {
  const dto = ctx.integrations.list().find((i) => i.id === 'obs');
  if (!dto) return { connected: false, status: 'disabled' };
  return { connected: dto.status === 'connected', status: dto.status };
}

async function callObs<T>(ctx: AppContext, requestType: string, requestData: Record<string, unknown> = {}): Promise<T> {
  if (!OBS_ALLOWED_REQUEST_TYPES.has(requestType)) {
    throw new HttpError(403, 'obs_forbidden', 'Operazione OBS non consentita');
  }
  const st = obsIntegrationStatus(ctx);
  if (!st.connected) {
    throw new HttpError(503, 'obs_unavailable', 'OBS non collegato');
  }
  try {
    return (await ctx.integrations.invoke('obs', 'obs.request', { requestType, requestData })) as T;
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Errore OBS';
    if (/non collegat|disconness|non registrat|disattivat/i.test(msg)) {
      throw new HttpError(503, 'obs_unavailable', 'OBS non collegato');
    }
    throw new HttpError(502, 'obs_error', 'Operazione OBS non riuscita');
  }
}

/** Stato OBS sintetico (`obs:read` o `status:read`). Non fallisce se OBS è disconnesso. */
export async function getObsStatus(ctx: AppContext): Promise<ObsStatusSnapshot> {
  const st = obsIntegrationStatus(ctx);
  if (!st.connected) {
    return {
      connected: false,
      status: st.status,
      currentScene: null,
      streaming: false,
      recording: false,
      recordingPaused: false,
      replayBuffer: false,
    };
  }
  try {
    const [sceneRes, streamRes, recordRes, replayRes] = await Promise.all([
      callObs<{ currentProgramSceneName?: string }>(ctx, 'GetCurrentProgramScene').catch(() => null),
      callObs<{ outputActive?: boolean }>(ctx, 'GetStreamStatus').catch(() => null),
      callObs<{ outputActive?: boolean; outputPaused?: boolean }>(ctx, 'GetRecordStatus').catch(() => null),
      callObs<{ outputActive?: boolean }>(ctx, 'GetReplayBufferStatus').catch(() => null),
    ]);
    return {
      connected: true,
      status: st.status,
      currentScene: typeof sceneRes?.currentProgramSceneName === 'string' ? sceneRes.currentProgramSceneName : null,
      streaming: streamRes?.outputActive === true,
      recording: recordRes?.outputActive === true,
      recordingPaused: recordRes?.outputPaused === true,
      replayBuffer: replayRes?.outputActive === true,
    };
  } catch {
    return {
      connected: false,
      status: 'disconnected',
      currentScene: null,
      streaming: false,
      recording: false,
      recordingPaused: false,
      replayBuffer: false,
    };
  }
}

/** Elenco scene OBS disponibili (`obs:read`). */
export async function getObsScenes(ctx: AppContext): Promise<ObsScenesSnapshot> {
  const res = await callObs<{ currentProgramSceneName?: string; scenes?: { sceneName?: string; sceneIndex?: number }[] }>(ctx, 'GetSceneList');
  const scenes: ObsSceneItem[] = Array.isArray(res?.scenes)
    ? res.scenes
        .filter((s): s is { sceneName: string; sceneIndex?: number } => typeof s?.sceneName === 'string')
        .map((s, idx) => ({ name: s.sceneName, index: typeof s.sceneIndex === 'number' ? s.sceneIndex : idx }))
    : [];
  return {
    currentScene: typeof res?.currentProgramSceneName === 'string' ? res.currentProgramSceneName : null,
    scenes,
  };
}

/** Seleziona la scena programma OBS (`obs:control`). */
export async function selectObsScene(ctx: AppContext, rawSceneName: unknown): Promise<{ ok: true; sceneName: string }> {
  const sceneName = validateObsName(rawSceneName, 'sceneName');
  await callObs(ctx, 'SetCurrentProgramScene', { sceneName });
  return { ok: true, sceneName };
}

/** Imposta o commuta il mute di una sorgente audio OBS (`obs:control`). */
export async function controlObsMute(
  ctx: AppContext,
  rawInputName: unknown,
  muted?: unknown,
): Promise<{ ok: true; inputName: string; muted: boolean }> {
  const inputName = validateObsName(rawInputName, 'inputName');
  if (muted === undefined) {
    const res = await callObs<{ inputMuted?: boolean }>(ctx, 'ToggleInputMute', { inputName });
    return { ok: true, inputName, muted: res?.inputMuted === true };
  }
  if (typeof muted !== 'boolean') {
    throw new HttpError(400, 'invalid_input', 'muted deve essere booleano');
  }
  await callObs(ctx, 'SetInputMute', { inputName, inputMuted: muted });
  return { ok: true, inputName, muted };
}

/** Controllo output OBS (stream, record, replay) tramite allowlist chiusa (`obs:control`). */
export async function controlObsOutput(
  ctx: AppContext,
  rawTarget: unknown,
  rawAction: unknown,
): Promise<{ ok: true; target: ObsOutputTarget; action: ObsOutputAction; active?: boolean }> {
  if (typeof rawTarget !== 'string' || !OBS_OUTPUT_TARGETS.includes(rawTarget as ObsOutputTarget)) {
    throw new HttpError(400, 'invalid_input', 'target non valido');
  }
  if (typeof rawAction !== 'string' || !OBS_OUTPUT_ACTIONS.includes(rawAction as ObsOutputAction)) {
    throw new HttpError(400, 'invalid_input', 'action non valida');
  }
  const target = rawTarget as ObsOutputTarget;
  const action = rawAction as ObsOutputAction;
  const requestType = OUTPUT_REQUEST_MAP[target][action];
  if (!requestType) {
    throw new HttpError(400, 'invalid_input', `Azione "${action}" non supportata per "${target}"`);
  }
  const res = await callObs<{ outputActive?: boolean }>(ctx, requestType);
  return {
    ok: true,
    target,
    action,
    ...(typeof res?.outputActive === 'boolean' ? { active: res.outputActive } : {}),
  };
}
