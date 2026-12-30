import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Clock, MessageSquareText, Plus, Save, Trash2 } from 'lucide-react';
import type { CommandDef, ScheduleDef, TimerDef } from '@streamforge/shared';
import { api } from '../lib/api.ts';
import { newId } from '../lib/refs.ts';
import { Badge, Button, Card, Empty, Field, Input, PageHeader, Select } from '../components/ui.tsx';
import { Tabs, Toggle, useRun } from '../components/forms.tsx';

const ROLES = ['broadcaster', 'moderator', 'vip', 'subscriber'];
const PLATFORMS = ['twitch', 'youtube', 'kick'];
const list = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

const blankCommand = (): CommandDef => ({ id: '', name: 'nuovo', enabled: true, group: '', aliases: ['!nuovo'], mode: 'start', caseSensitive: false, platforms: [], roles: [], allowUsers: [], denyUsers: [], allowGroups: [], globalCooldownSec: 0, userCooldownSec: 10, cost: 0, maxPerUser: 0, maxTotal: 0, ignoreBot: true, reply: '', cooldownReply: '' });

function CommandForm({ c, onSaved }: { c: CommandDef; onSaved: () => void }) {
  const [d, setD] = useState(c);
  const { run, busy } = useRun();
  const set = <K extends keyof CommandDef>(k: K, v: CommandDef[K]) => setD({ ...d, [k]: v });
  const chip = (arr: string[], v: string, k: 'roles' | 'platforms') => (
    <button key={v} type="button" onClick={() => set(k, arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v])} className={`rounded-md border px-2 py-1 text-xs ${arr.includes(v) ? 'border-violet bg-violet/15 text-ink' : 'border-line text-muted'}`}>
      {v}
    </button>
  );
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Nome">
          <Input value={d.name} onChange={(e) => set('name', e.target.value)} />
        </Field>
        <Field label="Alias (uno per riga o separati da virgola)" hint="Es. !gif, !g">
          <Input value={d.aliases.join(', ')} onChange={(e) => set('aliases', list(e.target.value))} />
        </Field>
        <Field label="Riconoscimento">
          <Select value={d.mode} onChange={(e) => set('mode', e.target.value as CommandDef['mode'])}>
            <option value="start">Inizia con</option>
            <option value="exact">Esatto</option>
            <option value="anywhere">Ovunque nel messaggio</option>
            <option value="regex">Espressione regolare</option>
          </Select>
        </Field>
        <Field label="Cooldown globale (s)">
          <Input type="number" min={0} value={d.globalCooldownSec} onChange={(e) => set('globalCooldownSec', Number(e.target.value))} />
        </Field>
        <Field label="Cooldown per utente (s)">
          <Input type="number" min={0} value={d.userCooldownSec} onChange={(e) => set('userCooldownSec', Number(e.target.value))} />
        </Field>
        <Field label="Costo in punti interni">
          <Input type="number" min={0} value={d.cost} onChange={(e) => set('cost', Number(e.target.value))} />
        </Field>
        <Field label="Massimo per utente per live (0 = ∞)">
          <Input type="number" min={0} value={d.maxPerUser} onChange={(e) => set('maxPerUser', Number(e.target.value))} />
        </Field>
        <Field label="Massimo totale per live (0 = ∞)">
          <Input type="number" min={0} value={d.maxTotal} onChange={(e) => set('maxTotal', Number(e.target.value))} />
        </Field>
        <Field label="Gruppo">
          <Input value={d.group} onChange={(e) => set('group', e.target.value)} />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Ruoli ammessi (nessuno = tutti)">
          <div className="flex flex-wrap gap-1.5">{ROLES.map((r) => chip(d.roles, r, 'roles'))}</div>
        </Field>
        <Field label="Piattaforme (nessuna = tutte)">
          <div className="flex flex-wrap gap-1.5">{PLATFORMS.map((p) => chip(d.platforms, p, 'platforms'))}</div>
        </Field>
        <Field label="Utenti sempre ammessi">
          <Input value={d.allowUsers.join(', ')} onChange={(e) => set('allowUsers', list(e.target.value))} />
        </Field>
        <Field label="Utenti esclusi">
          <Input value={d.denyUsers.join(', ')} onChange={(e) => set('denyUsers', list(e.target.value))} />
        </Field>
        <Field label="Gruppi ammessi">
          <Input value={d.allowGroups.join(', ')} onChange={(e) => set('allowGroups', list(e.target.value))} />
        </Field>
        <Field label="Risposta in chat" hint="%user%, %rawInput%, %input0%, ~globale~">
          <Input value={d.reply} onChange={(e) => set('reply', e.target.value)} />
        </Field>
        <Field label="Risposta se in cooldown" hint="%remaining% = secondi rimanenti">
          <Input value={d.cooldownReply} onChange={(e) => set('cooldownReply', e.target.value)} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-5">
        <Toggle checked={d.enabled} onChange={(v) => set('enabled', v)} label="Abilitato" />
        <Toggle checked={d.caseSensitive} onChange={(v) => set('caseSensitive', v)} label="Maiuscole/minuscole" />
        <Toggle checked={d.ignoreBot} onChange={(v) => set('ignoreBot', v)} label="Ignora i messaggi di StreamForge" />
      </div>
      <p className="text-xs text-faint">Il comando genera il trigger “Comando attivato”: aggiungilo a un’azione in Automazioni per decidere cosa succede.</p>
      <div className="flex gap-2">
        <Button variant="primary" loading={busy === 's'} onClick={() => void run('s', async () => { await api.put(`/api/v1/automation/commands/${d.id || newId()}`, d); onSaved(); }, 'Comando salvato')}>
          <Save className="size-4" /> Salva
        </Button>
        {d.id && (
          <>
            <Button onClick={() => void run('r', () => api.post(`/api/v1/automation/commands/${d.id}/reset`), 'Cooldown e contatori azzerati')}>Azzera cooldown</Button>
            <Button variant="danger" onClick={() => void run('d', async () => { await api.del(`/api/v1/automation/commands/${d.id}`); onSaved(); }, 'Eliminato')}>
              <Trash2 className="size-4" />
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function Timers() {
  const qc = useQueryClient();
  const timers = useQuery({ queryKey: ['automation', 'timers'], queryFn: () => api.get<TimerDef[]>('/api/v1/automation/timers') });
  const schedules = useQuery({ queryKey: ['automation', 'schedules'], queryFn: () => api.get<ScheduleDef[]>('/api/v1/automation/schedules') });
  const { run, busy } = useRun();
  const refresh = () => qc.invalidateQueries({ queryKey: ['automation'] });
  // Dichiara lo stato mostrato: se nel frattempo è cambiato il server rifiuta, e l'elenco si aggiorna senza riprovare.
  const toggleTimer = (x: TimerDef, enabled: boolean) => {
    if (busy === 't') return;
    void run('t', async () => {
      try {
        await api.put(`/api/v1/automation/timers/${x.id}`, { ...x, enabled, expectedEnabled: x.enabled });
      } finally {
        await refresh();
      }
    });
  };
  const [t, setT] = useState<TimerDef>({ id: '', name: 'Messaggio periodico', enabled: true, repeat: true, intervalSec: 600, randomMaxSec: 0, lines: 5 });
  const [s, setS] = useState<ScheduleDef>({ id: '', name: 'Ogni giorno alle 21', enabled: true, cron: '0 21 * * *' });
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title="Timer" description="Scattano a intervallo (fisso o casuale) e, se impostato, dopo un numero minimo di messaggi in chat. Usali con il trigger “Timer”.">
        <div className="space-y-2">
          {timers.data?.map((x) => (
            <div key={x.id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2 text-sm">
              <Toggle checked={x.enabled} onChange={(v) => toggleTimer(x, v)} label="" />
              <span className="flex-1">{x.name}</span>
              <Badge>{x.randomMaxSec ? `${x.intervalSec}–${x.randomMaxSec} s` : `${x.intervalSec} s`}</Badge>
              {x.lines > 0 && <Badge>{x.lines} messaggi</Badge>}
              <button className="text-faint hover:text-bad" onClick={() => void run('t', async () => { await api.del(`/api/v1/automation/timers/${x.id}`); await refresh(); })} aria-label="Elimina">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-4">
          <Input value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} className="sm:col-span-4" />
          <Field label="Intervallo (s)">
            <Input type="number" value={t.intervalSec} onChange={(e) => setT({ ...t, intervalSec: Number(e.target.value) })} />
          </Field>
          <Field label="Fino a (casuale)">
            <Input type="number" value={t.randomMaxSec} onChange={(e) => setT({ ...t, randomMaxSec: Number(e.target.value) })} />
          </Field>
          <Field label="Messaggi minimi">
            <Input type="number" value={t.lines} onChange={(e) => setT({ ...t, lines: Number(e.target.value) })} />
          </Field>
          <div className="flex items-end">
            <Toggle checked={t.repeat} onChange={(v) => setT({ ...t, repeat: v })} label="Ripeti" />
          </div>
        </div>
        <Button className="mt-3" onClick={() => void run('t', async () => { await api.put('/api/v1/automation/timers/new', t); await refresh(); }, 'Timer creato')}>
          <Plus className="size-4" /> Aggiungi timer
        </Button>
      </Card>
      <Card title="Pianificazioni (cron)" description="Espressione a 5 campi: minuto ora giorno mese giorno-settimana, ora del server. Usale con il trigger “Pianificazione”.">
        <div className="space-y-2">
          {schedules.data?.map((x) => (
            <div key={x.id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2 text-sm">
              <Toggle checked={x.enabled} onChange={(v) => void run('s', async () => { await api.put(`/api/v1/automation/schedules/${x.id}`, { ...x, enabled: v }); await refresh(); })} label="" />
              <span className="flex-1">{x.name}</span>
              <code className="text-xs text-muted">{x.cron}</code>
              <code className="text-[11px] text-faint">{x.id}</code>
              <button className="text-faint hover:text-bad" onClick={() => void run('s', async () => { await api.del(`/api/v1/automation/schedules/${x.id}`); await refresh(); })} aria-label="Elimina">
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
        </div>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          <Input value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} />
          <Input value={s.cron} onChange={(e) => setS({ ...s, cron: e.target.value })} className="font-mono" />
        </div>
        <Button className="mt-3" onClick={() => void run('s', async () => { await api.put(`/api/v1/automation/schedules/${newId()}`, s); await refresh(); }, 'Pianificazione creata')}>
          <Plus className="size-4" /> Aggiungi
        </Button>
      </Card>
    </div>
  );
}

export function CommandsPage() {
  const qc = useQueryClient();
  const commands = useQuery({ queryKey: ['automation', 'commands'], queryFn: () => api.get<CommandDef[]>('/api/v1/automation/commands') });
  const [tab, setTab] = useState<'commands' | 'timers'>('commands');
  const [sel, setSel] = useState<CommandDef | null>(null);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['automation'] });
    setSel(null);
  };
  return (
    <>
      <PageHeader title="Comandi e timer" description="Comandi di chat per Twitch (e per YouTube/Kick quando i loro eventi di chat sono disponibili), con permessi, cooldown, costi e limiti." action={tab === 'commands' ? <Button variant="primary" onClick={() => setSel(blankCommand())}><Plus className="size-4" /> Nuovo comando</Button> : undefined} />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'commands', label: 'Comandi' }, { id: 'timers', label: 'Timer e pianificazioni' }]} />
      {tab === 'timers' ? (
        <Timers />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[300px_1fr]">
          <Card className="self-start">
            {commands.data?.length ? (
              <div className="space-y-1">
                {commands.data.map((c) => (
                  <button key={c.id} onClick={() => setSel(c)} className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm ${sel?.id === c.id ? 'bg-violet/15' : 'hover:bg-white/[0.03]'}`}>
                    <span className={`size-1.5 rounded-full ${c.enabled ? 'bg-ok' : 'bg-faint'}`} />
                    <span className="flex-1 truncate">{c.aliases[0]}</span>
                    {c.cost > 0 && <Badge tone="violet">{c.cost} pt</Badge>}
                  </button>
                ))}
              </div>
            ) : (
              <Empty icon={<MessageSquareText className="size-6" />} title="Nessun comando" />
            )}
          </Card>
          {sel ? (
            <Card title={sel.id ? sel.name : 'Nuovo comando'}>
              <CommandForm key={sel.id || 'new'} c={sel} onSaved={() => void refresh()} />
            </Card>
          ) : (
            <Empty icon={<Clock className="size-6" />} title="Seleziona un comando">
              Gli effetti interattivi (GIF e suoni) hanno anche una procedura guidata in Effetti interattivi → Comandi.
            </Empty>
          )}
        </div>
      )}
    </>
  );
}
