import type { SynthPreset } from '@streamforge/shared';

// Suoni originali generati con la Web Audio API: nessun file, nessun diritto di terzi.
// Ogni preset costruisce un breve grafo di oscillatori/rumore e si autodistrugge alla fine.

let ctx: AudioContext | null = null;
function ac(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const C = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!C) return null;
  ctx ??= new C();
  if (ctx.state === 'suspended') void ctx.resume();
  return ctx;
}

function noise(c: AudioContext, seconds: number): AudioBufferSourceNode {
  const b = c.createBuffer(1, Math.max(1, Math.floor(c.sampleRate * seconds)), c.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const s = c.createBufferSource();
  s.buffer = b;
  return s;
}

function env(c: AudioContext, out: AudioNode, t: number, a: number, peak: number, dcy: number): GainNode {
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a);
  g.gain.exponentialRampToValueAtTime(0.0001, t + a + dcy);
  g.connect(out);
  return g;
}

function osc(c: AudioContext, type: OscillatorType, f0: number, f1: number, t: number, dur: number, out: AudioNode): OscillatorNode {
  const o = c.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
  o.connect(out);
  o.start(t);
  o.stop(t + dur + 0.05);
  return o;
}

export interface SynthOptions {
  volume: number;
  fadeInMs?: number;
  fadeOutMs?: number;
}

