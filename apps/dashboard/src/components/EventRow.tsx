import type { StreamEvent } from '@streamforge/shared';
import { Gift, Heart, MessageSquare, Radio, Sparkles, Star, Swords, Users, Zap } from 'lucide-react';
import { clock, eventLabel, money } from '../lib/format.ts';
import { Badge } from './ui.tsx';

const ICONS: Record<string, typeof Heart> = {
  follow: Heart,
  sub: Star,
  resub: Star,
  gift_sub: Gift,
  raid: Swords,
  bits: Sparkles,
  donation: Zap,
  superchat: Zap,
  supersticker: Sparkles,
  membership: Users,
  chat_message: MessageSquare,
  stream_online: Radio,
  stream_offline: Radio,
};

export function EventRow({ event, fresh }: { event: StreamEvent; fresh?: boolean }) {
  const Icon = ICONS[event.type] ?? Sparkles;
  return (
    <div className={`flex items-center gap-3 rounded-lg px-3 py-2.5 transition hover:bg-white/[0.025] ${fresh ? 'animate-flash' : ''}`}>
      <div className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-raised">
        <Icon className="size-4 text-violet-soft" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          <span className="truncate font-medium">{event.user?.displayName ?? 'Sistema'}</span>
          <span className="text-muted">{eventLabel(event.type)}</span>
          {event.amount && <span className="font-medium text-cyan tabular-nums">{money(event.amount.value, event.amount.currency)}</span>}
        </div>
        {event.message && <div className="truncate text-[13px] text-faint">{event.message}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {event.test && <Badge>test</Badge>}
        <Badge tone="neutral" className="font-mono">
          {event.platform}
        </Badge>
        <span className="w-16 text-right text-xs text-faint tabular-nums">{clock(event.receivedAt)}</span>
      </div>
    </div>
  );
}
