import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, RotateCcw } from 'lucide-react';
import type { DeliveryStats, StreamEvent } from '@streamforge/shared';
import { api, ApiError } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { eventLabel, timeAgo } from '../lib/format.ts';
import { Badge, Button, Card, Empty, PageHeader, useToast } from '../components/ui.tsx';
import { EventRow } from '../components/EventRow.tsx';
import { TestEventForm } from '../components/TestEventForm.tsx';

interface Deliveries {
  stats: DeliveryStats;
  subscribers: string[];
  dead: { eventId: string; subscriber: string; attempts: number; lastError: string | null; updatedAt: number; eventType: string; platform: string }[];
}

export function EventsPage() {
  const live = useLiveData();
  const qc = useQueryClient();
  const toast = useToast();
  const events = useInfiniteQuery({
    queryKey: ['events', 'log'],
    initialPageParam: '',
    queryFn: ({ pageParam }) => api.get<StreamEvent[]>(`/api/v1/events?limit=50${pageParam ? `&before=${pageParam}` : ''}`),
    getNextPageParam: (last) => (last.length === 50 ? last[last.length - 1]!.id : undefined),
  });
  const deliveries = useQuery({ queryKey: ['deliveries'], queryFn: () => api.get<Deliveries>('/api/v1/events/deliveries'), refetchInterval: 5000 });
  const fresh = new Set(live.events.map((e) => e.id));
  const all = events.data?.pages.flat() ?? [];

  const retry = async (eventId: string, subscriber: string) => {
    try {
      await api.post('/api/v1/events/deliveries/retry', { eventId, subscriber });
      toast('ok', 'Consegna rimessa in coda');
      void qc.invalidateQueries({ queryKey: ['deliveries'] });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'restore_hold') toast('bad', 'Consegna sospesa dopo il ripristino di un backup: va prima esaminata e rilasciata da «Recupero dopo ripristino»');
      else toast('bad', e instanceof ApiError ? e.message : 'Errore');
    }
  };

  const s = deliveries.data?.stats;

  return (
    <>
      <PageHeader title="Eventi" description="Event log persistente: ogni evento è salvato prima di essere distribuito, deduplicato e consegnato con retry." />
      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <Card title="Event log" description={`${all.length} eventi caricati`}>
          {all.length === 0 ? (
            <Empty icon={<Activity className="size-6" />} title="Nessun evento registrato" />
          ) : (
            <>
              <div className="-mx-2 divide-y divide-line/60">
                {all.map((e) => (
                  <EventRow key={e.id} event={e} fresh={fresh.has(e.id)} />
                ))}
              </div>
              {events.hasNextPage && (
                <div className="mt-4 text-center">
                  <Button onClick={() => events.fetchNextPage()} loading={events.isFetchingNextPage}>
                    Carica altri
                  </Button>
                </div>
              )}
            </>
          )}
        </Card>
        <div className="space-y-6">
          <Card title="Consegne" description={deliveries.data ? `Sottoscrittori: ${deliveries.data.subscribers.join(', ')}` : undefined}>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              {[
                ['Consegnate (24 h)', s?.done24h, 'ok'],
                ['In coda', s?.pending, 'neutral'],
                ['In corso', s?.processing, 'neutral'],
                ['In errore', s?.dead, s?.dead ? 'bad' : 'neutral'],
              ].map(([label, value, tone]) => (
                <div key={label as string} className="rounded-lg border border-line bg-bg/40 p-3">
                  <dt className="text-xs text-muted">{label}</dt>
                  <dd className={`mt-1 text-lg font-semibold tabular-nums ${tone === 'bad' ? 'text-bad' : ''}`}>{value ?? '—'}</dd>
                </div>
              ))}
            </dl>
            {deliveries.data && deliveries.data.dead.length > 0 && (
              <div className="mt-4 space-y-2">
                <div className="text-xs font-medium text-muted">Consegne fallite definitivamente</div>
                {deliveries.data.dead.map((d) => (
                  <div key={`${d.eventId}/${d.subscriber}`} className="rounded-lg border border-bad/25 bg-bad/5 p-3 text-[13px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{eventLabel(d.eventType)}</span>
                      <Badge tone="bad">{d.subscriber}</Badge>
                    </div>
                    <div className="mt-1 text-faint">
                      {d.attempts} tentativi · {timeAgo(d.updatedAt)}
                    </div>
                    {d.lastError && <div className="mt-1 font-mono text-xs break-all text-bad/90">{d.lastError}</div>}
                    <Button className="mt-2 h-7 text-xs" onClick={() => retry(d.eventId, d.subscriber)}>
                      <RotateCcw className="size-3.5" /> Riprova
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
          <Card title="Evento di test">
            <TestEventForm compact />
          </Card>
        </div>
      </div>
    </>
  );
}
