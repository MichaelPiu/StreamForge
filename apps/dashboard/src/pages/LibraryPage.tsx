import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderPlus, Heart, LayoutTemplate, Package, Play, Search, Sparkles } from 'lucide-react';
import { CATEGORY_LABELS, STYLE_LABELS, type OverlayDoc, type OverlayDto, type TemplateCategory, type TemplateMeta, type TemplateStyle } from '@streamforge/shared';
import { SAMPLE_EVENTS, TEMPLATES } from '@streamforge/overlay-runtime';
import { api } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { Badge, Button, Card, Empty, Input, Modal, PageHeader, Select, cx } from '../components/ui.tsx';
import { OverlayPreview, type PreviewHandle } from '../components/OverlayPreview.tsx';
import { Tabs, useRun } from '../components/forms.tsx';

interface Library {
  templates: TemplateMeta[];
  favorites: string[];
  recent: string[];
  collections: { id: string; name: string; items: string[] }[];
  packages: { id: string; name: string; version: string; author: string; license: string; status: string; format: string; createdAt: string; findingCount: number }[];
}

const docs = new Map<string, OverlayDoc>();
function templateDoc(id: string): OverlayDoc | null {
  if (!docs.has(id)) {
    const t = TEMPLATES.find((x) => x.meta.id === id);
    if (!t) return null;
    docs.set(id, t.build());
  }
  return docs.get(id)!;
}

