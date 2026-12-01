import { memo } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { CircleDot, Flag, Zap } from 'lucide-react';
import type { TraceEntry } from '@streamforge/shared';
import { cx } from '../../components/ui.tsx';

/** Dati visivi di un nodo: il contenuto logico resta nel grafo di `@streamforge/shared`. */
export type FlowNodeData = {
  label: string;
  summary: string;
  category: string;
  /** Porte di uscita oltre a "next" (contenitori). */
  ports: ('body' | 'then' | 'else')[];
  enabled: boolean;
  unavailable: string | null;
  breakpoint: boolean;
  /** Esito dell'ultima prova o sessione di debug. */
  trace: Pick<TraceEntry, 'outcome' | 'ms' | 'error' | 'n'> | null;
  paused: boolean;
  issue: string | null;
};

export type StartData = { name: string; info: string; issue: string | null };
export type TriggerData = { label: string; summary: string; enabled: boolean; issue: string | null };

export type SubFlowNode = Node<FlowNodeData, 'sub'>;
export type StartFlowNode = Node<StartData, 'start'>;
export type TriggerFlowNode = Node<TriggerData, 'trigger'>;
export type AnyFlowNode = SubFlowNode | StartFlowNode | TriggerFlowNode;

const PORT_LABEL: Record<string, string> = { body: 'corpo', then: 'allora', else: 'altrimenti' };
/** Colore della categoria: una tinta per gruppo, per leggere il grafo a colpo d'occhio. */
const CATEGORY_TONE: Record<string, string> = {
  Logica: 'border-l-violet',
  Variabili: 'border-l-cyan',
  Azioni: 'border-l-blue',
  Code: 'border-l-blue',
  Chat: 'border-l-ok',
  Moderazione: 'border-l-warn',
  Twitch: 'border-l-violet-soft',
  'OBS Studio': 'border-l-ink',
  Overlay: 'border-l-cyan',
  'Effetti interattivi': 'border-l-cyan',
  Rete: 'border-l-warn',
  File: 'border-l-muted',
};

const handle = 'size-2.5! border-2! border-surface! bg-violet-soft!';

function SubNodeView({ data, selected }: NodeProps<SubFlowNode>) {
  const t = data.trace;
  return (
    <div
      className={cx(
        'w-56 rounded-lg border border-l-4 bg-surface text-left shadow-lg transition',
        CATEGORY_TONE[data.category] ?? 'border-l-faint',
        data.issue ? 'border-bad' : selected ? 'border-violet' : 'border-line-strong',
        !data.enabled && 'opacity-55',
        data.paused && 'ring-2 ring-warn ring-offset-2 ring-offset-bg',
      )}
      title={data.issue ?? data.unavailable ?? undefined}
    >
      <Handle type="target" position={Position.Top} id="in" className={handle} />
      <div className="flex items-start gap-1.5 px-2.5 pt-2">
        {data.breakpoint && <CircleDot className="mt-0.5 size-3.5 shrink-0 text-bad" aria-label="Punto di interruzione" />}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium text-ink">{data.label}</div>
          <div className="truncate text-[10.5px] text-faint">{data.category}</div>
        </div>
        {t && (
          <span className={cx('rounded px-1 text-[10px] font-medium', t.outcome === 'error' ? 'bg-bad/15 text-bad' : t.outcome === 'caught' ? 'bg-warn/15 text-warn' : t.outcome === 'simulated' ? 'bg-cyan/15 text-cyan' : 'bg-ok/15 text-ok')} title={t.outcome === 'simulated' ? 'Non eseguito: prova simulata' : t.error}>
            {t.outcome === 'error' ? 'errore' : t.outcome === 'caught' ? 'intercettato' : t.outcome === 'simulated' ? 'simulato' : `${t.n ? `${t.n}× · ` : ''}${t.ms} ms`}
          </span>
        )}
      </div>
      <div className="min-h-4 truncate px-2.5 pb-2 font-mono text-[10.5px] text-muted">{data.summary || ' '}</div>
      {(data.unavailable || !data.enabled) && (
        <div className="border-t border-line px-2.5 py-1 text-[10px] text-warn">{!data.enabled ? 'disattivata' : data.unavailable}</div>
      )}
      <Handle type="source" position={Position.Bottom} id="next" className={handle} />
      {data.ports.map((p, i) => (
        <div key={p} className="absolute -right-1 text-[9.5px] text-faint" style={{ top: 42 + i * 18 }}>
          <span className="absolute right-3 -top-1.5 whitespace-nowrap">{PORT_LABEL[p]}</span>
          <Handle type="source" position={Position.Right} id={p} className={cx(handle, p === 'else' ? 'bg-warn!' : 'bg-cyan!')} style={{ top: 0 }} />
        </div>
      ))}
    </div>
  );
}

function StartNodeView({ data, selected }: NodeProps<StartFlowNode>) {
  return (
    <div className={cx('w-56 rounded-xl border bg-gradient-to-b from-violet/25 to-surface px-3 py-2.5 shadow-lg', data.issue ? 'border-bad' : selected ? 'border-violet' : 'border-violet/50')}>
      <Handle type="target" position={Position.Left} id="trigger" className={handle} />
      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
        <Flag className="size-3.5 text-violet-soft" /> {data.name || 'Azione'}
      </div>
      <div className="mt-0.5 truncate text-[10.5px] text-muted">{data.info}</div>
      <Handle type="source" position={Position.Bottom} id="next" className={handle} />
    </div>
  );
}

function TriggerNodeView({ data, selected }: NodeProps<TriggerFlowNode>) {
  return (
    <div className={cx('w-52 rounded-full border bg-surface px-3 py-1.5 shadow', data.issue ? 'border-bad' : selected ? 'border-cyan' : 'border-cyan/40', !data.enabled && 'opacity-55')} title={data.issue ?? undefined}>
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink">
        <Zap className="size-3.5 shrink-0 text-cyan" />
        <span className="truncate">{data.label}</span>
      </div>
      {data.summary && <div className="truncate pl-5 text-[10px] text-faint">{data.summary}</div>}
      <Handle type="source" position={Position.Right} id="trigger" className={cx(handle, 'bg-cyan!')} />
    </div>
  );
}

export const NODE_TYPES = { sub: memo(SubNodeView), start: memo(StartNodeView), trigger: memo(TriggerNodeView) };
