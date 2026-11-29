import type { EffectCommand, EffectJob, EffectsSettings, EnterExit, GifResult, QueueMode, SoundRef, VisualFx } from '@streamforge/shared';
import { builtinVisual, type ParticleHandle } from './particles.ts';
import { giphyProvider, tenorProvider, type GifProvider } from './providers.ts';
import { playSynth } from './synth.ts';

/**
 * Player "Interactive GIF & Sound" (Browser Source di OBS). Il server gestisce coda, priorità,
 * cooldown e limiti; il player disegna e suona, poi risolve la Promise → ack → il server sa che
 * l'effetto è finito. Le ricerche GIPHY/Tenor partono da qui (client), come richiesto da GIPHY.
 */

type PlayJob = Extract<EffectCommand, { op: 'play' }>['job'];

interface Active {
  id: string;
  el: HTMLElement;
  audios: HTMLAudioElement[];
  visual: ParticleHandle | null;
  done: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  exclusive: boolean;
}

const ENTER: Record<EnterExit, Keyframe[]> = {
  pop: [{ transform: 'translate(-50%,-50%) scale(.2)', opacity: 0 }, { transform: 'translate(-50%,-50%) scale(1.12)', opacity: 1, offset: 0.6 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }],
  fade: [{ opacity: 0 }, { opacity: 1 }],
  'slide-up': [{ transform: 'translate(-50%,10%)', opacity: 0 }, { transform: 'translate(-50%,-50%)', opacity: 1 }],
  'slide-down': [{ transform: 'translate(-50%,-110%)', opacity: 0 }, { transform: 'translate(-50%,-50%)', opacity: 1 }],
  zoom: [{ transform: 'translate(-50%,-50%) scale(2.2)', opacity: 0 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 1 }],
  spin: [{ transform: 'translate(-50%,-50%) rotate(-540deg) scale(.1)', opacity: 0 }, { transform: 'translate(-50%,-50%) rotate(0) scale(1)', opacity: 1 }],
  glitch: [{ transform: 'translate(-52%,-50%)', opacity: 0, filter: 'hue-rotate(90deg)' }, { transform: 'translate(-48%,-51%)', opacity: 1, offset: 0.3 }, { transform: 'translate(-51%,-49%)', opacity: 0.6, offset: 0.6 }, { transform: 'translate(-50%,-50%)', opacity: 1, filter: 'none' }],
  bounce: [{ transform: 'translate(-50%,-260%)' }, { transform: 'translate(-50%,-50%)', offset: 0.5 }, { transform: 'translate(-50%,-70%)', offset: 0.7 }, { transform: 'translate(-50%,-50%)' }],
  shake: [{ transform: 'translate(-50%,-50%)' }, { transform: 'translate(-54%,-50%)' }, { transform: 'translate(-46%,-50%)' }, { transform: 'translate(-50%,-50%)' }],
  none: [],
};

const FX: Record<VisualFx, { frames: Keyframe[]; ms: number } | null> = {
  none: null,
  shake: { frames: [{ transform: 'translate(0,0)' }, { transform: 'translate(-6px,3px)' }, { transform: 'translate(5px,-4px)' }, { transform: 'translate(0,0)' }], ms: 180 },
  'rgb-split': { frames: [{ filter: 'drop-shadow(-4px 0 #f0f8) drop-shadow(4px 0 #0ff8)' }, { filter: 'drop-shadow(4px 0 #f0f8) drop-shadow(-4px 0 #0ff8)' }], ms: 240 },
  glow: { frames: [{ filter: 'drop-shadow(0 0 8px #fff8)' }, { filter: 'drop-shadow(0 0 24px #fffc)' }], ms: 900 },
  rainbow: { frames: [{ filter: 'hue-rotate(0deg)' }, { filter: 'hue-rotate(360deg)' }], ms: 1500 },
  spin: { frames: [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], ms: 1600 },
  pulse: { frames: [{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }], ms: 700 },
  flash: { frames: [{ opacity: 1 }, { opacity: 0.4 }, { opacity: 1 }], ms: 300 },
};

