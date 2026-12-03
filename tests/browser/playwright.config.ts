import { defineConfig } from '@playwright/test';

// Test nel browser (M5, decisione C6): Chromium solo in CI e sviluppo, mai nell'immagine.
// Le immagini di riferimento dipendono da sistema e architettura (caratteri, rasterizzazione):
// una cartella per linux-x64 e una per linux-arm64.
// Due progetti:
// - rendering: runtime degli overlay in una pagina di prova (vite), con le immagini di riferimento;
// - dashboard: dashboard e server compilati, database temporaneo (verifica end-to-end dell'esportazione).
const arch = `${process.platform}-${process.arch}`;

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  outputDir: './.results',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list'], ['json', { outputFile: './.results/report.json' }]],
  snapshotPathTemplate: `{testDir}/__screenshots__/${arch}/{arg}{ext}`,
  // Senza --update-snapshots un'immagine mancante o diversa fa fallire il test e non viene scritta.
  updateSnapshots: 'none',
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled', caret: 'hide' } },
  use: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, browserName: 'chromium' },
  projects: [
    { name: arch, testMatch: /render\.spec\.ts$/, use: { baseURL: 'http://127.0.0.1:4178' } },
    { name: `dashboard-${arch}`, testMatch: /(dashboard|automation-editor)\.spec\.ts$/, use: { baseURL: 'http://127.0.0.1:3991', viewport: { width: 1440, height: 900 }, acceptDownloads: true } },
  ],
  webServer: [
    {
      command: 'npx vite build --config tests/browser/vite.config.ts && npx vite preview --config tests/browser/vite.config.ts',
      cwd: '../..',
      url: 'http://127.0.0.1:4178',
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: 'npm run build && cd apps/server && DATA_DIR="$(mktemp -d)" PUBLIC_DIR=dist/public ADMIN_PASSWORD=e2e-password-12345 PORT=3991 node dist/main.js',
      cwd: '../..',
      url: 'http://127.0.0.1:3991/healthz',
      reuseExistingServer: false,
      timeout: 300_000,
    },
  ],
});
