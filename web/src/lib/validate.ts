/**
 * Client-side form validation. The Worker re-validates everything; these
 * checks exist so the engineer gets an inline error before a round-trip.
 */

/** Canonical 8-4-4-4-12 hex GUID (Entra tenant + application IDs). */
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isGuid(value: string): boolean {
  return GUID_RE.test(value.trim());
}

/**
 * Pragmatic email / UPN shape check: one @, no whitespace, a dotted domain
 * with a 2+ char TLD. Intentionally not RFC 5322 — Graph is the authority.
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/;

export function isEmailLike(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

/** Integer within [min, max]; empty strings and NaN are invalid. */
export function validateIntRange(
  raw: string | number,
  min: number,
  max: number,
): string | null {
  const text = String(raw).trim();
  if (text === '') return 'Enter a value.';
  const n = Number(text);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return 'Enter a whole number.';
  if (n < min || n > max) return `Must be between ${min.toLocaleString('en-US')} and ${max.toLocaleString('en-US')}.`;
  return null;
}

/** YYYY-MM-DD (from <input type="date">) → start of that day, UTC. */
export function dayStartIso(date: string): string | undefined {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T00:00:00.000Z` : undefined;
}

/** YYYY-MM-DD → last millisecond of that day, UTC (inclusive upper bound). */
export function dayEndIso(date: string): string | undefined {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T23:59:59.999Z` : undefined;
}

/** Today as YYYY-MM-DD in UTC (the whole system is UTC). */
export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}
