import { useQuery } from '@tanstack/react-query';
import { Plug } from 'lucide-react';
import type { IntegrationDto } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { Badge, Card, Empty, PageHeader } from '../components/ui.tsx';

const PLANNED = [
  ['Twitch', 'EventSub WebSocket, chat, moderazione'],
  ['OBS Studio', 'obs-websocket v5: scene, sorgenti, audio'],
  ['YouTube', 'Live chat (streamList), Super Chat, membership'],
  ['StreamElements', 'Tip in tempo reale (Astro)'],
  ['Streamlabs', 'Donazioni (Socket API)'],
  ['Kick', 'API ufficiale; eventi via webhook (serve un tunnel)'],
  ['Meld Studio', 'Tramite Desktop Bridge (da approvare)'],
];

export function IntegrationsPage() {
  const q = useQuery({ queryKey: ['integrations'], queryFn: () => api.get<IntegrationDto[]>('/api/v1/integrations') });
  return (
    <>
      <PageHeader title="Integrazioni" description="Le piattaforme si collegano tramite il registro delle integrazioni, senza modificare il Core." />
      {q.data && q.data.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {q.data.map((i) => (
            <Card key={i.id} title={i.name} description={i.statusDetail ?? undefined} action={<Badge tone={i.status === 'connected' ? 'ok' : i.status === 'error' ? 'bad' : 'neutral'}>{i.status}</Badge>} />
          ))}
        </div>
      ) : (
        <Empty icon={<Plug className="size-6" />} title="Nessuna integrazione installata">
          Questa versione (Sprint 1) contiene solo le fondamenta: nessuna integrazione è ancora disponibile, e nessuna viene simulata.
        </Empty>
      )}
      <Card className="mt-6" title="In programma" description="Ogni integrazione sarà dichiarata disponibile solo dopo un test reale.">
        <ul className="divide-y divide-line/60 text-sm">
          {PLANNED.map(([name, desc]) => (
            <li key={name} className="flex items-center justify-between gap-4 py-2.5">
              <div>
                <div className="font-medium">{name}</div>
                <div className="text-[13px] text-muted">{desc}</div>
              </div>
              <Badge>non disponibile</Badge>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}
