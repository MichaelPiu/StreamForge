import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignStartHorizontal, AlignStartVertical, ArrowDown, ArrowLeft, ArrowUp, Box, ClipboardPaste, Code2, Copy, Eye, EyeOff, Film, Group as GroupIcon, Image as ImageIcon, Layers, Link2, Lock, Music, Play, Redo2, Save, Shapes, Sparkles, Trash2, Type, Undo2, Ungroup, Unlock, Volume2, Wand2, Gauge,
} from 'lucide-react';
import type { Layer, LayerKind, OverlayDoc, OverlayDto } from '@streamforge/shared';
import { ASPECTS, SAMPLE_EVENTS, unlockAudio } from '@streamforge/overlay-runtime';
import { api } from '../../lib/api.ts';
import { useLiveData } from '../../lib/live-context.ts';
import { Badge, Button, Card, Select, cx, useToast } from '../../components/ui.tsx';
import { OverlayPreview, type PreviewHandle } from '../../components/OverlayPreview.tsx';
import { useRun } from '../../components/forms.tsx';
import { Properties } from './Properties.tsx';
import { Timeline } from './Timeline.tsx';
import { absOffset, cloneLayer, findPath, mapLayers, newLayer, snap, useDocHistory, type Guide } from './editor-model.ts';

interface OverlayInfo {
  id: string;
  name: string;
  mode: string;
  revision: number;
  doc: OverlayDoc | null;
  previewToken: string;
}

const ADD: { kind: LayerKind; label: string; icon: typeof Type }[] = [
  { kind: 'text', label: 'Testo', icon: Type },
  { kind: 'shape', label: 'Forma', icon: Shapes },
  { kind: 'image', label: 'Immagine', icon: ImageIcon },
  { kind: 'video', label: 'Video', icon: Film },
  { kind: 'audio', label: 'Audio', icon: Music },
  { kind: 'svg', label: 'SVG', icon: Wand2 },
  { kind: 'particles', label: 'Particelle', icon: Sparkles },
  { kind: 'widget', label: 'Widget', icon: Gauge },
  { kind: 'custom', label: 'Codice', icon: Code2 },
];

const TESTS: [string, string][] = [
  ['follow', 'Follower'],
  ['sub', 'Abbonamento'],
  ['resub', 'Rinnovo'],
  ['gift_sub', 'Regalo'],
  ['donation', 'Donazione'],
  ['bits', 'Bits'],
  ['superchat', 'Super Chat'],
  ['raid', 'Raid'],
  ['channel_points', 'Punti canale'],
  ['chat_message', 'Chat'],
  ['custom', 'Personalizzato'],
];

let clipboard: Layer[] = [];

type Drag =
  | { kind: 'move'; ids: string[]; start: { x: number; y: number }; orig: Map<string, { x: number; y: number }>; before: OverlayDoc }
  | { kind: 'resize'; id: string; handle: string; start: { x: number; y: number }; orig: Layer; before: OverlayDoc }
  | { kind: 'rotate'; id: string; center: { x: number; y: number }; before: OverlayDoc };

