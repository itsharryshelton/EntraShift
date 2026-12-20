import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  THEME_STORAGE_KEY,
  initTheme,
  nextOverride,
  resetThemeForTests,
  resolveTheme,
  toggleTheme,
  useTheme,
} from './theme';

/** A controllable `prefers-color-scheme` that fires `change` like a real MediaQueryList. */
function mockSystemScheme(initial: 'light' | 'dark') {
  let dark = initial === 'dark';
  const listeners = new Set<() => void>();
  window.matchMedia = ((query: string) => ({
    get matches() {
      return query.includes('dark') ? dark : false;
    },
    media: query,
    onchange: null,
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return {
    set(scheme: 'light' | 'dark') {
      dark = scheme === 'dark';
      act(() => listeners.forEach((cb) => cb()));
    },
  };
}

const html = document.documentElement;
const meta = () => document.querySelector('meta[name="color-scheme"]')?.getAttribute('content');
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  localStorage.clear();
  resetThemeForTests();
  html.setAttribute('data-theme', 'light');
  const m = document.createElement('meta');
  m.name = 'color-scheme';
  m.content = 'light dark';
  document.head.append(m);
});

afterEach(() => {
  resetThemeForTests();
  window.matchMedia = originalMatchMedia;
  document.querySelectorAll('meta[name="color-scheme"]').forEach((m) => m.remove());
  localStorage.clear();
});

describe('theme rules', () => {
  it('resolves to the override, else the system', () => {
    expect(resolveTheme(null, 'dark')).toBe('dark');
    expect(resolveTheme('light', 'dark')).toBe('light');
  });

  it('stores the opposite of what is rendered, or clears the override when that matches the system', () => {
    expect(nextOverride('light', 'light')).toBe('dark');
    expect(nextOverride('dark', 'dark')).toBe('light');
    // Rendering a pinned dark on a light system: toggling back is "follow the system".
    expect(nextOverride('dark', 'light')).toBeNull();
    expect(nextOverride('light', 'dark')).toBeNull();
  });
});

describe('useTheme', () => {
  it('follows the system live when nothing is stored', () => {
    const system = mockSystemScheme('light');
    const { result } = renderHook(() => useTheme());
    expect(result.current.theme).toBe('light');

    system.set('dark');
    expect(result.current.theme).toBe('dark');
    expect(html.getAttribute('data-theme')).toBe('dark');
    expect(meta()).toBe('light dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('stores only overrides: toggling away pins, toggling back clears', () => {
    mockSystemScheme('light');
    const { result } = renderHook(() => useTheme());

    act(() => result.current.toggle());
    expect(result.current.theme).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(meta()).toBe('dark');

    act(() => result.current.toggle());
    expect(result.current.theme).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(meta()).toBe('light dark');
  });

  it('keeps a pin when the system later changes to match it, and after it changes back', () => {
    const system = mockSystemScheme('light');
    const { result } = renderHook(() => useTheme());
    act(() => result.current.toggle()); // pin dark

    system.set('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    system.set('light');
    expect(result.current.theme).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('syncs from another tab via the storage event', () => {
    mockSystemScheme('light');
    const { result } = renderHook(() => useTheme());

    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' }));
    });
    expect(result.current.theme).toBe('dark');
    expect(html.getAttribute('data-theme')).toBe('dark');

    localStorage.removeItem(THEME_STORAGE_KEY);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: null }));
    });
    expect(result.current.theme).toBe('light');
  });

  it('ignores storage events for other keys', () => {
    mockSystemScheme('light');
    initTheme();
    localStorage.setItem(THEME_STORAGE_KEY, 'dark'); // written without an event for our key
    window.dispatchEvent(new StorageEvent('storage', { key: 'something-else' }));
    expect(html.getAttribute('data-theme')).toBe('light');
  });

  it('toggleTheme works without a mounted hook (boot path)', () => {
    mockSystemScheme('dark');
    initTheme();
    expect(html.getAttribute('data-theme')).toBe('dark');
    toggleTheme();
    expect(html.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });
});
