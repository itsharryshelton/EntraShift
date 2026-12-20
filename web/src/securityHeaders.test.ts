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
import {
  BASE_SECURITY_HEADERS,
  SPA_CSP,
  SPA_STATIC_HEADERS,
  TRUSTED_TYPES_REPORT_ONLY,
} from '@shared/securityHeaders';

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

  it('sends Trusted Types as report-only, from both _headers and the Worker', () => {
    expect(TRUSTED_TYPES_REPORT_ONLY).toBe("require-trusted-types-for 'script'; trusted-types 'none'");
    const rules = parseHeadersFile(headersFile);
    expect(rules['/*']!['Content-Security-Policy-Report-Only']).toBe(TRUSTED_TYPES_REPORT_ONLY);
    // The Worker spreads BASE_SECURITY_HEADERS onto every response it serves.
    expect(BASE_SECURITY_HEADERS['Content-Security-Policy-Report-Only']).toBe(TRUSTED_TYPES_REPORT_ONLY);
    // Not enforced yet: the enforcing CSP must not carry it.
    expect(SPA_CSP).not.toContain('trusted-types');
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

  it('loads the pre-paint theme script as a blocking classic script in <head>, after the color-scheme meta', () => {
    const head = indexHtml.slice(0, indexHtml.indexOf('</head>'));
    expect(head).toContain('<script src="/theme-init.js"></script>');
    expect(head.indexOf('name="color-scheme"')).toBeGreaterThan(-1);
    expect(head.indexOf('name="color-scheme"')).toBeLessThan(head.indexOf('<script src="/theme-init.js">'));
  });

  it('uses a responsive viewport', () => {
    expect(indexHtml).toContain('<meta name="viewport" content="width=device-width, initial-scale=1" />');
  });

  it('ships a static boot splash inside #root (replaced when React mounts)', () => {
    const start = indexHtml.indexOf('<div id="root">');
    const root = indexHtml.slice(start, indexHtml.indexOf('</body>'));
    expect(start).toBeGreaterThan(-1);
    expect(root).toContain('boot-splash');
    // Only the module entry script follows; nothing executable inside the splash.
    expect([...root.matchAll(/<script\b/gi)]).toHaveLength(1);
  });
});

describe('theme-init.js', () => {
  function runFull(stored: string | null, prefersDark: boolean) {
    const root = document.documentElement;
    root.setAttribute('data-theme', 'light');
    const meta = document.createElement('meta');
    meta.name = 'color-scheme';
    meta.content = 'light dark';
    document.head.append(meta);
    if (stored === null) localStorage.removeItem('entrashift.theme');
    else localStorage.setItem('entrashift.theme', stored);
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: prefersDark && q.includes('dark') })) as typeof window.matchMedia;
    try {
      new Function(themeInit)();
      return { theme: root.getAttribute('data-theme'), meta: meta.content };
    } finally {
      window.matchMedia = original;
      localStorage.removeItem('entrashift.theme');
      meta.remove();
    }
  }
  const run = (stored: string | null, prefersDark: boolean) => runFull(stored, prefersDark).theme;

  it('applies the stored theme before paint', () => {
    expect(run('dark', false)).toBe('dark');
    expect(run('light', true)).toBe('light');
  });

  it('falls back to the OS preference, ignoring junk values', () => {
    expect(run(null, true)).toBe('dark');
    expect(run('purple', false)).toBe('light');
    expect(run('purple', true)).toBe('dark');
  });

  it('puts the override (or "light dark" when following the system) in the color-scheme meta', () => {
    expect(runFull('dark', false).meta).toBe('dark');
    expect(runFull('light', true).meta).toBe('light');
    expect(runFull(null, true).meta).toBe('light dark');
  });
});
