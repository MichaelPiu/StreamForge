import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { COMMUNITY_WIDGETS, ENTER_PRESETS, KNOWN_EVENT_TYPES, LOOP_PRESETS, MAX_KEYFRAMES, type AuthStatus, type GoalDto, type Gradient, type Keyframe, type Layer, type LayerStyle, type OverlayDoc, type WidgetType } from '@streamforge/shared';
import { api, uploadFile } from '../../lib/api.ts';
import { Button, Field, Input, Select } from '../../components/ui.tsx';
import { Textarea, Toggle, useRun } from '../../components/forms.tsx';

const FONTS = [
  ['Inter Variable, system-ui, sans-serif', 'Inter'],
  ['Space Grotesk Variable, Inter Variable, sans-serif', 'Space Grotesk'],
  ['Orbitron Variable, sans-serif', 'Orbitron'],
  ['Playfair Display Variable, Georgia, serif', 'Playfair Display'],
  ['JetBrains Mono Variable, ui-monospace, monospace', 'JetBrains Mono'],
  ['"Press Start 2P", monospace', 'Press Start 2P (pixel)'],
];

interface AssetRow {
  id: string;
  name: string;
  mime: string;
  cls: string;
  size: number;
}

function Group({ title, children, open: initial = true }: { title: string; children: ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className="border-b border-line/70 py-3">
      <button className="mb-2 flex w-full items-center justify-between text-[11px] font-semibold tracking-wider text-faint uppercase" onClick={() => setOpen((o) => !o)}>
        {title} <span>{open ? '−' : '+'}</span>
      </button>
      {open && <div className="space-y-2.5">{children}</div>}
    </div>
  );
}

const Num = ({ label, value, onChange, step = 1, min, max }: { label: string; value: number | undefined; onChange: (v: number) => void; step?: number; min?: number; max?: number }) => (
  <Field label={label}>
    <Input type="number" step={step} min={min} max={max} value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))} className="h-8 text-[13px]" />
  </Field>
);

const Color = ({ label, value, onChange }: { label: string; value: string | undefined; onChange: (v: string) => void }) => (
  <Field label={label}>
    <div className="flex gap-1.5">
      <input type="color" value={/^#[0-9a-f]{6}$/i.test(value ?? '') ? value : '#ffffff'} onChange={(e) => onChange(e.target.value)} className="h-8 w-9 cursor-pointer rounded border border-line bg-transparent" aria-label={label} />
      <Input value={value ?? ''} onChange={(e) => onChange(e.target.value)} className="h-8 font-mono text-[12px]" placeholder="#ffffff o rgba(...)" />
    </div>
  </Field>
);

function GradientEditor({ g, onChange }: { g: Gradient | null | undefined; onChange: (g: Gradient | null) => void }) {
  if (!g)
    return (
      <Button variant="ghost" onClick={() => onChange({ type: 'linear', angle: 90, stops: [{ color: '#7c5cff', at: 0 }, { color: '#22d3ee', at: 1 }] })}>
        + Gradiente
      </Button>
    );
  return (
    <div className="space-y-2 rounded-lg border border-line p-2">
      <div className="grid grid-cols-2 gap-2">
        <Select value={g.type} onChange={(e) => onChange({ ...g, type: e.target.value as Gradient['type'] })} className="h-8 text-[13px]">
          <option value="linear">Lineare</option>
          <option value="radial">Radiale</option>
          <option value="conic">Conico</option>
        </Select>
        <Input type="number" value={g.angle} onChange={(e) => onChange({ ...g, angle: Number(e.target.value) })} className="h-8 text-[13px]" aria-label="Angolo" />
      </div>
      {g.stops.map((s, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <input type="color" value={/^#[0-9a-f]{6}$/i.test(s.color.slice(0, 7)) ? s.color.slice(0, 7) : '#ffffff'} onChange={(e) => onChange({ ...g, stops: g.stops.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)) })} className="h-7 w-8 rounded border border-line bg-transparent" aria-label="Colore" />
          <Input value={s.color} onChange={(e) => onChange({ ...g, stops: g.stops.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)) })} className="h-7 font-mono text-[11px]" />
          <Input type="number" step={0.05} min={0} max={1} value={s.at} onChange={(e) => onChange({ ...g, stops: g.stops.map((x, j) => (j === i ? { ...x, at: Number(e.target.value) } : x)) })} className="h-7 w-16 text-[11px]" />
          {g.stops.length > 2 && (
            <button className="text-faint hover:text-bad" onClick={() => onChange({ ...g, stops: g.stops.filter((_, j) => j !== i) })}>
              ×
            </button>
          )}
        </div>
      ))}
      <div className="flex gap-2">
        {g.stops.length < 8 && (
          <Button variant="ghost" onClick={() => onChange({ ...g, stops: [...g.stops, { color: '#ffffff', at: 1 }] })}>
            + colore
          </Button>
        )}
        <Button variant="ghost" onClick={() => onChange(null)}>
          Rimuovi
        </Button>
      </div>
    </div>
  );
}

