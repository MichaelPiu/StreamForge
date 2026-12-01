import { expect, test, type Page } from '@playwright/test';

// M5 — rendering reale in Chromium (decisione C6). Classe di prova: test automatici nel browser.
// Non è OBS: OBS usa CEF (Chromium) ma con la sua versione, il suo compositore e la sua GPU.

type Json = Record<string, unknown>;
interface Meta {
  id: string;
  category: string;
  aspect: string;
}

const ENTER = ['fade', 'slide-up', 'slide-down', 'slide-left', 'slide-right', 'zoom', 'spring-pop', 'elastic', 'flip-3d', 'tilt-3d', 'glitch', 'rgb-split', 'chromatic', 'blur-in', 'liquid', 'reveal-cinematic', 'reveal-wipe', 'morph', 'light-sweep', 'drop-bounce'];
const LOOP_FRAMES = ['float', 'pulse', 'neon-pulse', 'glitch', 'rgb-cycle', 'breathe', 'wobble', 'spin', 'liquid', 'chromatic'];
const LOOP_OVERLAY = ['scanline', 'shimmer', 'holo', 'light-sweep', 'glass-reflection'];
const WIDGETS = ['goal', 'recent-events', 'event-feed', 'top-donor', 'leaderboard', 'chat', 'countdown', 'now-playing', 'counter', 'clock', 'ticker', 'social-rotator', 'top-supporters', 'social-links'];

const step = (preset: string, durationMs = 600) => ({ preset, durationMs, delayMs: 0, intensity: 1 });
let n = 0;
function layer(o: Json): Json {
  return { id: `l${++n}`, name: `L${n}`, kind: 'shape', x: 100, y: 100, w: 300, h: 160, rotation: 0, opacity: 1, visible: true, locked: false, style: { fill: '#7c5cff', color: '#fff', fontSize: 28 }, anim: { enter: step('none'), loop: step('none'), exit: step('fade') }, bind: { show: 'always' }, ...o };
}
function doc(layers: Json[], o: Json = {}): Json {
  return { format: 'streamforge.overlay', version: 1, width: 1920, height: 1080, background: 'transparent', alertDurationMs: 3000, settings: { reducedMotion: 'respect', effects: true, intensity: 1, speed: 1 }, variables: [], layers, ...o };
}

async function open(page: Page) {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('/');
  await page.waitForSelector('body[data-ready="1"]');
  await page.evaluate(() => document.fonts.ready);
  return errors;
}

test('ogni template si disegna in Chromium: nessun errore, tutti i livelli presenti, immagine uguale al riferimento', async ({ page }) => {
  const errors = await open(page);
  const metas = await page.evaluate(() => (window as unknown as { sf: { templates(): Meta[] } }).sf.templates());
  expect(metas.length).toBeGreaterThanOrEqual(41);
  for (const m of metas) {
    const { nodes, expected } = await page.evaluate((id) => {
      const sf = (window as unknown as { sf: { build(id: string): { layers: Json[] }; render(d: unknown, o: unknown): number } }).sf;
      const d = sf.build(id);
      const count = (ls: Json[]): number => ls.reduce((a, l) => a + 1 + count((l.children as Json[]) ?? []), 0);
      return { nodes: sf.render(d, { static: true }), expected: count(d.layers) };
    }, m.id);
    expect(nodes, m.id).toBe(expected);
    await page.evaluate(() => document.fonts.ready);
    const size = m.aspect === '16:9' ? { width: 1920, height: 1080 } : m.aspect === '9:16' ? { width: 1080, height: 1920 } : { width: 1080, height: 1080 };
    await page.setViewportSize(size);
    // Orologi, countdown e particelle (posizioni casuali) cambiano a ogni disegno: coperti nel confronto.
    await expect(page.locator('#stage'), m.id).toHaveScreenshot(`${m.id}.png`, { mask: [page.locator('[data-widget="countdown"], [data-widget="clock"], .sf-k-particles')] });
  }
  expect(errors).toEqual([]);
});

