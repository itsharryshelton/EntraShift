import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

/** Short commit id for the sidebar build string: CI env first, then local git, else none. */
function buildId(): string {
  const fromEnv = process.env.GITHUB_SHA ?? process.env.WORKERS_CI_COMMIT_SHA ?? process.env.CF_PAGES_COMMIT_SHA;
  if (fromEnv) return fromEnv.slice(0, 7);
  try {
    return execSync('git rev-parse --short=7 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

/**
 * Source maps are generated (`sourcemap: 'hidden'`, so bundles carry no `sourceMappingURL`) but
 * never deployed: this moves every `.map` out of the bundle into `web/sourcemaps/` (git-ignored),
 * where they can still be used to decode a production stack trace. `dist/` is served publicly by
 * Workers Static Assets, so a `.map` there would publish the original source.
 */
function keepSourceMapsOutOfDist(): Plugin {
  const outDir = fileURLToPath(new URL('./sourcemaps', import.meta.url));
  return {
    name: 'entrashift:keep-sourcemaps-out-of-dist',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (!fileName.endsWith('.map')) continue;
        if (chunk.type === 'asset') {
          const target = join(outDir, fileName);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, chunk.source);
        }
        delete bundle[fileName];
      }
    },
  };
}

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
  plugins: [react(), keepSourceMapsOutOfDist()],
  define: {
    // Cosmetic build string for the sidebar footer (never sensitive).
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(pkg.version),
    'import.meta.env.VITE_BUILD_ID': JSON.stringify(buildId()),
  },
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
    // Hidden + moved out of dist by keepSourceMapsOutOfDist() above.
    sourcemap: 'hidden',
    target: 'es2022',
  },
});
