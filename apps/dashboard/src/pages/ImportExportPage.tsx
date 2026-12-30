import { useState, type DragEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileUp, Package, ShieldAlert, Trash2, Upload } from 'lucide-react';
import type { AutomationBundle, AutomationCompatReport, CompatLoss, OverlayDto } from '@streamforge/shared';
import { api, downloadPost, saveBlob, uploadFile } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, useToast } from '../components/ui.tsx';
import { Tabs, Toggle, useRun } from '../components/forms.tsx';

interface Finding {
  file: string;
  kind: string;
  detail: string;
  line: number;
}
interface PackageDetail {
  id: string;
  name: string;
  version: string;
  author: string;
  license: string;
  source: string | null;
  description: string;
  format: string;
  findings: Finding[];
  hosts: string[];
  grantedHosts: string[];
  status: 'review' | 'approved' | 'rejected';
  files?: { path: string; mime: string; size: number }[];
  overlays: { name: string; mode: string; layers: number; compat: string; fields: Record<string, { type: string; label?: string; value?: unknown }> | null }[];
  warnings: string[];
  reviewToken: string;
}

const KIND_LABEL: Record<string, string> = { 'external-url': 'URL esterno', 'external-script': 'Script esterno', 'network-api': 'Richiesta di rete', 'dynamic-code': 'Codice dinamico', storage: 'Archiviazione', navigation: 'Navigazione', embed: 'Contenuto incorporato' };

