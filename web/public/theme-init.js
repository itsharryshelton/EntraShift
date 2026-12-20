/*
 * Pre-paint theme (no flash of the wrong colour scheme).
 *
 * Loaded from index.html as a plain, render-blocking <script src> in <head>, so it runs before the
 * body is painted. It is a separate file (not inline) because the CSP is `script-src 'self'`.
 * Keep the storage key in sync with src/lib/theme.ts.
 */
(function () {
  try {
    var stored = localStorage.getItem('entrashift.theme');
    var theme =
      stored === 'light' || stored === 'dark'
        ? stored
        : window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light';
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {
    /* localStorage may be unavailable; the default light theme stays. */
  }
})();