/** Riproduce un preset. Ritorna la durata in ms (per sincronizzare la fine dell'effetto). */
export function playSynth(preset: SynthPreset | string, o: SynthOptions): number {
  const c = ac();
  if (!c) return 0;
  const t = c.currentTime + 0.01;
  const master = c.createGain();
  const vol = Math.max(0, Math.min(1, o.volume));
  master.gain.setValueAtTime(o.fadeInMs ? 0.0001 : vol, t);
  if (o.fadeInMs) master.gain.linearRampToValueAtTime(vol, t + o.fadeInMs / 1000);
  // Limitatore: evita picchi fastidiosi anche con volume alto.
  const comp = c.createDynamicsCompressor();
  comp.threshold.value = -10;
  comp.ratio.value = 12;
  master.connect(comp).connect(c.destination);
  let dur: number;
  switch (preset) {
    case 'airhorn': {
      dur = 1.4;
      const g = env(c, master, t, 0.03, 0.5, dur);
      for (const f of [233, 293, 349]) osc(c, 'sawtooth', f, f * 0.97, t, dur, g);
      break;
    }
    case 'bonk': {
      dur = 0.35;
      osc(c, 'square', 220, 70, t, 0.25, env(c, master, t, 0.005, 0.6, 0.25));
      const n = noise(c, 0.08);
      const f = c.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 1800;
      n.connect(f).connect(env(c, master, t, 0.002, 0.7, 0.08));
      n.start(t);
      break;
    }
    case 'boing': {
      dur = 0.7;
      const o2 = osc(c, 'sine', 180, 420, t, dur, env(c, master, t, 0.01, 0.6, dur));
      const lfo = c.createOscillator();
      const lg = c.createGain();
      lfo.frequency.value = 14;
      lg.gain.value = 60;
      lfo.connect(lg).connect(o2.frequency);
      lfo.start(t);
      lfo.stop(t + dur);
      break;
    }
    case 'pop':
      dur = 0.15;
      osc(c, 'sine', 900, 160, t, 0.12, env(c, master, t, 0.002, 0.7, 0.12));
      break;
    case 'ding':
      dur = 1.6;
      osc(c, 'sine', 1318, 1318, t, dur, env(c, master, t, 0.005, 0.45, dur));
      osc(c, 'sine', 2637, 2637, t, dur * 0.6, env(c, master, t, 0.005, 0.12, dur * 0.6));
      break;
    case 'whoosh': {
      dur = 0.8;
      const n = noise(c, dur);
      const f = c.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 1.2;
      f.frequency.setValueAtTime(300, t);
      f.frequency.exponentialRampToValueAtTime(4000, t + dur * 0.6);
      n.connect(f).connect(env(c, master, t, dur * 0.5, 0.6, dur * 0.5));
      n.start(t);
      break;
    }
    case 'explosion': {
      dur = 1.8;
      const n = noise(c, dur);
      const f = c.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.setValueAtTime(3000, t);
      f.frequency.exponentialRampToValueAtTime(80, t + dur);
      n.connect(f).connect(env(c, master, t, 0.005, 0.9, dur));
      n.start(t);
      osc(c, 'sine', 90, 30, t, 0.6, env(c, master, t, 0.005, 0.8, 0.6));
      break;
    }
    case 'laser':
      dur = 0.4;
      osc(c, 'sawtooth', 1800, 120, t, dur, env(c, master, t, 0.002, 0.35, dur));
      break;
    case 'coin':
      dur = 0.45;
      osc(c, 'square', 988, 988, t, 0.08, env(c, master, t, 0.002, 0.3, 0.08));
      osc(c, 'square', 1319, 1319, t + 0.08, 0.35, env(c, master, t + 0.08, 0.002, 0.3, 0.35));
      break;
    case 'drumroll': {
      dur = 1.6;
      for (let i = 0; i < 28; i++) {
        const tt = t + i * 0.05;
        const n = noise(c, 0.05);
        const f = c.createBiquadFilter();
        f.type = 'highpass';
        f.frequency.value = 900;
        n.connect(f).connect(env(c, master, tt, 0.002, 0.15 + i * 0.012, 0.05));
        n.start(tt);
      }
      osc(c, 'triangle', 110, 60, t + 1.4, 0.3, env(c, master, t + 1.4, 0.003, 0.9, 0.3));
      break;
    }
    case 'tada':
      dur = 1.4;
      [523, 659, 784, 1046].forEach((f, i) => osc(c, 'triangle', f, f, t + i * 0.09, 1.1 - i * 0.1, env(c, master, t + i * 0.09, 0.01, 0.3, 1.1 - i * 0.1)));
      break;
    case 'buzzer':
      dur = 0.9;
      osc(c, 'square', 110, 105, t, dur, env(c, master, t, 0.01, 0.4, dur));
      osc(c, 'square', 116, 112, t, dur, env(c, master, t, 0.01, 0.3, dur));
      break;
    case 'heartbeat':
      dur = 1.1;
      for (const off of [0, 0.22, 0.7, 0.92]) osc(c, 'sine', 70, 40, t + off, 0.15, env(c, master, t + off, 0.005, 0.9, 0.15));
      break;
    case 'sparkle':
      dur = 1.2;
      for (let i = 0; i < 9; i++) {
        const f = 1800 + Math.random() * 2600;
        osc(c, 'sine', f, f, t + i * 0.07, 0.25, env(c, master, t + i * 0.07, 0.003, 0.18, 0.25));
      }
      break;
    case 'riser': {
      dur = 1.6;
      osc(c, 'sawtooth', 120, 1600, t, dur, env(c, master, t, dur * 0.9, 0.3, 0.12));
      const n = noise(c, dur);
      const f = c.createBiquadFilter();
      f.type = 'highpass';
      f.frequency.setValueAtTime(200, t);
      f.frequency.exponentialRampToValueAtTime(6000, t + dur);
      n.connect(f).connect(env(c, master, t, dur * 0.9, 0.15, 0.1));
      n.start(t);
      break;
    }
    case 'thud':
      dur = 0.4;
      osc(c, 'sine', 120, 40, t, 0.35, env(c, master, t, 0.003, 1, 0.35));
      break;
    default:
      return 0;
  }
  if (o.fadeOutMs) {
    const end = t + dur;
    master.gain.setValueAtTime(vol, Math.max(t, end - o.fadeOutMs / 1000));
    master.gain.linearRampToValueAtTime(0.0001, end);
  }
  setTimeout(() => master.disconnect(), (dur + 0.3) * 1000);
  return Math.round(dur * 1000);
}

/** L'audio è sbloccato? (nell'editor serve un gesto dell'utente; OBS lo permette sempre) */
export function audioReady(): boolean {
  return !!ctx && ctx.state === 'running';
}

export function unlockAudio(): void {
  ac();
}
