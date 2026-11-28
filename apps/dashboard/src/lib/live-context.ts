import { createContext, useContext } from 'react';
import type { DeliveryStats, StreamEvent } from '@streamforge/shared';
import type { LiveState } from './live.ts';

export interface Live {
  state: LiveState;
  events: StreamEvent[];
  overlayClients: Record<string, number>;
  stats: DeliveryStats | null;
  navigate: (p: string) => void;
}

export const LiveCtx = createContext<Live>({ state: 'connecting', events: [], overlayClients: {}, stats: null, navigate: () => {} });
export const useLiveData = () => useContext(LiveCtx);