/** Miniatura con anteprima reale; al passaggio del mouse riproduce l'animazione con dati d'esempio. */
function TemplateCard({ t, fav, onFav, onUse, onCollect }: { t: TemplateMeta; fav: boolean; onFav: () => void; onUse: () => void; onCollect: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [live, setLive] = useState(false);
  const handle = useRef<PreviewHandle | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setVisible(true), { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const doc = visible ? templateDoc(t.id) : null;
  const sample = SAMPLE_EVENTS[t.events[0] ?? 'follow'] ?? SAMPLE_EVENTS.follow!;
  return (
    <div ref={ref} className="group overflow-hidden rounded-xl border border-line bg-surface/80 transition hover:border-violet/40">
      <div
        className="relative"
        onMouseEnter={() => setLive(true)}
        onMouseLeave={() => setLive(false)}
      >
        {doc ? (
          live ? (
            <OverlayPreview doc={doc} mode="live" crop onReady={(h) => { handle.current = h; if (t.events.length) void h.play(sample); }} />
          ) : (
            <OverlayPreview doc={doc} mode="static" event={sample} crop />
          )
        ) : (
          <div className="aspect-video bg-raised" />
        )}
        <button onClick={onFav} className="absolute top-2 right-2 rounded-full bg-black/50 p-1.5 backdrop-blur" aria-label={fav ? 'Togli dai preferiti' : 'Aggiungi ai preferiti'}>
          <Heart className={cx('size-4', fav ? 'fill-rose-400 text-rose-400' : 'text-white/80')} />
        </button>
        {t.events.length > 0 && !live && (
          <span className="absolute bottom-2 left-2 flex items-center gap-1 rounded-md bg-black/55 px-2 py-0.5 text-[11px] text-white/90 backdrop-blur">
            <Play className="size-3" /> passa sopra per l’animazione
          </span>
        )}
      </div>
      <div className="p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold">{t.name}</div>
            <div className="mt-0.5 line-clamp-2 text-xs text-muted">{t.description}</div>
          </div>
          <Badge tone="violet">{t.aspect}</Badge>
        </div>
        <div className="mt-2 flex flex-wrap gap-1">
          <Badge>{STYLE_LABELS[t.style]}</Badge>
          <Badge tone="cyan">{CATEGORY_LABELS[t.category]}</Badge>
        </div>
        <div className="mt-3 flex gap-2">
          <Button variant="primary" className="flex-1" onClick={onUse}>
            <Sparkles className="size-4" /> Usa
          </Button>
          <Button variant="ghost" onClick={onCollect} aria-label="Aggiungi a una collezione">
            <FolderPlus className="size-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}

export function LibraryPage() {
  const qc = useQueryClient();
  const { navigate } = useLiveData();
  const lib = useQuery({ queryKey: ['studio', 'library'], queryFn: () => api.get<Library>('/api/v1/studio/library') });
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  const { run } = useRun();
  const [tab, setTab] = useState<'official' | 'favorites' | 'recent' | 'collections' | 'mine' | 'packages'>('official');
  const [q, setQ] = useState('');
  const [style, setStyle] = useState<TemplateStyle | ''>('');
  const [cat, setCat] = useState<TemplateCategory | ''>('');
  const [aspect, setAspect] = useState('');
  const [collecting, setCollecting] = useState<string | null>(null);
  const [newCol, setNewCol] = useState('');
  const favs = new Set(lib.data?.favorites ?? []);

  const filtered = useMemo(() => {
    let list = TEMPLATES.map((t) => t.meta);
    if (tab === 'favorites') list = list.filter((t) => favs.has(`template:${t.id}`));
    if (tab === 'recent') {
      const order = (lib.data?.recent ?? []).filter((r) => r.startsWith('template:')).map((r) => r.slice(9));
      list = order.map((id) => list.find((t) => t.id === id)).filter((t): t is TemplateMeta => !!t);
    }
    const s = q.toLowerCase();
    return list.filter((t) => (!style || t.style === style) && (!cat || t.category === cat) && (!aspect || t.aspect === aspect) && (!s || `${t.name} ${t.description} ${t.tags.join(' ')} ${STYLE_LABELS[t.style]} ${CATEGORY_LABELS[t.category]}`.toLowerCase().includes(s)));
  }, [tab, q, style, cat, aspect, lib.data]);

  const use = (t: TemplateMeta) =>
    run('use', async () => {
      const r = await api.post<{ id: string }>('/api/v1/studio/overlays', { name: t.name, mode: 'studio', templateId: t.id });
      await qc.invalidateQueries({ queryKey: ['overlays'] });
      navigate(`/studio/${r.id}`);
    }, 'Overlay creato dal template');
  const fav = (ref: string) => run('fav', async () => {
    await api.put(`/api/v1/studio/library/favorites/${encodeURIComponent(ref)}`, { on: !favs.has(ref) });
    await qc.invalidateQueries({ queryKey: ['studio', 'library'] });
  });

  const grid = (list: TemplateMeta[]) =>
    list.length ? (
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {list.map((t) => (
          <TemplateCard key={t.id} t={t} fav={favs.has(`template:${t.id}`)} onFav={() => void fav(`template:${t.id}`)} onUse={() => void use(t)} onCollect={() => setCollecting(`template:${t.id}`)} />
        ))}
      </div>
    ) : (
      <Empty icon={<LayoutTemplate className="size-6" />} title="Nessun template corrisponde ai filtri" />
    );

  return (
    <>
      <PageHeader title="Libreria overlay" description={`${TEMPLATES.length} template originali StreamForge, i tuoi overlay e i pacchetti importati. Anteprime reali: è lo stesso motore della Browser Source.`} />
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'official', label: 'Template ufficiali', badge: <Badge>{TEMPLATES.length}</Badge> },
          { id: 'favorites', label: 'Preferiti', badge: favs.size ? <Badge>{favs.size}</Badge> : undefined },
          { id: 'recent', label: 'Recenti' },
          { id: 'collections', label: 'Collezioni' },
          { id: 'mine', label: 'I miei overlay' },
          { id: 'packages', label: 'Pacchetti installati' },
        ]}
      />
      {(tab === 'official' || tab === 'favorites' || tab === 'recent') && (
        <>
          <div className="mb-4 grid gap-2 sm:grid-cols-[1fr_200px_220px_120px]">
            <div className="relative">
              <Search className="pointer-events-none absolute top-2.5 left-3 size-4 text-faint" />
              <Input className="pl-9" placeholder="Cerca per nome, stile, tag…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Select value={style} onChange={(e) => setStyle(e.target.value as TemplateStyle | '')}>
              <option value="">Tutti gli stili</option>
              {Object.entries(STYLE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
            <Select value={cat} onChange={(e) => setCat(e.target.value as TemplateCategory | '')}>
              <option value="">Tutte le tipologie</option>
              {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
            <Select value={aspect} onChange={(e) => setAspect(e.target.value)}>
              <option value="">Formato</option>
              <option value="16:9">16:9</option>
              <option value="9:16">9:16</option>
              <option value="1:1">1:1</option>
            </Select>
          </div>
          {grid(filtered)}
        </>
      )}
      {tab === 'collections' && (
        <div className="space-y-6">
          {lib.data?.collections.length ? (
            lib.data.collections.map((c) => (
              <Card key={c.id} title={c.name} action={<Button variant="ghost" onClick={() => void run('d', async () => { await api.del(`/api/v1/studio/library/collections/${c.id}`); await qc.invalidateQueries({ queryKey: ['studio', 'library'] }); })}>Elimina</Button>}>
                {grid(c.items.filter((i) => i.startsWith('template:')).map((i) => TEMPLATES.find((t) => t.meta.id === i.slice(9))?.meta).filter((t): t is TemplateMeta => !!t))}
              </Card>
            ))
          ) : (
            <Empty title="Nessuna collezione">Usa il pulsante cartella su un template per creare una collezione.</Empty>
          )}
        </div>
      )}
      {tab === 'mine' && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {overlays.data?.map((o) => (
            <Card key={o.id} title={o.name} description={o.templateId ? `da ${TEMPLATES.find((t) => t.meta.id === o.templateId)?.meta.name ?? o.templateId}` : o.mode} action={<Badge tone="violet">{o.mode}</Badge>}>
              <Button onClick={() => navigate(o.mode === 'studio' ? `/studio/${o.id}` : '/overlays')}>{o.mode === 'studio' ? 'Apri nell’editor' : 'Gestisci URL'}</Button>
            </Card>
          ))}
        </div>
      )}
      {tab === 'packages' && (
        <Card title="Pacchetti importati" action={<Button onClick={() => navigate('/import')}>Importa</Button>}>
          {lib.data?.packages.length ? (
            <div className="divide-y divide-line/60 text-sm">
              {lib.data.packages.map((p) => (
                <div key={p.id} className="flex items-center gap-3 py-2">
                  <Package className="size-4 text-faint" />
                  <span className="flex-1">
                    {p.name} <span className="text-faint">v{p.version}</span>
                  </span>
                  <span className="text-xs text-muted">{p.author || 'autore sconosciuto'} · {p.license}</span>
                  <Badge tone={p.status === 'approved' ? 'ok' : p.status === 'rejected' ? 'bad' : 'warn'}>{p.status}</Badge>
                </div>
              ))}
            </div>
          ) : (
            <Empty title="Nessun pacchetto importato" />
          )}
        </Card>
      )}
      {collecting && (
        <Modal title="Aggiungi a una collezione" onClose={() => setCollecting(null)}>
          <div className="space-y-2">
            {lib.data?.collections.map((c) => (
              <Button key={c.id} className="w-full justify-start" onClick={() => void run('c', async () => { await api.put(`/api/v1/studio/library/collections/${c.id}`, { name: c.name, items: [...new Set([...c.items, collecting])] }); await qc.invalidateQueries({ queryKey: ['studio', 'library'] }); setCollecting(null); }, 'Aggiunto')}>
                {c.name}
              </Button>
            ))}
          </div>
          <div className="flex gap-2">
            <Input placeholder="Nuova collezione" value={newCol} onChange={(e) => setNewCol(e.target.value)} />
            <Button disabled={!newCol.trim()} onClick={() => void run('n', async () => { await api.put('/api/v1/studio/library/collections/new', { name: newCol.trim(), items: [collecting] }); await qc.invalidateQueries({ queryKey: ['studio', 'library'] }); setCollecting(null); setNewCol(''); }, 'Collezione creata')}>
              Crea
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
