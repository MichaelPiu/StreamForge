import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Gift, Heart, Pause, Play, Plus, Save, Search, SkipForward, Square, Trash2, Volume2, X } from 'lucide-react';
import { newEffect, type EffectDef, type EffectJob, type EffectsSettings, type GifResult, type MediaRef, type SoundDef } from '@streamforge/shared';
import { giphyProvider, playSynth, tenorProvider, unlockAudio, type GifProvider } from '@streamforge/overlay-runtime';
import { api, uploadFile } from '../lib/api.ts';
import { useLiveData } from '../lib/live-context.ts';
import { Badge, Button, Card, Empty, Field, Input, Modal, Notice, PageHeader, Select } from '../components/ui.tsx';
import { Tabs, Textarea, Toggle, useRun } from '../components/forms.tsx';

interface EffectsData {
  effects: EffectDef[];
  sounds: SoundDef[];
  settings: EffectsSettings;
  bindings: { id: string; kind: string; ref: string; actionId: string; config: Record<string, unknown> }[];
  builtins: string[];
  synths: string[];
}

type Tab = 'explorer' | 'sounds' | 'effects' | 'commands' | 'points' | 'queue' | 'history' | 'player' | 'providers';

function useEffectsData() {
  return useQuery({ queryKey: ['effects'], queryFn: () => api.get<EffectsData>('/api/v1/effects') });
}

function useProviders() {
  const keys = useQuery({ queryKey: ['effects', 'keys'], queryFn: () => api.get<{ giphy: string | null; tenor: string | null }>('/api/v1/effects/providers/keys'), staleTime: 60_000 });
  return useMemo(() => {
    const p: Partial<Record<'giphy' | 'tenor', GifProvider>> = {};
    if (keys.data?.giphy) p.giphy = giphyProvider(keys.data.giphy);
    if (keys.data?.tenor) p.tenor = tenorProvider(keys.data.tenor);
    return p;
  }, [keys.data]);
}

// --- GIF Explorer ------------------------------------------------------------------
function Explorer({ data, onUse }: { data: EffectsData; onUse: (r: GifResult) => void }) {
  const providers = useProviders();
  const qc = useQueryClient();
  const gifs = useQuery({ queryKey: ['effects', 'gifs'], queryFn: () => api.get<{ favorites: { provider: string; id: string; title: string }[]; history: { query: string }[] }>('/api/v1/effects/gifs') });
  const ids = Object.keys(providers) as ('giphy' | 'tenor')[];
  const [prov, setProv] = useState<'giphy' | 'tenor'>(ids[0] ?? 'giphy');
  const [q, setQ] = useState('');
  const [results, setResults] = useState<GifResult[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [cats, setCats] = useState<{ name: string; query: string }[]>([]);
  const [favView, setFavView] = useState(false);
  const p = providers[prov];
  const rating = data.settings.requests.rating;
  useEffect(() => {
    if (ids.length && !providers[prov]) setProv(ids[0]!);
  }, [ids.join()]);
  const load = async (fn: () => Promise<GifResult[]>) => {
    setErr(null);
    try {
      setResults(await fn());
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    if (!p) return;
    void load(async () => (await p.trending({ limit: 24, rating })).results);
    p.categories().then((c) => setCats(c.slice(0, 16)), () => setCats([]));
  }, [p]);
  const favs = new Set((gifs.data?.favorites ?? []).map((f) => `${f.provider}:${f.id}`));
  const toggleFav = (r: GifResult) => void api.put('/api/v1/effects/gifs/favorites', { provider: r.provider, id: r.id, title: r.title, on: !favs.has(`${r.provider}:${r.id}`) }).then(() => qc.invalidateQueries({ queryKey: ['effects', 'gifs'] }));
  const showFavs = () => {
    setFavView(true);
    const mine = (gifs.data?.favorites ?? []).filter((f) => f.provider === prov).map((f) => f.id);
    if (p) void load(() => p.byIds(mine, { rating: 'pg-13' }));
  };
  if (!p)
    return (
      <Notice tone="info" title="Nessun provider GIF configurato">
        Aggiungi una chiave GIPHY o Tenor nella scheda Provider. Senza provider puoi comunque usare GIF, immagini e video caricati e gli effetti integrati.
      </Notice>
    );
  return (
    <Card
      title="GIF Explorer"
      description={`Le ricerche partono dal tuo browser verso ${prov === 'giphy' ? 'GIPHY' : 'Tenor'} (come richiesto dal provider); StreamForge salva solo gli id dei preferiti.`}
      action={
        <Select value={prov} onChange={(e) => setProv(e.target.value as 'giphy')} className="w-32">
          {ids.map((i) => (
            <option key={i} value={i}>
              {i === 'giphy' ? 'GIPHY' : 'Tenor'}
            </option>
          ))}
        </Select>
      }
    >
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setFavView(false);
          if (q.trim()) void load(async () => (await p.search(q.trim(), { limit: 30, rating })).results);
        }}
      >
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={prov === 'tenor' ? 'Search Tenor' : 'Cerca su GIPHY'} />
        <Button type="submit" variant="primary">
          <Search className="size-4" />
        </Button>
        <Button type="button" onClick={showFavs}>
          <Heart className="size-4" /> Preferiti
        </Button>
      </form>
      <div className="mt-2 flex flex-wrap gap-1">
        {cats.map((c) => (
          <button key={c.name} className="rounded-md border border-line px-2 py-0.5 text-xs text-muted hover:text-ink" onClick={() => { setQ(c.query); setFavView(false); void load(async () => (await p.search(c.query, { limit: 30, rating })).results); }}>
            {c.name}
          </button>
        ))}
        {gifs.data?.history.slice(0, 8).map((h) => (
          <button key={h.query} className="rounded-md bg-white/5 px-2 py-0.5 text-xs text-faint hover:text-ink" onClick={() => { setQ(h.query); void load(async () => (await p.search(h.query, { limit: 30, rating })).results); }}>
            ↺ {h.query}
          </button>
        ))}
      </div>
      {err && <p className="mt-3 text-sm text-bad">{err}</p>}
      <div className="mt-3 columns-2 gap-2 sm:columns-3 lg:columns-4">
        {results.map((r) => (
          <div key={`${r.provider}${r.id}`} className="group relative mb-2 break-inside-avoid overflow-hidden rounded-lg bg-raised">
            <img src={r.preview} alt={r.title} loading="lazy" referrerPolicy="no-referrer" className="block w-full" />
            <div className="absolute inset-x-0 bottom-0 flex gap-1 bg-gradient-to-t from-black/80 p-1.5 opacity-0 transition group-hover:opacity-100">
              <Button variant="primary" className="h-7 flex-1 text-xs" onClick={() => onUse(r)}>
                <Plus className="size-3.5" /> Crea effetto
              </Button>
              <Button variant="secondary" className="h-7 text-xs" onClick={() => toggleFav(r)} aria-label="Preferito">
                <Heart className={favs.has(`${r.provider}:${r.id}`) ? 'size-3.5 fill-rose-400 text-rose-400' : 'size-3.5'} />
              </Button>
            </div>
          </div>
        ))}
      </div>
      {favView && !results.length && <p className="text-sm text-muted">Nessun preferito per questo provider.</p>}
      <p className="mt-3 text-right text-xs font-semibold text-muted">{p.attribution}</p>
    </Card>
  );
}

