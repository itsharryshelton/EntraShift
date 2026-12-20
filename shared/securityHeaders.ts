/**
 * EntraShift — security response headers for the web UI (single source of truth).
 *
 * The SPA is served two ways, and both must send the same policy:
 *   1. Directly by Workers Static Assets (every asset, and `index.html` for client-side routes when
 *      the Worker does not run first). Those responses get their headers from `web/public/_headers`,
 *      which Vite copies into `web/dist`.
 *   2. Through the Worker (`worker/src/middleware/headers.ts`), which imports these constants.
 *
 * `web/public/_headers` cannot import TypeScript, so `web/src/securityHeaders.test.ts` parses it and
 * fails if it drifts from the values below. Change both together.
 *
 * Pure constants only: this file is compiled by both the Worker and the web build.
 */

/**
 * Content-Security-Policy for the SPA document. `script-src 'self'` means the UI must not use
 * inline scripts (the pre-paint theme script lives in `web/public/theme-init.js`). Inline styles
 * are allowed because React sets `style` attributes. `form-action` permits the Entra sign-in post.
 */
export const SPA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://login.microsoftonline.com",
].join('; ');

/**
 * Trusted Types, in REPORT-ONLY mode for now: violations are logged to the browser console, nothing
 * is blocked. `trusted-types 'none'` because the UI creates no policies (React renders through DOM
 * APIs, and there is no `innerHTML`/`dangerouslySetInnerHTML` in the app). Once a release runs with
 * no reported violations, move these directives into SPA_CSP to enforce them.
 */
export const TRUSTED_TYPES_REPORT_ONLY = "require-trusted-types-for 'script'; trusted-types 'none'";

/**
 * Headers on every response, document or API. The Trusted Types report-only policy lives here (not
 * in a document-only set) so the Worker, which spreads this object, sends it on the SPA fallthrough
 * too; on API responses it is inert because JSON is never rendered as a document with scripts.
 */
export const BASE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy-Report-Only': TRUSTED_TYPES_REPORT_ONLY,
};

/** Everything a static SPA response must carry (what `web/public/_headers` declares for `/*`). */
export const SPA_STATIC_HEADERS: Readonly<Record<string, string>> = {
  ...BASE_SECURITY_HEADERS,
  'Content-Security-Policy': SPA_CSP,
};
