import { isCommandPayload, type OverlayEventPayload, type OverlayMode, type OverlayPayload, type OverlayServerMessage } from '@streamforge/shared';
// Import diretti (non dall'indice del pacchetto): la Browser Source non contiene la libreria dei template.
import { StudioRenderer } from '@streamforge/overlay-runtime/render';
import { seStoreHandler } from '@streamforge/overlay-runtime/se-store';
import { EffectsPlayer } from '@streamforge/overlay-runtime/effects-player';
import '@streamforge/overlay-runtime/fonts';
import '@streamforge/overlay-runtime/style.css';
import { OverlayConnection, type ConnectionState } from './connection.ts';
import './style.css';

// Runtime della Browser Source. Tre modalità, decise dal server nel messaggio "config":
//   events  → card animate degli eventi, una alla volta (comportamento della 0.1.0);
//   studio  → documento dell'Overlay Studio (StudioRenderer);
//   effects → Interactive GIF & Sound (EffectsPlayer).
// Tutti i testi provenienti dagli eventi sono inseriti con textContent (mai HTML): SECURITY_PLAN §3.

const DISPLAY_MS = 5000;
const EXIT_MS = 450;

const LABELS: Record<string, string> = {
  follow: 'Nuovo follower',
  sub: 'Nuovo abbonamento',
  resub: 'Rinnovo abbonamento',
  gift_sub: 'Abbonamento regalato',
  raid: 'Raid in arrivo',
  bits: 'Bits',
  donation: 'Donazione',
  channel_points: 'Punti canale',
  chat_message: 'Messaggio',
  stream_online: 'Live iniziata',
  stream_offline: 'Live terminata',
  superchat: 'Super Chat',
  supersticker: 'Super Sticker',
  membership: 'Nuovo membro',
  custom: 'Evento',
};

const params = new URLSearchParams(location.search);
const debug = params.has('debug');
const stage = document.getElementById('stage')!;
const statusEl = document.getElementById('status')!;
const fatalEl = document.getElementById('fatal')!;

