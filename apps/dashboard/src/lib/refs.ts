import { useQuery } from '@tanstack/react-query';
import type { ActionDef, CommandDef, EffectDef, OverlayDto, QueueDef, SoundDef, SubActionDescriptor, TimerDef, TriggerDef, TriggerDescriptor } from '@streamforge/shared';
import { api } from './api.ts';
import type { RefLists } from '../components/forms.tsx';

export type ActionWithTriggers = ActionDef & { triggers: TriggerDef[] };

export function useCatalog() {
  return useQuery({ queryKey: ['automation', 'catalog'], queryFn: () => api.get<{ triggers: TriggerDescriptor[]; subActions: SubActionDescriptor[]; available: string[] }>('/api/v1/automation/catalog'), staleTime: Infinity });
}

/** Elenchi per i campi "scegli tra gli esistenti" dei moduli. */
export function useRefs(): RefLists {
  const actions = useQuery({ queryKey: ['automation', 'actions'], queryFn: () => api.get<ActionWithTriggers[]>('/api/v1/automation/actions') });
  const queues = useQuery({ queryKey: ['automation', 'queues'], queryFn: () => api.get<(QueueDef & { pending: number })[]>('/api/v1/automation/queues') });
  const commands = useQuery({ queryKey: ['automation', 'commands'], queryFn: () => api.get<CommandDef[]>('/api/v1/automation/commands') });
  const timers = useQuery({ queryKey: ['automation', 'timers'], queryFn: () => api.get<TimerDef[]>('/api/v1/automation/timers') });
  const counters = useQuery({ queryKey: ['automation', 'counters'], queryFn: () => api.get<{ name: string; value: number }[]>('/api/v1/automation/counters') });
  const groups = useQuery({ queryKey: ['automation', 'groups'], queryFn: () => api.get<{ name: string; members: string[] }[]>('/api/v1/automation/groups') });
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  const effects = useQuery({ queryKey: ['effects'], queryFn: () => api.get<{ effects: EffectDef[]; sounds: SoundDef[] }>('/api/v1/effects') });
  return {
    action: actions.data?.filter((a) => a.kind !== 'macro').map((a) => ({ value: a.id, label: a.name })),
    macro: actions.data?.filter((a) => a.kind === 'macro').map((a) => ({ value: a.id, label: a.name })),
    queue: queues.data?.map((q) => ({ value: q.id, label: q.name })),
    command: commands.data?.map((c) => ({ value: c.id, label: `${c.name} (${c.aliases[0] ?? ''})` })),
    timer: timers.data?.map((t) => ({ value: t.id, label: t.name })),
    counter: counters.data?.map((c) => ({ value: c.name, label: c.name })),
    group: groups.data?.map((g) => ({ value: g.name, label: g.name })),
    overlay: overlays.data?.map((o) => ({ value: o.id, label: o.name })),
    effect: effects.data?.effects.map((e) => ({ value: e.id, label: e.name })),
    sound: effects.data?.sounds.map((s) => ({ value: s.id, label: `${s.name} · ${s.pack}` })),
  };
}

export function newId(): string {
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  return `n${Array.from(b, (x) => x.toString(36).padStart(2, '0')).join('').slice(0, 18)}`;
}
