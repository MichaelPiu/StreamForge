import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Eye, EyeOff, KeyRound, MonitorPlay, Plus, ShieldOff, Trash2 } from 'lucide-react';
import type { OverlayDto } from '@streamforge/shared';
import { api, ApiError } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { Badge, Button, Card, Dot, Empty, Field, Input, PageHeader, useToast } from '../components/ui.tsx';

function maskUrl(url: string) {
  const i = url.lastIndexOf('/');
  return `${url.slice(0, i + 1)}${'•'.repeat(12)}${url.slice(-4)}`;
}

function OverlayCard({ o, clients, onChange }: { o: OverlayDto; clients: number; onChange: () => void }) {
  const toast = useToast();
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const act = async (name: string, fn: () => Promise<unknown>, ok: string, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(name);
    try {
      await fn();
      toast('ok', ok);
      onChange();
    } catch (e) {
      toast('bad', e instanceof ApiError ? e.message : 'Errore');
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    if (!o.url) return;
    try {
      await navigator.clipboard.writeText(o.url);
      toast('ok', 'URL copiato: incollalo in una Browser Source di OBS');
    } catch {
      setReveal(true);
      toast('bad', 'Copia non disponibile: seleziona l’URL manualmente');
    }
  };

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          {o.name} <Badge tone="violet">{o.kind}</Badge>
        </span>
      }
      description={
        <span className="flex items-center gap-1.5">
          <Dot tone={clients > 0 ? 'ok' : 'neutral'} /> {clients > 0 ? `${clients} sorgente${clients > 1 ? 'i' : ''} connessa${clients > 1 ? 'e' : ''}` : 'Nessuna sorgente connessa'}
        </span>
      }
      action={
        <Button
          variant="ghost"
          className="text-faint hover:text-bad"
          aria-label="Elimina overlay"
          loading={busy === 'delete'}
          onClick={() => act('delete', () => api.del(`/api/v1/overlays/${o.id}`), 'Overlay eliminato', `Eliminare "${o.name}"? Le Browser Source che lo usano smetteranno di funzionare.`)}
        >
          <Trash2 className="size-4" />
        </Button>
      }
    >
      {o.url ? (
        <>
          <Field label="URL Browser Source" hint="Tienilo privato: chi lo conosce può vedere gli eventi dell’overlay (non controllarli). Dimensioni consigliate in OBS: 1920 × 1080.">
            <div className="flex gap-2">
              <code className="flex h-9 min-w-0 flex-1 items-center overflow-x-auto rounded-lg border border-line bg-bg/60 px-3 font-mono text-[12px] whitespace-nowrap text-muted select-all">
                {reveal ? o.url : maskUrl(o.url)}
              </code>
              <Button onClick={() => setReveal((r) => !r)} aria-label={reveal ? 'Nascondi URL' : 'Mostra URL'}>
                {reveal ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
              </Button>
              <Button variant="primary" onClick={copy}>
                <Copy className="size-4" /> Copia
              </Button>
            </div>
          </Field>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              loading={busy === 'regen'}
              onClick={() => act('regen', () => api.post(`/api/v1/overlays/${o.id}/regenerate`), 'Nuovo URL generato: aggiorna la Browser Source in OBS', 'Generare un nuovo URL? Quello attuale smetterà di funzionare subito.')}
            >
              <KeyRound className="size-4" /> Rigenera URL
            </Button>
            <Button
              variant="danger"
              loading={busy === 'revoke'}
              onClick={() => act('revoke', () => api.post(`/api/v1/overlays/${o.id}/revoke`), 'URL revocato', 'Revocare l’URL? L’overlay resterà senza URL valido finché non ne generi uno nuovo.')}
            >
              <ShieldOff className="size-4" /> Revoca
            </Button>
            <a className="inline-flex h-9 items-center px-2 text-sm text-violet-soft hover:underline" href={`${o.url}?debug`} target="_blank" rel="noreferrer noopener">
              Apri anteprima
            </a>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted">URL revocato. Genera un nuovo URL per riattivare l’overlay.</span>
          <Button variant="primary" loading={busy === 'regen'} onClick={() => act('regen', () => api.post(`/api/v1/overlays/${o.id}/regenerate`), 'Nuovo URL generato')}>
            <KeyRound className="size-4" /> Genera URL
          </Button>
        </div>
      )}
    </Card>
  );
}

export function OverlaysPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const live = useLiveData();
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['overlays'] });

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post('/api/v1/overlays', { name: name.trim() || 'Overlay eventi', kind: 'events' });
      setName('');
      toast('ok', 'Overlay creato');
      refresh();
    } catch (err) {
      toast('bad', err instanceof ApiError ? err.message : 'Errore');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="Overlay" description="Ogni overlay ha un URL univoco da usare come Browser Source in OBS. Si riconnette da solo e recupera gli eventi persi." />
      <Card className="mb-6">
        <form onSubmit={create} className="flex flex-wrap items-end gap-3">
          <div className="min-w-56 flex-1">
            <Field label="Nuovo overlay eventi">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Overlay eventi" maxLength={80} />
            </Field>
          </div>
          <Button type="submit" variant="primary" loading={busy}>
            <Plus className="size-4" /> Crea overlay
          </Button>
        </form>
      </Card>
      {overlays.data && overlays.data.length === 0 && (
        <Empty icon={<MonitorPlay className="size-6" />} title="Nessun overlay">
          Crea un overlay, copia l’URL e aggiungilo in OBS come Browser Source (1920 × 1080).
        </Empty>
      )}
      <div className="grid gap-4">
        {overlays.data?.map((o) => <OverlayCard key={o.id} o={o} clients={live.overlayClients[o.id] ?? o.clients} onChange={refresh} />)}
      </div>
    </>
  );
}
