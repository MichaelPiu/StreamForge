import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { Play } from 'lucide-react';
import type { Keyframe, Layer, OverlayDoc } from '@streamforge/shared';
import { Button, cx } from '../../components/ui.tsx';

// Timeline delle animazioni (M5): una traccia per livello con ingresso, permanenza, uscita e fotogrammi
// chiave. Trascinare la barra d'ingresso cambia il ritardo, il bordo destro la durata; trascinare un
// rombo sposta il fotogramma. Passo di 50 ms (Alt = 1 ms). Nessuno stato proprio: modifica il documento.

interface Row {
  l: Layer;
  depth: number;
}

type Drag =
  | { kind: 'delay'; id: string; startX: number; orig: number }
  | { kind: 'duration'; id: string; startX: number; orig: number }
  | { kind: 'kf'; id: string; index: number; startX: number; orig: number };

const flatten = (ls: Layer[], depth = 0, out: Row[] = []): Row[] => {
  for (const l of ls) {
    out.push({ l, depth });
    if (l.children) flatten(l.children, depth + 1, out);
  }
  return out;
};

export function Timeline({ doc, sel, onSel, onPatch, onPlay }: { doc: OverlayDoc; sel: string[]; onSel: (id: string) => void; onPatch: (id: string, p: Partial<Layer>) => void; onPlay: () => void }) {
  const rows = useMemo(() => flatten(doc.layers).filter((r) => r.l.kind !== 'audio'), [doc.layers]);
  const total = useMemo(() => {
    let m = 3000;
    for (const { l } of rows) {
      m = Math.max(m, l.anim.enter.delayMs + l.anim.enter.durationMs + 500, ...(l.keyframes ?? []).map((k) => k.at + 500));
      if (l.bind.show === 'event') m = Math.max(m, doc.alertDurationMs + l.anim.exit.durationMs + 200);
    }
    return Math.ceil(m / 1000) * 1000;
  }, [rows, doc.alertDurationMs]);
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [head, setHead] = useState<number | null>(null);
  const pct = (ms: number) => `${Math.max(0, Math.min(100, (ms / total) * 100))}%`;
  const msPerPx = () => total / Math.max(1, track.current?.getBoundingClientRect().width ?? 1);

  const start = (e: RPointerEvent, d: Drag) => {
    e.stopPropagation();
    drag.current = d;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const move = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const step = e.altKey ? 1 : 50;
    const v = Math.max(0, Math.round((d.orig + (e.clientX - d.startX) * msPerPx()) / step) * step);
    const l = rows.find((r) => r.l.id === d.id)?.l;
    if (!l) return;
    if (d.kind === 'delay') onPatch(l.id, { anim: { ...l.anim, enter: { ...l.anim.enter, delayMs: Math.min(20_000, v) } } });
    else if (d.kind === 'duration') onPatch(l.id, { anim: { ...l.anim, enter: { ...l.anim.enter, durationMs: Math.min(20_000, Math.max(50, v)) } } });
    else {
      const kfs = [...(l.keyframes ?? [])];
      const k = kfs[d.index];
      if (!k || kfs.some((x, i) => i !== d.index && x.at === v)) return;
      kfs[d.index] = { ...k, at: Math.min(60_000, v) } as Keyframe;
      onPatch(l.id, { keyframes: kfs });
    }
  };
  const end = () => {
    const d = drag.current;
    drag.current = null;
    // Riordina i fotogrammi alla fine del trascinamento (durante resta stabile l'indice).
    if (d?.kind === 'kf') {
      const l = rows.find((r) => r.l.id === d.id)?.l;
      if (l?.keyframes) onPatch(l.id, { keyframes: [...l.keyframes].sort((a, b) => a.at - b.at) });
    }
  };

  // Testina: scorre durante la riproduzione dell'anteprima live.
  useEffect(() => {
    if (head === null) return;
    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const t = now - t0;
      if (t > total) return setHead(null);
      setHead(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // Si riavvia solo quando parte una nuova riproduzione.
  }, [head === null]);

  const ticks = Array.from({ length: total / 500 + 1 }, (_, i) => i * 500);

  return (
    <div className="text-[11px]" onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
      <div className="mb-2 flex items-center gap-2">
        <Button
          variant="secondary"
          onClick={() => {
            onPlay();
            setHead(0);
          }}
        >
          <Play className="size-3.5" /> Riproduci dall’inizio
        </Button>
        <span className="text-faint">Ingresso: trascina per il ritardo, il bordo destro per la durata · ◆ fotogrammi chiave · Alt = passo di 1 ms</span>
      </div>
      <div className="grid grid-cols-[150px_1fr] gap-x-2">
        <div />
        <div ref={track} className="relative h-5 border-b border-line">
          {ticks.map((t) => (
            <span key={t} className="absolute top-0 -translate-x-1/2 text-[10px] text-faint" style={{ left: pct(t) }}>
              {t % 1000 === 0 ? `${t / 1000}s` : '·'}
            </span>
          ))}
        </div>
        {rows.map(({ l, depth }) => {
          const en = l.anim.enter;
          const loopOn = l.anim.loop.preset !== 'none';
          const enterEnd = en.delayMs + en.durationMs;
          const exitAt = l.bind.show === 'event' ? doc.alertDurationMs : null;
          return (
            <div key={l.id} className="contents">
              <button className={cx('truncate py-1 text-left', sel.includes(l.id) ? 'text-ink' : 'text-muted')} style={{ paddingLeft: depth * 10 }} onClick={() => onSel(l.id)} title={l.name}>
                {l.name}
              </button>
              <div className={cx('relative my-0.5 h-6 rounded', sel.includes(l.id) ? 'bg-violet/10' : 'bg-white/[0.02]')} onClick={() => onSel(l.id)}>
                {loopOn && <div className="absolute inset-y-1.5 rounded-sm bg-[repeating-linear-gradient(45deg,#ffffff18_0_4px,transparent_4px_8px)]" style={{ left: pct(enterEnd), right: exitAt !== null ? `calc(100% - ${pct(exitAt)})` : 0 }} title={`Permanenza: ${l.anim.loop.preset}`} />}
                {en.preset !== 'none' && (
                  <div className="absolute inset-y-1 cursor-grab rounded bg-violet/70" style={{ left: pct(en.delayMs), width: pct(en.durationMs) }} title={`Ingresso ${en.preset}: ritardo ${en.delayMs} ms, durata ${en.durationMs} ms`} onPointerDown={(e) => start(e, { kind: 'delay', id: l.id, startX: e.clientX, orig: en.delayMs })}>
                    <span className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize rounded-r bg-white/60" onPointerDown={(e) => start(e, { kind: 'duration', id: l.id, startX: e.clientX, orig: en.durationMs })} />
                  </div>
                )}
                {exitAt !== null && l.anim.exit.preset !== 'none' && <div className="absolute inset-y-1 rounded bg-cyan/50" style={{ left: pct(exitAt), width: pct(l.anim.exit.durationMs) }} title={`Uscita ${l.anim.exit.preset} (alla fine dell’alert, ${doc.alertDurationMs} ms)`} />}
                {head !== null && <div className="pointer-events-none absolute inset-y-0 w-px bg-rose-400" style={{ left: pct(head) }} />}
                {(l.keyframes ?? []).map((k, i) => (
                  <span key={i} className="absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rotate-45 cursor-ew-resize border border-white bg-amber-400" style={{ left: pct(k.at) }} title={`${k.at} ms`} onPointerDown={(e) => start(e, { kind: 'kf', id: l.id, index: i, startX: e.clientX, orig: k.at })} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      {head !== null && <div className="mt-1 text-faint">Riproduzione: {(head / 1000).toFixed(1)} s</div>}
    </div>
  );
}