test('ogni tipo di widget si disegna con lo stato d’esempio; i widget Creator mostrano «—» senza il modulo', async ({ page }) => {
  const errors = await open(page);
  for (const type of WIDGETS) {
    const widget = { type, max: 5, label: type === 'goal' ? 'Obiettivo' : undefined, items: ['uno', 'due'], ...(type === 'goal' ? { metric: 'follows', target: 100 } : {}) };
    const d = doc([layer({ kind: 'widget', widget, w: 600, h: 300 })]);
    const text = await page.evaluate((dd) => {
      const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number } }).sf;
      sf.render(dd, { static: true });
      return document.getElementById('stage')!.innerText.trim();
    }, d);
    // La chat mostra solo i messaggi arrivati dal vivo: vuota senza eventi.
    if (type !== 'chat') expect(text.length, type).toBeGreaterThan(0);
    const without = await page.evaluate((dd) => {
      const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; sampleState(): Json } }).sf;
      const s = sf.sampleState();
      delete s.creator;
      sf.render(dd, { static: true, state: s });
      return document.getElementById('stage')!.innerText.trim();
    }, d);
    if (type === 'top-supporters') expect(without).toBe('—');
    if (type === 'social-links') expect(without).toBe('');
  }
  // Goal Studio: il widget legge l'obiettivo per id; senza obiettivo mostra «—».
  const goal = await page.evaluate((dd) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; sampleState(): Json } }).sf;
    sf.render(dd, { static: true });
    const a = document.getElementById('stage')!.innerText;
    const marks = document.querySelectorAll('.sf-w-goal-mark').length;
    const hit = document.querySelectorAll('.sf-w-goal-mark.sf-hit').length;
    const s = sf.sampleState();
    delete s.creator;
    sf.render(dd, { static: true, state: s });
    return { a, marks, hit, b: document.getElementById('stage')!.innerText };
  }, doc([layer({ kind: 'widget', widget: { type: 'goal', goalId: 'sample-goal' }, w: 800, h: 80 })]));
  expect(goal.a).toContain('Obiettivo follower');
  expect(goal.a).toContain('64 / 100');
  expect(goal.marks).toBe(3);
  expect(goal.hit).toBe(2);
  expect(goal.b).toContain('—');
  expect(errors).toEqual([]);
});

test('testi del profilo e del Now Playing: sempre testo, mai HTML', async ({ page }) => {
  await open(page);
  const r = await page.evaluate((dd) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; sampleState(): Json } }).sf;
    const s = sf.sampleState() as Json & { creator: Json & { nowPlaying: Json; profile: Json } };
    s.creator.nowPlaying = { ...s.creator.nowPlaying, title: '<img src=x onerror="window.__pwned=1">', artist: '<b>x</b>' };
    s.creator.profile = { ...s.creator.profile, links: [{ platform: 'x', label: '<script>window.__pwned=2</script>', url: 'https://example.com' }] };
    sf.render(dd, { static: false, state: s });
    const stage = document.getElementById('stage')!;
    return { imgs: stage.querySelectorAll('img:not(.sf-w-cover)').length, scripts: stage.querySelectorAll('script, b').length, text: stage.innerText, pwned: (window as unknown as { __pwned?: number }).__pwned ?? 0 };
  }, doc([layer({ kind: 'widget', widget: { type: 'now-playing' }, w: 800, h: 120 }), layer({ kind: 'widget', widget: { type: 'social-links' }, y: 400, w: 800, h: 200 })]));
  expect(r.imgs).toBe(0);
  expect(r.scripts).toBe(0);
  expect(r.pwned).toBe(0);
  expect(r.text).toContain('<img src=x');
  expect(r.text).toContain('<script>');
});

test('ogni animazione d’ingresso e di permanenza parte nel browser; glass-reflection è un livello sovrapposto', async ({ page }) => {
  const errors = await open(page);
  for (const p of ENTER) {
    const count = await page.evaluate((dd) => {
      const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number } }).sf;
      sf.render(dd, { static: false });
      return document.getAnimations().length;
    }, doc([layer({ anim: { enter: step(p, 2000), loop: step('none'), exit: step('fade') } })]));
    expect(count, p).toBeGreaterThan(0);
  }
  for (const p of LOOP_FRAMES) {
    const count = await page.evaluate((dd) => {
      const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number } }).sf;
      sf.render(dd, { static: false });
      return document.getAnimations().filter((a) => (a.effect as KeyframeEffect | null)?.getTiming().iterations === Infinity).length;
    }, doc([layer({ anim: { enter: step('none'), loop: step(p, 1500), exit: step('fade') } })]));
    expect(count, p).toBe(1);
  }
  for (const p of LOOP_OVERLAY) {
    const fx = await page.evaluate((dd) => {
      const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number } }).sf;
      sf.render(dd, { static: false });
      const el = document.querySelector('.sf-fx');
      return el ? { cls: el.className, anim: getComputedStyle(el).animationName } : null;
    }, doc([layer({ anim: { enter: step('none'), loop: step(p, 3000), exit: step('fade') } })]));
    expect(fx?.cls, p).toContain(`sf-fx-${p}`);
    expect(fx?.anim, p).not.toBe('none');
  }
  expect(errors).toEqual([]);
});

