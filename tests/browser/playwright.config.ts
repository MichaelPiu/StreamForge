import { defineConfig } from '@playwright/test';

// Test nel browser (M5, decisione C6): Chromium solo in CI e sviluppo, mai nell'immagine.
// Le immagini di riferimento dipendono da sistema e architettura (caratteri, rasterizzazione):
// una cartella per linux-x64 e una per linux-arm64.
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
  expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01, animations: 'disabled', caret: 'hide' } },
  use: { baseURL: 'http://127.0.0.1:4178', viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  projects: [{ name: arch, use: { browserName: 'chromium' } }],
  webServer: {
    command: 'npx vite build --config tests/browser/vite.config.ts && npx vite preview --config tests/browser/vite.config.ts',
    cwd: '../..',
    url: 'http://127.0.0.1:4178',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