function Review({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const { navigate } = useLiveData();
  const p = useQuery({ queryKey: ['studio', 'package', id], queryFn: () => api.get<PackageDetail>(`/api/v1/studio/packages/${id}`) });
  const { run } = useRun();
  const [granted, setGranted] = useState<string[]>([]);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState(false);
  if (!p.data) return null;
  const d = p.data;
  const mediaFields = Object.entries(d.overlays[0]?.fields ?? {}).filter(([, f]) => /image|video|sound|audio/.test(f.type));
  return (
    <Modal title={`Revisione · ${d.name}`} onClose={onClose}>
      <div className="max-h-[72vh] space-y-4 overflow-y-auto pr-1 text-sm">
        <div className="flex flex-wrap gap-2">
          <Badge tone="violet">{d.format}</Badge>
          <Badge>v{d.version}</Badge>
          <Badge>{d.author || 'autore sconosciuto'}</Badge>
          <Badge tone={d.license === 'sconosciuta' ? 'warn' : 'neutral'}>licenza: {d.license}</Badge>
          <Badge tone={d.status === 'approved' ? 'ok' : d.status === 'rejected' ? 'bad' : 'warn'}>{d.status}</Badge>
        </div>
        {d.license === 'sconosciuta' && <Notice tone="warn" title="Licenza non indicata">Usa il pacchetto solo se hai il diritto di farlo (es. acquistato o creato da te).</Notice>}
        <Notice tone="info" title="Nessun codice è stato eseguito">Il pacchetto resta inattivo finché non lo approvi. Il codice gira poi in una sandbox isolata, senza accesso a cookie, dashboard o rete, salvo i domini che concedi qui.</Notice>
        {d.warnings.length > 0 && (
          <div>
            <div className="mb-1 font-medium">Avvisi</div>
            <ul className="list-disc space-y-1 pl-5 text-[13px] text-warn">
              {d.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </div>
        )}
        <div>
          <div className="mb-1 font-medium">Contenuto ({d.files?.length ?? 0} file, {d.overlays.length} overlay)</div>
          <div className="max-h-32 overflow-y-auto rounded-lg border border-line p-2 font-mono text-[11px] text-muted">
            {d.files?.map((f) => (
              <div key={f.path}>
                {f.path} · {f.mime} · {Math.round(f.size / 1024)} KB
              </div>
            ))}
          </div>
        </div>
        <div>
          <div className="mb-1 flex items-center gap-1.5 font-medium">
            <ShieldAlert className="size-4 text-warn" /> Analisi del codice ({d.findings.length})
          </div>
          {d.findings.length ? (
            <div className="max-h-40 overflow-y-auto rounded-lg border border-line text-[12px]">
              {d.findings.map((f, i) => (
                <div key={i} className="flex gap-2 border-b border-line/50 px-2 py-1 last:border-0">
                  <Badge tone={f.kind === 'network-api' || f.kind === 'external-script' || f.kind === 'dynamic-code' ? 'warn' : 'neutral'}>{KIND_LABEL[f.kind] ?? f.kind}</Badge>
                  <span className="min-w-0 flex-1 truncate font-mono">{f.detail}</span>
                  <span className="text-faint">{f.file}:{f.line}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-muted">Nessun URL esterno né API di rete trovati.</p>
          )}
        </div>
        {d.hosts.length > 0 && d.status === 'review' && (
          <div>
            <div className="mb-1 font-medium">Domini richiesti: concedi solo quelli di cui ti fidi</div>
            {d.hosts.map((h) => (
              <Toggle key={h} checked={granted.includes(h)} onChange={(v) => setGranted(v ? [...granted, h] : granted.filter((x) => x !== h))} label={h} />
            ))}
          </div>
        )}
        {mediaFields.length > 0 && d.status === 'review' && (
          <div>
            <div className="mb-1 font-medium">Sostituisci le risorse esterne del widget</div>
            {mediaFields.map(([k, f]) => (
              <div key={k} className="mb-2 flex items-center gap-2">
                <span className="w-40 truncate">{f.label ?? k}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-faint">{fields[k] ?? String(f.value ?? '')}</span>
                <label className="cursor-pointer text-xs text-violet-soft hover:underline">
                  Carica…
                  <input type="file" hidden onChange={(e) => { const file = e.target.files?.[0]; if (file) void run('u', async () => { const r = await uploadFile<{ asset: { id: string } }>(`/api/v1/studio/assets?name=${encodeURIComponent(file.name)}`, file); setFields({ ...fields, [k]: `asset:${r.asset.id}` }); }, 'Risorsa sostituita'); }} />
                </label>
              </div>
            ))}
          </div>
        )}
        <div>
          <Button onClick={() => setPreview((x) => !x)}>{preview ? 'Chiudi anteprima' : 'Anteprima in sandbox (rete bloccata)'}</Button>
          {preview && <iframe title="Anteprima del pacchetto" sandbox="allow-scripts" referrerPolicy="no-referrer" src={`/overlay/review/${d.reviewToken}`} className="mt-2 aspect-video w-full rounded-lg border border-line bg-[repeating-conic-gradient(#1b1d2b_0%_25%,#141621_0%_50%)] bg-[length:24px_24px]" />}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {d.status === 'review' && (
          <>
            <Button variant="primary" onClick={() => void run('a', async () => { await api.post(`/api/v1/studio/packages/${id}/review`, { status: 'approved', grantedHosts: granted, ...(Object.keys(fields).length ? { fieldValues: fields } : {}) }); await p.refetch(); }, 'Pacchetto approvato')}>
              Approva
            </Button>
            <Button variant="danger" onClick={() => void run('r', async () => { await api.post(`/api/v1/studio/packages/${id}/review`, { status: 'rejected', grantedHosts: [] }); await p.refetch(); }, 'Pacchetto rifiutato')}>
              Rifiuta
            </Button>
          </>
        )}
        {d.status === 'approved' && (
          <Button variant="primary" onClick={() => void run('i', async () => { const r = await api.post<{ overlays: string[] }>(`/api/v1/studio/packages/${id}/install`); await qc.invalidateQueries({ queryKey: ['overlays'] }); onClose(); navigate(r.overlays.length === 1 ? `/studio/${r.overlays[0]}` : '/studio'); }, 'Installato come overlay')}>
            Installa come overlay
          </Button>
        )}
        <Button variant="ghost" className="hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/studio/packages/${id}`); await qc.invalidateQueries({ queryKey: ['studio'] }); onClose(); }, 'Pacchetto eliminato')}>
          <Trash2 className="size-4" /> Elimina
        </Button>
      </div>
    </Modal>
  );
}

function Importer() {
  const qc = useQueryClient();
  const pkgs = useQuery({ queryKey: ['studio', 'packages'], queryFn: () => api.get<{ id: string; name: string; version: string; format: string; status: string; createdAt: string }[]>('/api/v1/studio/packages') });
  const { run, busy } = useRun();
  const [review, setReview] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [last, setLast] = useState<string | null>(null);
  const importFiles = async (files: FileList | File[]) => {
    for (const f of [...files]) {
      const r = await run('imp', () => uploadFile<{ kind: string; packageId?: string; assets?: { name: string; duplicate: boolean }[] }>(`/api/v1/studio/import?name=${encodeURIComponent(f.name)}`, f));
      if (!r) continue;
      if (r.kind === 'package' && r.packageId) setReview(r.packageId);
      else setLast(`${f.name}: ${r.assets?.[0]?.duplicate ? 'già presente nella libreria' : 'aggiunto alle risorse'}`);
    }
    await qc.invalidateQueries({ queryKey: ['studio'] });
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (e.dataTransfer.files.length) void importFiles(e.dataTransfer.files);
  };
  return (
    <div className="space-y-6">
      <label
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-12 text-center transition ${over ? 'border-violet bg-violet/10' : 'border-line hover:border-line-strong'}`}
      >
        <FileUp className="mb-3 size-8 text-faint" />
        <div className="font-medium">{busy === 'imp' ? 'Analisi in corso…' : 'Trascina qui i file o fai clic per sceglierli'}</div>
        <div className="mt-1 max-w-lg text-[13px] text-muted">.sf-overlay · ZIP con HTML/CSS/JS · widget personalizzati in formato StreamElements (cartella o JSON con html/css/js/fields) · pagina .html · immagini, SVG, GIF, WebP, video MP4/WebM, audio, font. Massimo 60 MB.</div>
        <input type="file" hidden multiple accept=".sf-overlay,.zip,.json,.html,.htm,image/*,.svg,video/mp4,video/webm,audio/*,.woff,.woff2,.ttf,.otf" onChange={(e) => e.target.files && void importFiles(e.target.files)} />
      </label>
      {last && <Notice tone="ok" title={last} />}
      <Card title="Pacchetti importati">
        {pkgs.data?.length ? (
          <div className="divide-y divide-line/60 text-sm">
            {pkgs.data.map((p) => (
              <button key={p.id} onClick={() => setReview(p.id)} className="flex w-full items-center gap-3 py-2 text-left hover:bg-white/[0.02]">
                <Package className="size-4 text-faint" />
                <span className="flex-1">{p.name} <span className="text-faint">v{p.version}</span></span>
                <Badge>{p.format}</Badge>
                <Badge tone={p.status === 'approved' ? 'ok' : p.status === 'rejected' ? 'bad' : 'warn'}>{p.status}</Badge>
              </button>
            ))}
          </div>
        ) : (
          <Empty title="Nessun pacchetto" />
        )}
      </Card>
      {review && <Review id={review} onClose={() => setReview(null)} />}
    </div>
  );
}

function Exporter() {
  const overlays = useQuery({ queryKey: ['overlays'], queryFn: () => api.get<OverlayDto[]>('/api/v1/overlays') });
  const exportable = overlays.data?.filter((o) => o.mode === 'studio') ?? [];
  const [sel, setSel] = useState<string[]>([]);
  const [meta, setMeta] = useState({ name: 'I miei overlay', author: '', license: 'Tutti i diritti riservati', version: '1.0.0', description: '' });
  const { run } = useRun();
  // M5 (C2): prima di esportare, cosa perderebbe la 0.2.0. Con perdite serve una conferma esplicita.
  const [losses, setLosses] = useState<CompatLoss[] | null>(null);
  const toast = useToast();
  const download = async (acknowledgeLosses: boolean) => {
    const r = await downloadPost('/api/v1/studio/export', { overlayIds: sel, ...meta, ...(acknowledgeLosses ? { acknowledgeLosses: true } : {}) });
    saveBlob(r.blob, r.fileName);
    toast('ok', 'Esportato');
  };
  const startExport = () =>
    void run('e', async () => {
      const c = await api.post<{ losses: CompatLoss[] }>('/api/v1/studio/export/check', { overlayIds: sel });
      if (c.losses.length) {
        setLosses(c.losses);
        return;
      }
      await download(false);
    });
  return (
    <Card title="Esporta overlay (.sf-overlay)" description="Un archivio portabile con documenti, risorse, codice, variabili e metadati (autore, versione, licenza). Si reimporta su qualsiasi StreamForge senza perdere impostazioni.">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {exportable.map((o) => (
          <Toggle key={o.id} checked={sel.includes(o.id)} onChange={(v) => setSel(v ? [...sel, o.id] : sel.filter((x) => x !== o.id))} label={o.name} />
        ))}
        {!exportable.length && <p className="text-sm text-muted">Nessun overlay dello Studio da esportare.</p>}
      </div>
      <div className="mt-4 grid gap-2 sm:grid-cols-4">
        <Field label="Nome del pacchetto">
          <Input value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} />
        </Field>
        <Field label="Autore">
          <Input value={meta.author} onChange={(e) => setMeta({ ...meta, author: e.target.value })} />
        </Field>
        <Field label="Licenza">
          <Input value={meta.license} onChange={(e) => setMeta({ ...meta, license: e.target.value })} />
        </Field>
        <Field label="Versione (SemVer)">
          <Input value={meta.version} onChange={(e) => setMeta({ ...meta, version: e.target.value })} />
        </Field>
      </div>
      <div className="mt-3 flex gap-2">
        <Button variant="primary" disabled={!sel.length} onClick={startExport}>
          <Download className="size-4" /> Esporta selezionati
        </Button>
        <Button disabled={!exportable.length} onClick={() => setSel(exportable.map((o) => o.id))}>Seleziona tutti (collezione completa)</Button>
      </div>
      {losses && (
        <Modal title="Compatibilità con StreamForge 0.2.0" onClose={() => setLosses(null)}>
          <p className="text-sm">Il pacchetto si importa anche nella 0.2.0, ma queste funzioni della 0.3.0 lì non esistono e andrebbero perse. Nella 0.3.0 il pacchetto resta identico.</p>
          <ul className="mt-3 space-y-2 text-sm">
            {losses.map((l) => (
              <li key={l.feature}>
                <strong>{l.label}</strong>
                <div className="text-xs text-faint">Livelli: {l.layers.join(', ')}</div>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setLosses(null)}>Annulla</Button>
            <Button variant="primary" onClick={() => void run('e', async () => { await download(true); setLosses(null); })}>
              <Download className="size-4" /> Esporta comunque
            </Button>
          </div>
        </Modal>
      )}
      <p className="mt-3 text-xs text-faint">Il backup completo dell’installazione (overlay, risorse, automazioni, impostazioni, cifrato) si scarica da Sicurezza dati → Scarica backup.</p>
    </Card>
  );
}

type AutomationCheck = AutomationCompatReport & { actions: number; commands: number; fullVersion: 1 | 2; requires: '0.3.0' | '0.4.0' | null };
const IMPORT_LABELS: Record<string, string> = { actions: 'azioni', triggers: 'trigger', queues: 'code', commands: 'comandi', timers: 'timer', schedules: 'pianificazioni', pinnedToTwitch: 'moderazioni fissate su Twitch (come nella 0.2.0)' };

function Automations() {
  const qc = useQueryClient();
  const { run } = useRun();
  const toast = useToast();
  const [mode, setMode] = useState<'copy' | 'merge'>('copy');
  const [scripts, setScripts] = useState<string[]>([]);
  const [timersOff, setTimersOff] = useState(0);
  const [managed, setManaged] = useState<string[]>([]);
  const [res, setRes] = useState<string | null>(null);
  // R1: prima di esportare, cosa la 0.2.0 rifiuterebbe o eseguirebbe in modo diverso. Con differenze
  // si sceglie: file completo (solo 0.3.0, versione 2) o file per la 0.2.0 senza le automazioni elencate.
  const [check, setCheck] = useState<AutomationCheck | null>(null);
  const body = { name: 'Automazioni StreamForge' };
  const download = async (target: '0.3.0' | '0.2.0') => {
    const b = await api.post<AutomationBundle>('/api/v1/automation/export', { ...body, target, ...(target === '0.2.0' ? { acknowledgeLosses: true } : {}) });
    saveBlob(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }), target === '0.2.0' ? 'automazioni-0.2.0.sf-automation.json' : 'automazioni.sf-automation.json');
    toast('ok', target === '0.2.0' ? `Esportate per la 0.2.0: ${b.actions.length} azioni` : 'Esportate');
  };
  const startExport = () =>
    void run('x', async () => {
      const c = await api.post<AutomationCheck>('/api/v1/automation/export/check', body);
      if (!c.compatible) {
        setCheck(c);
        return;
      }
      await download('0.3.0');
    });
  return (
    <Card title="Automazioni (azioni, trigger, comandi, timer, code)" description="File .sf-automation.json: per condividere o salvare le automazioni.">
      <div className="flex flex-wrap gap-2">
        <Button onClick={startExport}>
          <Download className="size-4" /> Esporta tutte
        </Button>
        <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-lg border border-line bg-raised px-3.5 text-sm font-medium hover:border-line-strong">
          <Upload className="size-4" /> Importa…
          <input type="file" hidden accept=".json,application/json" onChange={(e) => { const f = e.target.files?.[0]; if (f) void run('i', async () => { const bundle = JSON.parse(await f.text()) as unknown; const { scriptsDisabled, timersLeftOff, managedSkipped, ...r } = await api.post<Record<string, number> & { scriptsDisabled?: string[]; timersLeftOff?: number; managedSkipped?: string[] }>('/api/v1/automation/import', { bundle, mode }); await qc.invalidateQueries({ queryKey: ['automation'] }); setRes(Object.entries(r).map(([k, v]) => `${v} ${IMPORT_LABELS[k] ?? k}`).join(', ')); setScripts(scriptsDisabled ?? []); setTimersOff(timersLeftOff ?? 0); setManaged(managedSkipped ?? []); }, 'Importate'); }} />
        </label>
        <Toggle checked={mode === 'merge'} onChange={(v) => setMode(v ? 'merge' : 'copy')} label="Sovrascrivi elementi con lo stesso id" hint="Spento = importa come copie, senza toccare l’esistente" />
      </div>
      {res && <p className="mt-2 text-sm text-ok">Importati: {res}</p>}
      {managed.length > 0 && (
        <Notice tone="warn" title={`Azioni dei collegamenti Channel Points non importate: ${managed.join(', ')}`}>
          Appartengono a un collegamento e un file non le sostituisce. Se una è stata modificata o eliminata, usa «Ripara» in Community → Channel Points.
        </Notice>
      )}
      {timersOff > 0 && (
        <p role="status" className="mt-2 text-sm text-warn">
          Configurazione importata. Timer già spenti e non riattivati automaticamente: {timersOff}. Puoi accenderli in «Comandi e timer».
        </p>
      )}
      {scripts.length > 0 && (
        <p role="alert" className="mt-2 text-sm text-warn">
          Contengono script e sono state importate disattivate: {scripts.join(', ')}. Leggi il codice nell’editor delle automazioni prima di attivarle.
        </p>
      )}
      {check && (
        <Modal title="Compatibilità con StreamForge 0.2.0" onClose={() => setCheck(null)}>
          <p className="text-sm">
            Il file completo funziona solo nella {check.requires ?? '0.3.0'} o successive: la 0.2.0 lo rifiuta per intero, senza importare nulla. Il file per la 0.2.0 contiene {check.includedActions.length} di {check.actions} azioni; queste restano fuori perché lì non esisterebbero o si comporterebbero in modo diverso:
          </p>
          <ul className="mt-3 max-h-72 space-y-2 overflow-auto text-sm">
            {check.entries.map((en) => (
              <li key={`${en.kind}:${en.id}`}>
                <strong>{en.kind === 'command' ? 'Comando' : 'Azione'} «{en.name}»</strong>
                <ul className="ml-4 list-disc text-xs text-faint">
                  {en.issues.map((i, k) => (
                    <li key={k}>{i.label}{i.severity === 'cosmetic' ? ' (solo aspetto, non esclusa)' : ''}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Button onClick={() => setCheck(null)}>Annulla</Button>
            <Button disabled={!check.includedActions.length} onClick={() => void run('x', async () => { await download('0.2.0'); setCheck(null); })}>
              <Download className="size-4" /> Esporta per 0.2.0 ({check.includedActions.length} di {check.actions} azioni)
            </Button>
            <Button variant="primary" onClick={() => void run('x', async () => { await download('0.3.0'); setCheck(null); })}>
              <Download className="size-4" /> Esporta completo (solo {check.requires ?? '0.3.0'}+)
            </Button>
          </div>
        </Modal>
      )}
    </Card>
  );
}

export function ImportExportPage() {
  const [tab, setTab] = useState<'import' | 'export' | 'automation'>('import');
  return (
    <>
      <PageHeader title="Import / Export" description="Importa overlay acquistati, scaricati o creati da altri designer, con revisione di sicurezza prima dell’attivazione; esporta i tuoi overlay e le automazioni." />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'import', label: 'Importa' }, { id: 'export', label: 'Esporta overlay' }, { id: 'automation', label: 'Automazioni' }]} />
      {tab === 'import' && <Importer />}
      {tab === 'export' && <Exporter />}
      {tab === 'automation' && <Automations />}
    </>
  );
}
