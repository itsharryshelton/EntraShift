import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

// Local `wrangler dev` (see worker/README.md "Local development").
const WORKER_ORIGIN = 'http://localhost:8787';

// The Worker refuses state-changing requests whose Origin is not its own (CSRF defence), and the
// browser sends Origin http://localhost:5173 when the UI is served by Vite. Present the Worker's
// own origin on proxied requests so writes work in dev; the Worker's check is unchanged.
const workerProxy: ProxyOptions = {
  target: WORKER_ORIGIN,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on('proxyReq', (proxyReq) => {
      if (proxyReq.getHeader('origin')) proxyReq.setHeader('origin', WORKER_ORIGIN);
    });
  },
};

// EntraShift web UI build config.
// Output goes to web/dist, which the Cloudflare Worker serves as static assets
// (see worker/wrangler.jsonc `assets.directory: "../web/dist"`).
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Import the shared Worker↔UI wire contract directly (single source of truth).
      '@shared': fileURLToPath(new URL('../shared', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    // During local dev, proxy API/auth to a locally running Worker (`wrangler dev`).
    proxy: {
      '/api': workerProxy,
      '/auth': workerProxy,
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    target: 'es2022',
  },
});
