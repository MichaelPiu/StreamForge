import type { StreamEvent } from '@streamforge/shared';

export const EVENT_LABELS: Record<string, string> = {
  follow: 'Follow',
  sub: 'Abbonamento',
  resub: 'Rinnovo',
  gift_sub: 'Sub regalato',
  raid: 'Raid',
  bits: 'Bits',
  donation: 'Donazione',
  channel_points: 'Punti canale',
  chat_message: 'Messaggio chat',
  stream_online: 'Live iniziata',
  stream_offline: 'Live terminata',
  superchat: 'Super Chat',
  supersticker: 'Super Sticker',
  membership: 'Membership',
  custom: 'Personalizzato',
};

export function eventLabel(type: string) {
  return EVENT_LABELS[type] ?? type;
}

export function money(value: number, currency: string) {
  // "BIT" = Bits di Twitch: non è una valuta.
  if (currency === 'BIT') return `${value} bits`;
  try {
    return new Intl.NumberFormat('it-IT', { style: 'currency', currency }).format(value);
  } catch {
    return `${value} ${currency}`;
  }
}

export function eventSummary(e: StreamEvent) {
  const who = e.user?.displayName ?? 'Sistema';
  const amount = e.amount ? ` · ${money(e.amount.value, e.amount.currency)}` : '';
  return `${who}${amount}`;
}

export function timeAgo(input: string | number) {
  const t = typeof input === 'number' ? input : Date.parse(input);
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 5) return 'adesso';
  if (s < 60) return `${s} s fa`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min fa`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h fa`;
  return new Date(t).toLocaleDateString('it-IT', { day: '2-digit', month: 'short' });
}

export function clock(input: string | number) {
  return new Date(input).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function duration(sec: number) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d} g ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