// --- Editor effetto ------------------------------------------------------------------
function EffectEditor({ effect, data, onClose }: { effect: EffectDef; data: EffectsData; onClose: () => void }) {
  const qc = useQueryClient();
  const [e, setE] = useState(effect);
  const { run } = useRun();
  const assets = useQuery({ queryKey: ['studio', 'assets'], queryFn: () => api.get<{ assets: { id: string; name: string; mime: string; cls: string }[] }>('/api/v1/studio/assets') });
  const media = assets.data?.assets.filter((a) => a.cls === 'image' || a.cls === 'video' || a.cls === 'svg') ?? [];
  const label = (m: MediaRef) => (m.provider === 'builtin' ? `Effetto integrato: ${m.name}` : m.provider === 'local' ? `File: ${media.find((a) => a.id === m.assetId)?.name ?? m.assetId}` : `${m.provider.toUpperCase()} #${m.id}`);
  return (
    <Modal title={effect.id ? `Effetto · ${effect.name}` : 'Nuovo effetto'} onClose={onClose}>
      <div className="max-h-[70vh] space-y-3 overflow-y-auto pr-1">
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="Nome">
            <Input value={e.name} onChange={(x) => setE({ ...e, name: x.target.value })} />
          </Field>
          <Field label="Collezioni / tag (separati da virgola)">
            <Input value={e.tags.join(', ')} onChange={(x) => setE({ ...e, tags: x.target.value.split(',').map((t) => t.trim()).filter(Boolean) })} />
          </Field>
        </div>
        <Field label={`Media (${e.mediaPick === 'random' ? 'uno a caso' : 'in sequenza'})`}>
          <div className="space-y-1">
            {e.media.map((m, i) => (
              <div key={i} className="flex items-center gap-2 rounded-md border border-line px-2 py-1 text-sm">
                <span className="flex-1 truncate">{label(m)}</span>
                <button className="text-faint hover:text-bad" onClick={() => setE({ ...e, media: e.media.filter((_, j) => j !== i) })}>
                  <X className="size-4" />
                </button>
              </div>
            ))}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-2">
            <Select value="" onChange={(x) => x.target.value && setE({ ...e, media: [...e.media, { provider: 'builtin', name: x.target.value }] })} className="w-48">
              <option value="">+ Effetto integrato</option>
              {data.builtins.map((b) => (
                <option key={b}>{b}</option>
              ))}
            </Select>
            <Select value="" onChange={(x) => { const a = media.find((m) => m.id === x.target.value); if (a) setE({ ...e, media: [...e.media, { provider: 'local', assetId: a.id, mime: a.mime }] }); }} className="w-48">
              <option value="">+ File della libreria</option>
              {media.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
            <label className="cursor-pointer self-center text-xs text-violet-soft hover:underline">
              Carica GIF/WebP/MP4/WebM…
              <input type="file" hidden accept="image/gif,image/webp,image/png,image/jpeg,video/mp4,video/webm" onChange={(x) => { const f = x.target.files?.[0]; if (f) void run('up', async () => { const r = await uploadFile<{ asset: { id: string; mime: string } }>(`/api/v1/studio/assets?name=${encodeURIComponent(f.name)}`, f); await assets.refetch(); setE({ ...e, media: [...e.media, { provider: 'local', assetId: r.asset.id, mime: r.asset.mime }] }); }, 'Caricato'); }} />
            </label>
            <Select value={e.mediaPick} onChange={(x) => setE({ ...e, mediaPick: x.target.value as 'random' })} className="w-36">
              <option value="random">Casuale</option>
              <option value="sequential">In sequenza</option>
            </Select>
          </div>
        </Field>
        <Field label="Suoni">
          <div className="space-y-1">
            {e.sounds.map((s, i) => (
              <div key={i} className="grid grid-cols-[1fr_70px_70px_70px_70px_24px] items-center gap-1.5 text-xs">
                <span className="truncate">{data.sounds.find((x) => x.src === s.src)?.name ?? s.src}</span>
                <Input type="number" title="Volume" value={s.volume} onChange={(x) => setE({ ...e, sounds: e.sounds.map((y, j) => (j === i ? { ...y, volume: Number(x.target.value) } : y)) })} className="h-7 text-xs" />
                <Input type="number" title="Ritardo ms" value={s.delayMs} onChange={(x) => setE({ ...e, sounds: e.sounds.map((y, j) => (j === i ? { ...y, delayMs: Number(x.target.value) } : y)) })} className="h-7 text-xs" />
                <Input type="number" title="Fade in ms" value={s.fadeInMs} onChange={(x) => setE({ ...e, sounds: e.sounds.map((y, j) => (j === i ? { ...y, fadeInMs: Number(x.target.value) } : y)) })} className="h-7 text-xs" />
                <Input type="number" title="Fade out ms" value={s.fadeOutMs} onChange={(x) => setE({ ...e, sounds: e.sounds.map((y, j) => (j === i ? { ...y, fadeOutMs: Number(x.target.value) } : y)) })} className="h-7 text-xs" />
                <button className="text-faint hover:text-bad" onClick={() => setE({ ...e, sounds: e.sounds.filter((_, j) => j !== i) })}>
                  <X className="size-4" />
                </button>
              </div>
            ))}
            {e.sounds.length > 0 && <div className="grid grid-cols-[1fr_70px_70px_70px_70px_24px] text-[10px] text-faint"><span /><span>volume</span><span>ritardo</span><span>fade in</span><span>fade out</span></div>}
          </div>
          <div className="mt-1.5 flex gap-2">
            <Select value="" onChange={(x) => { const s = data.sounds.find((y) => y.id === x.target.value); if (s) setE({ ...e, sounds: [...e.sounds, { src: s.src, volume: s.volume, delayMs: 0, fadeInMs: 0, fadeOutMs: 0 }] }); }} className="w-56">
              <option value="">+ Suono della libreria</option>
              {data.sounds.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.pack}
                </option>
              ))}
            </Select>
            <Select value={e.soundPick} onChange={(x) => setE({ ...e, soundPick: x.target.value as 'random' })} className="w-40">
              <option value="random">Uno a caso</option>
              <option value="sequential">In sequenza</option>
              <option value="all">Tutti insieme</option>
            </Select>
          </div>
        </Field>
        <Field label="Testo sovrapposto" hint="{{user}} {{target}} {{command}} {{message}} {{query}}">
          <Input value={e.caption} onChange={(x) => setE({ ...e, caption: x.target.value })} />
        </Field>
        <div className="grid gap-2 sm:grid-cols-4">
          <Field label="Posizione">
            <Select value={e.position.mode} onChange={(x) => setE({ ...e, position: { ...e.position, mode: x.target.value as 'fixed' } })}>
              <option value="fixed">Fissa</option>
              <option value="random">Casuale nell’area</option>
              <option value="fullscreen">Schermo intero</option>
            </Select>
          </Field>
          <Field label="X %">
            <Input type="number" value={e.position.x} onChange={(x) => setE({ ...e, position: { ...e.position, x: Number(x.target.value) } })} />
          </Field>
          <Field label="Y %">
            <Input type="number" value={e.position.y} onChange={(x) => setE({ ...e, position: { ...e.position, y: Number(x.target.value) } })} />
          </Field>
          <Field label="Larghezza %">
            <Input type="number" value={e.size} onChange={(x) => setE({ ...e, size: Number(x.target.value) })} />
          </Field>
          <Field label="Durata (ms)">
            <Input type="number" value={e.durationMs} onChange={(x) => setE({ ...e, durationMs: Number(x.target.value) })} />
          </Field>
          <Field label="Rotazione °">
            <Input type="number" value={e.rotation} onChange={(x) => setE({ ...e, rotation: Number(x.target.value) })} />
          </Field>
          <Field label="Opacità">
            <Input type="number" step={0.05} value={e.opacity} onChange={(x) => setE({ ...e, opacity: Number(x.target.value) })} />
          </Field>
          <Field label="Priorità (0–100)">
            <Input type="number" value={e.priority} onChange={(x) => setE({ ...e, priority: Number(x.target.value) })} />
          </Field>
          <Field label="Entrata">
            <Select value={e.enter} onChange={(x) => setE({ ...e, enter: x.target.value as 'pop' })}>
              {['pop', 'fade', 'slide-up', 'slide-down', 'zoom', 'spin', 'glitch', 'bounce', 'shake', 'none'].map((v) => <option key={v}>{v}</option>)}
            </Select>
          </Field>
          <Field label="Uscita">
            <Select value={e.exit} onChange={(x) => setE({ ...e, exit: x.target.value as 'fade' })}>
              {['fade', 'pop', 'zoom', 'none'].map((v) => <option key={v}>{v}</option>)}
            </Select>
          </Field>
          <Field label="Effetto visivo">
            <Select value={e.fx} onChange={(x) => setE({ ...e, fx: x.target.value as 'none' })}>
              {['none', 'shake', 'rgb-split', 'glow', 'rainbow', 'spin', 'pulse', 'flash'].map((v) => <option key={v}>{v}</option>)}
            </Select>
          </Field>
          <Field label="Ripetizioni video (0 = ∞)">
            <Input type="number" value={e.maxRepeats} onChange={(x) => setE({ ...e, maxRepeats: Number(x.target.value) })} />
          </Field>
        </div>
        {e.position.mode === 'random' && (
          <div className="grid gap-2 sm:grid-cols-4">
            {(['x', 'y', 'w', 'h'] as const).map((k) => (
              <Field key={k} label={`Area ${k} %`}>
                <Input type="number" value={e.position.area[k]} onChange={(x) => setE({ ...e, position: { ...e.position, area: { ...e.position.area, [k]: Number(x.target.value) } } })} />
              </Field>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-5">
          <Toggle checked={e.enabled} onChange={(v) => setE({ ...e, enabled: v })} label="Abilitato" />
          <Toggle checked={e.loop} onChange={(v) => setE({ ...e, loop: v })} label="Loop" />
          <Toggle checked={e.exclusive} onChange={(v) => setE({ ...e, exclusive: v })} label="Esclusivo" hint="Svuota lo schermo e blocca gli altri effetti" />
        </div>
      </div>
      <div className="flex gap-2">
        <Button variant="primary" onClick={() => void run('s', async () => { await api.put(`/api/v1/effects/items/${e.id || 'new'}`, e); await qc.invalidateQueries({ queryKey: ['effects'] }); onClose(); }, 'Effetto salvato')}>
          <Save className="size-4" /> Salva
        </Button>
        {e.id && (
          <Button variant="danger" onClick={() => void run('d', async () => { await api.del(`/api/v1/effects/items/${e.id}`); await qc.invalidateQueries({ queryKey: ['effects'] }); onClose(); }, 'Eliminato')}>
            <Trash2 className="size-4" />
          </Button>
        )}
      </div>
    </Modal>
  );
}

function Effects({ data, edit }: { data: EffectsData; edit: (e: EffectDef) => void }) {
  const { run } = useRun();
  return (
    <Card title="Effetti" description="Ogni effetto: una o più GIF/immagini/video (o un effetto integrato) con suoni, testo, posizione e animazioni. “Prova” lo invia agli overlay Interactive GIF & Sound collegati." action={<Button variant="primary" onClick={() => edit(newEffect({ id: '', name: 'Nuovo effetto' }))}><Plus className="size-4" /> Nuovo</Button>}>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {data.effects.map((e) => (
          <div key={e.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{e.name}</div>
              <div className="truncate text-xs text-muted">
                {e.media.length ? `${e.media.length} media` : 'solo audio'} · {e.sounds.length} suoni · {e.tags.join(', ') || 'nessun tag'}
              </div>
            </div>
            <Button variant="ghost" onClick={() => void run('t', async () => { const r = await api.post<{ ok: boolean; reason?: string }>(`/api/v1/effects/items/${e.id}/test`); if (!r.ok) throw new Error(r.reason ?? 'Non riprodotto'); }, 'Inviato agli overlay')} aria-label="Prova">
              <Play className="size-4" />
            </Button>
            <Button variant="ghost" onClick={() => edit(e)}>
              Modifica
            </Button>
          </div>
        ))}
      </div>
    </Card>
  );
}

function Sounds({ data }: { data: EffectsData }) {
  const qc = useQueryClient();
  const { run } = useRun();
  const [unlocked, setUnlocked] = useState(false);
  const packs = [...new Set(data.sounds.map((s) => s.pack))];
  return (
    <Card title="Libreria dei suoni" description="I suoni “StreamForge Synth” sono generati nel browser (originali, nessuna licenza di terzi). Carica i tuoi file MP3/OGG/WAV/M4A. Nell’anteprima l’audio parte solo dopo un clic.">
      {!unlocked && (
        <Button className="mb-3" onClick={() => { unlockAudio(); setUnlocked(true); }}>
          <Volume2 className="size-4" /> Attiva l’audio dell’anteprima
        </Button>
      )}
      {packs.map((p) => (
        <div key={p} className="mb-4">
          <div className="mb-1.5 text-[11px] font-semibold tracking-wider text-faint uppercase">{p}</div>
          <div className="flex flex-wrap gap-1.5">
            {data.sounds.filter((s) => s.pack === p).map((s) => (
              <div key={s.id} className="flex items-center gap-1 rounded-lg border border-line py-1 pr-1 pl-2.5 text-sm">
                {s.name}
                <Button variant="ghost" className="h-7 px-2" disabled={!unlocked && s.src.startsWith('synth:')} onClick={() => (s.src.startsWith('synth:') ? playSynth(s.src.slice(6), { volume: s.volume / 100 }) : void new Audio(`/api/v1/studio/assets/${s.src.slice(6)}/raw`).play())} aria-label="Ascolta">
                  <Play className="size-3.5" />
                </Button>
                <Button variant="ghost" className="h-7 px-2" onClick={() => void run('o', () => api.post(`/api/v1/effects/sounds/${s.id}/test`), 'Inviato agli overlay')} title="Prova in OBS">
                  OBS
                </Button>
                {!s.id.startsWith('synth-') && (
                  <button className="px-1 text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/effects/sounds/${s.id}`); await qc.invalidateQueries({ queryKey: ['effects'] }); })} aria-label="Elimina">
                    <Trash2 className="size-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      ))}
      <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-line px-3 py-2 text-sm text-muted hover:text-ink">
        <Plus className="size-4" /> Carica un suono
        <input type="file" hidden accept="audio/mpeg,audio/ogg,audio/wav,audio/mp4,.m4a,.opus" onChange={(x) => { const f = x.target.files?.[0]; if (f) void run('u', async () => { const r = await uploadFile<{ asset: { id: string } }>(`/api/v1/studio/assets?name=${encodeURIComponent(f.name)}`, f); await api.put('/api/v1/effects/sounds/new', { name: f.name.replace(/\.[^.]+$/, '').slice(0, 60), pack: 'Personali', src: `asset:${r.asset.id}`, volume: 80 }); await qc.invalidateQueries({ queryKey: ['effects'] }); }, 'Suono aggiunto'); }} />
      </label>
    </Card>
  );
}

function Bindings({ data, kind }: { data: EffectsData; kind: 'command' | 'reward' }) {
  const qc = useQueryClient();
  const { run } = useRun();
  const rewards = useQuery({ queryKey: ['twitch', 'rewards'], queryFn: () => api.get<{ id: string; title: string; cost: number; manageable: boolean; userInput: boolean }[]>('/api/v1/integrations/twitch/rewards'), enabled: kind === 'reward', retry: false });
  const [f, setF] = useState<Record<string, unknown>>({ kind, name: kind === 'command' ? 'gif' : 'Effetto', effectId: data.effects[0]?.id ?? '', userCooldownSec: 30, priority: 50 });
  const [request, setRequest] = useState(false);
  const [newReward, setNewReward] = useState({ title: 'GIF a sorpresa', cost: 500, userInput: false });
  const list = data.bindings.filter((b) => (kind === 'command' ? b.kind !== 'reward' : b.kind === 'reward'));
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  const selReward = rewards.data?.find((r) => r.id === f.rewardId);
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title={kind === 'command' ? 'Comandi degli effetti' : 'Ricompense dei punti canale'} description={kind === 'command' ? 'Es. !gif dance, !sound airhorn, !bonk @utente. Ogni comando crea un’azione modificabile in Automazioni.' : 'Collega una ricompensa Twitch a un effetto. StreamForge può completare o rimborsare il riscatto solo per le ricompense che ha creato lui (regola di Twitch).'}>
        {list.length ? (
          <div className="space-y-1.5">
            {list.map((b) => (
              <div key={b.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
                <Badge tone={b.kind === 'request' ? 'cyan' : 'violet'}>{b.kind === 'request' ? 'richiesta GIF' : b.kind}</Badge>
                <span className="flex-1">{String(b.config.name)} {Array.isArray(b.config.aliases) ? <span className="text-muted">({(b.config.aliases as string[]).join(', ')})</span> : null}{b.config.rewardTitle ? <span className="text-muted"> · {String(b.config.rewardTitle)}</span> : null}</span>
                <button className="text-faint hover:text-bad" onClick={() => void run('d', async () => { await api.del(`/api/v1/effects/bindings/${b.id}`); await qc.invalidateQueries({ queryKey: ['effects'] }); await qc.invalidateQueries({ queryKey: ['automation'] }); }, 'Collegamento eliminato')} aria-label="Elimina">
                  <Trash2 className="size-4" />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <Empty title="Nessun collegamento" />
        )}
      </Card>
      <Card title="Nuovo collegamento">
        <div className="space-y-3">
          {kind === 'command' && <Toggle checked={request} onChange={(v) => { setRequest(v); set('kind', v ? 'request' : 'command'); }} label="Modalità richiesta GIF" hint="Lo spettatore sceglie la GIF: !gifrequest gatto (filtri e moderazione nella scheda Player)" />}
          <Field label="Nome">
            <Input value={String(f.name ?? '')} onChange={(e) => set('name', e.target.value)} />
          </Field>
          {kind === 'command' ? (
            <Field label="Alias" hint="Separati da virgola">
              <Input value={((f.aliases as string[] | undefined) ?? [`!${String(f.name ?? '').toLowerCase()}`]).join(', ')} onChange={(e) => set('aliases', e.target.value.split(',').map((x) => x.trim()).filter(Boolean))} />
            </Field>
          ) : rewards.isError ? (
            <Notice tone="warn" title="Twitch non collegato">Collega Twitch in Integrazioni per elencare e creare le ricompense. Puoi comunque indicare il titolo esatto.</Notice>
          ) : (
            <Field label="Ricompensa Twitch">
              <Select value={String(f.rewardId ?? '')} onChange={(e) => { const r = rewards.data?.find((x) => x.id === e.target.value); setF({ ...f, rewardId: e.target.value || undefined, rewardTitle: r?.title, manageRedemption: r?.manageable ?? false }); }}>
                <option value="">— scegli —</option>
                {rewards.data?.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title} ({r.cost}){r.manageable ? ' · gestita da StreamForge' : ''}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {kind === 'reward' && !f.rewardId && (
            <Field label="…oppure titolo esatto della ricompensa">
              <Input value={String(f.rewardTitle ?? '')} onChange={(e) => set('rewardTitle', e.target.value)} />
            </Field>
          )}
          {!request && (
            <div className="grid gap-2 sm:grid-cols-2">
              <Field label="Effetto">
                <Select value={String(f.effectId ?? '')} onChange={(e) => setF({ ...f, effectId: e.target.value || undefined, collection: undefined })}>
                  <option value="">— collezione —</option>
                  {data.effects.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </Select>
              </Field>
              {!f.effectId && (
                <Field label="Collezione (tag): effetto casuale">
                  <Input value={String(f.collection ?? '')} onChange={(e) => set('collection', e.target.value)} placeholder="meme" />
                </Field>
              )}
            </div>
          )}
          {request && (
            <Field label="Provider della ricerca">
              <Select value={String(f.provider ?? data.settings.requests.provider)} onChange={(e) => set('provider', e.target.value)}>
                <option value="giphy">GIPHY</option>
                <option value="tenor">Tenor</option>
                <option value="local">Solo libreria locale</option>
              </Select>
            </Field>
          )}
          {kind === 'command' && (
            <div className="grid gap-2 sm:grid-cols-3">
              <Field label="Cooldown utente (s)">
                <Input type="number" value={Number(f.userCooldownSec ?? 30)} onChange={(e) => set('userCooldownSec', Number(e.target.value))} />
              </Field>
              <Field label="Cooldown globale (s)">
                <Input type="number" value={Number(f.globalCooldownSec ?? 0)} onChange={(e) => set('globalCooldownSec', Number(e.target.value))} />
              </Field>
              <Field label="Costo punti interni">
                <Input type="number" value={Number(f.cost ?? 0)} onChange={(e) => set('cost', Number(e.target.value))} />
              </Field>
              <Field label="Max per utente (live)">
                <Input type="number" value={Number(f.maxPerUser ?? 0)} onChange={(e) => set('maxPerUser', Number(e.target.value))} />
              </Field>
              <Field label="Max totale (live)">
                <Input type="number" value={Number(f.maxTotal ?? 0)} onChange={(e) => set('maxTotal', Number(e.target.value))} />
              </Field>
              <Field label="Priorità">
                <Input type="number" value={Number(f.priority ?? 50)} onChange={(e) => set('priority', Number(e.target.value))} />
              </Field>
            </div>
          )}
          {kind === 'command' && (
            <Field label="Ruoli ammessi (vuoto = tutti)">
              <div className="flex flex-wrap gap-1.5">
                {['broadcaster', 'moderator', 'vip', 'subscriber'].map((r) => {
                  const roles = (f.roles as string[] | undefined) ?? [];
                  return (
                    <button key={r} type="button" onClick={() => set('roles', roles.includes(r) ? roles.filter((x) => x !== r) : [...roles, r])} className={`rounded-md border px-2 py-1 text-xs ${roles.includes(r) ? 'border-violet bg-violet/15' : 'border-line text-muted'}`}>
                      {r}
                    </button>
                  );
                })}
              </div>
            </Field>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Risposta se riprodotto">
              <Input value={String(f.replyOk ?? '')} onChange={(e) => set('replyOk', e.target.value)} placeholder="@%user% arriva!" />
            </Field>
            <Field label="Risposta se rifiutato" hint="%effectReason% = motivo">
              <Input value={String(f.replyFail ?? '')} onChange={(e) => set('replyFail', e.target.value)} placeholder="@%user% %effectReason%" />
            </Field>
          </div>
          {kind === 'reward' && <Toggle checked={f.manageRedemption === true} onChange={(v) => set('manageRedemption', v)} label="Completa o rimborsa il riscatto" hint={selReward && !selReward.manageable ? 'Questa ricompensa non è stata creata da StreamForge: Twitch non permette di gestirne i riscatti' : 'Completato se l’effetto entra in coda, rimborsato se rifiutato (cooldown, coda piena…)'} />}
          <Button variant="primary" onClick={() => void run('c', async () => { await api.post('/api/v1/effects/bindings', f); await qc.invalidateQueries({ queryKey: ['effects'] }); await qc.invalidateQueries({ queryKey: ['automation'] }); }, 'Collegamento creato')}>
            <Plus className="size-4" /> Crea
          </Button>
        </div>
        {kind === 'reward' && !rewards.isError && (
          <div className="mt-5 border-t border-line pt-4">
            <div className="mb-2 flex items-center gap-2 text-sm font-medium">
              <Gift className="size-4" /> Crea una ricompensa su Twitch
            </div>
            <div className="grid gap-2 sm:grid-cols-[1fr_100px]">
              <Input value={newReward.title} onChange={(e) => setNewReward({ ...newReward, title: e.target.value })} maxLength={45} />
              <Input type="number" value={newReward.cost} onChange={(e) => setNewReward({ ...newReward, cost: Number(e.target.value) })} />
            </div>
            <div className="mt-2 flex items-center gap-4">
              <Toggle checked={newReward.userInput} onChange={(v) => setNewReward({ ...newReward, userInput: v })} label="Lo spettatore scrive un testo (richiesta GIF)" />
              <Button onClick={() => void run('r', async () => { await api.post('/api/v1/integrations/twitch/rewards', newReward); await rewards.refetch(); }, 'Ricompensa creata su Twitch')}>Crea su Twitch</Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}

function QueuePanel() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['effects', 'queue'], queryFn: () => api.get<{ queued: EffectJob[]; playing: EffectJob[]; pendingApproval: EffectJob[]; history: EffectJob[]; paused: boolean }>('/api/v1/effects/queue'), refetchInterval: 1500 });
  const { run } = useRun();
  const act = (a: string) => void run(a, async () => { await api.post(`/api/v1/effects/queue/${a}`); await qc.invalidateQueries({ queryKey: ['effects'] }); });
  const job = (j: EffectJob, ops: ('approve' | 'reject' | 'remove' | 'skip')[]) => (
    <div key={j.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm">
      <Badge tone={j.status === 'playing' ? 'ok' : j.status === 'pending_approval' ? 'warn' : 'neutral'}>{j.status}</Badge>
      <span className="flex-1 truncate">{j.effectName}{j.search ? ` · “${j.search.query}”` : ''}</span>
      <span className="text-xs text-faint">{j.user ?? j.source}</span>
      <Badge>p{j.priority}</Badge>
      {ops.map((o) => (
        <Button key={o} variant="ghost" className="h-7 px-2 text-xs" onClick={() => void run(o, () => api.post(`/api/v1/effects/queue/jobs/${j.id}`, { op: o }))}>
          {o === 'approve' ? <Check className="size-3.5" /> : o === 'reject' || o === 'remove' ? <X className="size-3.5" /> : <SkipForward className="size-3.5" />}
        </Button>
      ))}
    </div>
  );
  return (
    <div className="space-y-6">
      <Card title="Coda degli effetti" action={
        <div className="flex gap-1.5">
          {q.data?.paused ? <Button onClick={() => act('resume')}><Play className="size-4" /> Riprendi</Button> : <Button onClick={() => act('pause')}><Pause className="size-4" /> Pausa</Button>}
          <Button onClick={() => act('skip')}><SkipForward className="size-4" /> Salta</Button>
          <Button onClick={() => act('clear')}>Svuota</Button>
          <Button variant="danger" onClick={() => act('stop_all')}><Square className="size-4" /> Stop</Button>
        </div>
      }>
        {q.data?.paused && <Notice tone="warn" title="Coda in pausa">Gli effetti restano in attesa finché non riprendi.</Notice>}
        <div className="mt-3 space-y-1.5">
          {q.data?.playing.map((j) => job(j, ['skip']))}
          {q.data?.queued.map((j) => job(j, ['remove']))}
          {!q.data?.playing.length && !q.data?.queued.length && <p className="text-sm text-muted">Nessun effetto in coda.</p>}
        </div>
      </Card>
      {(q.data?.pendingApproval.length ?? 0) > 0 && (
        <Card title="Richieste da approvare" description="Richieste di GIF degli spettatori in attesa di un moderatore.">
          <div className="space-y-1.5">{q.data!.pendingApproval.map((j) => job(j, ['approve', 'reject']))}</div>
        </Card>
      )}
    </div>
  );
}

function HistoryPanel() {
  const q = useQuery({ queryKey: ['effects', 'queue'], queryFn: () => api.get<{ history: EffectJob[] }>('/api/v1/effects/queue'), refetchInterval: 3000 });
  return (
    <Card title="Cronologia degli effetti" description="Ultimi 100 effetti, con esito e motivo di eventuali rifiuti.">
      <div className="divide-y divide-line/60 text-sm">
        {q.data?.history.map((j) => (
          <div key={j.id} className="flex items-center gap-3 py-1.5">
            <Badge tone={j.status === 'done' ? 'ok' : j.status === 'dropped' || j.status === 'rejected' || j.status === 'failed' ? 'bad' : 'neutral'}>{j.status}</Badge>
            <span className="flex-1 truncate">{j.effectName}</span>
            <span className="text-xs text-muted">{j.reason ?? ''}</span>
            <span className="text-xs text-faint">{j.user ?? j.source}</span>
            <span className="text-xs text-faint tabular-nums">{new Date(j.queuedAt).toLocaleTimeString()}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}

function PlayerSettings({ data }: { data: EffectsData }) {
  const qc = useQueryClient();
  const [s, setS] = useState(data.settings);
  const { run } = useRun();
  const num = (label: string, v: number, on: (n: number) => void, hint?: string) => (
    <Field label={label} hint={hint}>
      <Input type="number" value={v} onChange={(e) => on(Number(e.target.value))} />
    </Field>
  );
  const r = s.requests;
  return (
    <div className="space-y-6">
      <Card title="Modalità e limiti">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Modalità">
            <Select value={s.mode} onChange={(e) => setS({ ...s, mode: e.target.value as EffectsSettings['mode'] })}>
              <option value="sequential">Sequential · uno alla volta</option>
              <option value="stack">Stack · più insieme</option>
              <option value="random-position">Random Position</option>
              <option value="fullscreen">Fullscreen</option>
              <option value="chaos">Chaos (limitato)</option>
            </Select>
          </Field>
          {num('Contemporanei (stack/random)', s.maxConcurrent, (n) => setS({ ...s, maxConcurrent: n }))}
          {num('Elementi massimi in coda', s.maxQueue, (n) => setS({ ...s, maxQueue: n }))}
          {num('Durata massima (ms)', s.maxDurationMs, (n) => setS({ ...s, maxDurationMs: n }))}
          {num('Durata predefinita (ms)', s.defaultDurationMs, (n) => setS({ ...s, defaultDurationMs: n }))}
          {num('Priorità predefinita', s.defaultPriority, (n) => setS({ ...s, defaultPriority: n }))}
          {num('Cooldown globale (ms)', s.globalCooldownMs, (n) => setS({ ...s, globalCooldownMs: n }))}
          {num('Cooldown per utente (ms)', s.userCooldownMs, (n) => setS({ ...s, userCooldownMs: n }))}
          {num('Deduplicazione (ms)', s.dedupWindowMs, (n) => setS({ ...s, dedupWindowMs: n }), 'Stessa richiesta dello stesso utente')}
          <Field label="Coda piena">
            <Select value={s.overflow} onChange={(e) => setS({ ...s, overflow: e.target.value as 'drop' })}>
              <option value="drop">Scarta il nuovo</option>
              <option value="replace-lowest">Sostituisci il meno prioritario</option>
            </Select>
          </Field>
          {num('Chaos: contemporanei', s.chaos.maxConcurrent, (n) => setS({ ...s, chaos: { ...s.chaos, maxConcurrent: n } }))}
          {num('Chaos: effetti al minuto', s.chaos.maxPerMinute, (n) => setS({ ...s, chaos: { ...s.chaos, maxPerMinute: n } }))}
        </div>
      </Card>
      <Card title="Mixer" description="Volume degli overlay (0–100). Il limite massimo vale sempre, anche se un effetto chiede di più.">
        <div className="grid gap-4 sm:grid-cols-4">
          {(['master', 'effects', 'alerts', 'max'] as const).map((k) => (
            <Field key={k} label={{ master: 'Generale', effects: 'Effetti', alerts: 'Alert', max: 'Limite massimo' }[k]}>
              <input type="range" min={0} max={100} value={s.mixer[k]} onChange={(e) => setS({ ...s, mixer: { ...s.mixer, [k]: Number(e.target.value) } })} className="w-full accent-violet" />
              <span className="text-xs text-muted tabular-nums">{s.mixer[k]}</span>
            </Field>
          ))}
        </div>
      </Card>
      <Card title="Richieste degli spettatori (GIF Request Mode)">
        <div className="space-y-3">
          <Toggle checked={r.enabled} onChange={(v) => setS({ ...s, requests: { ...r, enabled: v } })} label="Richieste attive" />
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Origine delle GIF">
              <Select value={r.source} onChange={(e) => setS({ ...s, requests: { ...r, source: e.target.value as 'free' } })}>
                <option value="free">Ricerca libera (provider)</option>
                <option value="categories">Solo categorie autorizzate</option>
                <option value="approved">Solo effetti approvati (per nome/tag)</option>
                <option value="random">Effetto approvato casuale</option>
                <option value="local">Solo contenuti caricati</option>
              </Select>
            </Field>
            <Field label="Classificazione massima">
              <Select value={r.rating} onChange={(e) => setS({ ...s, requests: { ...r, rating: e.target.value as 'g' } })}>
                <option value="g">G (per tutti)</option>
                <option value="pg">PG</option>
                <option value="pg-13">PG-13</option>
              </Select>
            </Field>
            <Field label="Chi può richiedere">
              <Select value={r.who} onChange={(e) => setS({ ...s, requests: { ...r, who: e.target.value as 'everyone' } })}>
                <option value="everyone">Tutti</option>
                <option value="subscribers">Abbonati, VIP e moderatori</option>
                <option value="moderators">Moderatori</option>
                <option value="broadcaster">Solo broadcaster</option>
              </Select>
            </Field>
            {num('Lunghezza massima ricerca', r.maxQueryLength, (n) => setS({ ...s, requests: { ...r, maxQueryLength: n } }))}
          </div>
          <Toggle checked={r.approval} onChange={(v) => setS({ ...s, requests: { ...r, approval: v } })} label="Approvazione di un moderatore" hint="Le richieste attendono nella scheda Coda" />
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Termini bloccati (uno per riga)">
              <Textarea value={r.blocklist.join('\n')} onChange={(e) => setS({ ...s, requests: { ...r, blocklist: e.target.value.split('\n') } })} rows={4} />
            </Field>
            <Field label="Ricerche consentite (vuoto = tutte)">
              <Textarea value={r.allowlist.join('\n')} onChange={(e) => setS({ ...s, requests: { ...r, allowlist: e.target.value.split('\n') } })} rows={4} />
            </Field>
            <Field label="Categorie autorizzate">
              <Textarea value={r.categories.join('\n')} onChange={(e) => setS({ ...s, requests: { ...r, categories: e.target.value.split('\n') } })} rows={4} />
            </Field>
          </div>
        </div>
      </Card>
      <Button variant="primary" onClick={() => void run('s', async () => { const saved = await api.put<EffectsSettings>('/api/v1/effects/settings', { ...s, requests: { ...r, blocklist: r.blocklist.filter((x) => x.trim()), allowlist: r.allowlist.filter((x) => x.trim()), categories: r.categories.filter((x) => x.trim()) } }); setS(saved); await qc.invalidateQueries({ queryKey: ['effects'] }); }, 'Impostazioni salvate')}>
        <Save className="size-4" /> Salva impostazioni
      </Button>
    </div>
  );
}

function Providers({ data }: { data: EffectsData }) {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ['effects', 'keys'], queryFn: () => api.get<{ hints: { giphy: string | null; tenor: string | null } }>('/api/v1/effects/providers/keys') });
  const { run } = useRun();
  const [k, setK] = useState({ giphy: '', tenor: '' });
  const save = async (id: 'giphy' | 'tenor') => {
    await api.put(`/api/v1/effects/providers/${id}/key`, { key: k[id].trim() });
    setK({ ...k, [id]: '' });
    await qc.invalidateQueries({ queryKey: ['effects'] });
  };
  const toggle = (id: 'giphy' | 'tenor', enabled: boolean) => run('t', async () => { await api.put('/api/v1/effects/settings', { providers: { ...data.settings.providers, [id]: { enabled } } }); await qc.invalidateQueries({ queryKey: ['effects'] }); });
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card title="GIPHY" description="Crea una chiave gratuita su developers.giphy.com (le chiavi beta hanno 100 richieste/ora). Attribuzione “Powered By GIPHY” mostrata dove si vedono le GIF. Le ricerche partono dal browser/OBS, come richiesto da GIPHY; nessuna GIF viene salvata.">
        <Toggle checked={data.settings.providers.giphy.enabled} onChange={(v) => void toggle('giphy', v)} label="Attivo" />
        <p className="my-2 text-xs text-muted">{keys.data?.hints.giphy ? `Chiave salvata (…${keys.data.hints.giphy}), cifrata con la master key.` : 'Nessuna chiave.'}</p>
        <div className="flex gap-2">
          <Input type="password" autoComplete="off" value={k.giphy} onChange={(e) => setK({ ...k, giphy: e.target.value })} placeholder="Chiave API GIPHY" />
          <Button disabled={k.giphy.trim().length < 10} onClick={() => void run('g', () => save('giphy'), 'Chiave salvata')}>Salva</Button>
          {keys.data?.hints.giphy && <Button variant="ghost" onClick={() => void run('gd', async () => { await api.del('/api/v1/effects/providers/giphy/key'); await qc.invalidateQueries({ queryKey: ['effects'] }); })}>Rimuovi</Button>}
        </div>
      </Card>
      <Card title="Tenor (Google)" description="Da gennaio 2026 Google non accetta nuovi client per l’API Tenor: funziona solo con una chiave già esistente. Attribuzione “Via Tenor”/“Search Tenor”. Limite predefinito 1 richiesta al secondo.">
        <Toggle checked={data.settings.providers.tenor.enabled} onChange={(v) => void toggle('tenor', v)} label="Attivo" />
        <p className="my-2 text-xs text-muted">{keys.data?.hints.tenor ? `Chiave salvata (…${keys.data.hints.tenor}).` : 'Nessuna chiave.'}</p>
        <div className="flex gap-2">
          <Input type="password" autoComplete="off" value={k.tenor} onChange={(e) => setK({ ...k, tenor: e.target.value })} placeholder="Chiave API Tenor (Google Cloud)" />
          <Button disabled={k.tenor.trim().length < 10} onClick={() => void run('t2', () => save('tenor'), 'Chiave salvata')}>Salva</Button>
          {keys.data?.hints.tenor && <Button variant="ghost" onClick={() => void run('td', async () => { await api.del('/api/v1/effects/providers/tenor/key'); await qc.invalidateQueries({ queryKey: ['effects'] }); })}>Rimuovi</Button>}
        </div>
      </Card>
      <Card title="Libreria locale" description="GIF, WebP animati, immagini e video MP4/WebM caricati da te: sempre disponibili, anche senza Internet e come ripiego se un provider non risponde." />
    </div>
  );
}

export function EffectsPage() {
  const data = useEffectsData();
  const { navigate } = useLiveData();
  const [tab, setTab] = useState<Tab>('effects');
  const [editing, setEditing] = useState<EffectDef | null>(null);
  if (!data.data) return <div className="text-sm text-muted">Caricamento…</div>;
  const d = data.data;
  return (
    <>
      <PageHeader title="Effetti interattivi" description="GIF, suoni ed effetti attivati dagli spettatori con comandi, punti canale e automazioni. Aggiungi in OBS un overlay “Interactive GIF & Sound”." action={<Button onClick={() => navigate('/studio')}>Crea l’overlay per OBS</Button>} />
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'effects', label: 'Effetti' },
          { id: 'explorer', label: 'GIF Explorer' },
          { id: 'sounds', label: 'Suoni' },
          { id: 'commands', label: 'Comandi' },
          { id: 'points', label: 'Punti canale' },
          { id: 'queue', label: 'Coda' },
          { id: 'history', label: 'Cronologia' },
          { id: 'player', label: 'Player e moderazione' },
          { id: 'providers', label: 'Provider' },
        ]}
      />
      {tab === 'effects' && <Effects data={d} edit={setEditing} />}
      {tab === 'explorer' && <Explorer data={d} onUse={(r) => setEditing(newEffect({ id: '', name: r.title.slice(0, 50) || 'GIF', media: [{ provider: r.provider as 'giphy', id: r.id }] }))} />}
      {tab === 'sounds' && <Sounds data={d} />}
      {tab === 'commands' && <Bindings data={d} kind="command" />}
      {tab === 'points' && <Bindings data={d} kind="reward" />}
      {tab === 'queue' && <QueuePanel />}
      {tab === 'history' && <HistoryPanel />}
      {tab === 'player' && <PlayerSettings data={d} />}
      {tab === 'providers' && <Providers data={d} />}
      {editing && <EffectEditor effect={editing} data={d} onClose={() => setEditing(null)} />}
    </>
  );
}
