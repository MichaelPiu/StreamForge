import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, LayoutTemplate, MonitorPlay, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import type { OverlayDoc, OverlayDto } from '@streamforge/shared';
import { TEMPLATES } from '@streamforge/overlay-runtime';
import { api } from '../../lib/api.ts';
import { useLiveData } from '../../lib/live-context.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, PageHeader, Select } from '../../components/ui.tsx';
import { OverlayPreview } from '../../components/OverlayPreview.tsx';
import { useRun } from '../../components/forms.tsx';

function Thumb({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['studio', 'overlay', id], queryFn: () => api.get<{ doc: OverlayDoc | null; previewToken: string }>(`/api/v1/studio/overlays/${id}`), staleTime: 30_000 });
  if (!q.data?.doc) return <div className="grid aspect-video place-items-center bg-raised text-xs text-faint">nessuna anteprima</div>;
  return <OverlayPreview doc={q.data.doc} mode="static" previewToken={q.data.previewToken} overlayId={id} crop />;
}

export function StudioPage() {
  const qc = useQueryClient();
  const { navigate, overlayClients } = useLiveData();
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  const { run } = useRun();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('Nuovo overlay');
  const [mode, setMode] = useState<'studio' | 'effects' | 'events'>('studio');
  const [aspect, setAspect] = useState<'16:9' | '9:16' | '1:1'>('16:9');
  const studio = overlays.data?.filter((o) => o.mode === 'studio') ?? [];
  const others = overlays.data?.filter((o) => o.mode !== 'studio') ?? [];

  const create = () =>
    run('c', async () => {
      const dims = aspect === '9:16' ? { width: 1080, height: 1920 } : aspect === '1:1' ? { width: 1080, height: 1080 } : { width: 1920, height: 1080 };
      const r = await api.post<{ id: string }>('/api/v1/studio/overlays', { name, mode, ...(mode === 'studio' ? { doc: { format: 'streamforge.overlay', ...dims, layers: [] } } : {}) });
      await qc.invalidateQueries({ queryKey: ['overlays'] });
      setCreating(false);
      navigate(mode === 'studio' ? `/studio/${r.id}` : mode === 'effects' ? '/effects' : '/overlays');
    }, 'Overlay creato');

  return (
    <>
      <PageHeader
        title="Overlay Studio"
        description="Progetta alert, scene e widget con l’editor visuale, oppure parti da uno dei template originali."
        action={
          <div className="flex gap-2">
            <Button onClick={() => navigate('/library')}>
              <LayoutTemplate className="size-4" /> Template
            </Button>
            <Button variant="primary" onClick={() => setCreating(true)}>
              <Plus className="size-4" /> Nuovo overlay
            </Button>
          </div>
        }
      />
      {studio.length ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {studio.map((o) => (
            <div key={o.id} className="overflow-hidden rounded-xl border border-line bg-surface/80">
              <button className="block w-full" onClick={() => navigate(`/studio/${o.id}`)} aria-label={`Modifica ${o.name}`}>
                <Thumb id={o.id} />
              </button>
              <div className="flex items-center gap-2 p-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold">{o.name}</div>
                  <div className="text-xs text-muted">
                    {o.templateId ? (TEMPLATES.find((t) => t.meta.id === o.templateId)?.meta.name ?? o.templateId) : 'da zero'} · {(overlayClients[o.id] ?? o.clients) > 0 ? <span className="text-ok">in OBS</span> : 'non collegato'}
                  </div>
                </div>
                <Button variant="ghost" onClick={() => navigate(`/studio/${o.id}`)} aria-label="Modifica">
                  <Pencil className="size-4" />
                </Button>
                <Button variant="ghost" onClick={() => void run('d', async () => { await api.post(`/api/v1/studio/overlays/${o.id}/duplicate`); await qc.invalidateQueries({ queryKey: ['overlays'] }); }, 'Duplicato')} aria-label="Duplica">
                  <Copy className="size-4" />
                </Button>
                <Button variant="ghost" className="hover:text-bad" onClick={() => void run('x', async () => { if (!window.confirm(`Eliminare "${o.name}"?`)) return; await api.del(`/api/v1/overlays/${o.id}`); await qc.invalidateQueries({ queryKey: ['overlays'] }); }, 'Eliminato')} aria-label="Elimina">
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <Empty icon={<Sparkles className="size-6" />} title="Nessun overlay dello Studio">
          Crea un overlay vuoto o scegli un template dalla libreria: ogni template diventa un documento modificabile.
        </Empty>
      )}
      {others.length > 0 && (
        <Card className="mt-6" title="Altri overlay" description="Overlay “Eventi” (card della 0.1.0) e “Interactive GIF & Sound”." action={<Button variant="ghost" onClick={() => navigate('/overlays')}><MonitorPlay className="size-4" /> Gestisci URL</Button>}>
          <div className="flex flex-wrap gap-2">
            {others.map((o) => (
              <Badge key={o.id} tone={o.mode === 'effects' ? 'violet' : 'neutral'}>
                {o.name} · {o.mode}
              </Badge>
            ))}
          </div>
        </Card>
      )}
      {creating && (
        <Modal title="Nuovo overlay" onClose={() => setCreating(false)}>
          <Field label="Nome">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Tipo">
            <Select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              <option value="studio">Overlay Studio (editor visuale)</option>
              <option value="effects">Interactive GIF & Sound (effetti degli spettatori)</option>
              <option value="events">Eventi (card semplici, come la 0.1.0)</option>
            </Select>
          </Field>
          {mode === 'studio' && (
            <Field label="Formato">
              <Select value={aspect} onChange={(e) => setAspect(e.target.value as typeof aspect)}>
                <option value="16:9">16:9 (1920×1080)</option>
                <option value="9:16">9:16 verticale (1080×1920)</option>
                <option value="1:1">1:1 (1080×1080)</option>
              </Select>
            </Field>
          )}
          <Button variant="primary" onClick={() => void create()} disabled={!name.trim()}>
            Crea
          </Button>
        </Modal>
      )}
    </>
  );
}
