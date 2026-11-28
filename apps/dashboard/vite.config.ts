import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', sourcemap: false },
  server: {
    port: 5173,
    // In sviluppo la dashboard parla con il backend locale (npm run dev) sulla porta 3990.
    proxy: {
      '/api': 'http://127.0.0.1:3990',
      '/ws': { target: 'ws://127.0.0.1:3990', ws: true },
      '/overlay': 'http://127.0.0.1:3990',
      '/overlay-assets': 'http://127.0.0.1:3990',
    },
  },
});