function AssetPicker({ value, cls, onChange }: { value: string | undefined; cls: string[]; onChange: (src: string) => void }) {
  const assets = useQuery({ queryKey: ['studio', 'assets'], queryFn: () => api.get<{ assets: AssetRow[] }>('/api/v1/studio/assets') });
  const { run } = useRun();
  const list = assets.data?.assets.filter((a) => cls.includes(a.cls)) ?? [];
  return (
    <div className="space-y-1.5">
      <Select value={value ?? ''} onChange={(e) => onChange(e.target.value)} className="h-8 text-[13px]">
        <option value="">— nessuna —</option>
        {list.map((a) => (
          <option key={a.id} value={`asset:${a.id}`}>
            {a.name}
          </option>
        ))}
      </Select>
      <label className="block cursor-pointer text-xs text-violet-soft hover:underline">
        Carica file…
        <input
          type="file"
          hidden
          accept={cls.includes('audio') ? 'audio/*' : cls.includes('video') ? 'video/mp4,video/webm' : 'image/*,.svg'}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            void run('up', async () => {
              const r = await uploadFile<{ asset: AssetRow }>(`/api/v1/studio/assets?name=${encodeURIComponent(f.name)}`, f);
              await assets.refetch();
              onChange(`asset:${r.asset.id}`);
            }, 'Risorsa caricata');
          }}
        />
      </label>
    </div>
  );
}

