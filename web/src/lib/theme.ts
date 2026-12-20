/**
 * Theme management (branding §6.4).
 *
 * The console follows the OS colour scheme by default. The top-bar toggle is a
 * two-state control over three underlying states:
 *
 *   - no stored value  → follow `prefers-color-scheme`, live (matchMedia change)
 *   - stored 'light'   → pinned light
 *   - stored 'dark'    → pinned dark
 *
 * Toggling targets the opposite of what is rendered now. If that target is what
 * the OS asks for anyway, the override is cleared (the user is undoing their
 * adjustment); otherwise it is stored literally. A stored value is never
 * dropped just because the OS later changes to match it, so a pin survives
 * automatic day/night switching. Other tabs follow via the `storage` event.
 *
 * <html data-theme> always carries the RESOLVED theme (tokens.css keys off
 * it); <meta name="color-scheme"> carries the override, or "light dark" when
 * following the system. public/theme-init.js applies the same rules before
 * first paint; keep the storage key in sync with it.
 */

import { useCallback, useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';
/** The stored override; `null` means "follow the system". */
export type ThemeOverride = Theme | null;

export const THEME_STORAGE_KEY = 'entrashift.theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

/* ---- pure rules (exported for tests) ---- */

export function resolveTheme(override: ThemeOverride, system: Theme): Theme {
  return override ?? system;
}

/** The override to store after a toggle, given what is rendered and what the OS prefers. */
export function nextOverride(rendered: Theme, system: Theme): ThemeOverride {
  const target: Theme = rendered === 'dark' ? 'light' : 'dark';
  return target === system ? null : target;
}

/* ---- storage (falls back to memory when localStorage is blocked) ---- */

let memoryOverride: ThemeOverride = null;

function parse(v: string | null): ThemeOverride {
  return v === 'light' || v === 'dark' ? v : null;
}

function readOverride(): ThemeOverride {
  try {
    return parse(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return memoryOverride;
  }
}

function writeOverride(v: ThemeOverride): void {
  memoryOverride = v;
  try {
    if (v) localStorage.setItem(THEME_STORAGE_KEY, v);
    else localStorage.removeItem(THEME_STORAGE_KEY);
  } catch {
    /* storage may be blocked; the theme still applies for this page */
  }
}

function systemTheme(): Theme {
  return typeof window !== 'undefined' && window.matchMedia?.(DARK_QUERY).matches === true
    ? 'dark'
    : 'light';
}

/* ---- document ---- */

function applyToDocument(theme: Theme, override: ThemeOverride): void {
  const root = document.documentElement;
  if (root.getAttribute('data-theme') !== theme) root.setAttribute('data-theme', theme);
  document
    .querySelector('meta[name="color-scheme"]')
    ?.setAttribute('content', override ?? 'light dark');
}

/* ---- store for useSyncExternalStore ---- */

const listeners = new Set<() => void>();
let current: Theme | null = null;

function sync(): void {
  const override = readOverride();
  const theme = resolveTheme(override, systemTheme());
  applyToDocument(theme, override);
  if (theme !== current) {
    current = theme;
    listeners.forEach((l) => l());
  }
}

let teardown: (() => void) | null = null;

/**
 * Start following the OS preference and other tabs. Idempotent; called at boot
 * from main.tsx and again by the first subscriber.
 */
export function initTheme(): void {
  if (teardown || typeof window === 'undefined') return;
  const mq = window.matchMedia?.(DARK_QUERY);
  const onStorage = (e: StorageEvent) => {
    // key === null means storage was cleared.
    if (e.key === THEME_STORAGE_KEY || e.key === null) sync();
  };
  mq?.addEventListener?.('change', sync);
  window.addEventListener('storage', onStorage);
  teardown = () => {
    mq?.removeEventListener?.('change', sync);
    window.removeEventListener('storage', onStorage);
  };
  sync();
}

/** Test helper: drop listeners and cached state. */
export function resetThemeForTests(): void {
  teardown?.();
  teardown = null;
  current = null;
  memoryOverride = null;
  listeners.clear();
}

function getTheme(): Theme {
  if (current === null) current = resolveTheme(readOverride(), systemTheme());
  return current;
}

function subscribe(cb: () => void): () => void {
  initTheme();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Toggle to the opposite of what is rendered (see the rules at the top). */
export function toggleTheme(): void {
  writeOverride(nextOverride(getTheme(), systemTheme()));
  sync();
}

/** Set an explicit override, or `null` to follow the system again. */
export function setTheme(theme: ThemeOverride): void {
  writeOverride(theme);
  sync();
}

/** React hook: the rendered theme + toggle. */
export function useTheme(): {
  theme: Theme;
  toggle: () => void;
  set: (t: ThemeOverride) => void;
} {
  const theme = useSyncExternalStore(subscribe, getTheme, () => 'light' as Theme);
  const toggle = useCallback(() => toggleTheme(), []);
  const set = useCallback((t: ThemeOverride) => setTheme(t), []);
  return { theme, toggle, set };
}
