import { describe, expect, it } from 'vitest';

// jsdom has no layout, so guard the CSS itself: the global `* { margin: 0 }` reset overrides
// the browser's `margin: auto` centring for <dialog>, so .modal must restate it.
// Read the file through Node at runtime: vitest's `css: false` blanks CSS imports (even ?raw),
// and the web tsconfig has no Node types, hence the loosely typed dynamic import.
type Fs = { readFileSync(path: string, encoding: 'utf8'): string };

describe('.modal centring', () => {
  it('restates inset/margin auto so the global margin reset cannot pin dialogs top-left', async () => {
    const fs = (await import(/* @vite-ignore */ `node:${'fs'}`)) as Fs;
    const css = fs.readFileSync('src/components/components.css', 'utf8') // vitest runs from web/;
    const rule = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/\n\.modal \{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toMatch(/position:\s*fixed/);
    expect(rule).toMatch(/inset:\s*0/);
    expect(rule).toMatch(/margin:\s*auto/);
    expect(rule).toMatch(/block-size:\s*fit-content/);
  });
});
