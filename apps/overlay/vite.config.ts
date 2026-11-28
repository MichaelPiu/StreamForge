import { defineConfig } from 'vite';

// Runtime della Browser Source di OBS: bundle minimo, nessun framework.
export default defineConfig({
  base: '/overlay-assets/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome103', // CEF di OBS 28+ è basato su Chromium ≥ 103
    assetsInlineLimit: 0,
  },
  server: {
    port: 5174,
    proxy: { '/ws': { target: 'ws://127.0.0.1:3990', ws: true } },
  },
});
