import type { OverlayEventPayload } from '@streamforge/shared';
import { OverlayConnection, type ConnectionState } from './connection.ts';
import '@fontsource-variable/inter';
import './style.css';

// Overlay "Eventi" (Sprint 1): mostra ogni evento come una card animata, uno alla volta.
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
  onEvent: (p) => show(p),
  onState: renderState,
});

if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) renderState('fatal', 'URL overlay incompleto: copialo di nuovo dalla dashboard');
else conn.start();

// Esposto solo per diagnostica (?debug): stato e contatori della connessione.
if (debug) (window as unknown as { streamforge: unknown }).streamforge = conn;
