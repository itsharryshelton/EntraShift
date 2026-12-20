import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

// Unit + component tests (Vitest + React Testing Library on jsdom).
// Reuses the Vite config so the @shared / @ aliases resolve the same way.
export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      css: false,
      restoreMocks: true,
    },
  }),
);
