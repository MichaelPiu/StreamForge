import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MessageCircle, Send } from 'lucide-react';
import type { StreamEvent } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { Badge, Button, Card, Empty, Input, PageHeader, Select } from '../components/ui.tsx';
import { useRun } from '../components/forms.tsx';

export function ChatPage() {
  const live = useLiveData();
  const history = useQuery({ queryKey: ['events', 'chat'], queryFn: () => api.get<StreamEvent[]>('/api/v1/events?limit=200') });
  const [msg, setMsg] = useState('');
  const [platform, setPlatform] = useState('twitch');
  const { run, busy } = useRun();
  const end = useRef<HTMLDivElement>(null);
  const seen = new Set<string>();
  const all = [...live.events, ...(history.data ?? [])]
    .filter((e) => e.type === 'chat_message' && !seen.has(e.id) && seen.add(e.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(-150);
  useEffect(() => end.current?.scrollIntoView({ block: 'end' }), [all.length]);
  return (
    <>
      <PageHeader title="Chat" description="Messaggi in arrivo dalle piattaforme collegate (con ruoli) e invio come broadcaster." />
      <Card>
        {all.length ? (
          <div className="max-h-[60vh] space-y-1 overflow-y-auto text-sm">
            {all.map((e) => {
              const roles = Array.isArray(e.data.roles) ? (e.data.roles as string[]) : [];
              return (
                <div key={e.id} className="flex gap-2">
                  <span className="w-14 shrink-0 text-xs text-faint tabular-nums">{new Date(e.receivedAt).toLocaleTimeString().slice(0, 5)}</span>
                  <Badge>{e.platform}</Badge>
                  {roles.filter((r) => r !== 'viewer').map((r) => <Badge key={r} tone="violet">{r}</Badge>)}
                  <span className="font-semibold" style={typeof e.data.color === 'string' && /^#[0-9a-f]{6}$/i.test(e.data.color) ? { color: e.data.color } : undefined}>{e.user?.displayName}</span>
                  <span className="min-w-0 break-words">{e.message}</span>
                  {e.data.isBot === true && <Badge>StreamForge</Badge>}
                </div>
              );
            })}
            <div ref={end} />
          </div>
        ) : (
          <Empty icon={<MessageCircle className="size-6" />} title="Nessun messaggio">Collega Twitch in Integrazioni per ricevere la chat. Con “Evento di test” → Messaggio puoi provare i comandi.</Empty>
        )}
        <form className="mt-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (msg.trim()) void run('s', async () => { await api.post('/api/v1/chat/send', { platform, message: msg }); setMsg(''); }); }}>
          <Select value={platform} onChange={(e) => setPlatform(e.target.value)} className="w-32">
            <option value="twitch">Twitch</option>
          </Select>
          <Input value={msg} onChange={(e) => setMsg(e.target.value)} maxLength={500} placeholder="Scrivi in chat…" />
          <Button type="submit" variant="primary" loading={busy === 's'}>
            <Send className="size-4" />
          </Button>
        </form>
      </Card>
    </>
  );
}
