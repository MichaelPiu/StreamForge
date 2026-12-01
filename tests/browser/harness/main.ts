// Banco di prova del runtime degli overlay nel browser (M5, decisione C6): solo per i test in CI,
// mai nell'immagine. Usa lo stesso StudioRenderer della Browser Source, con i caratteri inclusi.
import type { OverlayDoc, OverlayEventPayload, OverlayState } from '@streamforge/shared';
import { SAMPLE_EVENTS, PREVIEW_STATE, StudioRenderer, TEMPLATES } from '@streamforge/overlay-runtime';
import { buildFrameHtml } from '@streamforge/overlay-runtime/custom-frame';
import '@streamforge/overlay-runtime/fonts';
import '@streamforge/overlay-runtime/style.css';

const stage = document.getElementById('stage')!;
let current: StudioRenderer | null = null;
const errors: string[] = [];
addEventListener('error', (e) => errors.push(String(e.message)));
addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));

const frameMessages: unknown[] = [];
addEventListener('message', (e) => {
  if (e.data && typeof e.data === 'object' && (e.data as { probe?: boolean }).probe) frameMessages.push(e.data);
});

function mount(doc: OverlayDoc, o: { static: boolean; state?: OverlayState; event?: OverlayEventPayload | null; customHtml?: string }): StudioRenderer {
  current?.destroy();
  stage.replaceChildren();
  stage.style.width = `${doc.width}px`;
  stage.style.height = `${doc.height}px`;
  const r = new StudioRenderer(stage, {
    mediaUrl: () => null,
    customUrl: o.customHtml ? () => `data:text/html;charset=utf-8,${encodeURIComponent(o.customHtml!)}` : () => null,
    staticPreview: o.static,
    previewEvent: o.event === undefined ? (SAMPLE_EVENTS.follow ?? null) : o.event,
    audio: () => false,
  });
  r.setState(o.state ?? PREVIEW_STATE);
  r.setDoc(doc);
  current = r;
  return r;
}

const api = {
  errors,
  frameMessages,
  templates: () => TEMPLATES.map((t) => t.meta),
  build: (id: string) => TEMPLATES.find((t) => t.meta.id === id)!.build(),
  sampleState: () => JSON.parse(JSON.stringify(PREVIEW_STATE)) as OverlayState,
  render(doc: OverlayDoc, o: { static: boolean; state?: OverlayState; event?: OverlayEventPayload | null; customHtml?: string } = { static: true }) {
    mount(doc, o);
    return stage.querySelectorAll('.sf-layer').length;
  },
  setState(s: OverlayState) {
    current?.setState(s);
  },
  play(type: string) {
    const e = SAMPLE_EVENTS[type] ?? SAMPLE_EVENTS.follow!;
    void current?.playAlert({ ...e, eventId: `t-${Math.random()}` });
  },
  skip() {
    current?.skipAlert();
  },
  widgetButton(layerId: string, field: string) {
    current?.widgetButton(layerId, field);
  },
  postToFrames(msg: unknown) {
    current?.postToFrames(msg);
  },
  frameHtml: buildFrameHtml,
  /** Durate dei fotogrammi (ms) misurate con requestAnimationFrame. */
  async frameTimes(ms: number): Promise<number[]> {
    const out: number[] = [];
    let last = performance.now();
    const end = last + ms;
    await new Promise<void>((resolve) => {
      const tick = (now: number) => {
        out.push(now - last);
        last = now;
        if (now < end) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    return out.slice(1);
  },
};
(window as unknown as { sf: typeof api }).sf = api;
document.body.dataset.ready = '1';
