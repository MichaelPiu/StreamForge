import { useQuery } from '@tanstack/react-query';
import { Activity, Cpu, Inbox, MemoryStick, MonitorPlay, Plug } from 'lucide-react';
import type { Diagnostics, IntegrationDto, OverlayDto, StreamEvent } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { duration } from '../lib/format.ts';
import { Button, Card, Dot, Empty, PageHeader, Stat } from '../components/ui.tsx';
import { EventRow } from '../components/EventRow.tsx';
import { TestEventForm } from '../components/TestEventForm.tsx';

export function DashboardPage() {
  const live = useLiveData();
  const diag = useQuery({ queryKey: ['diagnostics'], queryFn: () => api.get<Diagnostics>('/api/v1/system/diagnostics'), refetchInterval: 10_000 });
  const events = useQuery({ queryKey: ['events', 'recent'], queryFn: () => api.get<StreamEvent[]>('/api/v1/events?limit=12') });
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  const integrations = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<IntegrationDto[]>('/api/v1/integrations') });

  const freshIds = new Set(live.events.map((e) => e.id));
  const list = events.data ?? [];
  const stats = live.stats ?? diag.data?.deliveries;
  const overlayClients = overlays.data?.reduce((n, o) => n + (live.overlayClients[o.id] ?? o.clients), 0) ?? 0;

  return (
    <>
      <PageHeader title="Dashboard" description="Stato dell’installazione ed eventi in tempo reale." />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Memoria (RSS)" icon={<MemoryStick className="size-4" />} value={diag.data ? `${diag.data.memory.rssMb} MB` : '—'} sub={diag.data ? `heap ${diag.data.memory.heapUsedMb} MB · attivo da ${duration(diag.data.uptimeSec)}` : ' '} />
        <Stat label="CPU" icon={<Cpu className="size-4" />} value={diag.data ? `${diag.data.cpuPercent}%` : '—'} sub={diag.data ? `event loop p99 ${diag.data.eventLoopLagMs.p99} ms` : ' '} />
        <Stat label="Sorgenti overlay" icon={<MonitorPlay className="size-4" />} value={overlayClients} sub={`${overlays.data?.length ?? 0} overlay configurati`} />
        <Stat label="Consegne eventi" icon={<Inbox className="size-4" />} value={stats ? stats.done24h : '—'} sub={stats ? `${stats.pending} in coda · ${stats.dead} in errore` : ' '} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1fr_340px]">
        <Card
          title="Eventi recenti"
          description="Aggiornati in tempo reale dall’Event Bus."
          action={
            <Button variant="ghost" onClick={() => live.navigate('/events')}>
              Tutti gli eventi
            </Button>
          }
        >
          {list.length === 0 ? (
            <Empty icon={<Activity className="size-6" />} title="Ancora nessun evento">
              Invia un evento di test per verificare il percorso completo fino all’overlay in OBS.
            </Empty>
          ) : (
            <div className="-mx-2 divide-y divide-line/60">
              {list.map((e) => (
                <EventRow key={e.id} event={e} fresh={freshIds.has(e.id)} />
              ))}
            </div>
          )}
        </Card>

        <div className="space-y-6">
          <Card title="Evento di test" description="Sempre marcato come test.">
            <TestEventForm compact />
          </Card>
          <Card title="Integrazioni">
            {integrations.data && integrations.data.length > 0 ? (
              <ul className="space-y-2 text-sm">
                {integrations.data.map((i) => (
                  <li key={i.id} className="flex items-center justify-between">
                    {i.name}
                    <Dot tone={i.status === 'connected' ? 'ok' : i.status === 'error' ? 'bad' : 'neutral'} />
                  </li>
                ))}
              </ul>
            ) : (
              <div className="flex items-start gap-3 text-[13px] text-muted">
                <Plug className="mt-0.5 size-4 shrink-0 text-faint" />
                Nessuna integrazione attiva. Twitch e OBS arrivano nello Sprint 2.
              </div>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