test('fotogrammi chiave: animazione sull’elemento del livello, in loop, con la rotazione di base; spenti con movimento ridotto', async ({ page }) => {
  await open(page);
  const kf = [{ at: 0, x: 0, opacity: 0.2 }, { at: 1000, x: 200, scale: 1.5, easing: 'ease-in-out' }, { at: 2000, x: 0, opacity: 1 }];
  const d = doc([layer({ rotation: 15, keyframes: kf, keyframesLoop: true })]);
  const on = await page.evaluate((dd) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number } }).sf;
    sf.render(dd, { static: false });
    const el = document.querySelector('.sf-layer') as HTMLElement;
    const a = el.getAnimations()[0];
    const t = (a?.effect as KeyframeEffect | null)?.getTiming();
    const frames = (a?.effect as KeyframeEffect | null)?.getKeyframes() ?? [];
    return { n: el.getAnimations().length, iterations: t?.iterations, duration: t?.duration, first: frames[0]?.transform, mid: frames[1]?.transform };
  }, d);
  expect(on.n).toBe(1);
  expect(on.iterations).toBe(Infinity);
  expect(on.duration).toBe(2000);
  expect(on.first).toContain('rotate(15deg)');
  expect(on.mid).toContain('translate(200px');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const off = await page.evaluate((dd) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number } }).sf;
    sf.render(dd, { static: false });
    return (document.querySelector('.sf-layer') as HTMLElement).getAnimations().length;
  }, d);
  expect(off).toBe(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('numeri animati: il conteggio sale fino al valore; spento con animate "none" e con movimento ridotto', async ({ page }) => {
  await open(page);
  const run = (widget: Json) =>
    page.evaluate(async (dd) => {
      const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; setState(s: unknown): void; sampleState(): Json & { creator: { goals: Json[] } } } }).sf;
      const s = sf.sampleState();
      sf.render(dd, { static: false, state: s });
      s.creator.goals[0]!.value = 90;
      sf.setState(JSON.parse(JSON.stringify(s)));
      await new Promise((r) => setTimeout(r, 120));
      const during = document.querySelector('.sf-w-goal-top span:last-child')!.textContent;
      await new Promise((r) => setTimeout(r, 1400));
      return { during, after: document.querySelector('.sf-w-goal-top span:last-child')!.textContent };
    }, doc([layer({ kind: 'widget', widget, w: 800, h: 80 })]));
  const anim = await run({ type: 'goal', goalId: 'sample-goal' });
  expect(anim.after).toBe('90 / 100');
  expect(anim.during).not.toBe('90 / 100');
  const none = await run({ type: 'goal', goalId: 'sample-goal', animate: 'none' });
  expect(none.during).toBe('90 / 100');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await run({ type: 'goal', goalId: 'sample-goal' });
  expect(reduced.during).toBe('90 / 100');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('shim StreamElements: widget-button, event:skip e bot:counter arrivano al widget nella sandbox', async ({ page }) => {
  await open(page);
  const js = "for (const l of ['widget-button','event:skip','bot:counter']) {} window.addEventListener('onEventReceived', (e) => parent.postMessage({ probe: true, listener: e.detail.listener, event: e.detail.event }, '*'));";
  const html = await page.evaluate((code) => {
    const sf = (window as unknown as { sf: { frameHtml(o: unknown): string } }).sf;
    return sf.frameHtml({ code: { html: '<div id="w"></div>', css: '', js: code, compat: 'streamelements', fields: { go: { type: 'button', label: 'Vai', value: 'premuto' }, txt: { type: 'text', value: 'a' } } }, packageBase: null, allowHosts: [], nonce: 'n' });
  }, js);
  const d = doc([layer({ id: 'se', kind: 'custom', custom: { html: '', css: '', js: '', compat: 'streamelements' }, w: 400, h: 200 })]);
  await page.evaluate(([dd, h]) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; sampleState(): Json } }).sf;
    const s = sf.sampleState() as Json & { vars: Record<string, string> };
    s.vars['counter.morti'] = '3';
    sf.render(dd, { static: false, state: s, customHtml: h });
  }, [d, html] as const);
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    const sf = (window as unknown as { sf: { widgetButton(l: string, f: string): void; skip(): void; setState(s: unknown): void; sampleState(): Json } }).sf;
    sf.widgetButton('se', 'go');
    sf.widgetButton('se', 'txt'); // non è un pulsante: ignorato dallo shim
    sf.skip();
    const s = sf.sampleState() as Json & { vars: Record<string, string> };
    s.vars['counter.morti'] = '4';
    sf.setState(s);
  });
  await page.waitForTimeout(500);
  const got = await page.evaluate(() => (window as unknown as { sf: { frameMessages: { listener: string; event: Json }[] } }).sf.frameMessages);
  const by = (l: string) => got.filter((m) => m.listener === l);
  expect(by('widget-button')).toEqual([{ probe: true, listener: 'widget-button', event: { field: 'go', value: 'premuto' } }]);
  expect(by('event:skip')).toHaveLength(1);
  expect(by('bot:counter')).toEqual([{ probe: true, listener: 'bot:counter', event: { counter: 'morti', value: 4 } }]);
});