function LayerTree({ layers, sel, onSel, onPatch, depth = 0 }: { layers: Layer[]; sel: string[]; onSel: (id: string, add: boolean) => void; onPatch: (id: string, p: Partial<Layer>) => void; depth?: number }) {
  return (
    <>
      {[...layers].reverse().map((l) => (
        <div key={l.id}>
          <div className={cx('flex items-center gap-1.5 rounded-md py-1 pr-1 text-[13px]', sel.includes(l.id) ? 'bg-violet/15 text-ink' : 'text-muted hover:bg-white/[0.03]')} style={{ paddingLeft: 6 + depth * 14 }}>
            <button className="min-w-0 flex-1 truncate text-left" onClick={(e) => onSel(l.id, e.shiftKey || e.metaKey || e.ctrlKey)}>
              {l.kind === 'group' ? '▾ ' : ''}
              {l.name}
              {l.bind.show === 'event' && <span className="ml-1 text-[10px] text-cyan">alert</span>}
            </button>
            <button className="p-0.5 text-faint hover:text-ink" onClick={() => onPatch(l.id, { visible: !l.visible })} aria-label={l.visible ? 'Nascondi' : 'Mostra'}>
              {l.visible ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
            </button>
            <button className="p-0.5 text-faint hover:text-ink" onClick={() => onPatch(l.id, { locked: !l.locked })} aria-label={l.locked ? 'Sblocca' : 'Blocca'}>
              {l.locked ? <Lock className="size-3.5" /> : <Unlock className="size-3.5" />}
            </button>
          </div>
          {l.children && <LayerTree layers={l.children} sel={sel} onSel={onSel} onPatch={onPatch} depth={depth + 1} />}
        </div>
      ))}
    </>
  );
}

export function StudioEditor({ id }: { id: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { navigate } = useLiveData();
  const info = useQuery({ queryKey: ['studio', 'overlay', id], queryFn: () => api.get<OverlayInfo>(`/api/v1/studio/overlays/${id}`), refetchOnWindowFocus: false });
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  if (info.isPending) return <div className="text-sm text-muted">Caricamento…</div>;
  if (info.isError || !info.data) return <div className="text-sm text-bad">Overlay non trovato.</div>;
  if (!info.data.doc)
    return (
      <Card title={info.data.name} description="Questo overlay è di tipo “Eventi” (0.1.0) o “Effetti”: non ha un documento da modificare.">
        <Button onClick={() => navigate('/overlays')}>Gestisci URL</Button>
      </Card>
    );
  return <Editor key={`${id}-${info.data.revision}`} info={info.data} url={overlays.data?.find((o) => o.id === id)?.url ?? null} onSaved={() => void qc.invalidateQueries({ queryKey: ['overlays'] })} onBack={() => navigate('/studio')} toast={toast} />;
}

function Editor({ info, url, onSaved, onBack, toast }: { info: OverlayInfo; url: string | null; onSaved: () => void; onBack: () => void; toast: ReturnType<typeof useToast> }) {
  const h = useDocHistory(info.doc!);
  const doc = h.doc;
  const [sel, setSel] = useState<string[]>([]);
  const [revision, setRevision] = useState(info.revision);
  const [dirty, setDirty] = useState(false);
  const [view, setView] = useState<'edit' | 'live'>('edit');
  const [replay, setReplay] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [guides, setGuides] = useState<Guide[]>([]);
  const [audioOn, setAudioOn] = useState(false);
  const { run, busy } = useRun();
  const stageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const live = useRef<PreviewHandle | null>(null);
  const [scale, setScale] = useState(0.4);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScale(el.clientWidth / doc.width));
    ro.observe(el);
    setScale(el.clientWidth / doc.width);
    return () => ro.disconnect();
  }, [doc.width, view, zoom]);

  const update = useCallback((fn: (d: OverlayDoc) => OverlayDoc, record = true) => {
    h.set(fn, record);
    setDirty(true);
  }, [h]);

  const patchLayer = useCallback((lid: string, p: Partial<Layer>, record = true) => update((d) => ({ ...d, layers: mapLayers(d.layers, (l) => (l.id === lid ? { ...l, ...p } : l)) }), record), [update]);
  const selected = useMemo(() => (sel.length === 1 ? (findPath(doc.layers, sel[0]!)?.at(-1) ?? null) : null), [sel, doc]);

  const save = async () => {
    const r = await run('save', () => api.put<{ revision: number }>(`/api/v1/studio/overlays/${info.id}/doc`, { doc, revision }), 'Salvato: le Browser Source collegate si aggiornano subito');
    if (r) {
      setRevision(r.revision);
      setDirty(false);
      onSaved();
    }
  };

  // --- Operazioni ---------------------------------------------------------------
  const add = (kind: LayerKind) => {
    const l = newLayer(kind, doc);
    update((d) => ({ ...d, layers: [...d.layers, l] }));
    setSel([l.id]);
  };
  const remove = () => {
    if (!sel.length) return;
    update((d) => ({ ...d, layers: mapLayers(d.layers, (l) => (sel.includes(l.id) ? null : l)) }));
    setSel([]);
  };
  const duplicate = () => {
    const copies: Layer[] = [];
    update((d) => ({
      ...d,
      layers: d.layers.flatMap((l) => {
        if (!sel.includes(l.id)) return [l];
        const c = { ...cloneLayer(l), name: `${l.name} (copia)`, x: l.x + 24, y: l.y + 24 };
        copies.push(c);
        return [l, c];
      }),
    }));
    setSel(copies.map((c) => c.id));
  };
  const copy = () => {
    clipboard = doc.layers.filter((l) => sel.includes(l.id)).map((l) => structuredClone(l));
    try {
      void navigator.clipboard?.writeText(JSON.stringify({ streamforgeLayers: clipboard }));
    } catch {
      /* appunti del sistema non disponibili: resta quello interno */
    }
    toast('ok', `${clipboard.length} livelli copiati`);
  };
  const paste = async () => {
    let list = clipboard;
    try {
      const t = await navigator.clipboard?.readText();
      const parsed = t ? (JSON.parse(t) as { streamforgeLayers?: Layer[] }) : null;
      if (parsed?.streamforgeLayers?.length) list = parsed.streamforgeLayers;
    } catch {
      /* usa gli appunti interni */
    }
    if (!list.length) return;
    const copies = list.map((l) => ({ ...cloneLayer(l), x: l.x + 30, y: l.y + 30 }));
    update((d) => ({ ...d, layers: [...d.layers, ...copies] }));
    setSel(copies.map((c) => c.id));
  };
  const reorder = (dir: 1 | -1) => {
    if (sel.length !== 1) return;
    update((d) => {
      const move = (ls: Layer[]): Layer[] => {
        const i = ls.findIndex((l) => l.id === sel[0]);
        if (i >= 0) {
          const j = Math.min(Math.max(i + dir, 0), ls.length - 1);
          const c = [...ls];
          [c[i], c[j]] = [c[j]!, c[i]!];
          return c;
        }
        return ls.map((l) => (l.children ? { ...l, children: move(l.children) } : l));
      };
      return { ...d, layers: move(d.layers) };
    });
  };
  const groupSel = () => {
    const items = doc.layers.filter((l) => sel.includes(l.id));
    if (items.length < 2) return;
    const x = Math.min(...items.map((l) => l.x));
    const y = Math.min(...items.map((l) => l.y));
    const w = Math.max(...items.map((l) => l.x + l.w)) - x;
    const hh = Math.max(...items.map((l) => l.y + l.h)) - y;
    const g = { ...newLayer('group', doc), x, y, w, h: hh, children: items.map((l) => ({ ...l, x: l.x - x, y: l.y - y })) };
    const firstIdx = doc.layers.findIndex((l) => sel.includes(l.id));
    update((d) => {
      const rest = d.layers.filter((l) => !sel.includes(l.id));
      rest.splice(Math.min(firstIdx, rest.length), 0, g);
      return { ...d, layers: rest };
    });
    setSel([g.id]);
  };
  const ungroup = () => {
    const g = doc.layers.find((l) => l.id === sel[0] && l.kind === 'group');
    if (!g) return;
    update((d) => ({ ...d, layers: d.layers.flatMap((l) => (l.id === g.id ? (l.children ?? []).map((c) => ({ ...c, x: c.x + g.x, y: c.y + g.y })) : [l])) }));
    setSel((g.children ?? []).map((c) => c.id));
  };
  const align = (how: 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom') => {
    const items = sel.map((s) => findPath(doc.layers, s)?.at(-1)).filter((l): l is Layer => !!l);
    if (!items.length) return;
    const bounds = items.length > 1 ? { x: Math.min(...items.map((l) => l.x)), y: Math.min(...items.map((l) => l.y)), r: Math.max(...items.map((l) => l.x + l.w)), b: Math.max(...items.map((l) => l.y + l.h)) } : { x: 0, y: 0, r: doc.width, b: doc.height };
    update((d) => ({
      ...d,
      layers: mapLayers(d.layers, (l) => {
        if (!sel.includes(l.id)) return l;
        const off = items.length === 1 ? absOffset(d.layers, l.id) : { x: 0, y: 0 };
        switch (how) {
          case 'left':
            return { ...l, x: bounds.x - off.x };
          case 'right':
            return { ...l, x: bounds.r - l.w - off.x };
          case 'hcenter':
            return { ...l, x: (bounds.x + bounds.r) / 2 - l.w / 2 - off.x };
          case 'top':
            return { ...l, y: bounds.y - off.y };
          case 'bottom':
            return { ...l, y: bounds.b - l.h - off.y };
          default:
            return { ...l, y: (bounds.y + bounds.b) / 2 - l.h / 2 - off.y };
        }
      }),
    }));
  };
  const setAspect = (a: '16:9' | '9:16' | '1:1') => update((d) => ({ ...d, ...ASPECTS[a] }));

  // --- Tastiera -------------------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input,textarea,select,[contenteditable]')) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) h.redo();
        else h.undo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        h.redo();
      } else if (mod && e.key.toLowerCase() === 'c') copy();
      else if (mod && e.key.toLowerCase() === 'v') void paste();
      else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        duplicate();
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      } else if (e.key === 'Delete' || e.key === 'Backspace') remove();
      else if (e.key.startsWith('Arrow') && sel.length) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        update((d) => ({ ...d, layers: mapLayers(d.layers, (l) => (sel.includes(l.id) && !l.locked ? { ...l, x: l.x + dx, y: l.y + dy } : l)) }));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // --- Puntatore: selezione, spostamento, ridimensionamento, rotazione ------------
  const toCanvas = (e: { clientX: number; clientY: number }) => {
    const r = stageRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  };
  const hit = (p: { x: number; y: number }): string | null => {
    const visit = (ls: Layer[], ox: number, oy: number): string | null => {
      for (const l of [...ls].reverse()) {
        if (!l.visible) continue;
        const x = ox + l.x;
        const y = oy + l.y;
        if (p.x >= x && p.x <= x + l.w && p.y >= y && p.y <= y + l.h) return l.id;
      }
      return null;
    };
    return visit(doc.layers, 0, 0);
  };
  const onDown = (e: RPointerEvent) => {
    if (view !== 'edit' || e.button !== 0) return;
    const p = toCanvas(e);
    const id = hit(p);
    if (!id) {
      setSel([]);
      return;
    }
    const next = e.shiftKey ? (sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id]) : sel.includes(id) ? sel : [id];
    setSel(next);
    const movable = next.filter((s) => !findPath(doc.layers, s)?.at(-1)?.locked);
    if (!movable.length) return;
    const orig = new Map(movable.map((s) => {
      const l = findPath(doc.layers, s)!.at(-1)!;
      return [s, { x: l.x, y: l.y }];
    }));
    drag.current = { kind: 'move', ids: movable, start: p, orig, before: doc };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const p = toCanvas(e);
    if (d.kind === 'move') {
      let dx = p.x - d.start.x;
      let dy = p.y - d.start.y;
      if (d.ids.length === 1 && !e.altKey) {
        const l = findPath(d.before.layers, d.ids[0]!)!.at(-1)!;
        const off = absOffset(d.before.layers, l.id);
        const others = d.before.layers.filter((x) => x.id !== l.id).map((x) => ({ x: x.x, y: x.y, w: x.w, h: x.h }));
        const s = snap({ x: off.x + d.orig.get(l.id)!.x + dx, y: off.y + d.orig.get(l.id)!.y + dy, w: l.w, h: l.h }, others, { w: doc.width, h: doc.height }, 8 / scale);
        dx = s.x - off.x - d.orig.get(l.id)!.x;
        dy = s.y - off.y - d.orig.get(l.id)!.y;
        setGuides(s.guides);
      }
      h.set((cur) => ({ ...cur, layers: mapLayers(cur.layers, (l) => (d.orig.has(l.id) ? { ...l, x: Math.round(d.orig.get(l.id)!.x + dx), y: Math.round(d.orig.get(l.id)!.y + dy) } : l)) }), false);
    } else if (d.kind === 'resize') {
      const o = d.orig;
      const dx = p.x - d.start.x;
      const dy = p.y - d.start.y;
      let { x, y, w, h: hh } = o;
      if (d.handle.includes('e')) w = Math.max(4, o.w + dx);
      if (d.handle.includes('s')) hh = Math.max(4, o.h + dy);
      if (d.handle.includes('w')) {
        w = Math.max(4, o.w - dx);
        x = o.x + (o.w - w);
      }
      if (d.handle.includes('n')) {
        hh = Math.max(4, o.h - dy);
        y = o.y + (o.h - hh);
      }
      if (e.shiftKey && d.handle.length === 2) {
        const r = o.w / o.h;
        if (w / hh > r) w = hh * r;
        else hh = w / r;
      }
      h.set((cur) => ({ ...cur, layers: mapLayers(cur.layers, (l) => (l.id === d.id ? { ...l, x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(hh) } : l)) }), false);
    } else {
      let deg = (Math.atan2(p.y - d.center.y, p.x - d.center.x) * 180) / Math.PI + 90;
      if (e.shiftKey) deg = Math.round(deg / 15) * 15;
      deg = ((((deg + 180) % 360) + 360) % 360) - 180;
      h.set((cur) => ({ ...cur, layers: mapLayers(cur.layers, (l) => (l.id === d.id ? { ...l, rotation: Math.round(deg) } : l)) }), false);
    }
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    setGuides([]);
    if (!d) return;
    // Un solo passo di annullamento per l'intero trascinamento.
    const after = h.doc;
    if (after !== d.before) {
      h.set(d.before, false);
      h.set(after, true);
      setDirty(true);
    }
  };
  const startResize = (e: RPointerEvent, handle: string) => {
    e.stopPropagation();
    if (!selected || selected.locked) return;
    drag.current = { kind: 'resize', id: selected.id, handle, start: toCanvas(e), orig: selected, before: doc };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const startRotate = (e: RPointerEvent) => {
    e.stopPropagation();
    if (!selected || selected.locked) return;
    const off = absOffset(doc.layers, selected.id);
    drag.current = { kind: 'rotate', id: selected.id, center: { x: off.x + selected.x + selected.w / 2, y: off.y + selected.y + selected.h / 2 }, before: doc };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const boxes = sel.map((s) => {
    const l = findPath(doc.layers, s)?.at(-1);
    if (!l) return null;
    const off = absOffset(doc.layers, s);
    return { l, x: (off.x + l.x) * scale, y: (off.y + l.y) * scale, w: l.w * scale, h: l.h * scale };
  });

  const test = (type: string) => {
    const e = { ...(SAMPLE_EVENTS[type] ?? SAMPLE_EVENTS.custom!), eventId: `p-${Date.now()}`, occurredAt: new Date().toISOString() };
    if (view !== 'live') setView('live');
    setTimeout(() => {
      live.current?.renderer?.feed(e);
      if (type !== 'chat_message') void live.current?.play(e);
    }, view === 'live' ? 0 : 150);
  };
  const testObs = (type: string) => {
    const e = SAMPLE_EVENTS[type] ?? SAMPLE_EVENTS.custom!;
    void run('obs', async () => {
      const r = await api.post<{ delivered: number }>(`/api/v1/studio/overlays/${info.id}/test`, { type, displayName: e.displayName ?? 'Tester', ...(e.amount ? { amount: e.amount.value, currency: e.amount.currency === 'BIT' ? 'EUR' : e.amount.currency } : {}), ...(e.message ? { message: e.message } : {}), ...(e.extra ? { extra: e.extra } : {}) });
      toast(r.delivered ? 'ok' : 'bad', r.delivered ? `Test inviato a ${r.delivered} Browser Source` : 'Nessuna Browser Source collegata a questo overlay (salva e aprila in OBS)');
    });
  };

  const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const hpos: Record<string, string> = { nw: 'left-0 top-0 cursor-nwse-resize', n: 'left-1/2 top-0 cursor-ns-resize', ne: 'left-full top-0 cursor-nesw-resize', e: 'left-full top-1/2 cursor-ew-resize', se: 'left-full top-full cursor-nwse-resize', s: 'left-1/2 top-full cursor-ns-resize', sw: 'left-0 top-full cursor-nesw-resize', w: 'left-0 top-1/2 cursor-ew-resize' };

  return (
    <div className="-mx-2">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Button variant="ghost" onClick={() => (dirty && !window.confirm('Ci sono modifiche non salvate. Uscire?') ? undefined : onBack())}>
          <ArrowLeft className="size-4" />
        </Button>
        <h1 className="mr-2 text-lg font-semibold">{info.name}</h1>
        {dirty ? <Badge tone="warn">non salvato</Badge> : <Badge tone="ok">salvato</Badge>}
        <span className="flex-1" />
        <Button variant="ghost" disabled={!h.canUndo} onClick={h.undo} aria-label="Annulla">
          <Undo2 className="size-4" />
        </Button>
        <Button variant="ghost" disabled={!h.canRedo} onClick={h.redo} aria-label="Ripeti">
          <Redo2 className="size-4" />
        </Button>
        <Select value={`${doc.width}x${doc.height}`} onChange={(e) => (e.target.value === '1920x1080' ? setAspect('16:9') : e.target.value === '1080x1920' ? setAspect('9:16') : e.target.value === '1080x1080' ? setAspect('1:1') : undefined)} className="w-48" aria-label="Formato">
          <option value="1920x1080">16:9 · 1920×1080</option>
          <option value="1080x1920">9:16 · 1080×1920</option>
          <option value="1080x1080">1:1 · 1080×1080</option>
          {!['1920x1080', '1080x1920', '1080x1080'].includes(`${doc.width}x${doc.height}`) && <option value={`${doc.width}x${doc.height}`}>{doc.width}×{doc.height}</option>}
        </Select>
        <div className="flex rounded-lg border border-line p-0.5">
          <button className={cx('rounded-md px-2.5 py-1 text-xs', view === 'edit' ? 'bg-raised' : 'text-muted')} onClick={() => setView('edit')}>
            Modifica
          </button>
          <button className={cx('rounded-md px-2.5 py-1 text-xs', view === 'live' ? 'bg-raised' : 'text-muted')} onClick={() => setView('live')}>
            Anteprima live
          </button>
        </div>
        {url && (
          <Button onClick={() => void navigator.clipboard.writeText(url).then(() => toast('ok', 'URL Browser Source copiato'), () => toast('bad', 'Copia non disponibile'))}>
            <Link2 className="size-4" /> URL OBS
          </Button>
        )}
        <Button variant="primary" loading={busy === 'save'} onClick={() => void save()}>
          <Save className="size-4" /> Salva
        </Button>
      </div>

      <div className="grid gap-3 xl:grid-cols-[220px_1fr_300px]">
        <Card className="self-start" title={<span className="flex items-center gap-1.5"><Layers className="size-4" /> Livelli</span>}>
          <div className="mb-2 grid grid-cols-3 gap-1">
            {ADD.map((a) => (
              <button key={a.kind} onClick={() => add(a.kind)} className="flex flex-col items-center gap-1 rounded-lg border border-line px-1 py-2 text-[11px] text-muted hover:border-violet/50 hover:text-ink" title={`Aggiungi ${a.label}`}>
                <a.icon className="size-4" /> {a.label}
              </button>
            ))}
          </div>
          <div className="max-h-[52vh] overflow-y-auto">
            <LayerTree layers={doc.layers} sel={sel} onSel={(lid, addSel) => setSel(addSel ? (sel.includes(lid) ? sel.filter((x) => x !== lid) : [...sel, lid]) : [lid])} onPatch={(lid, p) => patchLayer(lid, p)} />
          </div>
          <div className="mt-2 flex flex-wrap gap-1 border-t border-line pt-2">
            <Button variant="ghost" onClick={() => reorder(1)} disabled={sel.length !== 1} aria-label="Porta avanti"><ArrowUp className="size-4" /></Button>
            <Button variant="ghost" onClick={() => reorder(-1)} disabled={sel.length !== 1} aria-label="Porta indietro"><ArrowDown className="size-4" /></Button>
            <Button variant="ghost" onClick={duplicate} disabled={!sel.length} aria-label="Duplica"><Copy className="size-4" /></Button>
            <Button variant="ghost" onClick={() => void paste()} aria-label="Incolla"><ClipboardPaste className="size-4" /></Button>
            <Button variant="ghost" onClick={groupSel} disabled={sel.length < 2} aria-label="Raggruppa"><GroupIcon className="size-4" /></Button>
            <Button variant="ghost" onClick={ungroup} disabled={sel.length !== 1 || selected?.kind !== 'group'} aria-label="Separa"><Ungroup className="size-4" /></Button>
            <Button variant="ghost" className="hover:text-bad" onClick={remove} disabled={!sel.length} aria-label="Elimina"><Trash2 className="size-4" /></Button>
          </div>
        </Card>

        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center gap-1">
            {view === 'edit' && (
              <>
                {([['left', AlignStartVertical], ['hcenter', AlignCenterVertical], ['right', AlignEndVertical], ['top', AlignStartHorizontal], ['vcenter', AlignCenterHorizontal], ['bottom', AlignEndHorizontal]] as const).map(([k, I]) => (
                  <Button key={k} variant="ghost" disabled={!sel.length} onClick={() => align(k)} aria-label={`Allinea ${k}`}>
                    <I className="size-4" />
                  </Button>
                ))}
                <span className="mx-1 text-xs text-faint">Alt = senza snapping · Shift = proporzioni / 15°</span>
              </>
            )}
            <span className="flex-1" />
            <Select value={String(zoom)} onChange={(e) => setZoom(Number(e.target.value))} className="h-8 w-40 text-xs" aria-label="Dimensione anteprima">
              <option value="1">100% larghezza</option>
              <option value="0.66">66%</option>
              <option value="0.4">40% (telefono)</option>
            </Select>
          </div>
          <div className="mx-auto" style={{ width: `${zoom * 100}%`, maxWidth: doc.height > doc.width ? 520 : undefined }}>
            {view === 'edit' ? (
              <div ref={stageRef} className="relative select-none" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} style={{ touchAction: 'none' }}>
                <OverlayPreview doc={doc} mode="static" event={SAMPLE_EVENTS.donation} previewToken={info.previewToken} overlayId={info.id} className="rounded-lg border border-line" />
                <div className="pointer-events-none absolute inset-0">
                  {guides.map((g, i) => (
                    <div key={i} className="absolute bg-cyan/80" style={g.axis === 'x' ? { left: g.at * scale, top: 0, bottom: 0, width: 1 } : { top: g.at * scale, left: 0, right: 0, height: 1 }} />
                  ))}
                  {boxes.map((b) =>
                    b ? (
                      <div key={b.l.id} className="absolute border border-violet shadow-[0_0_0_1px_rgb(0_0_0/0.5)]" style={{ left: b.x, top: b.y, width: b.w, height: b.h, transform: `rotate(${b.l.rotation}deg)` }}>
                        {sel.length === 1 && !b.l.locked && (
                          <>
                            {handles.map((hd) => (
                              <span key={hd} onPointerDown={(e) => startResize(e, hd)} className={cx('pointer-events-auto absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-sm border border-violet bg-white', hpos[hd])} />
                            ))}
                            <span onPointerDown={startRotate} className="pointer-events-auto absolute top-0 left-1/2 size-3 -translate-x-1/2 -translate-y-6 cursor-grab rounded-full border border-violet bg-white" title="Ruota" />
                          </>
                        )}
                      </div>
                    ) : null,
                  )}
                </div>
              </div>
            ) : (
              <div ref={stageRef}>
                <OverlayPreview key={`live-${replay}`} doc={doc} mode="live" previewToken={info.previewToken} overlayId={info.id} audio={() => audioOn} onReady={(hh) => (live.current = hh)} className="rounded-lg border border-line" />
              </div>
            )}
          </div>
          <Card className="mt-3" title="Timeline" description="Ingresso, permanenza, uscita e fotogrammi chiave di ogni livello. «Riproduci» riavvia l’anteprima live dall’inizio.">
            <Timeline doc={doc} sel={sel} onSel={(lid) => setSel([lid])} onPatch={(lid, p) => patchLayer(lid, p)} onPlay={() => { setView('live'); setReplay((r) => r + 1); }} />
          </Card>
          <Card className="mt-3" title="Prova gli eventi" description="L’anteprima usa dati simulati. “Invia a OBS” manda l’alert solo a questo overlay, senza scriverlo nell’elenco eventi.">
            <div className="flex flex-wrap gap-1.5">
              {TESTS.map(([t, label]) => (
                <Button key={t} variant="secondary" onClick={() => test(t)}>
                  <Play className="size-3.5" /> {label}
                </Button>
              ))}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button variant={audioOn ? 'primary' : 'secondary'} onClick={() => { unlockAudio(); setAudioOn((x) => !x); }}>
                <Volume2 className="size-4" /> {audioOn ? 'Audio anteprima attivo' : 'Attiva audio anteprima'}
              </Button>
              <Select defaultValue="follow" id="obs-test" className="w-40" aria-label="Evento da inviare a OBS">
                {TESTS.map(([t, label]) => (
                  <option key={t} value={t}>
                    {label}
                  </option>
                ))}
              </Select>
              <Button loading={busy === 'obs'} onClick={() => testObs((document.getElementById('obs-test') as HTMLSelectElement).value)}>
                <Box className="size-4" /> Invia a OBS
              </Button>
              <Button loading={busy === 'skip'} onClick={() => void run('skip', async () => { const r = await api.post<{ delivered: boolean }>(`/api/v1/studio/overlays/${info.id}/control`, { op: 'skip' }); toast(r.delivered ? 'ok' : 'bad', r.delivered ? 'Alert in corso saltato nelle Browser Source' : 'Nessuna Browser Source collegata a questo overlay'); })}>
                Salta alert in OBS
              </Button>
            </div>
          </Card>
        </div>

        <Card className="max-h-[80vh] self-start overflow-y-auto" title={selected ? selected.name : sel.length > 1 ? `${sel.length} livelli` : 'Documento'}>
          <Properties layer={selected} doc={doc} onChange={(l) => patchLayer(l.id, l)} onDoc={(d) => update(() => d)} overlayId={info.id} />
        </Card>
      </div>
    </div>
  );
}
