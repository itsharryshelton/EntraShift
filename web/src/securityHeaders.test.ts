/**
 * Guards the SPA's security headers against drift.
 *
 * `public/_headers` (served by Workers Static Assets) cannot import TypeScript, so this parses it and
 * compares it with `shared/securityHeaders.ts`, which the Worker's middleware uses. It also checks
 * that index.html has no inline script the CSP (`script-src 'self'`) would block.
 */
import { describe, expect, it } from 'vitest';
import headersFile from '../public/_headers?raw';
import indexHtml from '../index.html?raw';
import themeInit from '../public/theme-init.js?raw';
import { SPA_CSP, SPA_STATIC_HEADERS } from '@shared/securityHeaders';

/** Minimal `_headers` parser: `{ "<path pattern>": { "<Header>": "<value>" } }`. */
function parseHeadersFile(text: string): Record<string, Record<string, string>> {
  const rules: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = {};
      rules[line.trim()] = current;
      continue;
    }
    if (!current) throw new Error(`header line before any path: ${line}`);
    const idx = line.indexOf(':');
    current[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return rules;
}

describe('static asset security headers', () => {
  it('declares exactly the shared SPA headers for every path', () => {
    const rules = parseHeadersFile(headersFile);
    expect(Object.keys(rules)).toEqual(['/*']);
    expect(rules['/*']).toEqual(SPA_STATIC_HEADERS);
  });

  it('keeps script-src self-only (no inline scripts allowed)', () => {
    expect(SPA_CSP.split('; ').find((d) => d.startsWith('script-src'))).toBe("script-src 'self'");
  });
});

describe('index.html', () => {
  it('has no inline scripts (every <script> loads a same-origin src)', () => {
    const scripts = [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc="\/[^/]/);
      expect(body!.trim()).toBe('');
    }
  });

  it('loads the pre-paint theme script as a blocking classic script in <head>', () => {
    const head = indexHtml.slice(0, indexHtml.indexOf('</head>'));
    expect(head).toContain('<script src="/theme-init.js"></script>');
  });
});

describe('theme-init.js', () => {
  function run(stored: string | null, prefersDark: boolean): string | null {
    const root = document.documentElement;
    root.setAttribute('data-theme', 'light');
    if (stored === null) localStorage.removeItem('entrashift.theme');
    else localStorage.setItem('entrashift.theme', stored);
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: prefersDark && q.includes('dark') })) as typeof window.matchMedia;
    try {
      new Function(themeInit)();
    } finally {
      window.matchMedia = original;
      localStorage.removeItem('entrashift.theme');
    }
    return root.getAttribute('data-theme');
  }

  it('applies the stored theme before paint', () => {
    expect(run('dark', false)).toBe('dark');
    expect(run('light', true)).toBe('light');
  });

  it('falls back to the OS preference, ignoring junk values', () => {
    expect(run(null, true)).toBe('dark');
    expect(run('purple', false)).toBe('light');
    expect(run('purple', true)).toBe('dark');
  });
});