export interface PlayerOptions {
  mediaUrl: (src: string) => string | null;
  /** In editor l'audio parte solo dopo un clic esplicito. */
  audioAllowed?: () => boolean;
  /** Per i test: fetch dei provider. */
  fetchImpl?: typeof fetch;
}

export class EffectsPlayer {
  readonly stage: HTMLDivElement;
  private readonly o: PlayerOptions;
  private active = new Map<string, Active>();
  private mixer: EffectsSettings['mixer'] = { master: 80, alerts: 100, effects: 100, max: 100 };
  private mode: QueueMode = 'sequential';
  private providers: Partial<Record<'giphy' | 'tenor', GifProvider>> = {};
  private attrib: HTMLDivElement;
  private attribCount = new Map<string, number>();
  readonly stats = { played: 0, failed: 0, lastError: '' };

  constructor(container: HTMLElement, o: PlayerOptions) {
    this.o = o;
    this.stage = document.createElement('div');
    this.stage.className = 'sf-root';
    this.stage.style.cssText += 'width:1920px;height:1080px';
    container.append(this.stage);
    this.attrib = document.createElement('div');
    this.attrib.className = 'sf-attrib';
    this.attrib.hidden = true;
    this.stage.append(this.attrib);
    const fit = () => {
      const s = Math.min(container.clientWidth / 1920 || 1, container.clientHeight / 1080 || 1);
      this.stage.style.transform = `scale(${s})`;
    };
    fit();
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fit).observe(container);
  }

  configure(c: Extract<EffectCommand, { op: 'config' }>): void {
    this.mixer = c.mixer;
    this.mode = c.mode;
    const f = this.o.fetchImpl ?? fetch;
    this.providers = {};
    if (c.providers.giphy) this.providers.giphy = giphyProvider(c.providers.giphy, f);
    if (c.providers.tenor) this.providers.tenor = tenorProvider(c.providers.tenor, f);
  }

  handle(cmd: EffectCommand): Promise<void> {
    if (cmd.op === 'config') {
      this.configure(cmd);
      return Promise.resolve();
    }
    if (cmd.op === 'stop') {
      if (cmd.jobId) this.finish(cmd.jobId, true);
      else for (const id of [...this.active.keys()].slice(-1)) this.finish(id, true);
      return Promise.resolve();
    }
    if (cmd.op === 'stop_all') {
      for (const id of [...this.active.keys()]) this.finish(id, true);
      return Promise.resolve();
    }
    return this.play(cmd.job, cmd.mode);
  }

  private volume(v: number): number {
    const m = this.mixer;
    const cap = Math.max(0, Math.min(100, m.max)) / 100;
    return Math.min(cap, (v / 100) * (m.master / 100) * (m.effects / 100));
  }

  private showAttribution(text: string, delta: number) {
    this.attribCount.set(text, Math.max(0, (this.attribCount.get(text) ?? 0) + delta));
    const visible = [...this.attribCount].filter(([, n]) => n > 0).map(([t]) => t);
    this.attrib.hidden = visible.length === 0;
    this.attrib.textContent = visible.join(' · ');
  }

  private async resolveMedia(job: PlayJob): Promise<{ url: string; video: boolean; attribution: string | null; builtin: string | null } | null> {
    if (job.search) {
      const p = this.providers[job.search.provider as 'giphy' | 'tenor'];
      if (!p) throw new Error(`Provider ${job.search.provider} non configurato`);
      const page = await p.search(job.search.query, { limit: 10, rating: job.search.rating as 'g' | 'pg' | 'pg-13' });
      const pick: GifResult | undefined = page.results[Math.floor(Math.random() * Math.min(10, page.results.length))];
      if (!pick) throw new Error('Nessun risultato');
      return { url: pick.video ?? pick.url, video: !!pick.video, attribution: p.attribution, builtin: null };
    }
    const m = job.effect.media[0];
    if (!m) return null;
    if (m.provider === 'builtin') return { url: '', video: false, attribution: null, builtin: m.name };
    if (m.provider === 'local') {
      const url = this.o.mediaUrl(`asset:${m.assetId}`);
      return url ? { url, video: !!m.mime?.startsWith('video/'), attribution: null, builtin: null } : null;
    }
    const p = this.providers[m.provider];
    if (!p) throw new Error(`Provider ${m.provider} non configurato`);
    const [r] = await p.byIds([m.id]);
    if (!r) throw new Error('GIF non più disponibile');
    return { url: r.video ?? r.url, video: !!r.video, attribution: p.attribution, builtin: null };
  }

  private async play(job: PlayJob, mode: QueueMode): Promise<void> {
    const e = job.effect;
    const ex = e.exclusive || mode === 'fullscreen';
    if (ex) for (const id of [...this.active.keys()]) this.finish(id, true);
    let media: Awaited<ReturnType<EffectsPlayer['resolveMedia']>> = null;
    try {
      media = await this.resolveMedia(job);
    } catch (err) {
      this.stats.failed++;
      this.stats.lastError = err instanceof Error ? err.message : String(err);
      // Fallback: senza media si riproduce comunque il suono (se presente).
      if (!e.sounds.length) return;
    }
    const el = document.createElement('div');
    el.className = 'sf-effect';
    const full = mode === 'fullscreen' || e.position.mode === 'fullscreen';
    let x = e.position.x;
    let y = e.position.y;
    if (!full && (e.position.mode === 'random' || mode === 'random-position' || mode === 'chaos')) {
      const a = e.position.area;
      x = a.x + Math.random() * a.w;
      y = a.y + Math.random() * a.h;
    }
    el.style.left = `${full ? 50 : x}%`;
    el.style.top = `${full ? 50 : y}%`;
    el.style.width = `${full ? 100 : Math.max(2, Math.min(100, e.size))}%`;
    if (full) el.style.height = '100%';
    el.style.opacity = String(e.opacity);
    // Rotazione su un contenitore separato: le animazioni (transform) di ingresso ed effetto non la sovrascrivono.
    const rot = document.createElement('div');
    rot.style.cssText = full ? 'width:100%;height:100%' : '';
    if (e.rotation) rot.style.transform = `rotate(${e.rotation}deg)`;
    el.append(rot);
    const inner = document.createElement('div');
    inner.style.cssText = full ? 'width:100%;height:100%;position:relative' : 'position:relative';
    rot.append(inner);
    let visual: ParticleHandle | null = null;
    let videoEl: HTMLVideoElement | null = null;
    if (media?.builtin) {
      inner.style.width = '100%';
      inner.style.aspectRatio = full ? '' : '16 / 9';
      if (!full) inner.style.height = 'auto';
    } else if (media?.video) {
      const v = document.createElement('video');
      v.src = media.url;
      v.muted = true;
      v.autoplay = true;
      v.playsInline = true;
      v.loop = e.loop && e.maxRepeats === 0;
      v.style.cssText = full ? 'width:100%;height:100%;object-fit:contain' : '';
      inner.append(v);
      videoEl = v;
    } else if (media?.url) {
      const img = document.createElement('img');
      img.src = media.url;
      img.alt = '';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      if (full) img.style.cssText = 'width:100%;height:100%;object-fit:contain';
      inner.append(img);
    }
    if (e.caption) {
      const cap = document.createElement('div');
      cap.className = 'sf-effect-caption';
      cap.textContent = e.caption.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, k: string) => job.vars[k] ?? '').slice(0, 200);
      if (full) cap.style.cssText = 'position:absolute;left:0;right:0;bottom:8%';
      el.append(cap);
    }
    this.stage.append(el);
    if (media?.builtin) visual = builtinVisual(inner, media.builtin, inner.clientWidth || 1920 * (e.size / 100), inner.clientHeight || 1080);
    if (media?.attribution) this.showAttribution(media.attribution, 1);
    const enter = ENTER[e.enter] ?? ENTER.pop;
    if (enter.length) el.animate(enter, { duration: 500, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'backwards' });
    const fx = FX[e.fx];
    if (fx) inner.animate(fx.frames, { duration: fx.ms, iterations: Infinity, delay: 500 });

    const audios: HTMLAudioElement[] = [];
    const audioOk = this.o.audioAllowed?.() ?? true;
    let soundMs = 0;
    if (audioOk) for (const s of e.sounds) soundMs = Math.max(soundMs, this.playSound(s, audios));

    this.stats.played++;
    const base = Math.max(800, Math.min(e.durationMs, 60_000));
    let duration = media || !soundMs ? base : Math.min(base, soundMs + 300);
    if (videoEl && e.maxRepeats > 0) {
      let reps = 0;
      videoEl.addEventListener('ended', () => {
        reps++;
        if (reps < e.maxRepeats) void videoEl!.play();
        else this.finish(job.id, false);
      });
      duration = 60_000;
    }
    return new Promise<void>((resolve) => {
      const a: Active = { id: job.id, el, audios, visual, done: resolve, timer: null, exclusive: ex };
      a.timer = setTimeout(() => this.finish(job.id, false), duration);
      this.active.set(job.id, a);
      el.dataset.attrib = media?.attribution ?? '';
    });
  }

  private playSound(s: SoundRef, audios: HTMLAudioElement[]): number {
    const vol = this.volume(s.volume);
    if (s.src.startsWith('synth:')) {
      let ms = 0;
      const go = () => (ms = playSynth(s.src.slice(6), { volume: vol, fadeInMs: s.fadeInMs, fadeOutMs: s.fadeOutMs }));
      if (s.delayMs > 0) setTimeout(go, s.delayMs);
      else go();
      return (ms || 1200) + s.delayMs;
    }
    const url = this.o.mediaUrl(s.src);
    if (!url) return 0;
    const a = new Audio(url);
    a.volume = s.fadeInMs ? 0 : vol;
    audios.push(a);
    const start = () => {
      void a.play().catch(() => undefined);
      if (s.fadeInMs) this.ramp(a, 0, vol, s.fadeInMs);
    };
    if (s.delayMs > 0) setTimeout(start, s.delayMs);
    else start();
    return 0;
  }

  private ramp(a: HTMLAudioElement, from: number, to: number, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const step = () => {
        const k = Math.min(1, (performance.now() - t0) / Math.max(1, ms));
        a.volume = Math.max(0, Math.min(1, from + (to - from) * k));
        if (k < 1) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
  }

  /** Termina un effetto: animazione d'uscita, poi rilascio di media, audio e memoria. */
  finish(id: string, immediate: boolean): void {
    const a = this.active.get(id);
    if (!a) return;
    this.active.delete(id);
    if (a.timer) clearTimeout(a.timer);
    const cleanup = () => {
      for (const au of a.audios) {
        au.pause();
        au.removeAttribute('src');
        au.load();
      }
      a.el.querySelectorAll('video').forEach((v) => {
        v.pause();
        v.removeAttribute('src');
        v.load();
      });
      a.visual?.stop();
      const at = a.el.dataset.attrib;
      if (at) this.showAttribution(at, -1);
      a.el.remove();
      a.done();
    };
    if (immediate) return cleanup();
    const fade = a.audios.map((au) => this.ramp(au, au.volume, 0, 300));
    const anim = a.el.animate([{ opacity: Number(a.el.style.opacity) || 1 }, { opacity: 0 }], { duration: 400, fill: 'forwards' });
    void Promise.all([anim.finished.catch(() => undefined), ...fade]).then(cleanup);
  }

  activeCount(): number {
    return this.active.size;
  }
}

export type { EffectJob };
