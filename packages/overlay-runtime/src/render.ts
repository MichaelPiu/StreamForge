import type { AnimStep, Layer, LoopPreset, OverlayDoc, OverlayEventPayload, OverlayState } from '@streamforge/shared';
import { EASE, OVERLAY_LOOPS, enterFrames, exitFrames, loopFrames, scale, type MotionPrefs } from './anim.ts';
import { typewriter } from './anim-dom.ts';
import { SAMPLE_STATE, fillText, layerMatches } from './doc.ts';
import { startParticles, type ParticleHandle } from './particles.ts';
import { applyStyle, applyTextGradient } from './style-utils.ts';
import { createWidget, type WidgetInstance } from './widgets.ts';
import { compileKeyframes } from './keyframes.ts';
import { playSynth } from './synth.ts';

/**
 * Renderer dell'Overlay Studio. Lo stesso codice disegna la Browser Source di OBS, l'anteprima
 * live dell'editor e le miniature della libreria.
 *
 * - I livelli "always" sono sempre visibili; quelli legati agli eventi compaiono durante un alert.
 * - Gli alert sono in coda, uno alla volta (Promise risolta a fine uscita → ack al server).
 * - Ogni testo è inserito con textContent; gli SVG arrivano già sanificati dal server e qui
 *   vengono comunque ripuliti da script e gestori di eventi.
 */

export interface RendererOptions {
  /** asset:<id> / builtin:<nome> / pkg:<path> → URL servito dal server. */
  mediaUrl: (src: string) => string | null;
  /** URL della pagina sandbox di un livello di codice personalizzato (null = non mostrarlo). */
  customUrl?: (layer: Layer) => string | null;
  /** Anteprima statica: tutto visibile, nessuna animazione (miniature). */
  staticPreview?: boolean;
  /** Evento usato per riempire i testi in anteprima statica. */
  previewEvent?: OverlayEventPayload | null;
  /** Audio consentito (OBS sì; editor solo dopo un clic dell'utente). */
  audio?: () => boolean;
  /** Volume di alert (0–1) dal mixer. */
  alertVolume?: () => number;
  onAlertStart?: (e: OverlayEventPayload) => void;
  /** Miniature: inquadra solo l'area occupata dai livelli. */
  cropToContent?: boolean;
}

