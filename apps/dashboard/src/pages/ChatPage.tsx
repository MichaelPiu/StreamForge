import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Clock, MessageCircle, Send, ShieldAlert, Trash2, TriangleAlert } from 'lucide-react';
import type { AuthStatus, ModLogEntry, StreamEvent } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, Select } from '../components/ui.tsx';
import { Toggle, useRun } from '../components/forms.tsx';

type Pending = { e: StreamEvent; action: 'ban' | 'warn' | 'timeout' };

/** Moderation results per chat event, from the live channel (M3). */
function useModeration() {
  const [byEvent, setByEvent] = useState<Record<string, ModLogEntry>>({});
  useEffect(() => {
    const on = (ev: Event) => {
      const l = (ev as CustomEvent<ModLogEntry>).detail;
      if (l.eventId) setByEvent((x) => ({ ...x, [l.eventId!]: l }));
    };
    window.addEventListener('sf:moderation', on);
    return () => window.removeEventListener('sf:moderation', on);
  }, []);
  return byEvent;
}

export function ChatPage() {
  const live = useLiveData();
  const history = useQuery({ queryKey: ['events', 'chat'], queryFn: () => api.get<StreamEvent[]>('/api/v1/events?limit=200') });
  const [msg, setMsg] = useState('');
  const [platform, setPlatform] = useState('twitch');
  const { run, busy } = useRun();
  const qc = useQueryClient();
  const auth = qc.getQueryData<AuthStatus>(['auth']);
  const canModerate = (auth?.capabilities ?? []).includes('chat:moderate') && (auth?.enabledModules ?? []).includes('moderation');
  const modByEvent = useModeration();
  const [pending, setPending] = useState<Pending | null>(null);
  const act = (e: StreamEvent, action: 'delete' | 'timeout' | 'warn' | 'ban', extra: Record<string, unknown> = {}) =>
    run(`${e.id}:${action}`, async () => {
      const r = await api.post<ModLogEntry>('/api/v1/moderation/actions', { platform: e.platform, user: e.user!.login, displayName: e.user!.displayName, action, ...(action === 'delete' ? { messageId: e.data.messageId } : {}), ...extra });
      if (r.status !== 'ok') throw new Error(r.detail ?? `Azione ${r.status}`);
    }, 'Azione eseguita');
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
                <div key={e.id} className="group flex gap-2">
                  <span className="w-14 shrink-0 text-xs text-faint tabular-nums">{new Date(e.receivedAt).toLocaleTimeString().slice(0, 5)}</span>
                  <Badge>{e.platform}</Badge>
                  {roles.filter((r) => r !== 'viewer').map((r) => <Badge key={r} tone="violet">{r}</Badge>)}
                  <span className="font-semibold" style={typeof e.data.color === 'string' && /^#[0-9a-f]{6}$/i.test(e.data.color) ? { color: e.data.color } : undefined}>{e.user?.displayName}</span>
                  <span className="min-w-0 break-words">{e.message}</span>
                  {e.data.isBot === true && <Badge>StreamForge</Badge>}
                  {modByEvent[e.id] && <Badge tone={modByEvent[e.id]!.mode === 'enforce' ? 'warn' : 'cyan'}><ShieldAlert className="mr-1 inline size-3" />{modByEvent[e.id]!.ruleName ?? 'moderazione'}</Badge>}
                  {canModerate && e.platform !== 'system' && e.user && e.data.isBot !== true && (
                    <span className="ml-auto flex shrink-0 gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                      <button className="text-faint hover:text-bad" title="Elimina messaggio" aria-label="Elimina messaggio" onClick={() => void act(e, 'delete')}><Trash2 className="size-3.5" /></button>
                      <button className="text-faint hover:text-warn" title="Avviso" aria-label="Avviso" onClick={() => setPending({ e, action: 'warn' })}><TriangleAlert className="size-3.5" /></button>
                      <button className="text-faint hover:text-warn" title="Timeout" aria-label="Timeout" onClick={() => setPending({ e, action: 'timeout' })}><Clock className="size-3.5" /></button>
                      <button className="text-faint hover:text-bad" title="Ban" aria-label="Ban" onClick={() => setPending({ e, action: 'ban' })}><Ban className="size-3.5" /></button>
                    </span>
                  )}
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
      {pending && <ModAction p={pending} onClose={() => setPending(null)} onConfirm={(extra) => void act(pending.e, pending.action, extra).then(() => setPending(null))} busy={busy !== null} />}
    </>
  );
}

function ModAction({ p, onClose, onConfirm, busy }: { p: Pending; onClose: () => void; onConfirm: (extra: Record<string, unknown>) => void; busy: boolean }) {
  const [reason, setReason] = useState('');
  const [seconds, setSeconds] = useState(600);
  const [sure, setSure] = useState(false);
  const who = p.e.user?.displayName ?? '';
  const title = p.action === 'ban' ? `Bannare ${who}?` : p.action === 'warn' ? `Avviso a ${who}` : `Timeout a ${who}`;
  return (
    <Modal title={title} onClose={onClose}>
      <div className="space-y-3">
        <div className="rounded bg-raised p-2 text-sm text-muted">«{p.e.message}»</div>
        {p.action === 'timeout' && (
          <Field label="Durata">
            <Select value={seconds} onChange={(e) => setSeconds(Number(e.target.value))}>
              {[[60, '1 minuto'], [600, '10 minuti'], [3600, '1 ora'], [86400, '1 giorno'], [604800, '7 giorni']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
          </Field>
        )}
        <Field label={p.action === 'warn' ? 'Motivo (obbligatorio)' : 'Motivo'}><Input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>
        {p.action === 'ban' && <Toggle checked={sure} onChange={setSure} label="Confermo il ban: resta finché qualcuno non lo revoca" />}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" loading={busy} disabled={(p.action === 'ban' && !sure) || (p.action === 'warn' && !reason.trim())} onClick={() => onConfirm({ reason: reason || undefined, ...(p.action === 'timeout' ? { seconds } : {}), ...(p.action === 'ban' ? { confirm: true } : {}) })}>
            Conferma
          </Button>
        </div>
      </div>
    </Modal>
  );
}
