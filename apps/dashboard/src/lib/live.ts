import { useEffect, useRef, useState } from 'react';
import type { AdminServerMessage } from '@streamforge/shared';

export type LiveState = 'connecting' | 'open' | 'closed';

/**
 * Canale live della dashboard (/ws/admin) con riconnessione automatica.
 * Riceve eventi, numero di sorgenti overlay connesse e statistiche delle code.
 */
export function useLive(onMessage: (m: AdminServerMessage) => void, enabled: boolean): LiveState {
  const [state, setState] = useState<LiveState>('connecting');
  const handler = useRef(onMessage);
  handler.current = onMessage;

  useEffect(() => {
    if (!enabled) return;
    let ws: WebSocket | null = null;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const open = () => {
      setState('connecting');
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/admin`);
      ws.onopen = () => {
        attempt = 0;
        setState('open');
      };
      ws.onmessage = (e) => {
        try {
          handler.current(JSON.parse(String(e.data)) as AdminServerMessage);
        } catch {
          /* */
        }
      };
      ws.onclose = () => {
        setState('closed');
        if (stopped) return;
        const delay = Math.min(15_000, 500 * 2 ** attempt++) * (0.7 + Math.random() * 0.6);
        timer = setTimeout(open, delay);
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      ws?.close();
    };
  }, [enabled]);

  return state;
}
