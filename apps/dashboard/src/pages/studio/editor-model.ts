import { useCallback, useRef, useState } from 'react';
import type { Layer, LayerKind, OverlayDoc } from '@streamforge/shared';
import { anim, layer, layerId } from '@streamforge/overlay-runtime/doc';

// Stato dell'editor: documento con cronologia (undo/redo), selezione, appunti.

export function cloneLayer(l: Layer): Layer {
  return { ...structuredClone(l), id: layerId(), children: l.children?.map(cloneLayer) };
}

export function mapLayers(ls: Layer[], fn: (l: Layer) => Layer | null): Layer[] {
  const out: Layer[] = [];
  for (const l of ls) {
    const m = fn(l);
    if (!m) continue;
    out.push(m.children ? { ...m, children: mapLayers(m.children, fn) } : m);
  }
  return out;
}

export function findPath(ls: Layer[], id: string, path: Layer[] = []): Layer[] | null {
  for (const l of ls) {
    if (l.id === id) return [...path, l];
    if (l.children) {
      const p = findPath(l.children, id, [...path, l]);
      if (p) return p;
    }
  }
  return null;
}

/** Posizione assoluta (sulla tela) di un livello dentro gruppi annidati. */
export function absOffset(ls: Layer[], id: string): { x: number; y: number } {
  const p = findPath(ls, id) ?? [];
  let x = 0;
  let y = 0;
  for (const l of p.slice(0, -1)) {
    x += l.x;
    y += l.y;
  }
  return { x, y };
}

export function newLayer(kind: LayerKind, doc: OverlayDoc): Layer {
  const cx = doc.width / 2;
  const cy = doc.height / 2;
  const base = { x: cx - 200, y: cy - 60, w: 400, h: 120 };
  switch (kind) {
    case 'text':
      return layer('text', { name: 'Testo', ...base, text: '{{user}}', style: { fontFamily: 'Inter Variable, system-ui, sans-serif', fontSize: 48, fontWeight: 800, color: '#ffffff', align: 'center', valign: 'middle' }, anim: anim('spring-pop', 'none', 'fade') });
    case 'shape':
      return layer('shape', { name: 'Forma', ...base, style: { gradient: { type: 'linear', angle: 135, stops: [{ color: '#7c5cff', at: 0 }, { color: '#22d3ee', at: 1 }] }, radius: 24 } });
    case 'image':
      return layer('image', { name: 'Immagine', ...base, w: 300, h: 300, style: { objectFit: 'contain' } });
    case 'video':
      return layer('video', { name: 'Video', ...base, w: 480, h: 270, loop: true, muted: true, style: { objectFit: 'cover' } });
    case 'audio':
      return layer('audio', { name: 'Audio', x: 40, y: 40, w: 120, h: 40, volume: 80, bind: { show: 'event', events: [] } });
    case 'svg':
      return layer('svg', { name: 'SVG', ...base, w: 160, h: 160, svg: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#fde68a" d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4 6.1 20.5l1.2-6.5L2.5 9.4l6.6-.9z"/></svg>' });
    case 'particles':
      return layer('particles', { name: 'Particelle', x: 0, y: 0, w: doc.width, h: doc.height, particles: { count: 40, color: '#ffffff,#a5b4fc', shape: 'spark', speed: 0.6, direction: 'drift', size: 5 } });
    case 'widget':
      return layer('widget', { name: 'Widget', ...base, w: 600, h: 90, widget: { type: 'goal', metric: 'follows', target: 50, label: 'Obiettivo follower' }, style: { fontFamily: 'Inter Variable, system-ui, sans-serif', fontSize: 22, color: '#ffffff', fill: '#ffffff22', radius: 12, gradient: { type: 'linear', angle: 90, stops: [{ color: '#7c5cff', at: 0 }, { color: '#22d3ee', at: 1 }] } } });
    case 'custom':
      return layer('custom', { name: 'Codice personalizzato', ...base, w: 600, h: 300, custom: { html: '<div id="box">{{title}}</div>', css: '#box{font:800 48px system-ui;color:#fff;display:grid;place-items:center;height:100vh}', js: "StreamForge.on('event', (e) => { document.getElementById('box').textContent = e.displayName + ' · ' + e.type; });", fields: { title: { type: 'text', label: 'Titolo', value: 'Ciao!' } }, compat: 'none', allowNetwork: [] } });
    case 'group':
      return layer('group', { name: 'Gruppo', ...base, children: [] });
  }
}

export function useDocHistory(initial: OverlayDoc) {
  const [doc, setDocState] = useState(initial);
  const past = useRef<OverlayDoc[]>([]);
  const future = useRef<OverlayDoc[]>([]);
  const [, force] = useState(0);
  const set = useCallback((next: OverlayDoc | ((d: OverlayDoc) => OverlayDoc), record = true) => {
    setDocState((cur) => {
      const n = typeof next === 'function' ? next(cur) : next;
      if (record && n !== cur) {
        past.current.push(cur);
        if (past.current.length > 100) past.current.shift();
        future.current = [];
      }
      return n;
    });
    force((x) => x + 1);
  }, []);
  const undo = useCallback(() => {
    setDocState((cur) => {
      const p = past.current.pop();
      if (!p) return cur;
      future.current.push(cur);
      return p;
    });
    force((x) => x + 1);
  }, []);
  const redo = useCallback(() => {
    setDocState((cur) => {
      const f = future.current.pop();
      if (!f) return cur;
      past.current.push(cur);
      return f;
    });
    force((x) => x + 1);
  }, []);
  return { doc, set, undo, redo, canUndo: past.current.length > 0, canRedo: future.current.length > 0, reset: (d: OverlayDoc) => { past.current = []; future.current = []; setDocState(d); } };
}

export interface Guide {
  axis: 'x' | 'y';
  at: number;
}

/** Snapping a bordi/centri della tela e degli altri livelli (soglia in px della tela). */
export function snap(box: { x: number; y: number; w: number; h: number }, others: { x: number; y: number; w: number; h: number }[], canvas: { w: number; h: number }, threshold: number): { x: number; y: number; guides: Guide[] } {
  const xs = [0, canvas.w / 2, canvas.w, ...others.flatMap((o) => [o.x, o.x + o.w / 2, o.x + o.w])];
  const ys = [0, canvas.h / 2, canvas.h, ...others.flatMap((o) => [o.y, o.y + o.h / 2, o.y + o.h])];
  const guides: Guide[] = [];
  let { x, y } = box;
  let best = threshold + 1;
  for (const target of xs) {
    for (const off of [0, box.w / 2, box.w]) {
      const d = Math.abs(box.x + off - target);
      if (d < best && d <= threshold) {
        best = d;
        x = target - off;
        guides[0] = { axis: 'x', at: target };
      }
    }
  }
  best = threshold + 1;
  for (const target of ys) {
    for (const off of [0, box.h / 2, box.h]) {
      const d = Math.abs(box.y + off - target);
      if (d < best && d <= threshold) {
        best = d;
        y = target - off;
        guides[1] = { axis: 'y', at: target };
      }
    }
  }
  return { x, y, guides: guides.filter(Boolean) };
}
