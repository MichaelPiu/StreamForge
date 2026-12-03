import { expect, test, type Page } from '@playwright/test';

// R5: editor visuale delle automazioni nella dashboard vera (server compilato, database temporaneo,
// Chromium). Salvataggio senza perdite, prova simulata, nessuna richiesta fuori dal server locale.
// Classe di prova: test automatico nel browser, end-to-end sul server locale; nessun servizio esterno.

const PASSWORD = 'e2e-password-12345'; // solo per il server di prova con database temporaneo
const BASE = 'http://127.0.0.1:3991';

async function signIn(page: Page): Promise<string> {
  const r = await page.request.post('/api/v1/auth/login', { data: { username: 'admin', password: PASSWORD }, headers: { origin: BASE } });
  expect(r.status()).toBe(200);
  return ((await r.json()) as { csrfToken: string }).csrfToken;
}

interface SavedAction {
  id: string;
  name: string;
  subActions: { id: string; type: string; enabled: boolean; params: Record<string, unknown> }[];
  triggers: { type: string; criteria: Record<string, unknown> }[];
}

test('editor visuale: il salvataggio conserva nodi e trigger; la prova è simulata e resta sul server locale', async ({ page }) => {
  const csrf = await signIn(page);
  const headers = { 'x-csrf-token': csrf, 'content-type': 'application/json', origin: BASE };

  // Un nodo senza effetti e uno con effetti esterni: in prova simulata il secondo non deve partire.
  const created = await page.request.post('/api/v1/automation/actions', {
    headers,
    data: {
      name: 'Editor e2e',
      queueId: 'default',
      subActions: [
        { id: 'e2eset', type: 'core.set_argument', enabled: true, params: { name: 'saluto', value: 'ciao' } },
        { id: 'e2efetch', type: 'net.fetch', enabled: true, params: { url: 'https://example.invalid/e2e', into: 'r' } },
      ],
      triggers: [{ type: 'event.follow', criteria: {} }],
    },
  });
  expect(created.status()).toBe(201);
  const id = ((await created.json()) as { id: string }).id;
  const before = (await (await page.request.get(`/api/v1/automation/actions/${id}`)).json()) as SavedAction;

  // Ogni richiesta del browser resta sul server di prova.
  const foreign: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['data:', 'blob:'].includes(u.protocol) && u.origin !== BASE) foreign.push(u.origin);
  });

  await page.goto(`/automations/flow/${id}`);
  // Barra dell'editor: altri pulsanti «Salva…» (bozza, template) stanno nei pannelli.
  const toolbar = page.locator('header').filter({ has: page.getByRole('button', { name: 'Torna alle automazioni' }) });
  await expect(toolbar).toHaveCount(1);
  await expect(page.getByText('Editor e2e', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('valida', { exact: true })).toBeVisible();

  // Salvataggio dall'editor: stessa struttura, nuova versione.
  await toolbar.getByRole('button', { name: 'Salva', exact: true }).click();
  await expect(page.getByText('Azione salvata (nuova versione)')).toBeVisible();
  const after = (await (await page.request.get(`/api/v1/automation/actions/${id}`)).json()) as SavedAction;
  expect(after.subActions.map((n) => [n.id, n.type, n.enabled, n.params])).toEqual(before.subActions.map((n) => [n.id, n.type, n.enabled, n.params]));
  expect(after.triggers.map((t) => [t.type, t.criteria])).toEqual(before.triggers.map((t) => [t.type, t.criteria]));
  const versions = (await (await page.request.get(`/api/v1/automation/actions/${id}/versions`)).json()) as unknown[];
  expect(versions.length).toBeGreaterThanOrEqual(2);

  // Prova: simulata per impostazione predefinita.
  await toolbar.getByRole('button', { name: 'Prova', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Prova dell’azione' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('switch', { name: 'Esegui anche gli effetti reali' })).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Esegui' }).click();
  await expect(page.getByText(/Prova completata in \d+ passi \(1 simulati\)/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('simulato', { exact: true })).toBeVisible();

  // Sul server: l'esecuzione è conclusa e il nodo di rete non è stato eseguito. L'elenco non porta
  // la traccia (forma compatta): si legge l'esecuzione singola.
  const runs = (await (await page.request.get(`/api/v1/automation/runs?actionId=${id}`)).json()) as { id: string; status: string }[];
  const done = runs.find((r) => r.status === 'done');
  expect(done).toBeTruthy();
  const run = (await (await page.request.get(`/api/v1/automation/runs/${done!.id}`)).json()) as { trace?: { nodeId: string; outcome: string }[] };
  expect(run.trace?.find((t) => t.nodeId === 'e2efetch')?.outcome).toBe('simulated');
  expect(run.trace?.find((t) => t.nodeId === 'e2eset')?.outcome).toBe('ok');

  expect(foreign).toEqual([]);
});
