import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Banco di prova dei test nel browser (Playwright, solo CI e sviluppo).
export default defineConfig({
  root: fileURLToPath(new URL('./harness', import.meta.url)),
  build: { outDir: fileURLToPath(new URL('./.harness-dist', import.meta.url)), emptyOutDir: true, target: 'chrome103' },
  preview: { port: 4178, strictPort: true, host: '127.0.0.1' },
  logLevel: 'warn',
});
