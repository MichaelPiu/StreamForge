import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Diagnostics, LogEntry } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { clock, duration } from '../lib/format.ts';
import { Badge, Card, PageHeader } from '../components/ui.tsx';

function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-2 text-sm">
      <dt className="text-muted">{k}</dt>
      <dd className="text-right font-medium tabular-nums">{v}</dd>
    </div>
  );
}

const LEVEL_TONE: Record<string, 'neutral' | 'warn' | 'bad' | 'cyan'> = { info: 'cyan', warn: 'warn', error: 'bad', fatal: 'bad' };

export function DiagnosticsPage() {
  const d = useQuery({ queryKey: ['diagnostics'], queryFn: () => api.get<Diagnostics>('/api/v1/system/diagnostics'), refetchInterval: 5000 });
  const logs = useQuery({ queryKey: ['logs'], queryFn: () => api.get<LogEntry[]>('/api/v1/system/logs?limit=200'), refetchInterval: 5000 });
  const sbx = useQuery({ queryKey: ['script-sandbox'], queryFn: () => api.get<{ running: boolean; pid: number | null; starts: number; kills: number; runs: number; queued: number; memoryMb: number }>('/api/v1/automation/script/status'), refetchInterval: 5000 });
  const x = d.data;
  const sb = sbx.data;
  return (
    <>
      <PageHeader title="Diagnostica" description="Consumi reali del processo, stato del database e ultimi log." />
      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Processo">
          <dl className="divide-y divide-line/60">
            <Row k="Versione" v={x?.version ?? '—'} />
            <Row k="Node.js" v={x?.node ?? '—'} />
            <Row k="Piattaforma" v={x ? `${x.platform} / ${x.arch}` : '—'} />
            <Row k="Attivo da" v={x ? duration(x.uptimeSec) : '—'} />
          </dl>
        </Card>
        <Card title="Risorse">
          <dl className="divide-y divide-line/60">
            <Row k="RSS" v={x ? `${x.memory.rssMb} MB` : '—'} />
            <Row k="Heap usato / totale" v={x ? `${x.memory.heapUsedMb} / ${x.memory.heapTotalMb} MB` : '—'} />
            <Row k="CPU (ultimi 10 s)" v={x ? `${x.cpuPercent}%` : '—'} />
            <Row k="Event loop p50 / p99" v={x ? `${x.eventLoopLagMs.p50} / ${x.eventLoopLagMs.p99} ms` : '—'} />
          </dl>
        </Card>
        <Card title="Dati">
          <dl className="divide-y divide-line/60">
            <Row k="Database" v={x ? `${x.db.sizeMb} MB (WAL ${x.db.walMb} MB)` : '—'} />
            <Row k="Migrazioni applicate" v={x?.db.schemaVersion ?? '—'} />
            <Row k="Consegne in coda / errore" v={x ? `${x.deliveries.pending} / ${x.deliveries.dead}` : '—'} />
            <Row k="Sorgenti overlay connesse" v={x?.overlays.clients ?? '—'} />
          </dl>
        </Card>
      </div>
      <Card className="mt-6" title="Sandbox degli script" description="Processo separato con QuickJS: si avvia al primo script e si ferma dopo 5 minuti di inattività.">
        <dl className="grid gap-x-8 sm:grid-cols-2">
          <Row k="Stato" v={sb ? sb.running ? <Badge tone="ok">attivo (pid {sb.pid})</Badge> : <Badge>fermo</Badge> : '—'} />
          <Row k="Esecuzioni / in coda" v={sb ? `${sb.runs} / ${sb.queued}` : '—'} />
          <Row k="Avvii / terminazioni forzate" v={sb ? `${sb.starts} / ${sb.kills}` : '—'} />
          <Row k="Limite memoria" v={sb ? `${sb.memoryMb} MB` : '—'} />
        </dl>
      </Card>
      <Card className="mt-6" title="Log recenti" description="Segreti e token sono oscurati prima della scrittura.">
        <div className="max-h-[420px] overflow-auto rounded-lg border border-line bg-bg/60 font-mono text-[12px]">
          {(logs.data ?? [])
            .slice()
            .reverse()
            .map((l, i) => (
              <div key={i} className="flex gap-3 border-b border-line/40 px-3 py-1.5 last:border-0">
                <span className="shrink-0 text-faint">{clock(l.time)}</span>
                <Badge tone={LEVEL_TONE[l.level] ?? 'neutral'} className="h-fit shrink-0 uppercase">
                  {l.level}
                </Badge>
                {l.module && <span className="shrink-0 text-violet-soft">{l.module}</span>}
                <span className="break-all text-muted">{l.msg}</span>
              </div>
            ))}
        </div>
      </Card>
    </>
  );
}
