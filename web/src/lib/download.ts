/**
 * Browser download helpers. Files are fetched by api.ts (so session expiry,
 * CSRF and error envelopes are handled like any other call) and then handed to
 * the download manager as a Blob.
 *
 * The object URL is revoked shortly after the click rather than synchronously:
 * revoking in the same task can cancel the download in some browsers, which
 * for the one-time credential CSV would lose the passwords for good. The Blob
 * is unreachable from app state, so it is collected once the URL is revoked.
 */

/** How long the object URL stays valid after the click. */
export const REVOKE_DELAY_MS = 10_000;

export function saveBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), REVOKE_DELAY_MS);
  }
}

/**
 * Extract a safe filename from a Content-Disposition header (RFC 6266
 * `filename*` first, then `filename`). Path separators are stripped.
 */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  let name: string | null = null;
  if (star?.[1]) {
    try {
      name = decodeURIComponent(star[1].trim());
    } catch {
      name = null;
    }
  }
  if (!name) {
    const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/.exec(header);
    name = (plain?.[1] ?? plain?.[2] ?? '').trim() || null;
  }
  if (!name) return null;
  const cleaned = name.replace(/[/\\]/g, '_').replace(/^\.+/, '').trim();
  return cleaned || null;
}
