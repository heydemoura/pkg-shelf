import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `npm run dev:web` serves the UI with hot reload and forwards API calls to a
// running PKG Shelf server (override with PKGSHELF_BACKEND=http://host:port).
const backend = process.env.PKGSHELF_BACKEND || 'http://127.0.0.1:8833';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2020', chunkSizeWarningLimit: 900 },
  server: { proxy: { '/api': { target: backend } } },
});