test('salta alert: l’alert in corso si chiude prima della sua durata', async ({ page }) => {
  await open(page);
  const r = await page.evaluate(async (dd) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; play(t: string): void; skip(): void } }).sf;
    sf.render(dd, { static: false, event: null });
    sf.play('follow');
    await new Promise((res) => setTimeout(res, 300));
    const visible = !(document.querySelector('.sf-layer') as HTMLElement).dataset.hidden;
    sf.skip();
    await new Promise((res) => setTimeout(res, 800));
    return { visible, after: (document.querySelector('.sf-layer') as HTMLElement).dataset.hidden === '1' };
  }, doc([layer({ bind: { show: 'event', events: [] }, anim: { enter: step('fade', 100), loop: step('none'), exit: step('fade', 100) } })], { alertDurationMs: 10_000 }));
  expect(r.visible).toBe(true);
  expect(r.after).toBe(true);
});

test('prestazioni nel browser: 20 livelli animati (fotogrammi chiave e permanenza) a 1080p', async ({ page }, info) => {
  await open(page);
  const layers = Array.from({ length: 20 }, (_, i) =>
    layer({
      x: 80 + (i % 5) * 360,
      y: 80 + Math.floor(i / 5) * 240,
      style: { gradient: { type: 'linear', angle: 45, stops: [{ color: '#22d3ee', at: 0 }, { color: '#6366f1', at: 1 }] }, radius: 30 },
      anim: { enter: step('spring-pop', 800), loop: step(['float', 'pulse', 'shimmer', 'glass-reflection'][i % 4]!, 2400), exit: step('fade') },
      keyframes: [{ at: 0, x: 0, rotation: 0 }, { at: 1500, x: 60, rotation: 10, easing: 'ease-in-out' }, { at: 3000, x: 0, rotation: 0, easing: 'ease-in-out' }],
      keyframesLoop: true,
    }),
  );
  const times = await page.evaluate(async (dd) => {
    const sf = (window as unknown as { sf: { render(d: unknown, o: unknown): number; frameTimes(ms: number): Promise<number[]> } }).sf;
    sf.render(dd, { static: false });
    await new Promise((r) => setTimeout(r, 1000));
    return sf.frameTimes(5000);
  }, doc(layers));
  const sorted = [...times].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  const res = { frames: times.length, p50: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), p99: +q(0.99).toFixed(2), max: +sorted.at(-1)!.toFixed(2), over33ms: times.filter((t) => t > 33.4).length };
  await info.attach('frame-times.json', { body: JSON.stringify(res, null, 2), contentType: 'application/json' });
  console.log(`frame times (ms) ${info.project.name}: ${JSON.stringify(res)}`);
  // Il runner CI non ha GPU: la soglia è "nessun blocco evidente", non 60 fps garantiti.
  expect(res.p95).toBeLessThan(50);
});
