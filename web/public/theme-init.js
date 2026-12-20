/*
 * Pre-paint theme (no flash of the wrong colour scheme).
 *
 * Loaded from index.html as a plain, render-blocking <script src> in <head>, so it runs before the
 * body is painted. It is a separate file (not inline) because the CSP is `script-src 'self'`.
 *
 * Same rules as src/lib/theme.ts (keep the storage key in sync): a stored 'light' or 'dark' is a
 * user override; anything else means "follow the system". <html data-theme> gets the resolved
 * theme, <meta name="color-scheme"> gets the override or "light dark".
 */
(function () {
  var stored = null;
  try {
    stored = localStorage.getItem('entrashift.theme');
  } catch (e) {
    /* storage blocked: follow the system */
  }
  var override = stored === 'light' || stored === 'dark' ? stored : null;
  var prefersDark = false;
  try {
    prefersDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (e) {
    /* no matchMedia: light */
  }
  document.documentElement.setAttribute('data-theme', override || (prefersDark ? 'dark' : 'light'));
  var meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute('content', override || 'light dark');
})();
