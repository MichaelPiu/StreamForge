import { expect, test, type Page } from '@playwright/test';

// M5, verifica di chiusura: la dashboard vera (server compilato con un database vuoto, Chromium) davanti a
// un'esportazione .sf-overlay con perdite per la 0.2.0. Classe di prova: test automatico nel browser,
// end-to-end sul server locale; nessun servizio esterno.

const PASSWORD = 'e2e-password-12345'; // solo per il server di prova con database temporaneo
export const BASE = 'http://127.0.0.1:3991';

async function signIn(page: Page): Promise<string> {
  const r = await page.request.post('/api/v1/auth/login', { data: { username: 'admin', password: PASSWORD }, headers: { origin: BASE } });
  expect(r.status()).toBe(200);
  return ((await r.json()) as { csrfToken: string }).csrfToken;
}

async function m5Overlay(page: Page, csrf: string, name: string): Promise<void> {
  const headers = { 'x-csrf-token': csrf, 'content-type': 'application/json' };
  const created = await page.request.post('/api/v1/studio/overlays', { data: { name, mode: 'studio', templateId: 'hud-goal-bar' }, headers });
  expect(created.status()).toBe(201);
  const id = ((await created.json()) as { id: string }).id;
  const doc = ((await (await page.request.get(`/api/v1/studio/overlays/${id}`)).json()) as { doc: { layers: Record<string, unknown>[] } }).doc;
  const first = doc.layers[0]!;
  doc.layers.push({ ...first, id: 'kfe2e', name: 'Con fotogrammi', keyframes: [{ at: 0, x: 0 }, { at: 600, x: 80 }], keyframesLoop: true });
  expect((await page.request.put(`/api/v1/studio/overlays/${id}/doc`, { data: { doc }, headers })).status()).toBe(200);
}

/** Registra download, richieste di esportazione e messaggi «Esportato» per tutta la prova. */
function watch(page: Page) {
  const seen = { downloads: [] as string[], exportPosts: 0 };
  page.on('download', (d) => seen.downloads.push(d.suggestedFilename()));
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/studio/export') seen.exportPosts++;
  });
  return seen;
}

const success = (page: Page) => page.getByRole('status').filter({ hasText: /^Esportato$/ });

async function openExport(page: Page, name: string) {
  await page.goto('/import');
  await page.getByRole('tab', { name: 'Esporta overlay' }).click();
  await page.getByRole('switch', { name }).click();
  await page.getByRole('button', { name: /Esporta selezionati/ }).click();
}