const token = location.pathname.split('/').filter(Boolean).pop() ?? '';
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/overlay`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function formatAmount(p: OverlayEventPayload): string | null {
  if (!p.amount) return null;
  if (p.amount.currency === 'BIT') return `${p.amount.value} bits`;
  try {
    return new Intl.NumberFormat(navigator.language || 'it-IT', { style: 'currency', currency: p.amount.currency }).format(p.amount.value);
  } catch {
    return `${p.amount.value} ${p.amount.currency}`;
  }
}

function card(p: OverlayEventPayload): HTMLElement {
  const root = el('div', `sf-card sf-type-${p.type.replace(/[^a-z0-9_-]/gi, '')}`);
  root.append(el('div', 'sf-glow'));
  const head = el('div', 'sf-head');
  head.append(el('span', 'sf-label', LABELS[p.type] ?? p.type));
  if (p.test) head.append(el('span', 'sf-test', 'TEST'));
  root.append(head);
  const amount = formatAmount(p);
  const title = el('div', 'sf-title');
  title.append(el('span', 'sf-name', p.displayName ?? 'Qualcuno'));
  if (amount) title.append(el('span', 'sf-amount', amount));
  root.append(title);
  if (p.message) root.append(el('div', 'sf-message', p.message));
  return root;
}

// Coda di visualizzazione: un evento alla volta. La Promise si risolve a fine animazione → ack al server.
let chain: Promise<void> = Promise.resolve();
function show(p: OverlayEventPayload): Promise<void> {
  chain = chain.then(
    () =>
      new Promise<void>((resolve) => {
        const c = card(p);
        stage.append(c);
        requestAnimationFrame(() => c.classList.add('sf-in'));
        setTimeout(() => {
          c.classList.add('sf-out');
          setTimeout(() => {
            c.remove();
            resolve();
          }, EXIT_MS);
        }, DISPLAY_MS);
      }),
  );
  return chain;
}

function renderState(state: ConnectionState, detail?: string) {
  if (state === 'fatal') {
    fatalEl.hidden = false;
    fatalEl.textContent = `StreamForge: ${detail ?? 'URL overlay non valido'}`;
  } else {
    fatalEl.hidden = true;
  }
  if (debug) {
    statusEl.hidden = false;
    statusEl.dataset.state = state;
    statusEl.textContent = `${conn.overlayName ?? 'overlay'} · ${state}${detail ? ` · ${detail}` : ''}`;
  }
}

// --- Overlay Studio ed effetti ---------------------------------------------------

let mode: OverlayMode = 'events';
let studio: StudioRenderer | null = null;
let effects: EffectsPlayer | null = null;
const host = document.getElementById('studio')!;
const mediaUrl = (src: string): string | null => {
  if (src.startsWith('asset:')) return `/overlay/media/${token}/${encodeURIComponent(src.slice(6))}`;
  if (src.startsWith('pkg:')) {
    const [pkg, ...rest] = src.slice(4).split('/');
    return `/overlay/pkg/${token}/${encodeURIComponent(pkg!)}/${rest.map(encodeURIComponent).join('/')}`;
  }
  return null;
};
let alertVolume = 1;

function onConfig(msg: Extract<OverlayServerMessage, { type: 'config' | 'state' }>) {
  if (msg.type === 'state') {
    studio?.setState(msg.state);
    if (msg.state.mixer) alertVolume = (msg.state.mixer.alerts / 100) * (msg.state.mixer.master / 100);
    return;
  }
  mode = msg.mode;
  if (msg.state.mixer) alertVolume = (msg.state.mixer.alerts / 100) * (msg.state.mixer.master / 100);
  if (mode === 'studio' && msg.doc) {
    stage.hidden = true;
    studio ??= new StudioRenderer(host, { mediaUrl, customUrl: (l) => `/overlay/custom/${token}/${encodeURIComponent(l.id)}`, alertVolume: () => alertVolume });
    studio.setState(msg.state);
    studio.setDoc(msg.doc);
  } else if (mode === 'effects') {
    stage.hidden = true;
    effects ??= new EffectsPlayer(host, { mediaUrl });
    if (msg.effects) void effects.handle(msg.effects);
  }
}

// Archivio chiave/valore dei widget compatibili StreamElements (SE_API.store): locale alla Browser Source.
// SR-09: solo dagli iframe dei widget del documento, con limite di chiavi e byte per livello.
const seStore = seStoreHandler({
  storage: (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })(),
  frameLayer: (src) => studio?.frameLayer(src) ?? null,
  notify: (key, value) => studio?.postToFrames({ type: 'streamforge:store', key, value }),
});
window.addEventListener('message', (ev) => {
  seStore({ source: ev.source, data: ev.data });
});

const STALE_EFFECT_MS = 30_000;

function handle(p: OverlayPayload): Promise<void> {
  if (mode === 'effects') {
    if (!isCommandPayload(p) || p.type !== 'sf.effect' || !p.effect || !effects) return Promise.resolve();
    // Effetti rimandati dopo una lunga disconnessione: non si riproducono in ritardo.
    if (p.effect.op === 'play' && Date.now() - Number(p.effect.job.vars.sentAt ?? Date.now()) > STALE_EFFECT_MS) return Promise.resolve();
    return effects.handle(p.effect);
  }
  if (mode === 'studio' && studio) {
    if (isCommandPayload(p)) {
      if (p.type === 'sf.alert' && p.alert) {
        studio.feed(p.alert);
        return studio.playAlert(p.alert);
      }
      if (p.type === 'sf.layer' && p.layer) studio.setLayer(p.layer.name, p.layer);
      if (p.type === 'sf.control' && p.control) {
        if (p.control.op === 'skip') studio.skipAlert();
        else studio.widgetButton(p.control.layerId, p.control.field);
      }
      return Promise.resolve();
    }
    studio.feed(p);
    return p.type === 'chat_message' ? Promise.resolve() : studio.playAlert(p);
  }
  if (isCommandPayload(p)) return p.type === 'sf.alert' && p.alert ? show(p.alert) : Promise.resolve();
  return show(p);
}

const conn = new OverlayConnection({
  url: wsUrl,
  token,
  storage: (() => {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  })(),
  onEvent: (p) => handle(p),
  onConfig,
  onState: renderState,
});

if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) renderState('fatal', 'URL overlay incompleto: copialo di nuovo dalla dashboard');
else conn.start();

// Esposto solo per diagnostica (?debug): stato e contatori della connessione.
if (debug) (window as unknown as { streamforge: unknown }).streamforge = conn;
