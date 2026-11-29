import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowLeftRight, Blocks, Gauge, LayoutDashboard, LayoutTemplate, LogOut, MessageCircle, MessagesSquare, MonitorPlay, Palette, Plug, Settings, ShieldCheck, Sparkles, Usb, Variable, Workflow, Zap } from 'lucide-react';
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
import { AutomationsPage } from './pages/AutomationsPage.tsx';
import { CommandsPage } from './pages/CommandsPage.tsx';
import { VariablesPage } from './pages/VariablesPage.tsx';
import { ChatPage } from './pages/ChatPage.tsx';
import { StudioPage } from './pages/studio/StudioPage.tsx';
import { StudioEditor } from './pages/studio/StudioEditor.tsx';
import { LibraryPage } from './pages/LibraryPage.tsx';
import { EffectsPage } from './pages/EffectsPage.tsx';
import { ImportExportPage } from './pages/ImportExportPage.tsx';
import { PluginsPage } from './pages/PluginsPage.tsx';
import { BridgePage } from './pages/BridgePage.tsx';

// --- Router minimale (History API) -----------------------------------------

const ROUTES = [
  { path: '/', label: 'Dashboard', icon: LayoutDashboard, page: DashboardPage, section: '' },
  { path: '/studio', label: 'Overlay Studio', icon: Palette, page: StudioPage, section: 'Overlay' },
  { path: '/library', label: 'Libreria overlay', icon: LayoutTemplate, page: LibraryPage, section: 'Overlay' },
  { path: '/effects', label: 'Effetti interattivi', icon: Sparkles, page: EffectsPage, section: 'Overlay' },
  { path: '/overlays', label: 'URL Browser Source', icon: MonitorPlay, page: OverlaysPage, section: 'Overlay' },
  { path: '/automations', label: 'Automazioni', icon: Workflow, page: AutomationsPage, section: 'Automazioni' },
  { path: '/commands', label: 'Comandi e timer', icon: MessagesSquare, page: CommandsPage, section: 'Automazioni' },
  { path: '/variables', label: 'Variabili e dati', icon: Variable, page: VariablesPage, section: 'Automazioni' },
  { path: '/chat', label: 'Chat', icon: MessageCircle, page: ChatPage, section: 'Live' },
  { path: '/events', label: 'Eventi', icon: Activity, page: EventsPage, section: 'Live' },
  { path: '/integrations', label: 'Integrazioni', icon: Plug, page: IntegrationsPage, section: 'Sistema' },
  { path: '/plugins', label: 'Plugin e API', icon: Blocks, page: PluginsPage, section: 'Sistema' },
  { path: '/bridge', label: 'Desktop Bridge', icon: Usb, page: BridgePage, section: 'Sistema' },
  { path: '/import', label: 'Import / Export', icon: ArrowLeftRight, page: ImportExportPage, section: 'Sistema' },
  { path: '/diagnostics', label: 'Diagnostica', icon: Gauge, page: DiagnosticsPage, section: 'Sistema' },
  { path: '/security', label: 'Sicurezza dati', icon: ShieldCheck, page: SecurityPage, section: 'Sistema' },
  { path: '/settings', label: 'Impostazioni', icon: Settings, page: SettingsPage, section: 'Sistema' },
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
      else if (m.type === 'bridge') window.dispatchEvent(new CustomEvent('sf:bridge', { detail: m.command }));
      else if (m.type === 'integration') void qc.invalidateQueries({ queryKey: ['integrations'] });
    },
    [qc],
  );
  const state = useLive(onMessage, true);

  const editorId = /^\/studio\/([0-9A-Z]{26})$/.exec(path)?.[1] ?? null;
  const route = editorId ? ROUTES[1] : (ROUTES.find((r) => r.path === path) ?? ROUTES[0]);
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
          <nav className="flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
            {ROUTES.map((r, i) => {
              const active = r.path === route.path;
              const header = r.section && r.section !== ROUTES[i - 1]?.section ? <div className="px-2.5 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-faint uppercase">{r.section}</div> : null;
              return (
                <div key={r.path}>
                {header}
                <a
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
                </div>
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
          <main className={cx('mx-auto w-full px-5 py-8 md:px-8', editorId ? 'max-w-[1700px]' : 'max-w-6xl')}>
            {route.path !== '/security' && <SecurityBanner onOpen={() => go('/security')} />}
            {editorId ? <StudioEditor id={editorId} /> : <Page />}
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