const WIDGET_NAMES: Partial<Record<WidgetType, string>> = { redemptions: 'ultimi riscatti (Community)', 'points-balance': 'saldo punti (Community)', 'inventory-drops': 'oggetti ricevuti (Community)' };
const EASINGS = ['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'cubic-bezier(.45,0,.2,1)', 'cubic-bezier(.16,1,.3,1)', 'steps(4, end)'];

/** Fotogrammi chiave del livello (M5): valori relativi a posizione, rotazione e opacità del livello. */
function KeyframesEditor({ l, onChange }: { l: Layer; onChange: (l: Layer) => void }) {
  const kfs = l.keyframes ?? [];
  const set = (list: Keyframe[]) => onChange({ ...l, keyframes: [...list].sort((a, b) => a.at - b.at), ...(list.length ? {} : { keyframesLoop: undefined }) });
  const patch = (i: number, p: Partial<Keyframe>) => set(kfs.map((k, j) => (j === i ? { ...k, ...p } : k)));
  const num = (v: string): number | undefined => (v.trim() === '' ? undefined : Number(v));
  return (
    <div className="space-y-2">
      <p className="text-[11px] text-faint">Tempo in ms dalla comparsa del livello. X/Y in pixel e rotazione in gradi si sommano alla posizione del livello; scala e opacità sono moltiplicatori. Un campo vuoto si ricava dai fotogrammi vicini. Con «movimento ridotto» non si animano.</p>
      {kfs.map((k, i) => (
        <div key={i} className="rounded-lg border border-line p-2">
          <div className="grid grid-cols-3 gap-1.5">
            {(['at', 'x', 'y', 'scale', 'rotation', 'opacity'] as const).map((f) => (
              <Field key={f} label={{ at: 'ms', x: 'X', y: 'Y', scale: 'Scala', rotation: 'Rotazione', opacity: 'Opacità' }[f]}>
                <Input type="number" step={f === 'scale' || f === 'opacity' ? 0.05 : 1} value={k[f] ?? ''} onChange={(e) => patch(i, f === 'at' ? { at: Math.max(0, Number(e.target.value) || 0) } : { [f]: num(e.target.value) })} className="h-8 text-[12px]" />
              </Field>
            ))}
          </div>
          <div className="mt-1.5 flex gap-1.5">
            <Select value={k.easing ?? 'linear'} onChange={(e) => patch(i, { easing: e.target.value === 'linear' ? undefined : e.target.value })} className="h-8 flex-1 text-[12px]" aria-label="Andamento">
              {EASINGS.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </Select>
            <Button variant="ghost" onClick={() => set(kfs.filter((_, j) => j !== i))} aria-label="Elimina fotogramma">×</Button>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={kfs.length >= MAX_KEYFRAMES} onClick={() => set([...kfs, kfs.length ? { at: (kfs.at(-1)?.at ?? 0) + 1000 } : { at: 0 }])}>+ Fotogramma</Button>
        {kfs.length > 0 && <Toggle checked={!!l.keyframesLoop} onChange={(keyframesLoop) => onChange({ ...l, keyframesLoop: keyframesLoop || undefined })} label="Ripeti in loop" />}
      </div>
    </div>
  );
}

export function Properties({ layer: l, doc, onChange, onDoc, overlayId }: { layer: Layer | null; doc: OverlayDoc; onChange: (l: Layer) => void; onDoc: (d: OverlayDoc) => void; overlayId?: string }) {
  const qc = useQueryClient();
  const communityOn = (qc.getQueryData<AuthStatus>(['auth'])?.enabledModules ?? []).includes('community');
  const creatorOn = (qc.getQueryData<AuthStatus>(['auth'])?.enabledModules ?? []).includes('creator');
  const goals = useQuery({ queryKey: ['creator'], queryFn: () => api.get<{ goals: GoalDto[] }>('/api/v1/creator'), enabled: creatorOn && l?.kind === 'widget' });
  const { run: runCtl } = useRun();
  if (!l) return <DocProperties doc={doc} onDoc={onDoc} />;
  const s = l.style;
  const st = (patch: Partial<LayerStyle>) => onChange({ ...l, style: { ...s, ...patch } });
  const isText = l.kind === 'text';
  const shadow = s.shadows?.[0];
  return (
    <div className="text-[13px]">
      <Group title="Livello">
        <Field label="Nome">
          <Input value={l.name} onChange={(e) => onChange({ ...l, name: e.target.value })} className="h-8 text-[13px]" />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Num label="X" value={Math.round(l.x)} onChange={(x) => onChange({ ...l, x })} />
          <Num label="Y" value={Math.round(l.y)} onChange={(y) => onChange({ ...l, y })} />
          <Num label="Larghezza" value={Math.round(l.w)} onChange={(w) => onChange({ ...l, w: Math.max(1, w) })} />
          <Num label="Altezza" value={Math.round(l.h)} onChange={(h) => onChange({ ...l, h: Math.max(1, h) })} />
          <Num label="Rotazione °" value={l.rotation} onChange={(rotation) => onChange({ ...l, rotation })} />
          <Num label="Opacità" value={l.opacity} step={0.05} min={0} max={1} onChange={(opacity) => onChange({ ...l, opacity })} />
        </div>
      </Group>

      {isText && (
        <Group title="Testo">
          <Field label="Contenuto" hint="{{user}} {{amount}} {{message}} {{label}} {{months}} {{viewers}} {{reward}} {{var.nome}} {{session.follows}}">
            <Textarea value={l.text ?? ''} onChange={(e) => onChange({ ...l, text: e.target.value })} rows={2} />
          </Field>
          <Field label="Carattere">
            <Select value={s.fontFamily ?? FONTS[0]![0]} onChange={(e) => st({ fontFamily: e.target.value })} className="h-8 text-[13px]">
              {FONTS.map(([v, n]) => (
                <option key={n} value={v}>
                  {n}
                </option>
              ))}
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Num label="Dimensione" value={s.fontSize} onChange={(fontSize) => st({ fontSize })} />
            <Num label="Peso" value={s.fontWeight} step={100} min={100} max={900} onChange={(fontWeight) => st({ fontWeight })} />
            <Num label="Spaziatura" value={s.letterSpacing} onChange={(letterSpacing) => st({ letterSpacing })} />
            <Num label="Interlinea" value={s.lineHeight} step={0.05} onChange={(lineHeight) => st({ lineHeight })} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Select value={s.align ?? 'left'} onChange={(e) => st({ align: e.target.value as LayerStyle['align'] })} className="h-8 text-[13px]" aria-label="Allineamento">
              <option value="left">Sinistra</option>
              <option value="center">Centro</option>
              <option value="right">Destra</option>
            </Select>
            <Select value={s.valign ?? 'middle'} onChange={(e) => st({ valign: e.target.value as LayerStyle['valign'] })} className="h-8 text-[13px]" aria-label="Verticale">
              <option value="top">Alto</option>
              <option value="middle">Centro</option>
              <option value="bottom">Basso</option>
            </Select>
          </div>
          <Color label="Colore" value={s.color} onChange={(color) => st({ color })} />
          <Field label="Gradiente del testo">
            <GradientEditor g={s.textGradient} onChange={(textGradient) => st({ textGradient })} />
          </Field>
          <Field label="Ombra del testo (CSS)">
            <Input value={s.textShadow ?? ''} onChange={(e) => st({ textShadow: e.target.value })} className="h-8 font-mono text-[12px]" placeholder="0 0 20px #7c5cff" />
          </Field>
          <Field label="Contorno (CSS)">
            <Input value={s.textStroke ?? ''} onChange={(e) => st({ textStroke: e.target.value })} className="h-8 font-mono text-[12px]" placeholder="2px #000" />
          </Field>
          <div className="flex gap-4">
            <Toggle checked={!!s.uppercase} onChange={(uppercase) => st({ uppercase })} label="Maiuscolo" />
            <Toggle checked={!!s.italic} onChange={(italic) => st({ italic })} label="Corsivo" />
          </div>
        </Group>
      )}

      {(l.kind === 'image' || l.kind === 'video' || l.kind === 'audio') && (
        <Group title="Media">
          <AssetPicker value={l.src} cls={l.kind === 'image' ? ['image', 'svg'] : l.kind === 'video' ? ['video'] : ['audio']} onChange={(src) => onChange({ ...l, src: src || undefined })} />
          {l.kind !== 'image' && (
            <>
              <Num label="Volume" value={l.volume ?? 100} min={0} max={100} onChange={(volume) => onChange({ ...l, volume })} />
              <div className="flex gap-4">
                <Toggle checked={l.loop !== false} onChange={(loop) => onChange({ ...l, loop })} label="Ripeti" />
                {l.kind === 'video' && <Toggle checked={l.muted !== false} onChange={(muted) => onChange({ ...l, muted })} label="Muto" />}
              </div>
            </>
          )}
          {l.kind !== 'audio' && (
            <Select value={s.objectFit ?? 'contain'} onChange={(e) => st({ objectFit: e.target.value as LayerStyle['objectFit'] })} className="h-8 text-[13px]" aria-label="Adattamento">
              <option value="contain">Contieni</option>
              <option value="cover">Riempi</option>
              <option value="fill">Estendi</option>
            </Select>
          )}
        </Group>
      )}

      {l.kind === 'svg' && (
        <Group title="SVG">
          <Textarea value={l.svg ?? ''} onChange={(e) => onChange({ ...l, svg: e.target.value })} rows={5} className="font-mono text-[11px]" />
          <p className="text-[11px] text-faint">Script, eventi e riferimenti esterni vengono rimossi al salvataggio.</p>
        </Group>
      )}

      {l.kind === 'particles' && l.particles && (
        <Group title="Particelle">
          <div className="grid grid-cols-2 gap-2">
            <Num label="Quantità (max 150)" value={l.particles.count} min={1} max={150} onChange={(count) => onChange({ ...l, particles: { ...l.particles!, count } })} />
            <Num label="Dimensione" value={l.particles.size} onChange={(size) => onChange({ ...l, particles: { ...l.particles!, size } })} />
            <Num label="Velocità" value={l.particles.speed} step={0.1} onChange={(speed) => onChange({ ...l, particles: { ...l.particles!, speed } })} />
            <Select value={l.particles.shape} onChange={(e) => onChange({ ...l, particles: { ...l.particles!, shape: e.target.value as 'dot' } })} className="h-8 text-[13px]" aria-label="Forma">
              {['dot', 'spark', 'square', 'heart', 'star'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </Select>
            <Select value={l.particles.direction} onChange={(e) => onChange({ ...l, particles: { ...l.particles!, direction: e.target.value as 'up' } })} className="h-8 text-[13px]" aria-label="Direzione">
              {['up', 'down', 'burst', 'drift'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </Select>
          </div>
          <Field label="Colori (separati da virgola)">
            <Input value={l.particles.color} onChange={(e) => onChange({ ...l, particles: { ...l.particles!, color: e.target.value } })} className="h-8 font-mono text-[12px]" />
          </Field>
        </Group>
      )}

      {l.kind === 'widget' && l.widget && (
        <Group title="Widget">
          <Select value={l.widget.type} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, type: e.target.value as WidgetType } })} className="h-8 text-[13px]" aria-label="Tipo di widget">
            {(['goal', 'recent-events', 'event-feed', 'top-donor', 'leaderboard', 'chat', 'countdown', 'now-playing', 'counter', 'clock', 'ticker', 'social-rotator', 'top-supporters', 'social-links', 'redemptions', 'points-balance', 'inventory-drops'] as const).map((x) => (
              <option key={x} value={x}>{WIDGET_NAMES[x] ?? x}</option>
            ))}
          </Select>
          <Field label="Etichetta">
            <Input value={l.widget.label ?? ''} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, label: e.target.value } })} className="h-8 text-[13px]" />
          </Field>
          {l.widget.type === 'goal' && (
            <Field label="Obiettivo del Goal Studio" hint={creatorOn ? 'Vuoto = conteggio dall’inizio della live (come nella 0.2.0)' : 'Attiva il modulo Creator per usare gli obiettivi salvati'}>
              <Select value={l.widget.goalId ?? ''} disabled={!creatorOn} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, goalId: e.target.value || undefined } })} className="h-8 text-[13px]" aria-label="Obiettivo del Goal Studio">
                <option value="">— nessuno —</option>
                {(goals.data?.goals ?? []).map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
                {l.widget.goalId && !(goals.data?.goals ?? []).some((g) => g.id === l.widget!.goalId) && <option value={l.widget.goalId}>(non disponibile)</option>}
              </Select>
            </Field>
          )}
          {l.widget.type === 'goal' && !l.widget.goalId && (
            <div className="grid grid-cols-2 gap-2">
              <Select value={l.widget.metric ?? 'follows'} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, metric: e.target.value as 'follows' } })} className="h-8 text-[13px]" aria-label="Metrica">
                <option value="follows">Follower</option>
                <option value="subs">Abbonati</option>
                <option value="donations">Donazioni</option>
                <option value="bits">Bits</option>
                <option value="custom">Variabile</option>
              </Select>
              <Num label="Obiettivo" value={l.widget.target} onChange={(target) => onChange({ ...l, widget: { ...l.widget!, target } })} />
            </div>
          )}
          {l.widget.type === 'top-supporters' && (
            <Select value={l.widget.period ?? 'stream'} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, period: e.target.value as 'stream' } })} className="h-8 text-[13px]" aria-label="Periodo">
              <option value="stream">Live corrente</option>
              <option value="week">7 giorni</option>
              <option value="month">30 giorni</option>
              <option value="all">Tutto (entro la conservazione)</option>
            </Select>
          )}
          {['goal', 'counter', 'top-supporters', 'points-balance'].includes(l.widget.type) && <Toggle checked={l.widget.animate !== 'none'} onChange={(on) => onChange({ ...l, widget: { ...l.widget!, animate: on ? undefined : 'none' } })} label="Numeri animati (conteggio)" />}
          {COMMUNITY_WIDGETS.includes(l.widget.type) && (
            <p className="text-[11px] text-muted">
              {l.widget.type === 'redemptions' ? 'Riscatti dello Shop e dei Channel Points con l’esito in StreamForge: non indica se il riscatto è completato su Twitch. Con 1 elemento mostra solo l’ultimo.' : l.widget.type === 'points-balance' ? 'Punti del solo utente indicato: chiunque veda la live li vedrà. Senza utente, o se non ha un profilo, mostra «—».' : 'Oggetti consegnati da un riscatto. Le consegne fatte a mano da un amministratore non compaiono.'} L’anteprima usa dati d’esempio.
            </p>
          )}
          {l.widget.type === 'points-balance' && (
            <Field label="Utente" hint="Piattaforma e nome, per esempio twitch:nome">
              <Input value={l.widget.user ?? ''} maxLength={110} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, user: e.target.value.trim() || undefined } })} className="h-8 text-[13px]" placeholder="twitch:nome" />
            </Field>
          )}
          {COMMUNITY_WIDGETS.includes(l.widget.type) && !communityOn && <p className="text-[11px] text-warn">Richiede il modulo Community: finché è spento il widget mostra «—».</p>}
          {['top-supporters', 'social-links'].includes(l.widget.type) && !creatorOn && <p className="text-[11px] text-warn">Richiede il modulo Creator: finché è spento il widget mostra «—».</p>}
          {['recent-events', 'event-feed', 'leaderboard', 'chat', 'top-supporters', 'social-links', 'redemptions', 'inventory-drops'].includes(l.widget.type) && <Num label="Elementi visibili" value={l.widget.max ?? 6} min={1} max={30} onChange={(max) => onChange({ ...l, widget: { ...l.widget!, max } })} />}
          {l.widget.type === 'countdown' && <Num label="Durata (s)" value={l.widget.durationSec ?? 300} onChange={(durationSec) => onChange({ ...l, widget: { ...l.widget!, durationSec } })} />}
          {['now-playing', 'counter'].includes(l.widget.type) && (
            <Field label="Variabile globale" hint={l.widget.type === 'now-playing' ? 'Con il modulo Creator attivo il widget mostra il Now Playing (titolo, artista, copertina, avanzamento); senza, questa variabile' : undefined}>
              <Input value={l.widget.variable ?? ''} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, variable: e.target.value } })} className="h-8 text-[13px]" placeholder="nowPlaying" />
            </Field>
          )}
          {['ticker', 'social-rotator'].includes(l.widget.type) && (
            <Field label="Testi (uno per riga)">
              <Textarea value={(l.widget.items ?? []).join('\n')} onChange={(e) => onChange({ ...l, widget: { ...l.widget!, items: e.target.value.split('\n') } })} rows={3} />
            </Field>
          )}
        </Group>
      )}

      {l.kind === 'custom' && l.custom && (
        <Group title="Codice (editor avanzato)">
          <p className="text-[11px] text-faint">Eseguito in una sandbox isolata, senza accesso a cookie, dashboard o rete (salvo domini concessi). API: StreamForge.on('event', fn), StreamForge.fields, StreamForge.state.</p>
          {(['html', 'css', 'js'] as const).map((k) => (
            <Field key={k} label={k.toUpperCase()}>
              <Textarea value={l.custom![k]} onChange={(e) => onChange({ ...l, custom: { ...l.custom!, [k]: e.target.value } })} rows={k === 'js' ? 6 : 3} className="font-mono text-[11px]" spellCheck={false} />
            </Field>
          ))}
          <Field label="Campi (JSON, stile FIELDS)">
            <Textarea
              defaultValue={JSON.stringify(l.custom.fields ?? {}, null, 2)}
              onBlur={(e) => {
                try {
                  onChange({ ...l, custom: { ...l.custom!, fields: JSON.parse(e.target.value) as NonNullable<Layer['custom']>['fields'] } });
                } catch {
                  /* JSON non valido: ignorato finché non è corretto */
                }
              }}
              rows={4}
              className="font-mono text-[11px]"
            />
          </Field>
          {overlayId && Object.entries(l.custom.fields ?? {}).some(([, f]) => f.type === 'button') && (
            <Field label="Pulsanti del widget" hint="Inviati alle Browser Source aperte di questo overlay (salva prima le modifiche)">
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(l.custom.fields ?? {})
                  .filter(([, f]) => f.type === 'button')
                  .map(([k, f]) => (
                    <Button key={k} onClick={() => void runCtl(`b${k}`, () => api.post(`/api/v1/studio/overlays/${overlayId}/control`, { op: 'widget-button', layerId: l.id, field: k }), 'Inviato')}>
                      {f.label ?? k}
                    </Button>
                  ))}
              </div>
            </Field>
          )}
          <Select value={l.custom.compat ?? 'none'} onChange={(e) => onChange({ ...l, custom: { ...l.custom!, compat: e.target.value as 'none' } })} className="h-8 text-[13px]" aria-label="Compatibilità">
            <option value="none">API StreamForge</option>
            <option value="streamelements">Compatibilità widget StreamElements</option>
          </Select>
          <Field label="Domini di rete consentiti (uno per riga)" hint="Vuoto = nessuna richiesta di rete possibile">
            <Textarea value={(l.custom.allowNetwork ?? []).join('\n')} onChange={(e) => onChange({ ...l, custom: { ...l.custom!, allowNetwork: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) } })} rows={2} className="font-mono text-[11px]" />
          </Field>
        </Group>
      )}

      {l.kind !== 'text' && l.kind !== 'audio' && (
        <Group title="Aspetto">
          {l.kind !== 'widget' && <Color label="Riempimento" value={s.fill} onChange={(fill) => st({ fill })} />}
          <Field label="Gradiente">
            <GradientEditor g={s.gradient} onChange={(gradient) => st({ gradient })} />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Num label="Raggio" value={s.radius} onChange={(radius) => st({ radius })} />
            <Num label="Bordo" value={s.borderWidth} onChange={(borderWidth) => st({ borderWidth })} />
          </div>
          <Color label="Colore bordo" value={s.borderColor} onChange={(borderColor) => st({ borderColor })} />
          <div className="grid grid-cols-2 gap-2">
            <Select value={s.shape ?? 'rect'} onChange={(e) => st({ shape: e.target.value as LayerStyle['shape'] })} className="h-8 text-[13px]" aria-label="Forma">
              {['rect', 'ellipse', 'hexagon', 'diamond', 'parallelogram', 'chevron', 'blob'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </Select>
            <Select value={s.mask ?? 'none'} onChange={(e) => st({ mask: e.target.value as LayerStyle['mask'] })} className="h-8 text-[13px]" aria-label="Maschera">
              {['none', 'ellipse', 'hexagon', 'diamond', 'fade-x', 'fade-y', 'rounded'].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </Select>
          </div>
        </Group>
      )}

      <Group title="Effetti" open={false}>
        <div className="grid grid-cols-2 gap-2">
          <Num label="Blur" value={s.blur} onChange={(blur) => st({ blur })} />
          <Num label="Blur sfondo (vetro)" value={s.backdropBlur} onChange={(backdropBlur) => st({ backdropBlur })} />
        </div>
        <Field label="Fusione">
          <Select value={s.blend ?? 'normal'} onChange={(e) => st({ blend: e.target.value })} className="h-8 text-[13px]">
            {['normal', 'screen', 'overlay', 'multiply', 'lighten', 'color-dodge', 'difference'].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </Select>
        </Field>
        <Field label="Ombra">
          <div className="grid grid-cols-4 gap-1.5">
            {(['x', 'y', 'blur', 'spread'] as const).map((k) => (
              <Input key={k} type="number" aria-label={k} title={k} value={shadow?.[k] ?? 0} onChange={(e) => st({ shadows: [{ x: 0, y: 10, blur: 30, spread: 0, color: '#00000088', ...shadow, [k]: Number(e.target.value) }] })} className="h-8 text-[12px]" />
            ))}
          </div>
          <Input value={shadow?.color ?? ''} placeholder="#00000088" onChange={(e) => st({ shadows: [{ x: 0, y: 10, blur: 30, spread: 0, ...shadow, color: e.target.value }] })} className="mt-1.5 h-8 font-mono text-[12px]" />
        </Field>
      </Group>

      <Group title="Animazioni">
        {(['enter', 'loop', 'exit'] as const).map((k) => {
          const a = l.anim[k];
          const presets = k === 'loop' ? LOOP_PRESETS : ENTER_PRESETS;
          return (
            <div key={k} className="rounded-lg border border-line p-2">
              <div className="mb-1.5 text-xs font-medium">{k === 'enter' ? 'Entrata' : k === 'loop' ? 'Permanenza' : 'Uscita'}</div>
              <Select value={a.preset} onChange={(e) => onChange({ ...l, anim: { ...l.anim, [k]: { ...a, preset: e.target.value } } })} className="h-8 text-[13px]" aria-label="Animazione">
                {presets.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </Select>
              <div className="mt-1.5 grid grid-cols-3 gap-1.5">
                <Input type="number" title="Durata ms" aria-label="Durata ms" value={a.durationMs} onChange={(e) => onChange({ ...l, anim: { ...l.anim, [k]: { ...a, durationMs: Number(e.target.value) } } })} className="h-8 text-[12px]" />
                <Input type="number" title="Ritardo ms" aria-label="Ritardo ms" value={a.delayMs} onChange={(e) => onChange({ ...l, anim: { ...l.anim, [k]: { ...a, delayMs: Number(e.target.value) } } })} className="h-8 text-[12px]" />
                <Input type="number" step={0.1} min={0} max={2} title="Intensità" aria-label="Intensità" value={a.intensity} onChange={(e) => onChange({ ...l, anim: { ...l.anim, [k]: { ...a, intensity: Number(e.target.value) } } })} className="h-8 text-[12px]" />
              </div>
              <div className="mt-1 grid grid-cols-3 text-[10px] text-faint">
                <span>durata ms</span>
                <span>ritardo ms</span>
                <span>intensità</span>
              </div>
            </div>
          );
        })}
      </Group>

      <Group title="Fotogrammi chiave (timeline)" open={!!l.keyframes?.length}>
        <KeyframesEditor l={l} onChange={onChange} />
      </Group>

      <Group title="Visibilità ed eventi">
        <Select value={l.bind.show} onChange={(e) => onChange({ ...l, bind: { ...l.bind, show: e.target.value as 'always' } })} className="h-8 text-[13px]" aria-label="Visibilità">
          <option value="always">Sempre visibile</option>
          <option value="event">Durante un alert</option>
        </Select>
        {l.bind.show === 'event' && (
          <>
            <Field label="Eventi (nessuno = tutti)">
              <div className="flex flex-wrap gap-1">
                {KNOWN_EVENT_TYPES.map((t) => {
                  const on = l.bind.events?.includes(t);
                  return (
                    <button key={t} onClick={() => onChange({ ...l, bind: { ...l.bind, events: on ? l.bind.events!.filter((x) => x !== t) : [...(l.bind.events ?? []), t] } })} className={`rounded border px-1.5 py-0.5 text-[11px] ${on ? 'border-violet bg-violet/15' : 'border-line text-muted'}`}>
                      {t}
                    </button>
                  );
                })}
              </div>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Num label="Importo minimo" value={l.bind.minAmount ?? 0} onChange={(minAmount) => onChange({ ...l, bind: { ...l.bind, minAmount } })} />
              <Field label="Ricompensa">
                <Input value={l.bind.rewardTitle ?? ''} onChange={(e) => onChange({ ...l, bind: { ...l.bind, rewardTitle: e.target.value || undefined } })} className="h-8 text-[13px]" />
              </Field>
            </div>
          </>
        )}
      </Group>
    </div>
  );
}

function DocProperties({ doc, onDoc }: { doc: OverlayDoc; onDoc: (d: OverlayDoc) => void }) {
  return (
    <div className="text-[13px]">
      <Group title="Tela">
        <div className="grid grid-cols-2 gap-2">
          <Num label="Larghezza" value={doc.width} onChange={(width) => onDoc({ ...doc, width })} />
          <Num label="Altezza" value={doc.height} onChange={(height) => onDoc({ ...doc, height })} />
        </div>
        <Field label="Sfondo (solo per anteprima/scene; OBS: trasparente)">
          <Input value={doc.background} onChange={(e) => onDoc({ ...doc, background: e.target.value })} className="h-8 font-mono text-[12px]" />
        </Field>
      </Group>
      <Group title="Alert">
        <Num label="Durata di ogni alert (ms)" value={doc.alertDurationMs} onChange={(alertDurationMs) => onDoc({ ...doc, alertDurationMs })} />
        <Field label="Suono dell’alert">
          <Select value={doc.alertSound ?? ''} onChange={(e) => onDoc({ ...doc, alertSound: e.target.value || undefined })} className="h-8 text-[13px]">
            <option value="">Nessuno</option>
            {['airhorn', 'bonk', 'boing', 'pop', 'ding', 'whoosh', 'explosion', 'laser', 'coin', 'drumroll', 'tada', 'buzzer', 'heartbeat', 'sparkle', 'riser', 'thud'].map((p) => (
              <option key={p} value={`synth:${p}`}>
                {p} (sintetizzato)
              </option>
            ))}
            {doc.alertSound?.startsWith('asset:') && <option value={doc.alertSound}>File caricato</option>}
          </Select>
        </Field>
        <Num label="Volume alert" value={doc.alertVolume ?? 80} min={0} max={100} onChange={(alertVolume) => onDoc({ ...doc, alertVolume })} />
      </Group>
      <Group title="Movimento">
        <Toggle checked={doc.settings.effects} onChange={(effects) => onDoc({ ...doc, settings: { ...doc.settings, effects } })} label="Effetti di permanenza attivi" />
        <Toggle checked={doc.settings.reducedMotion === 'respect'} onChange={(v) => onDoc({ ...doc, settings: { ...doc.settings, reducedMotion: v ? 'respect' : 'ignore' } })} label="Rispetta “riduci movimento”" hint="Con la preferenza attiva nel sistema restano solo dissolvenze" />
        <div className="grid grid-cols-2 gap-2">
          <Num label="Intensità (0–2)" value={doc.settings.intensity} step={0.1} min={0} max={2} onChange={(intensity) => onDoc({ ...doc, settings: { ...doc.settings, intensity } })} />
          <Num label="Velocità (0,25–4)" value={doc.settings.speed} step={0.25} min={0.25} max={4} onChange={(speed) => onDoc({ ...doc, settings: { ...doc.settings, speed } })} />
        </div>
      </Group>
      {doc.variables.length > 0 && (
        <Group title="Variabili del template">
          {doc.variables.map((v, i) => (
            <Field key={v.key} label={v.label}>
              <Input value={String(v.value)} onChange={(e) => onDoc({ ...doc, variables: doc.variables.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} className="h-8 text-[13px]" />
            </Field>
          ))}
        </Group>
      )}
      <p className="pt-3 text-xs text-faint">Seleziona un livello sulla tela o nell’elenco per modificarlo.</p>
    </div>
  );
}
