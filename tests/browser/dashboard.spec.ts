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
