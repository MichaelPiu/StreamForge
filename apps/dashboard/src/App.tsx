import { Suspense, lazy, useCallback, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowLeftRight, Blocks, Gauge, LayoutDashboard, LayoutTemplate, LifeBuoy, LogOut, MessageCircle, MessagesSquare, MonitorPlay, Palette, Plug, Settings, Music, ShieldAlert, ShieldCheck, Sparkles, Target, Trophy, Usb, Users, Boxes, Variable, Workflow, Zap } from 'lucide-react';
import { MODULE_ROUTES, ROUTE_CAPABILITY, type AdminServerMessage, type AuthStatus, type DeliveryStats, type StreamEvent } from '@streamforge/shared';
import { LiveCtx } from './lib/live-context.ts';
import { api, onUnauthorized, setCsrf } from './lib/api.ts';
import { keepOnlyOperator } from './lib/inventory-adjust.ts';
import { useLive } from './lib/live.ts';
import { Dot, cx, useToast } from './components/ui.tsx';
import { AuthScreen } from './pages/AuthScreen.tsx';


// Pagine caricate solo quando vengono aperte (code splitting): il primo caricamento contiene
// solo la struttura, il login e la pagina principale.
const page = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) => lazy(() => load().then((m) => ({ default: m[name] })));
const EventsPage = page(() => import('./pages/EventsPage.tsx'), 'EventsPage');
const OverlaysPage = page(() => import('./pages/OverlaysPage.tsx'), 'OverlaysPage');
const IntegrationsPage = page(() => import('./pages/IntegrationsPage.tsx'), 'IntegrationsPage');
const DiagnosticsPage = page(() => import('./pages/DiagnosticsPage.tsx'), 'DiagnosticsPage');
const SettingsPage = page(() => import('./pages/SettingsPage.tsx'), 'SettingsPage');
const AutomationsPage = page(() => import('./pages/AutomationsPage.tsx'), 'AutomationsPage');
const CommandsPage = page(() => import('./pages/CommandsPage.tsx'), 'CommandsPage');
const VariablesPage = page(() => import('./pages/VariablesPage.tsx'), 'VariablesPage');
const ChatPage = page(() => import('./pages/ChatPage.tsx'), 'ChatPage');
const ModerationPage = page(() => import('./pages/ModerationPage.tsx'), 'ModerationPage');
const CommunityPage = page(() => import('./pages/CommunityPage.tsx'), 'CommunityPage');
const SoundboardPage = page(() => import('./pages/SoundboardPage.tsx'), 'SoundboardPage');
const CreatorPage = page(() => import('./pages/CreatorPage.tsx'), 'CreatorPage');
const LibraryPage = page(() => import('./pages/LibraryPage.tsx'), 'LibraryPage');
const EffectsPage = page(() => import('./pages/EffectsPage.tsx'), 'EffectsPage');
const ImportExportPage = page(() => import('./pages/ImportExportPage.tsx'), 'ImportExportPage');
const PluginsPage = page(() => import('./pages/PluginsPage.tsx'), 'PluginsPage');
const BridgePage = page(() => import('./pages/BridgePage.tsx'), 'BridgePage');
const DashboardPage = page(() => import('./pages/DashboardPage.tsx'), 'DashboardPage');
const SecurityPage = page(() => import('./pages/SecurityPage.tsx'), 'SecurityPage');
const SecurityBanner = lazy(() => import('./pages/SecurityPage.tsx').then((m) => ({ default: m.SecurityBanner })));
const RecoveryPage = page(() => import('./pages/RecoveryPage.tsx'), 'RecoveryPage');
const StudioPage = page(() => import('./pages/studio/StudioPage.tsx'), 'StudioPage');
const StudioEditor = lazy(() => import('./pages/studio/StudioEditor.tsx').then((m) => ({ default: m.StudioEditor })));
const AutomationFlow = lazy(() => import('./pages/automation/FlowEditor.tsx').then((m) => ({ default: m.FlowEditor })));
const ModulesPage = page(() => import('./pages/ModulesPage.tsx'), 'ModulesPage');
const UsersPage = page(() => import('./pages/UsersPage.tsx'), 'UsersPage');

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
  { path: '/moderation', label: 'Moderazione', icon: ShieldAlert, page: ModerationPage, section: 'Live' },
  { path: '/community', label: 'Community', icon: Trophy, page: CommunityPage, section: 'Live' },
  { path: '/soundboard', label: 'Soundboard', icon: Music, page: SoundboardPage, section: 'Live' },
  { path: '/creator', label: 'Creator Tools', icon: Target, page: CreatorPage, section: 'Live' },
  { path: '/events', label: 'Eventi', icon: Activity, page: EventsPage, section: 'Live' },
  { path: '/integrations', label: 'Integrazioni', icon: Plug, page: IntegrationsPage, section: 'Sistema' },
  { path: '/plugins', label: 'Plugin e API', icon: Blocks, page: PluginsPage, section: 'Sistema' },
  { path: '/bridge', label: 'Desktop Bridge', icon: Usb, page: BridgePage, section: 'Sistema' },
  { path: '/import', label: 'Import / Export', icon: ArrowLeftRight, page: ImportExportPage, section: 'Sistema' },
  { path: '/modules', label: 'Moduli', icon: Boxes, page: ModulesPage, section: 'Sistema' },
  { path: '/users', label: 'Utenti e ruoli', icon: Users, page: UsersPage, section: 'Sistema' },
  { path: '/diagnostics', label: 'Diagnostica', icon: Gauge, page: DiagnosticsPage, section: 'Sistema' },
  { path: '/security', label: 'Sicurezza dati', icon: ShieldCheck, page: SecurityPage, section: 'Sistema' },
  { path: '/recovery', label: 'Recupero dopo ripristino', icon: LifeBuoy, page: RecoveryPage, section: 'Sistema' },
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
      else if (m.type === 'bridge_device') void qc.invalidateQueries({ queryKey: ['bridge'] });
      else if (m.type === 'automation_debug') window.dispatchEvent(new CustomEvent('sf:automation-debug', { detail: m.session }));
      else if (m.type === 'automation_loop') {
        toast('bad', `Ciclo di automazione: «${m.actionName}» è stata sospesa. Correggi i trigger e riattivala.`);
        void qc.invalidateQueries({ queryKey: ['automation'] });
      }
      else if (m.type === 'integration') void qc.invalidateQueries({ queryKey: ['integrations'] });
      else if (m.type === 'community') void qc.invalidateQueries({ queryKey: ['community'] });
      else if (m.type === 'soundboard') void qc.invalidateQueries({ queryKey: ['soundboard'] });
      else if (m.type === 'creator') void qc.invalidateQueries({ queryKey: ['creator'] });
      else if (m.type === 'moderation') {
        void qc.invalidateQueries({ queryKey: ['moderation', m.settings ? 'overview' : 'log'] });
        if (m.entry) window.dispatchEvent(new CustomEvent('sf:moderation', { detail: m.entry }));
      }
    },
    [qc, toast],
  );
  const state = useLive(onMessage, true);

  // Solo le pagine dei moduli attivi e consentite dal ruolo dell'utente.
  const caps = new Set(status.capabilities ?? []);
  const enabled = new Set(status.enabledModules ?? []);
  const visible = ROUTES.filter((r) => {
    const mod = MODULE_ROUTES[r.path];
    if (mod && !enabled.has(mod)) return false;
    const cap = ROUTE_CAPABILITY[r.path];
    return !cap || caps.has(cap);
  });
  const editorId = /^\/studio\/([0-9A-Z]{26})$/.exec(path)?.[1] ?? null;
  const flowId = /^\/automations\/flow\/([A-Za-z0-9_-]{1,40})$/.exec(path)?.[1] ?? null;
  const route = editorId ? ROUTES[1] : flowId ? (visible.find((r) => r.path === '/automations') ?? ROUTES[0]) : (visible.find((r) => r.path === path) ?? visible[0] ?? ROUTES[0]);
  const Page = route.page;

  const logout = async () => {
    try {
      await api.post('/api/v1/auth/logout');
    } catch {
      /* sessione già scaduta */
    }
    setCsrf(null);
    const lost = keepOnlyOperator(null);
    if (lost) toast('bad', lostAdjusts(lost));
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
            {visible.map((r, i) => {
              const active = r.path === route.path;
              const header = r.section && r.section !== visible[i - 1]?.section ? <div className="px-2.5 pt-4 pb-1 text-[10px] font-semibold tracking-wider text-faint uppercase">{r.section}</div> : null;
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
            {visible.map((r) => (
              <button key={r.path} onClick={() => go(r.path)} className={cx('shrink-0 rounded-md px-2.5 py-1.5 text-xs', r.path === route.path ? 'bg-raised text-ink' : 'text-muted')}>
                {r.label}
              </button>
            ))}
          </div>
          <main className={cx('mx-auto w-full px-5 md:px-8', flowId ? 'max-w-none py-4' : 'py-8', editorId ? 'max-w-[1700px]' : flowId ? '' : 'max-w-6xl')}>
            {route.path !== '/security' && caps.has('security:manage') && (
              <Suspense fallback={null}>
                <SecurityBanner onOpen={() => go('/security')} />
              </Suspense>
            )}
            <Suspense fallback={<div className="py-16 text-center text-sm text-faint">Caricamento…</div>}>{editorId ? <StudioEditor id={editorId} /> : flowId && route.path === '/automations' ? <AutomationFlow id={flowId} /> : <Page />}</Suspense>
          </main>
        </div>
      </div>
    </LiveCtx.Provider>
  );
}

const lostAdjusts = (n: number) => `Sessione terminata con ${n === 1 ? 'una rettifica' : `${n} rettifiche`} dell’inventario dall’esito incerto: controlla la cronologia dei movimenti prima di ripeterle.`;

export function App(): ReactNode {
  const qc = useQueryClient();
  const toast = useToast();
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

  // Le rettifiche dell'inventario da chiarire appartengono a chi le ha inviate: fine sessione o altro account = eliminate.
  const operator = status.data ? (status.data.authenticated ? (status.data.user?.id ?? null) : null) : undefined;
  useEffect(() => {
    if (operator === undefined) return;
    const lost = keepOnlyOperator(operator);
    if (lost) toast('bad', lostAdjusts(lost));
  }, [operator, toast]);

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
