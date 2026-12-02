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
  await dialog.getByRole('button', { name: /Esporta completo \(solo 0\.3\.0\)/ }).click();
  file = await dl;
  const full = JSON.parse((await import('node:fs')).readFileSync((await file.path())!, 'utf8')) as { version: number; requires: string; actions: { name: string }[] };
  expect(full.version).toBe(2);
  expect(full.requires).toBe('0.3.0');
  expect(full.actions.map((a) => a.name)).toEqual(expect.arrayContaining(['R1 e2e compatibile', 'R1 e2e ban YouTube']));
  expect(posts).toBe(2);
});
