import { describe, expect, it } from 'vitest';
import { MAX_EVENT_HISTORY, StreamDeckState, sanitizeDiagnosticMessage, type StreamDeckStateSnapshot } from '../src/state.ts';

describe('StreamDeckState — unit test (immutabilità, subscribe, ring buffer 256, deduplicazione)', () => {
  it('restituisce snapshot immutabili e gestisce subscribe/unsubscribe', () => {
    let now = 1000;
    const state = new StreamDeckState(() => ++now);
    const seen: StreamDeckStateSnapshot[] = [];

    const unsub = state.subscribe((snap) => seen.push(snap));
    state.setKeyId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    state.setConnectionState('connected');
    state.setServerStatus({
      version: '0.4.0',
      uptimeSec: 10,
      modules: { enabled: ['automation'] },
      integrations: [{ id: 'obs', status: 'connected' }],
      obs: {
        connected: true,
        status: 'connected',
        currentScene: 'Main',
        streaming: false,
        recording: false,
        recordingPaused: false,
        replayBuffer: false,
      },
    });
    unsub();
    state.setConnectionState('disconnected');

    expect(seen).toHaveLength(3);
    const snap = state.getSnapshot();
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.scopes)).toBe(true);
    expect(Object.isFrozen(snap.actions)).toBe(true);
    expect(Object.isFrozen(snap.recentEvents)).toBe(true);
    expect(Object.isFrozen(snap.serverStatus)).toBe(true);
    expect(Object.isFrozen(snap.serverStatus?.modules.enabled)).toBe(true);
    expect(() => {
      (snap.recentEvents as unknown[]).push({});
    }).toThrow();
  });

  it('mantiene un ring buffer FIFO da massimo 256 elementi e consente reinserimento dopo eviction', () => {
    const state = new StreamDeckState(() => 5000);

    for (let i = 0; i < MAX_EVENT_HISTORY + 10; i++) {
      const inserted = state.pushServerEvent({ id: `ev-${i}`, platform: 'twitch', type: 'chat.message' });
      expect(inserted).toBe(true);
    }

    const snap = state.getSnapshot();
    expect(snap.recentEvents).toHaveLength(MAX_EVENT_HISTORY);
    expect(snap.recentEvents[0]!.id).toBe('ev-10');
    expect(snap.recentEvents[MAX_EVENT_HISTORY - 1]!.id).toBe(`ev-${MAX_EVENT_HISTORY + 9}`);

    // Un evento ancora nel buffer viene deduplicato, mentre uno già espulso (ev-0) può rientrare.
    expect(state.pushServerEvent({ id: 'ev-10', platform: 'twitch', type: 'chat.message' })).toBe(false);
    expect(state.pushServerEvent({ id: 'ev-0', platform: 'twitch', type: 'chat.message' })).toBe(true);
    expect(state.getSnapshot().recentEvents).toHaveLength(MAX_EVENT_HISTORY);
  });

  it('deduplica solo eventi con ID stabile e non scarta eventi custom ripetuti senza ID', () => {
    const state = new StreamDeckState(() => 6000);

    expect(state.pushServerEvent({ id: 'stable-1', platform: 'obs', type: 'obs:scene_changed', data: { sceneName: 'A' } })).toBe(true);
    expect(state.pushServerEvent({ id: 'stable-1', platform: 'obs', type: 'obs:scene_changed', data: { sceneName: 'A' } })).toBe(false);

    // Eventi custom senza ID stabile devono essere conservati tutti anche se identici.
    expect(state.pushCustomEvent({ name: 'alert', data: { count: 1 } })).toBe(true);
    expect(state.pushCustomEvent({ name: 'alert', data: { count: 1 } })).toBe(true);
    expect(state.pushCustomEvent({ name: 'alert', data: { count: 1 } })).toBe(true);

    // Eventi custom con ID stabile vengono invece deduplicati.
    expect(state.pushCustomEvent({ name: 'alert', data: { id: 'c-1', count: 1 } })).toBe(true);
    expect(state.pushCustomEvent({ name: 'alert', data: { id: 'c-1', count: 1 } })).toBe(false);

    expect(state.getSnapshot().recentEvents).toHaveLength(5);
  });

  it('sanitizza eventuali segreti nei messaggi diagnostici e in setError', () => {
    const raw = 'Errore Authorization: Bearer sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_super+Secret/Value-01=';
    const clean = sanitizeDiagnosticMessage(raw);
    expect(clean).not.toContain('sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_super+Secret/Value-01=');
    expect(clean).toContain('Bearer [REDACTED]');

    const state = new StreamDeckState();
    state.setError({ code: 'network_error', message: 'Fallback sfk_01ARZ3NDEKTSV4RRFFQ69G5FAV_secret+part/123=' });
    expect(state.getSnapshot().lastError?.message).toBe('Fallback [REDACTED_KEY]');
  });

  it('aggiorna obsStatus secondo il contratto reale OBS del server e ignora side effect di eventi duplicati', () => {
    const state = new StreamDeckState(() => 7000);
    state.setObsScenes({ currentScene: 'Intro', scenes: [{ name: 'Intro', index: 0 }, { name: 'Game', index: 1 }] });

    expect(state.pushServerEvent({ id: 'obs-1', platform: 'obs', type: 'scene_changed', data: { scene: 'Intro' } })).toBe(true);
    expect(state.pushServerEvent({ id: 'obs-2', platform: 'obs', type: 'scene_changed', data: { scene: 'Game' } })).toBe(true);
    expect(state.pushServerEvent({ id: 'obs-3', platform: 'obs', type: 'streaming', data: { state: 'started' } })).toBe(true);
    expect(state.pushServerEvent({ id: 'obs-4', platform: 'obs', type: 'recording', data: { state: 'started', path: '/tmp/out.mkv' } })).toBe(true);

    let snap = state.getSnapshot();
    expect(snap.obsStatus?.currentScene).toBe('Game');
    expect(snap.obsScenes?.currentScene).toBe('Game');
    expect(snap.obsStatus?.streaming).toBe(true);
    expect(snap.obsStatus?.recording).toBe(true);

    // Duplicato di obs-1 fuori ordine NON deve riportare la scena a 'Intro'
    expect(state.pushServerEvent({ id: 'obs-1', platform: 'obs', type: 'scene_changed', data: { scene: 'Intro' } })).toBe(false);
    expect(state.pushServerEvent({ id: 'obs-5', platform: 'obs', type: 'streaming', data: { state: 'stopped' } })).toBe(true);
    expect(state.pushServerEvent({ id: 'obs-6', platform: 'obs', type: 'recording', data: { state: 'stopped' } })).toBe(true);

    snap = state.getSnapshot();
    expect(snap.obsStatus?.currentScene).toBe('Game');
    expect(snap.obsStatus?.streaming).toBe(false);
    expect(snap.obsStatus?.recording).toBe(false);
  });

  it('rende profondamente immutabile il payload evento e gestisce valori circolari/non clonabili', () => {
    const state = new StreamDeckState(() => 8000);
    const circular: Record<string, unknown> = { nested: { flag: true }, fn: () => 'secret' };
    circular.self = circular;

    state.pushCustomEvent({ name: 'complex', data: circular });
    const snap = state.getSnapshot();
    const payload = snap.recentEvents[0]!.payload as Record<string, unknown>;
    expect(Object.isFrozen(payload)).toBe(true);
    expect(Object.isFrozen(payload.nested)).toBe(true);
    expect(payload.fn).toBe('[NonCloneable]');
    expect(payload.self).toBe('[Circular]');
    expect(() => {
      (payload.nested as { flag: boolean }).flag = false;
    }).toThrow();

    // Mutare l'oggetto originale non altera lo store
    (circular.nested as { flag: boolean }).flag = false;
    expect(((state.getSnapshot().recentEvents[0]!.payload as Record<string, unknown>).nested as { flag: boolean }).flag).toBe(true);
  });

  it('aggiorna obsStatus da status.obs dopo riconnessione e gestisce unsubscribe durante notify', () => {
    const state = new StreamDeckState(() => 9000);
    state.setObsStatus({
      connected: true,
      status: 'connected',
      currentScene: 'OldScene',
      streaming: false,
      recording: false,
      recordingPaused: false,
      replayBuffer: false,
    });

    const callsA: string[] = [];
    const callsB: string[] = [];
    let unsubA: () => void = () => undefined;
    unsubA = state.subscribe((s) => {
      callsA.push(s.connectionStatus);
      unsubA();
    });
    state.subscribe((s) => {
      callsB.push(s.connectionStatus);
    });

    state.setServerStatus({
      version: '0.4.0',
      uptimeSec: 50,
      modules: { enabled: [] },
      integrations: [{ id: 'obs', status: 'connected' }],
      obs: {
        connected: true,
        status: 'connected',
        currentScene: 'ReconnectedScene',
        streaming: true,
        recording: false,
        recordingPaused: false,
        replayBuffer: false,
      },
    });
    state.setConnectionState('connected');

    expect(state.getSnapshot().obsStatus?.currentScene).toBe('ReconnectedScene');
    expect(state.getSnapshot().obsStatus?.streaming).toBe(true);
    expect(callsA).toHaveLength(1);
    expect(callsB).toHaveLength(2);
  });

  it('converte Date valide in stringa ISO e Date non valide in null, e distingue rami condivisi (DAG) dai veri cicli', () => {
    const state = new StreamDeckState(() => 9500);
    const validDate = new Date('2026-01-02T03:04:05.678Z');
    const invalidDate = new Date('not-a-valid-date');
    const shared = { nested: { counter: 42 } };
    const cyclic: Record<string, unknown> = { label: 'root' };
    cyclic.self = cyclic;

    state.pushCustomEvent({
      name: 'date_and_dag',
      data: {
        validDate,
        invalidDate,
        a: shared,
        b: shared,
        cyclic,
      },
    });

    // Mutare la Date originale dopo l'inserimento non ha effetto sullo store
    validDate.setUTCFullYear(1999);

    const payload = state.getSnapshot().recentEvents[0]!.payload as Record<string, unknown>;
    expect(payload.validDate).toBe('2026-01-02T03:04:05.678Z');
    expect(typeof payload.validDate).toBe('string');
    expect(payload.validDate instanceof Date).toBe(false);
    expect(payload.invalidDate).toBeNull();

    // Riferimenti condivisi (DAG): entrambi devono essere clonati e congelati, mai '[Circular]'
    expect(payload.a).toEqual({ nested: { counter: 42 } });
    expect(payload.b).toEqual({ nested: { counter: 42 } });
    expect(payload.a).not.toBe('[Circular]');
    expect(payload.b).not.toBe('[Circular]');
    expect(Object.isFrozen(payload.a)).toBe(true);
    expect(Object.isFrozen((payload.a as { nested: unknown }).nested)).toBe(true);
    expect(Object.isFrozen(payload.b)).toBe(true);

    // Il vero ciclo continua a produrre '[Circular]' senza ricorsione infinita
    expect((payload.cyclic as { label: string; self: unknown }).label).toBe('root');
    expect((payload.cyclic as { label: string; self: unknown }).self).toBe('[Circular]');
  });
});