test('esportazione con perdite: Annulla non scarica nulla e non mostra «Esportato»; «Esporta comunque» scarica e lo mostra', async ({ page }) => {
  const csrf = await signIn(page);
  await m5Overlay(page, csrf, 'Overlay M5 e2e');
  const seen = watch(page);
  await openExport(page, 'Overlay M5 e2e');

  const dialog = page.getByRole('dialog', { name: 'Compatibilità con StreamForge 0.2.0' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Fotogrammi chiave/)).toBeVisible();
  await expect(dialog.getByText(/Livelli: Con fotogrammi/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Annulla' }).click();
  await expect(dialog).toBeHidden();
  await page.waitForTimeout(1500);
  expect(seen.downloads).toEqual([]);
  expect(seen.exportPosts).toBe(0);
  await expect(success(page)).toHaveCount(0);

  await page.getByRole('button', { name: /Esporta selezionati/ }).click();
  await expect(dialog).toBeVisible();
  const dl = page.waitForEvent('download');
  await dialog.getByRole('button', { name: /Esporta comunque/ }).click();
  expect((await dl).suggestedFilename()).toMatch(/\.sf-overlay$/);
  await expect(success(page)).toHaveCount(1);
  await expect(dialog).toBeHidden();
  expect(seen.exportPosts).toBe(1);
});

test('esportazione rifiutata dal server (409): nessun file e nessun «Esportato», si vede l’errore', async ({ page }) => {
  const csrf = await signIn(page);
  await m5Overlay(page, csrf, 'Overlay M5 rifiuto');
  const seen = watch(page);
  // Il controllo preliminare dice «nessuna perdita» (come se il documento cambiasse nel frattempo): il server
  // deve comunque rifiutare l'esportazione e la dashboard non deve dichiararla riuscita.
  await page.route('**/api/v1/studio/export/check', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"losses":[]}' }));
  await openExport(page, 'Overlay M5 rifiuto');
  await expect(page.getByRole('status').filter({ hasNotText: /^Esportato$/ })).toHaveCount(1);
  await page.waitForTimeout(1000);
  expect(seen.exportPosts).toBe(1);
  expect(seen.downloads).toEqual([]);
  await expect(success(page)).toHaveCount(0);
});

// R1 (D-59): esportazione delle automazioni con azioni che la 0.2.0 rifiuterebbe o eseguirebbe diversamente.
test('automazioni: elenco delle incompatibilità, Annulla non scarica; per la 0.2.0 solo le compatibili; completa = versione 2', async ({ page }) => {
  const csrf = await signIn(page);
  const headers = { 'x-csrf-token': csrf, 'content-type': 'application/json' };
  const node = (type: string, params: Record<string, unknown>) => ({ id: `n${Math.random().toString(36).slice(2, 10)}`, type, enabled: true, params });
  for (const a of [
    { name: 'R1 e2e compatibile', subActions: [node('chat.ban', { platform: 'twitch', user: 'x' })] },
    { name: 'R1 e2e ban YouTube', subActions: [node('chat.ban', { platform: 'youtube', user: 'x' })] },
  ]) expect((await page.request.post('/api/v1/automation/actions', { data: { queueId: 'default', ...a }, headers })).status()).toBe(201);
  const downloads: string[] = [];
  let posts = 0;
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/automation/export') posts++;
  });
  const toast = page.getByRole('status').filter({ hasText: /^Esportate/ });
  await page.goto('/import');
  await page.getByRole('tab', { name: 'Automazioni' }).click();
  const start = () => page.getByRole('button', { name: /Esporta tutte/ }).click();

  await start();
  const dialog = page.getByRole('dialog', { name: 'Compatibilità con StreamForge 0.2.0' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/Azione «R1 e2e ban YouTube»/)).toBeVisible();
  await expect(dialog.getByText(/Ban su YouTube: nella 0.2.0 verrebbe eseguito sempre su Twitch/)).toBeVisible();
  await expect(dialog.getByText(/R1 e2e compatibile/)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Annulla' }).click();
  await expect(dialog).toBeHidden();
  await page.waitForTimeout(1000);
  expect(downloads).toEqual([]);
  expect(posts).toBe(0);
  await expect(toast).toHaveCount(0);

  await start();
  let dl = page.waitForEvent('download');
  await dialog.getByRole('button', { name: /Esporta per 0\.2\.0 \(\d+ di \d+ azioni\)/ }).click();
  let file = await dl;
  expect(file.suggestedFilename()).toBe('automazioni-0.2.0.sf-automation.json');
  const compat = JSON.parse((await import('node:fs')).readFileSync((await file.path())!, 'utf8')) as { version: number; actions: { name: string }[] };
  expect(compat.version).toBe(1);
  expect(compat.actions.map((a) => a.name)).toContain('R1 e2e compatibile');
  expect(compat.actions.map((a) => a.name)).not.toContain('R1 e2e ban YouTube');
  await expect(toast).toHaveCount(1);
  await expect(dialog).toBeHidden();

  await start();
  dl = page.waitForEvent('download');
  await dialog.getByRole('button', { name: /Esporta completo \(solo 0\.3\.0\+\)/ }).click();
  file = await dl;
  const full = JSON.parse((await import('node:fs')).readFileSync((await file.path())!, 'utf8')) as { version: number; requires: string; actions: { name: string }[] };
  expect(full.version).toBe(2);
  expect(full.requires).toBe('0.3.0');
  expect(full.actions.map((a) => a.name)).toEqual(expect.arrayContaining(['R1 e2e compatibile', 'R1 e2e ban YouTube']));
  expect(posts).toBe(2);
});

// 0.4.0 — Channel Points e Recupero: la dashboard vera, con le sole risposte del modulo Community e di Twitch simulate da `page.route`.
// Nessun collegamento reale: le richieste di modifica si contano e non arrivano al server.
const LINKS = '/api/v1/community/channel-rewards';
type Obj = Record<string, unknown>;
const rewardState = (o: Obj = {}, l: Obj = {}): Obj => ({ link: { id: 'l1', platform: 'twitch', broadcasterId: '1', rewardId: 'r1', rewardTitle: 'Cassa e2e', kind: 'inventory', itemId: 'i1', quantity: 1, expiresInSec: null, targetActionId: null, actionId: 'w1', autoFulfill: false, autoCancel: false, enabled: false, activeSince: null, archivedAt: null, createdAt: 1, updatedAt: 1, ...l }, configuration: 'valid', issues: [], reward: 'available', manageability: 'manageable', wrapper: 'ok', conflicts: { status: 'none_detected', findings: [] }, conflictsKey: null, activation: 'not_available', ...o });

async function community(page: Page, o: { links: () => Obj[]; redemptions?: Obj[]; caps?: string[]; post?: (path: string, body: Obj) => { status: number; body: Obj; delay?: number } }) {
  const posts: { path: string; body: Obj }[] = [];
  const json = (status: number, body: unknown) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route('**/api/v1/auth/status', async (r) => {
    const res = await r.fetch();
    const b = (await res.json()) as Obj & { capabilities?: string[]; enabledModules?: string[] };
    await r.fulfill(json(200, { ...b, enabledModules: [...new Set([...(b.enabledModules ?? []), 'community'])], ...(o.caps ? { capabilities: o.caps } : {}) }));
  });
  await page.route('**/api/v1/community/inventory-items*', (r) => r.fulfill(json(200, { items: [{ id: 'i1', name: 'Pozione', description: '', icon: '', enabled: true, transferable: false, maxPerUser: 0, ttlSec: null, archivedAt: null }], total: 1, max: 300 })));
  await page.route('**/api/v1/integrations/twitch/rewards', (r) => r.fulfill(json(200, [{ id: 'r9', title: 'Nuova ricompensa', cost: 10, manageable: true, userInput: false }])));
  await page.route(`**${LINKS}**`, async (r) => {
    const path = new URL(r.request().url()).pathname;
    if (r.request().method() === 'GET') return r.fulfill(json(200, path.endsWith('/redemptions') ? { redemptions: o.redemptions ?? [], nextBefore: null } : { links: o.links(), max: 50 }));
    const body = (r.request().postDataJSON() ?? {}) as Obj;
    posts.push({ path: path.slice(LINKS.length), body });
    const a = o.post?.(path.slice(LINKS.length), body) ?? { status: 200, body: o.links()[0]! };
    if (a.delay) await new Promise((x) => setTimeout(x, a.delay));
    return r.fulfill(json(a.status, a.body));
  });
  return posts;
}
async function openRewards(page: Page) {
  await page.goto('/community');
  await page.getByRole('tab', { name: 'Channel Points' }).click();
}

test('Channel Points: creare non attiva; il doppio clic su Salva invia una sola richiesta', async ({ page }) => {
  await signIn(page);
  const posts = await community(page, { links: () => [], post: () => ({ status: 201, body: rewardState(), delay: 400 }) });
  await openRewards(page);
  await expect(page.getByText('Nessun collegamento', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Nuovo' }).click();
  const d = page.getByRole('dialog', { name: 'Nuovo collegamento' });
  await d.getByLabel('Ricompensa di Twitch').selectOption('r9');
  await d.getByLabel('Oggetto', { exact: true }).selectOption('i1');
  await d.getByRole('button', { name: 'Salva' }).dblclick();
  await expect(d).toBeHidden();
  expect(posts).toEqual([{ path: '', body: { rewardId: 'r9', kind: 'inventory', itemId: 'i1', quantity: 1, expiresInSec: null, autoFulfill: false, autoCancel: false } }]);
});

test('Channel Points: conflitto cambiato durante la conferma, la spunta va ridata', async ({ page }) => {
  await signIn(page);
  let key = 'k1';
  const conflicted = () => rewardState({ conflicts: { status: 'conflict', findings: [{ code: 'same_reward', severity: 'conflict', actionId: 'a', actionName: `Automazione ${key}` }] }, conflictsKey: key });
  const posts = await community(page, {
    links: () => [conflicted()],
    post: () => {
      const stale = key === 'k1';
      key = 'k2';
      return stale ? { status: 409, body: { error: 'coexistence_confirmation_required', message: 'Conferma di nuovo' } } : { status: 200, body: conflicted() };
    },
  });
  await openRewards(page);
  await page.getByRole('button', { name: 'Attiva Cassa e2e' }).click();
  const d = page.getByRole('dialog', { name: /Attivare/ });
  const go = d.getByRole('button', { name: 'Attiva', exact: true });
  await expect(go).toBeDisabled();
  await d.getByRole('checkbox').check();
  await go.click();
  await expect(d.getByText(/Automazione k2/)).toBeVisible();
  await expect(d.getByRole('checkbox')).not.toBeChecked();
  await expect(go).toBeDisabled();
  await d.getByRole('checkbox').check();
  await go.click();
  await expect(d).toBeHidden();
  expect(posts.map((p) => p.body)).toEqual([{ confirmConflicts: 'k1' }, { confirmConflicts: 'k2' }]);
});

test('Channel Points: sola lettura senza comandi; su schermo stretto nulla esce dalla pagina', async ({ page }) => {
  await signIn(page);
  const redemption = { platform: 'twitch', broadcasterId: '1', redemptionId: 'x', rewardId: 'r1', linkId: 'l1', user: 'twitch:un_nome_molto_lungo_senza_spazi', redeemedAt: 1, applied: { kind: 'inventory', itemId: 'i1', quantity: 1, expiresInSec: null }, status: 'delivered', operationId: 'o', errorCode: 'remote_timeout', createdAt: 1, updatedAt: 1, remote: { status: 'unknown', observedAt: null, pending: 'FULFILLED' }, held: false };
  await community(page, { links: () => [rewardState({ wrapper: 'modified', configuration: 'invalid', issues: ['wrapper_modified'] })], redemptions: [redemption], caps: ['community:read', 'automation:read'] });
  await page.setViewportSize({ width: 375, height: 812 });
  await openRewards(page);
  // «Consegnato» è anche una voce del filtro «Esito»: conta il badge nella riga del riscatto.
  await expect(page.getByRole('listitem').filter({ hasText: 'un_nome_molto_lungo_senza_spazi' }).getByText('Consegnato', { exact: true })).toBeVisible();
  await expect(page.getByText('Esito remoto incerto', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Attiva|Ripara|Modifica|Archivia) / })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('Recupero: senza ripristini lo dice; il rilascio vuole una motivazione e parte una volta sola', async ({ page }) => {
  await signIn(page);
  await page.goto('/recovery');
  await expect(page.getByText('Nessun ripristino', { exact: true })).toBeVisible();
  const hold = { id: 'h1', kind: 'link', ref: 'l1', restoreId: 'r', reason: 'link_active', explanation: 'Il collegamento era attivo nel backup.', previous: null, heldAt: '2026-06-10T00:00:00Z', releasedAt: null, releasedBy: null };
  let releases = 0;
  await page.route('**/api/v1/recovery/**', async (r) => {
    const path = new URL(r.request().url()).pathname;
    const json = (body: unknown) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (path.endsWith('/restores')) return json({ restores: [{ restoreId: 'r', protocol: 5, backupCreatedAt: '2026-06-05T00:00:00Z', finalizedAt: '2026-06-10T00:00:00Z', active: 1, released: 0 }] });
    if (path.endsWith('/release')) {
      releases++;
      await new Promise((x) => setTimeout(x, 300));
      return json({ hold: { ...hold, releasedAt: '2026-06-11T00:00:00Z' }, otherActive: [], restriction: null, started: false });
    }
    return json(path.endsWith('/h1') ? { hold, restore: null, current: null, otherActive: [], restriction: null } : { holds: path.endsWith('/links') && !releases ? [hold] : [], nextBefore: null });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Dettagli' }).click();
  await page.getByRole('button', { name: 'Rilascia…' }).click();
  const d = page.getByRole('dialog', { name: 'Rilasciare questa sospensione?' });
  await expect(d.getByRole('button', { name: 'Rilascia', exact: true })).toBeDisabled();
  await d.getByLabel('Motivazione').fill('controllato a mano');
  await d.getByRole('button', { name: 'Rilascia', exact: true }).dblclick();
  await expect(d).toBeHidden();
  await expect(page.getByText('Nessuna sospensione attiva')).toBeVisible();
  expect(releases).toBe(1);
});