/** Riquadro occupato dai livelli visibili (con margine), limitato alla tela. */
export function contentBounds(doc: OverlayDoc, pad = 40): { x: number; y: number; w: number; h: number } {
  const ls = doc.layers.filter((l) => l.visible && l.kind !== 'audio' && !(l.w >= doc.width * 0.98 && l.h >= doc.height * 0.98 && l.kind === 'particles'));
  if (!ls.length) return { x: 0, y: 0, w: doc.width, h: doc.height };
  const x0 = Math.max(0, Math.min(...ls.map((l) => l.x)) - pad);
  const y0 = Math.max(0, Math.min(...ls.map((l) => l.y)) - pad);
  const x1 = Math.min(doc.width, Math.max(...ls.map((l) => l.x + l.w)) + pad);
  const y1 = Math.min(doc.height, Math.max(...ls.map((l) => l.y + l.h)) + pad);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

interface Node {
  layer: Layer;
  el: HTMLElement;
  content: HTMLElement;
  children: Node[];
  anims: Animation[];
  fx: HTMLElement | null;
  widget: WidgetInstance | null;
  particles: ParticleHandle | null;
  media: HTMLMediaElement | null;
  frame: HTMLIFrameElement | null;
  cancelType: (() => void) | null;
  override: { visible?: boolean; text?: string };
}

function cleanSvg(markup: string): SVGElement | null {
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const root = doc.documentElement;
  if (root.nodeName.toLowerCase() !== 'svg') return null;
  root.querySelectorAll('script,foreignObject,iframe').forEach((n) => n.remove());
  root.querySelectorAll('*').forEach((n) => {
    for (const a of [...n.attributes]) if (/^on/i.test(a.name) || /javascript:/i.test(a.value)) n.removeAttribute(a.name);
  });
  return document.importNode(root, true) as unknown as SVGElement;
}

export class StudioRenderer {
  readonly root: HTMLDivElement;
  private readonly container: HTMLElement;
  private readonly o: RendererOptions;
  private doc: OverlayDoc | null = null;
  private nodes: Node[] = [];
  private state: OverlayState = SAMPLE_STATE;
  private queue: Promise<void> = Promise.resolve();
  private skipCurrent: (() => void) | null = null;
  private destroyed = false;
  private resizeObs: ResizeObserver | null = null;
  private prefs: MotionPrefs = { reduced: false, effects: true, intensity: 1, speed: 1 };
  private vars: Record<string, string> = {};

  constructor(container: HTMLElement, o: RendererOptions) {
    this.container = container;
    this.o = o;
    this.root = document.createElement('div');
    this.root.className = 'sf-root';
    container.append(this.root);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObs = new ResizeObserver(() => this.fit());
      this.resizeObs.observe(container);
    }
  }

  private motion(): MotionPrefs {
    const d = this.doc;
    const reducedPref = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    return {
      reduced: !!d && d.settings.reducedMotion === 'respect' && reducedPref,
      effects: d ? d.settings.effects : true,
      intensity: d ? d.settings.intensity : 1,
      speed: d ? d.settings.speed : 1,
    };
  }

  fit(): void {
    if (!this.doc) return;
    const v = this.o.cropToContent ? contentBounds(this.doc) : { x: 0, y: 0, w: this.doc.width, h: this.doc.height };
    const cw = this.container.clientWidth || v.w;
    const ch = this.container.clientHeight || v.h;
    const s = Math.min(cw / v.w, ch / v.h);
    this.root.style.width = `${this.doc.width}px`;
    this.root.style.height = `${this.doc.height}px`;
    this.root.style.transform = `translate(${(cw - v.w * s) / 2 - v.x * s}px, ${(ch - v.h * s) / 2 - v.y * s}px) scale(${s})`;
  }

  setDoc(doc: OverlayDoc): void {
    this.teardown();
    this.doc = doc;
    this.prefs = this.motion();
    this.root.classList.toggle('sf-reduce', this.prefs.reduced);
    this.root.style.background = doc.background && doc.background !== 'transparent' ? doc.background : 'transparent';
    this.vars = Object.fromEntries(doc.variables.map((v) => [v.key, String(v.value)]));
    this.nodes = doc.layers.map((l) => this.build(l, this.root));
    this.fit();
    const event = this.o.staticPreview ? (this.o.previewEvent ?? null) : null;
    for (const n of this.nodes) this.initial(n, event);
  }

  setState(s: OverlayState): void {
    this.state = s;
    const each = (ns: Node[]) => {
      for (const n of ns) {
        n.widget?.state(s);
        if (n.layer.kind === 'text' && n.layer.bind.show === 'always' && !n.override.text) this.fillTextNode(n, null);
        each(n.children);
      }
    };
    each(this.nodes);
    // I widget personalizzati ricevono ogni aggiornamento (StreamForge.on('state'), onSessionUpdate e
    // bot:counter dello shim). Fino a M5 lo stato arrivava solo al caricamento del frame (bug dalla 0.2.0).
    this.postToFrames({ type: 'streamforge:state', state: s });
  }

  /** Comando da automazione: mostra/nasconde un livello o ne cambia il testo (per nome). */
  setLayer(name: string, patch: { visible?: boolean; text?: string }): void {
    const visit = (ns: Node[]) => {
      for (const n of ns) {
        if (n.layer.name === name || n.layer.id === name) {
          if (patch.text !== undefined) {
            n.override.text = patch.text;
            if (n.layer.kind === 'text') (n.content.firstChild as HTMLElement).textContent = patch.text;
          }
          if (patch.visible !== undefined) {
            n.override.visible = patch.visible;
            if (patch.visible) this.show(n, null);
            else void this.hide(n);
          }
        }
        visit(n.children);
      }
    };
    visit(this.nodes);
  }

  /** Accoda un alert. Si risolve quando l'alert è terminato (o subito se nessun livello lo gestisce). */
  playAlert(e: OverlayEventPayload): Promise<void> {
    this.queue = this.queue.then(() => this.runAlert(e)).catch(() => undefined);
    return this.queue;
  }

  /** Eventi non di alert (chat, feed): consegnati subito ai widget. */
  feed(e: OverlayEventPayload): void {
    const each = (ns: Node[]) => {
      for (const n of ns) {
        n.widget?.event(e);
        each(n.children);
      }
    };
    each(this.nodes);
    // Anche gli iframe dei widget personalizzati ricevono ogni evento.
    this.postToFrames({ type: 'streamforge:event', payload: e });
  }

  /** M5: salta l'alert in corso (i widget StreamElements ricevono "event:skip"). */
  skipAlert(): void {
    this.skipCurrent?.();
    this.postToFrames({ type: 'streamforge:skip' });
  }

  /** M5: pulsante di un campo "button" di un widget personalizzato: solo all'iframe di quel livello. */
  widgetButton(layerId: string, field: string): void {
    const each = (ns: Node[]) => {
      for (const n of ns) {
        if (n.layer.id === layerId) n.frame?.contentWindow?.postMessage({ type: 'streamforge:widget-button', field }, '*');
        each(n.children);
      }
    };
    each(this.nodes);
  }

  /** SR-09: livello del widget personalizzato la cui finestra è `source`; `null` per qualunque altra finestra. */
  frameLayer(source: unknown): string | null {
    if (!source) return null;
    let found: string | null = null;
    const each = (ns: Node[]) => {
      for (const n of ns) {
        if (found) return;
        if (n.frame?.contentWindow && n.frame.contentWindow === source) found = n.layer.id;
        each(n.children);
      }
    };
    each(this.nodes);
    return found;
  }

  postToFrames(msg: unknown): void {
    const each = (ns: Node[]) => {
      for (const n of ns) {
        n.frame?.contentWindow?.postMessage(msg, '*');
        each(n.children);
      }
    };
    each(this.nodes);
  }

  private async runAlert(e: OverlayEventPayload): Promise<void> {
    if (!this.doc || this.destroyed) return;
    const targets: Node[] = [];
    const find = (ns: Node[]) => {
      for (const n of ns) {
        if (layerMatches(n.layer, e)) targets.push(n);
        else find(n.children);
      }
    };
    find(this.nodes);
    if (!targets.length) return;
    this.o.onAlertStart?.(e);
    if (this.doc.alertSound && (this.o.audio?.() ?? true)) this.playSound(this.doc.alertSound, (this.doc.alertVolume ?? 80) / 100);
    for (const n of targets) this.show(n, e);
    await new Promise<void>((r) => {
      const t = setTimeout(r, Math.max(1000, this.doc!.alertDurationMs));
      this.skipCurrent = () => {
        clearTimeout(t);
        r();
      };
    });
    this.skipCurrent = null;
    await Promise.all(targets.map((n) => this.hide(n)));
  }

  private playSound(src: string, vol: number): void {
    const v = Math.max(0, Math.min(1, vol * (this.o.alertVolume?.() ?? 1)));
    if (src.startsWith('synth:')) {
      playSynth(src.slice(6), { volume: v });
      return;
    }
    const url = this.o.mediaUrl(src);
    if (!url) return;
    const a = new Audio(url);
    a.volume = v;
    void a.play().catch(() => undefined);
    a.addEventListener('ended', () => a.removeAttribute('src'), { once: true });
  }

  // --- Costruzione --------------------------------------------------------------

  private build(l: Layer, parent: HTMLElement): Node {
    const el = document.createElement('div');
    el.className = `sf-layer sf-k-${l.kind}`;
    el.dataset.layer = l.id;
    const st = el.style;
    st.left = `${l.x}px`;
    st.top = `${l.y}px`;
    st.width = `${l.w}px`;
    st.height = `${l.h}px`;
    st.opacity = String(l.opacity);
    if (l.rotation) st.transform = `rotate(${l.rotation}deg)`;
    if (!l.visible) el.dataset.hidden = '1';
    const content = document.createElement('div');
    content.style.cssText = 'position:absolute;inset:0;border-radius:inherit';
    el.append(content);
    applyStyle(content, l.style, l.kind);
    const n: Node = { layer: l, el, content, children: [], anims: [], fx: null, widget: null, particles: null, media: null, frame: null, cancelType: null, override: {} };

    switch (l.kind) {
      case 'text': {
        content.classList.add('sf-text');
        const v = l.style.valign ?? 'middle';
        content.style.alignItems = v === 'top' ? 'flex-start' : v === 'bottom' ? 'flex-end' : 'center';
        const span = document.createElement('span');
        applyTextGradient(span, l.style);
        content.append(span);
        break;
      }
      case 'image': {
        const url = l.src ? this.o.mediaUrl(l.src) : null;
        if (url) {
          const img = document.createElement('img');
          img.className = 'sf-media';
          img.decoding = 'async';
          img.alt = '';
          img.src = url;
          img.style.objectFit = l.style.objectFit ?? 'contain';
          content.append(img);
        }
        break;
      }
      case 'video': {
        const url = l.src ? this.o.mediaUrl(l.src) : null;
        if (url) {
          const v = document.createElement('video');
          v.className = 'sf-media';
          v.src = url;
          v.loop = l.loop !== false;
          v.muted = l.muted !== false || !(this.o.audio?.() ?? true);
          v.playsInline = true;
          v.preload = 'auto';
          v.volume = Math.max(0, Math.min(1, (l.volume ?? 100) / 100));
          v.style.objectFit = l.style.objectFit ?? 'cover';
          content.append(v);
          n.media = v;
        }
        break;
      }
      case 'audio': {
        const url = l.src && !l.src.startsWith('synth:') ? this.o.mediaUrl(l.src) : null;
        if (url) {
          const a = document.createElement('audio');
          a.src = url;
          a.loop = l.loop === true;
          a.preload = 'auto';
          a.volume = Math.max(0, Math.min(1, (l.volume ?? 100) / 100));
          content.append(a);
          n.media = a;
        }
        break;
      }
      case 'svg': {
        content.classList.add('sf-svg');
        const s = l.svg ? cleanSvg(l.svg) : null;
        if (s) content.append(s);
        break;
      }
      case 'group':
        // I figli stanno nel contenitore interno: le animazioni del gruppo non toccano la rotazione.
        n.children = (l.children ?? []).map((c) => this.build(c, content));
        break;
      case 'custom': {
        const url = this.o.customUrl?.(l) ?? null;
        if (url) {
          const f = document.createElement('iframe');
          f.className = 'sf-frame';
          // Sandbox senza allow-same-origin: il codice importato non vede cookie, storage o la pagina.
          f.setAttribute('sandbox', 'allow-scripts');
          f.setAttribute('referrerpolicy', 'no-referrer');
          f.setAttribute('loading', 'eager');
          f.title = l.name;
          f.src = url;
          content.append(f);
          n.frame = f;
          f.addEventListener('load', () => f.contentWindow?.postMessage({ type: 'streamforge:state', state: this.state }, '*'));
        } else {
          content.style.cssText += 'display:grid;place-items:center;background:repeating-linear-gradient(45deg,#ffffff10 0 10px,#ffffff05 10px 20px);border:1px dashed #ffffff40;color:#ffffffaa;font:600 18px Inter Variable,system-ui,sans-serif';
          content.textContent = `Codice personalizzato: ${l.name}`;
        }
        break;
      }
    }
    parent.append(el);
    return n;
  }

  private fillTextNode(n: Node, e: OverlayEventPayload | null): void {
    const span = n.content.firstChild as HTMLElement | null;
    if (!span) return;
    span.textContent = n.override.text ?? fillText(n.layer.text ?? '', { event: e, state: this.state, doc: this.doc, vars: this.vars });
  }

  /** Stato iniziale: livelli "always" visibili (con animazione d'ingresso), quelli di alert nascosti. */
  private initial(n: Node, previewEvent: OverlayEventPayload | null): void {
    const l = n.layer;
    if (l.bind.show === 'event' && !this.o.staticPreview) {
      n.el.dataset.hidden = '1';
      for (const c of n.children) this.prepare(c, null);
      return;
    }
    if (!l.visible) return;
    this.prepare(n, previewEvent);
    if (this.o.staticPreview) {
      for (const c of n.children) this.initial(c, previewEvent);
      return;
    }
    this.animateIn(n);
    for (const c of n.children) this.initial(c, previewEvent);
  }

  /** Contenuti dinamici (testo, widget, particelle). */
  private prepare(n: Node, e: OverlayEventPayload | null): void {
    const l = n.layer;
    if (l.kind === 'text') this.fillTextNode(n, e);
    if (l.kind === 'widget' && !n.widget && l.widget) n.widget = createWidget(n.content, l, this.state, { animate: !this.o.staticPreview && !this.prefs.reduced, mediaUrl: this.o.mediaUrl });
    if (l.kind === 'particles' && l.particles && !n.particles && !this.prefs.reduced && this.prefs.effects && !this.o.staticPreview) n.particles = startParticles(n.content, l.particles, l.w, l.h);
    if (l.kind === 'particles' && this.o.staticPreview && l.particles && !n.particles) {
      // Miniatura: un fotogramma statico di particelle.
      n.particles = startParticles(n.content, { ...l.particles, speed: 0.0001 }, l.w, l.h);
    }
  }

  private show(n: Node, e: OverlayEventPayload | null): void {
    this.stopAnims(n);
    delete n.el.dataset.hidden;
    this.prepare(n, e);
    this.animateIn(n, e);
    if (n.media) {
      n.media.currentTime = 0;
      void n.media.play().catch(() => undefined);
    }
    for (const c of n.children) {
      if (!c.layer.visible) continue;
      this.show(c, e);
    }
  }

  private async hide(n: Node): Promise<void> {
    const kids = n.children.map((c) => this.hide(c));
    const p = this.animateOut(n);
    await Promise.all([p, ...kids]);
    n.el.dataset.hidden = '1';
    this.stopAnims(n);
    n.cancelType?.();
    n.cancelType = null;
    n.media?.pause();
    if (n.particles) {
      n.particles.stop();
      n.particles = null;
    }
  }

  private stopAnims(n: Node): void {
    for (const a of n.anims) a.cancel();
    n.anims = [];
    n.fx?.remove();
    n.fx = null;
  }

  private animateIn(n: Node, e: OverlayEventPayload | null = null): void {
    const l = n.layer;
    const prefs = this.prefs;
    const target = n.content;
    const enter = l.anim.enter;
    const { duration, delay, k } = scale(enter, prefs);
    if (prefs.reduced) {
      n.anims.push(target.animate([{ opacity: 0 }, { opacity: 1 }], { duration: Math.min(250, duration), delay: 0, fill: 'backwards' }));
      return;
    }
    if (enter.preset === 'typewriter' && l.kind === 'text') {
      const span = n.content.firstChild as HTMLElement;
      const full = span.textContent ?? '';
      span.textContent = '';
      n.cancelType = typewriter(span, full, duration, delay);
    } else {
      const frames = enterFrames(enter.preset, k);
      if (frames.length) n.anims.push(target.animate(frames, { duration, delay, easing: enter.easing ?? EASE.out, fill: 'backwards' }));
    }
    this.startLoop(n, delay + duration);
    this.startKeyframes(n);
    void e;
  }

  /** Fotogrammi chiave (M5) sull'elemento del livello; mai con movimento ridotto. */
  private startKeyframes(n: Node): void {
    if (this.prefs.reduced || !n.layer.keyframes?.length) return;
    const c = compileKeyframes(n.layer, this.prefs.speed);
    if (!c) return;
    n.anims.push(n.el.animate(c.frames as Keyframe[], { duration: c.duration, iterations: c.iterations, fill: 'both' }));
  }

  private startLoop(n: Node, after: number): void {
    const l = n.layer;
    const prefs = this.prefs;
    const loop = l.anim.loop as AnimStep<LoopPreset>;
    if (!prefs.effects || prefs.reduced || loop.preset === 'none') return;
    const { duration, k } = scale(loop, prefs);
    const target = n.content;
    if (OVERLAY_LOOPS.has(loop.preset)) {
      const fx = document.createElement('div');
      fx.className = `sf-fx sf-fx-${loop.preset}`;
      fx.style.setProperty('--sf-d', `${Math.max(300, duration)}ms`);
      fx.style.opacity = String(Math.min(1, 0.5 + k / 2));
      target.append(fx);
      n.fx = fx;
      return;
    }
    const frames = loopFrames(loop.preset, k);
    if (!frames.length) return;
    // La permanenza parte dopo l'ingresso; composite "add" non è supportato ovunque: si anima il contenuto interno.
    const a = target.animate(frames, { duration: Math.max(200, duration), delay: after, iterations: Infinity, easing: loop.preset === 'spin' || loop.preset === 'rgb-cycle' ? 'linear' : 'ease-in-out' });
    n.anims.push(a);
  }

  private animateOut(n: Node): Promise<void> {
    const l = n.layer;
    const target = n.content;
    const { duration, delay, k } = scale(l.anim.exit, this.prefs);
    const frames = this.prefs.reduced ? [{ opacity: 1 }, { opacity: 0 }] : exitFrames(l.anim.exit.preset, k);
    for (const a of n.anims) a.cancel();
    n.anims = [];
    if (!frames.length || duration === 0) return Promise.resolve();
    const a = target.animate(frames, { duration: this.prefs.reduced ? 200 : duration, delay, easing: EASE.in, fill: 'forwards' });
    return a.finished.then(
      () => {
        a.cancel();
      },
      () => undefined,
    );
  }

  private teardown(): void {
    const each = (ns: Node[]) => {
      for (const n of ns) {
        this.stopAnims(n);
        n.cancelType?.();
        n.widget?.destroy();
        n.particles?.stop();
        n.media?.pause();
        n.media?.removeAttribute('src');
        each(n.children);
      }
    };
    each(this.nodes);
    this.nodes = [];
    this.root.replaceChildren();
  }

  destroy(): void {
    this.destroyed = true;
    this.teardown();
    this.resizeObs?.disconnect();
    this.root.remove();
  }
}
