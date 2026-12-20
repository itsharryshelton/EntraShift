/**
 * Last connection-test result per tenant, kept in sessionStorage so the
 * per-scope consent checklist survives navigating away and back within the
 * tab. The Worker only stores `lastTestedAt`, not the per-scope detail, so
 * without this the checklist would be empty after every page change.
 *
 * Nothing sensitive is stored: the result holds scope names, grant flags and
 * Entra's error line (never a secret). Session storage ends with the tab.
 */
import type { TenantTestResult } from '../../lib/api';

const PREFIX = 'entrashift:tenant-test:';

export interface CachedTest {
  result: TenantTestResult;
  /** When this browser ran the test (ISO-8601 UTC). */
  testedAt: string;
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null; // storage disabled (privacy settings)
  }
}

function isTestResult(v: unknown): v is TenantTestResult {
  if (!v || typeof v !== 'object') return false;
  const r = v as Partial<TenantTestResult>;
  return (
    typeof r.tokenAcquired === 'boolean' &&
    Array.isArray(r.scopes) &&
    r.scopes.every((s) => s && typeof s.scope === 'string' && typeof s.granted === 'boolean') &&
    Array.isArray(r.missingConsents)
  );
}

export function readCachedTest(tenantId: string): CachedTest | null {
  const raw = storage()?.getItem(PREFIX + tenantId);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedTest>;
    if (!isTestResult(parsed.result) || typeof parsed.testedAt !== 'string') return null;
    if (Number.isNaN(Date.parse(parsed.testedAt))) return null;
    return { result: parsed.result, testedAt: parsed.testedAt };
  } catch {
    return null;
  }
}

export function writeCachedTest(tenantId: string, result: TenantTestResult, now = new Date()): CachedTest {
  const entry: CachedTest = { result, testedAt: now.toISOString() };
  try {
    storage()?.setItem(PREFIX + tenantId, JSON.stringify(entry));
  } catch {
    // Quota or disabled storage: the result still shows for this render.
  }
  return entry;
}

export function clearCachedTest(tenantId: string): void {
  try {
    storage()?.removeItem(PREFIX + tenantId);
  } catch {
    // ignore
  }
}

/**
 * Whether a newer test ran elsewhere (another engineer or tab) than the one
 * cached here. Two minutes of slack absorbs clock skew between this browser
 * and the Worker, and the reload that follows our own test.
 */
export function isSupersededBy(cached: CachedTest, lastTestedAt: string | null | undefined): boolean {
  if (!lastTestedAt) return false;
  const server = Date.parse(lastTestedAt);
  if (Number.isNaN(server)) return false;
  return server - Date.parse(cached.testedAt) > 2 * 60_000;
}
