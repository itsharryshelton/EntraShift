/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Base path for API/auth calls; empty means same-origin (default). */
  readonly VITE_API_BASE?: string;
  /** Cosmetic build/env label shown in the UI. Never sensitive. */
  readonly VITE_APP_ENV?: string;
  /** package.json version, injected by vite.config.ts. */
  readonly VITE_APP_VERSION: string;
  /** Short commit id, injected by vite.config.ts; empty when unknown. */
  readonly VITE_BUILD_ID: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
