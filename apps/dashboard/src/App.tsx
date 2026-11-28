import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Gauge, LayoutDashboard, LogOut, MonitorPlay, Plug, Settings, ShieldCheck, Zap } from 'lucide-react';
import type { AdminServerMessage, AuthStatus, DeliveryStats, StreamEvent } from '@streamforge/shared';
import { LiveCtx } from './lib/live-context.ts';
import { api, onUnauthorized, setCsrf } from './lib/api.ts';
import { useLive } from './lib/live.ts';
import { Dot, cx, useToast } from './components/ui.tsx';
import { AuthScreen } from './pages/AuthScreen.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { EventsPage } from './pages/EventsPage.tsx';
import { OverlaysPage } from './pages/OverlaysPage.tsx';
import { IntegrationsPage } from './pages/IntegrationsPage.tsx';
import { DiagnosticsPage } from './pages/DiagnosticsPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SecurityBanner, SecurityPage } from './pages/SecurityPage.tsx';

// --- Router minimale (History API) -----------------------------------------

const ROUTES = [
  { path: '/', label: 'Dashboard', icon: LayoutDashboard, page: DashboardPage },
  { path: '/events', label: 'Eventi', icon: Activity, page: EventsPage },
  { path: '/overlays', label: 'Overlay', icon: MonitorPlay, page: OverlaysPage },
  { path: '/integrations', label: 'Integrazioni', icon: Plug, page: IntegrationsPage },
  { path: '/diagnostics', label: 'Diagnostica', icon: Gauge, page: DiagnosticsPage },
  { path: '/security', label: 'Sicurezza dati', icon: ShieldCheck, page: SecurityPage },
  { path: '/settings', label: 'Impostazioni', icon: Settings, page: SettingsPage },
] as const;

function usePath(): [string, (p: string) => void] {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  const go = useCallback((p: string) => {
    if (p !== location.pathname) history.pushState(null, '', p);
    setPath(p);
    window.scrollTo(0, 0);
  }, []);
  return [path, go];
}

// --- Stato live condiviso --------------------------------------------------


function Shell({ status }: { status: AuthStatus }) {
  const [path, go] = usePath();
  const qc = useQueryClient();
  const toast = useToast();
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [overlayClients, setOverlayClients] = useState<Record<string, number>>({});
  const [stats, setStats] = useState<DeliveryStats | null>(null);

  const onMessage = useCallback(
    (m: AdminServerMessage) => {
      if (m.type === 'event') {
        setEvents((x) => [m.event, ...x].slice(0, 50));
        void qc.invalidateQueries({ queryKey: ['events'] });
      } else if (m.type === 'overlay_clients') {
        setOverlayClients((x) => ({ ...x, [m.overlayId]: m.clients }));
      } else if (m.type === 'delivery_stats') setStats(m.stats);
    },
    [qc],
  );
  const state = useLive(onMessage, true);

  const route = ROUTES.find((r) => r.path === path) ?? ROUTES[0];
  const Page = route.page;

  const logout = async () => {
    try {
      await api.post('/api/v1/auth/logout');
    } catch {
      /* sessione già scaduta */
    }
    setCsrf(null);
    await qc.invalidateQueries({ queryKey: ['auth'] });
    toast('ok', 'Disconnesso');
  };

  return (
    <LiveCtx.Provider value={{ state, events, overlayClients, stats, navigate: go }}>
      <div className="bg-aurora flex min-h-full">
        <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-line bg-surface/60 backdrop-blur md:flex">
          <div className="flex items-center gap-2.5 px-5 pt-5 pb-6">
            <div className="grid size-8 place-items-center rounded-lg bg-gradient-to-br from-violet via-blue to-cyan shadow-[0_8px_24px_-10px] shadow-violet">
              <Zap className="size-4.5 text-white" strokeWidth={2.5} />
            </div>
            <div>
              <div className="text-[15px] font-semibold tracking-tight">StreamForge</div>
              <div className="text-[11px] text-faint">self-hosted</div>
            </div>
          </div>
          <nav className="flex-1 space-y-0.5 px-3">
            {ROUTES.map((r) => {
              const active = r.path === route.path;
              return (
                <a
                  key={r.path}
                  href={r.path}
                  onClick={(e) => {
                    e.preventDefault();
                    go(r.path);
                  }}
                  className={cx(
                    'group flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition',
                    active ? 'bg-white/[0.06] text-ink shadow-[0_0_0_1px_rgb(255_255_255/0.05)_inset]' : 'text-muted hover:bg-white/[0.03] hover:text-ink',
                  )}
                >
                  <r.icon className={cx('size-4', active ? 'text-violet-soft' : 'text-faint group-hover:text-muted')} />
                  {r.label}
                </a>
              );
            })}
          </nav>
          <div className="border-t border-line p-3">
            <div className="mb-2 flex items-center gap-2 px-2 text-xs text-muted">
              <Dot tone={state === 'open' ? 'ok' : state === 'connecting' ? 'warn' : 'bad'} />
              {state === 'open' ? 'Live collegato' : state === 'connecting' ? 'Connessione…' : 'Riconnessione…'}
            </div>
            <div className="flex items-center justify-between rounded-lg px-2 py-1.5">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{status.user?.username}</div>
                <div className="text-[11px] text-faint">{status.user?.role}</div>
              </div>
              <button onClick={logout} className="rounded-md p-1.5 text-faint transition hover:bg-raised hover:text-ink" title="Esci" aria-label="Esci">
                <LogOut className="size-4" />
              </button>
            </div>
          </div>
        </aside>

        <div className="min-w-0 flex-1">
          {/* Barra di navigazione compatta per schermi stretti */}
          <div className="sticky top-0 z-10 flex gap-1 overflow-x-auto border-b border-line bg-surface/90 px-3 py-2 backdrop-blur md:hidden">
            {ROUTES.map((r) => (
              <button key={r.path} onClick={() => go(r.path)} className={cx('shrink-0 rounded-md px-2.5 py-1.5 text-xs', r.path === route.path ? 'bg-raised text-ink' : 'text-muted')}>
                {r.label}
              </button>
            ))}
          </div>
          <main className="mx-auto w-full max-w-6xl px-5 py-8 md:px-8">
            {route.path !== '/security' && <SecurityBanner onOpen={() => go('/security')} />}
            <Page />
          </main>
        </div>
      </div>
    </LiveCtx.Provider>
  );
}

export function App(): ReactNode {
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['auth'],
    queryFn: async () => {
      const s = await api.get<AuthStatus>('/api/v1/auth/status');
      setCsrf(s.csrfToken);
      return s;
    },
    staleTime: Infinity,
  });

  useEffect(() => onUnauthorized(() => void qc.invalidateQueries({ queryKey: ['auth'] })), [qc]);

  if (status.isPending) {
    return <div className="bg-aurora grid h-full place-items-center text-sm text-muted">Caricamento…</div>;
  }
  if (status.isError) {
    return (
      <div className="bg-aurora grid h-full place-items-center text-sm">
        <div className="text-center">
          <div className="font-medium">Server non raggiungibile</div>
          <button className="mt-3 text-violet-soft underline" onClick={() => status.refetch()}>
            Riprova
          </button>
        </div>
      </div>
    );
  }
  if (!status.data.authenticated) return <AuthScreen setupRequired={status.data.setupRequired} />;
  return <Shell status={status.data} />;
}
