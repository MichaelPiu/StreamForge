import type { CommunityOverlayRedemption, Layer, OverlayEventPayload, OverlayState } from '@streamforge/shared';
import { DEFAULT_LABELS, fillText, formatAmount } from './doc.ts';
import { countTo } from './anim-dom.ts';
import { cssGradient } from './style-utils.ts';

// Widget dati: obiettivi, ultimi eventi, feed, classifica, chat, countdown, now playing, ticker.
// Tutto il testo arriva da eventi o stato ed è inserito con textContent.

export interface WidgetInstance {
  state(s: OverlayState): void;
  event(e: OverlayEventPayload): void;
  destroy(): void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const ICON: Record<string, string> = { follow: '♥', sub: '★', resub: '★', gift_sub: '🎁', donation: '💰', bits: '◆', raid: '➜', superchat: '💬', membership: '✦', channel_points: '●', host: '⌂' };

/** Esito locale, in parole che valgono in diretta: «avviato» non promette una riuscita e nulla parla di Twitch. */
const OUTCOME: Record<CommunityOverlayRedemption['outcome'], string> = { delivered: 'consegnato', started: 'avviato', rejected: 'non consegnato', refunded: 'rimborsato', processing: 'in elaborazione' };

function metricValue(s: OverlayState, metric: string | undefined, vars: Record<string, string>, goalVar?: string): number {
  switch (metric) {
    case 'follows':
      return s.session.follows;
    case 'subs':
      return s.session.subs;
    case 'donations':
      return s.session.donations;
    case 'bits':
      return s.session.bits;
    case 'custom':
      return Number(vars[goalVar ?? 'goal'] ?? s.vars[goalVar ?? 'goal'] ?? 0) || 0;
    default:
      return s.session.follows;
  }
}

export function createWidget(host: HTMLElement, layer: Layer, initial: OverlayState, opts: { animate: boolean; mediaUrl?: (src: string) => string | null }): WidgetInstance {
  const w = layer.widget!;
  // M5: animate "none" spegne il conteggio; il movimento ridotto lo spegne sempre (opts.animate).
  const animate = opts.animate && w.animate !== 'none';
  const st = layer.style;
  host.dataset.widget = w.type;
  host.style.color = st.color ?? '#fff';
  const boxed = st.fill || st.gradient;
  const panel = el('div');
  panel.style.cssText = `width:100%;height:100%;box-sizing:border-box;padding:${st.padding ?? 0}px;${w.type !== 'goal' && boxed ? `background:${st.fill ?? ''};border-radius:${st.radius ?? 0}px;` : ''}`;
  host.append(panel);
  let state = initial;
  const timers: ReturnType<typeof setInterval>[] = [];
  const live: OverlayEventPayload[] = [];
  const max = Math.min(Math.max(w.max ?? 6, 1), 30);

  const title = () => (w.label ? el('div', 'sf-w-title', w.label) : null);

  let render: () => void = () => {};
  switch (w.type) {
    case 'goal': {
      const wrap = el('div', 'sf-w-goal');
      const top = el('div', 'sf-w-goal-top');
      const lab = el('span', '', w.label ?? '');
      const val = el('span');
      top.append(lab, val);
      const bar = el('div', 'sf-w-goal-bar');
      bar.style.cssText += `background:${st.fill ?? '#ffffff22'};border-radius:${st.radius ?? 8}px;${st.borderColor ? `border:1px solid ${st.borderColor};` : ''}`;
      const fill = el('div', 'sf-w-goal-fill');
      fill.style.background = st.gradient ? cssGradient(st.gradient) : (st.color ?? '#7c5cff');
      fill.style.borderRadius = `${st.radius ?? 8}px`;
      if (st.shadows?.length) fill.style.boxShadow = st.shadows.map((s) => `${s.x}px ${s.y}px ${s.blur}px ${s.spread}px ${s.color}`).join(',');
      bar.append(fill);
      wrap.append(top, bar);
      panel.append(wrap);
      let last = 0;
      const marks = el('div', 'sf-w-goal-marks');
      bar.append(marks);
      let markKey = '';
      render = () => {
        // M5: obiettivo del Goal Studio (modulo Creator); senza goalId, conteggio della 0.2.0.
        const g = w.goalId ? (state.creator?.goals.find((x) => x.id === w.goalId) ?? null) : null;
        if (w.goalId && !g) {
          lab.textContent = w.label ?? '';
          val.textContent = '—';
          fill.style.width = '0%';
          marks.replaceChildren();
          return;
        }
        const cur = g ? g.value : metricValue(state, w.metric, {}, w.goalVar);
        const target = Math.max(1, g ? g.target : (w.target ?? 100));
        if (g && !w.label) lab.textContent = g.name;
        const pct = Math.min(100, (cur / target) * 100);
        fill.style.width = `${pct}%`;
        const key = g ? `${target}:${g.milestones.join(',')}:${g.milestonesHit.join(',')}` : '';
        if (key !== markKey) {
          markKey = key;
          marks.replaceChildren(
            ...(g?.milestones ?? []).map((m) => {
              const t = el('i', g!.milestonesHit.includes(m) ? 'sf-w-goal-mark sf-hit' : 'sf-w-goal-mark');
              t.style.left = `${Math.min(100, (m / target) * 100)}%`;
              return t;
            }),
          );
        }
        const money = (g?.metric ?? w.metric) === 'donations';
        const fmt = (n: number) => (money ? `${Math.round(n * 100) / 100} / ${target}` : `${Math.round(n)} / ${target}`);
        if (animate && cur !== last) countTo(val, last, cur, 1200, fmt);
        else val.textContent = fmt(cur);
        last = cur;
      };
      break;
    }
    case 'recent-events':
    case 'event-feed': {
      const list = el('div', 'sf-w-list');
      panel.append(list);
      render = () => {
        list.replaceChildren();
        const t = title();
        if (t) list.append(t);
        // Solo dallo stato del server (aggiornato a ogni evento): niente doppioni con gli eventi live.
        const evs = state.recent.filter((r) => !w.events?.length || w.events.includes(r.type));
        for (const r of evs.slice(0, max)) {
          const row = el('div', 'sf-w-row');
          row.append(el('span', '', ICON[r.type] ?? '•'), el('span', 'sf-w-name', r.displayName ?? '—'), el('span', 'sf-w-meta', r.amount ? formatAmount(r.amount) : (DEFAULT_LABELS[r.type] ?? r.type)));
          list.append(row);
        }
      };
      break;
    }
    case 'top-donor': {
      const c = el('div', 'sf-w-center');
      panel.append(c);
      render = () => {
        c.textContent = state.topDonor ? `${state.topDonor.displayName} · ${formatAmount({ value: state.topDonor.total, currency: state.topDonor.currency })}` : '—';
      };
      break;
    }
    case 'leaderboard': {
      const list = el('div', 'sf-w-list');
      panel.append(list);
      render = () => {
        list.replaceChildren();
        const t = title();
        if (t) list.append(t);
        const top = state.leaderboard.slice(0, max);
        const best = Math.max(1, ...top.map((x) => x.points));
        top.forEach((p, i) => {
          const row = el('div');
          const line = el('div', 'sf-w-row');
          line.append(el('span', '', ['🥇', '🥈', '🥉'][i] ?? `${i + 1}.`), el('span', 'sf-w-name', p.displayName), el('span', 'sf-w-meta', String(p.points)));
          const bar = el('div', 'sf-w-lb-bar');
          bar.style.width = `${(p.points / best) * 100}%`;
          row.append(line, bar);
          list.append(row);
        });
      };
      break;
    }
    case 'chat': {
      const list = el('div', 'sf-w-list sf-w-chat');
      list.style.justifyContent = 'flex-end';
      panel.append(list);
      render = () => {
        list.replaceChildren();
        for (const m of live.filter((e) => e.type === 'chat_message').slice(0, max).reverse()) {
          const row = el('div', 'sf-w-row');
          const name = el('span', 'sf-w-name', m.displayName ?? '');
          const color = m.extra?.color;
          if (typeof color === 'string' && /^#[0-9a-f]{3,8}$/i.test(color)) name.style.color = color;
          row.append(name, el('span', '', m.message ?? ''));
          list.append(row);
        }
      };
      break;
    }
    case 'countdown': {
      const c = el('div', 'sf-w-center');
      panel.append(c);
      const end = w.endsAt ? Date.parse(w.endsAt) : Date.now() + (w.durationSec ?? 300) * 1000;
      const tick = () => {
        const s = Math.max(0, Math.round((end - Date.now()) / 1000));
        c.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
      };
      tick();
      timers.push(setInterval(tick, 500));
      break;
    }
    case 'clock': {
      const c = el('div', 'sf-w-center');
      panel.append(c);
      const tick = () => {
        const d = new Date();
        c.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      };
      tick();
      timers.push(setInterval(tick, 5000));
      break;
    }
    case 'counter': {
      const c = el('div', 'sf-w-np');
      panel.append(c);
      const v = el('span', 'sf-fade-swap');
      if (w.label) c.append(el('small', '', w.label));
      c.append(v);
      let last: number | null = null;
      render = () => {
        const raw = state.vars[w.variable ?? 'counter'] ?? '—';
        const num = /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : null;
        // M5: i valori numerici contano fino al nuovo valore (animated counters).
        if (num !== null && last !== null && animate && num !== last) countTo(v, last, num, 900, (x) => String(Math.round(x)));
        else v.textContent = raw;
        last = num;
      };
      break;
    }
    case 'now-playing': {
      const c = el('div', 'sf-w-np sf-w-nowp');
      panel.append(c);
      const cover = el('img', 'sf-w-cover');
      cover.alt = '';
      const text = el('div', 'sf-w-np-text');
      const lab = w.label ? el('small', '', w.label) : null;
      const title = el('span', 'sf-fade-swap');
      const artist = el('span', 'sf-w-meta');
      const bar = el('div', 'sf-w-np-bar');
      const prog = el('div', 'sf-w-np-prog');
      bar.append(prog);
      if (lab) text.append(lab);
      text.append(title, artist, bar);
      c.append(cover, text);
      let key = '';
      const tick = () => {
        const np = state.creator?.nowPlaying;
        if (!np || !np.durationSec) return;
        const p = Math.min(1, Math.max(0, (Date.now() - Date.parse(np.startedAt)) / (np.durationSec * 1000)));
        prog.style.width = `${p * 100}%`;
      };
      render = () => {
        const np = state.creator?.nowPlaying ?? null;
        // Senza modulo Creator: la variabile globale, come nella 0.2.0.
        const k = np ? `${np.title}|${np.artist}|${np.cover}|${np.startedAt}` : `v:${state.vars[w.variable ?? 'nowPlaying'] ?? ''}`;
        if (k === key) return;
        key = k;
        title.textContent = np ? np.title : (state.vars[w.variable ?? 'nowPlaying'] ?? '—');
        artist.textContent = np?.artist ?? '';
        artist.style.display = np?.artist ? '' : 'none';
        const url = np?.cover && opts.mediaUrl ? opts.mediaUrl(np.cover) : null;
        if (url) cover.src = url;
        else cover.removeAttribute('src');
        cover.style.display = url ? '' : 'none';
        bar.style.display = np?.durationSec ? '' : 'none';
        tick();
      };
      timers.push(setInterval(tick, 1000));
      break;
    }
    case 'top-supporters': {
      const list = el('div', 'sf-w-list');
      panel.append(list);
      let key = '';
      render = () => {
        const entry = state.creator?.supporters.find((x) => x.period === (w.period ?? 'stream'));
        const top = (entry?.list ?? []).slice(0, max);
        const k = JSON.stringify(top);
        if (k === key) return;
        key = k;
        list.replaceChildren();
        const t = title();
        if (t) list.append(t);
        if (!top.length) list.append(el('div', 'sf-w-row', '—'));
        top.forEach((p, i) => {
          const line = el('div', 'sf-w-row');
          const score = el('span', 'sf-w-meta', String(p.score));
          line.append(el('span', '', ['🥇', '🥈', '🥉'][i] ?? `${i + 1}.`), el('span', 'sf-w-name', p.displayName), score);
          list.append(line);
        });
      };
      break;
    }
    // Community (0.4.0). Tutto dallo stato del server: dopo una riconnessione si riparte da lì, senza doppioni né dati vecchi.
    case 'redemptions':
    case 'inventory-drops': {
      const list = el('div', 'sf-w-list');
      panel.append(list);
      let key: string | null = null;
      render = () => {
        const all = state.community?.redemptions ?? [];
        const rows =
          w.type === 'redemptions'
            ? all.map((r) => ({ icon: r.source === 'shop' ? '🛒' : '●', name: r.displayName, meta: `${r.title} · ${OUTCOME[r.outcome] ?? '—'}` }))
            : all.flatMap((r) => r.items.map((i) => ({ icon: i.icon || '🎒', name: r.displayName, meta: `${i.quantity} × ${i.name}` })));
        const shown = rows.slice(0, max);
        const k = JSON.stringify(shown);
        if (k === key) return;
        key = k;
        list.replaceChildren();
        const t = title();
        if (t) list.append(t);
        if (!shown.length) list.append(el('div', 'sf-w-row', '—'));
        for (const r of shown) {
          const row = el('div', 'sf-w-row');
          const meta = el('span', 'sf-w-meta', r.meta);
          // Un titolo lungo si accorcia dentro il riquadro.
          Object.assign(meta.style, { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis' });
          row.append(el('span', '', r.icon), el('span', 'sf-w-name', r.name), meta);
          list.append(row);
        }
      };
      break;
    }
    case 'points-balance': {
      const c = el('div', 'sf-w-np');
      panel.append(c);
      const who = el('small');
      const v = el('span', 'sf-fade-swap');
      c.append(who, v);
      let last: { name: string; points: number } | null = null;
      render = () => {
        const b = state.community?.balances.find((x) => x.user === '' || x.user === w.user?.toLowerCase()) ?? null;
        who.textContent = [w.label, b?.displayName].filter(Boolean).join(' · ');
        const fmt = (n: number) => `${Math.round(n)} ${state.community?.currency ?? ''}`.trim();
        if (!b) v.textContent = '—';
        // Il conteggio ha senso solo se la persona è la stessa.
        else if (last?.name === b.displayName && last.points !== b.points && animate) countTo(v, last.points, b.points, 900, fmt);
        else if (last?.name !== b.displayName || last.points !== b.points) v.textContent = fmt(b.points);
        last = b && { name: b.displayName, points: b.points };
      };
      break;
    }
    case 'social-links': {
      const list = el('div', 'sf-w-list sf-w-links');
      panel.append(list);
      let key = '';
      render = () => {
        const links = (state.creator?.profile.links ?? []).slice(0, max);
        const k = JSON.stringify(links);
        if (k === key) return;
        key = k;
        list.replaceChildren();
        const t = title();
        if (t) list.append(t);
        // Solo testo: nessun link cliccabile dentro l'overlay.
        for (const l of links) {
          const row = el('div', 'sf-w-row');
          row.append(el('span', 'sf-w-name', l.label), el('span', 'sf-w-meta', l.url.replace(/^https:\/\//, '').replace(/\/$/, '')));
          list.append(row);
        }
      };
      break;
    }
    case 'ticker':
    case 'social-rotator': {
      const c = el('div', 'sf-w-center');
      if (st.align === 'left') c.style.justifyContent = 'flex-start';
      panel.append(c);
      let i = 0;
      const items = (w.items ?? []).filter(Boolean);
      const show = () => {
        const span = el('span', 'sf-fade-swap', fillText(items[i % Math.max(1, items.length)] ?? '', { state }));
        c.replaceChildren(span);
        i++;
      };
      render = () => {
        if (!c.firstChild) show();
      };
      if (items.length > 1) timers.push(setInterval(show, Math.max(1500, w.intervalMs ?? 5000)));
      break;
    }
  }
  render();
  return {
    state(s) {
      state = s;
      render();
    },
    event(e) {
      live.unshift(e);
      if (live.length > 50) live.length = 50;
      if (w.type === 'chat') render();
    },
    destroy() {
      for (const t of timers) clearInterval(t);
      panel.remove();
    },
  };
}
