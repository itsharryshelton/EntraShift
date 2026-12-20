import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  API_EVENTS,
  ApiError,
  _resetCsrfForTests,
  audit,
  describeError,
  getMe,
  httpToCode,
  jobs,
  migrationUsers,
  parseRetryAfter,
  provisioning,
  safeReturnPath,
  signInRedirect,
  tenants,
} from './api';
import { errorResponse, jsonResponse } from '../test/utils';

const ME = { upn: 'eng@msp.test', displayName: 'Eng', groupOk: true, csrfToken: 'tok-1' };

type FetchArgs = [string, RequestInit];
let fetchMock: ReturnType<typeof vi.fn>;

function calls(): FetchArgs[] {
  return fetchMock.mock.calls as FetchArgs[];
}
function headersOf(i: number): Record<string, string> {
  return (calls()[i]![1].headers ?? {}) as Record<string, string>;
}

beforeEach(() => {
  _resetCsrfForTests();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseRetryAfter', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfter('42')).toBe(42);
  });
  it('parses an HTTP-date relative to now', () => {
    const now = Date.parse('2026-12-20T10:00:00Z');
    expect(parseRetryAfter('Sun, 20 Dec 2026 10:01:30 GMT', now)).toBe(90);
  });
  it('returns null for missing or junk values', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
  });
});

describe('httpToCode', () => {
  it('maps statuses when the body has no envelope', () => {
    expect(httpToCode(400)).toBe('validation');
    expect(httpToCode(401)).toBe('unauthorized');
    expect(httpToCode(409)).toBe('conflict');
    expect(httpToCode(429)).toBe('rate_limited');
    expect(httpToCode(503)).toBe('internal');
    expect(httpToCode(418)).toBe('unknown');
  });
});

describe('error envelope handling', () => {
  it('turns the standard envelope into an ApiError with code, message, detail and Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 'rate_limited', message: 'Slow down', detail: 'cap' } }),
        { status: 429, headers: { 'Retry-After': '17' } },
      ),
    );
    const err = (await jobs.list().catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('rate_limited');
    expect(err.message).toBe('Slow down');
    expect(err.detail).toBe('cap');
    expect(err.status).toBe(429);
    expect(err.retryAfterSec).toBe(17);
  });

  it('falls back to the HTTP status for unknown codes or non-JSON bodies', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }));
    const err = (await jobs.list().catch((e) => e)) as ApiError;
    expect(err.code).toBe('internal');

    fetchMock.mockResolvedValueOnce(errorResponse(400, 'made_up_code'));
    const err2 = (await jobs.list().catch((e) => e)) as ApiError;
    expect(err2.code).toBe('validation');
  });

  it('accepts the Worker-only codes conflict and internal', async () => {
    fetchMock.mockResolvedValueOnce(errorResponse(409, 'conflict', 'not retryable'));
    const err = (await jobs.list().catch((e) => e)) as ApiError;
    expect(err.code).toBe('conflict');
  });

  it('reports a network failure as code "network"', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const err = (await jobs.list().catch((e) => e)) as ApiError;
    expect(err.code).toBe('network');
    expect(err.status).toBe(0);
  });

  it('rethrows aborts untouched', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    const err = await jobs.list().catch((e) => e);
    expect((err as Error).name).toBe('AbortError');
  });

  it('dispatches entrashift:unauthorized on 401 (but not for /api/me)', async () => {
    const onUnauth = vi.fn();
    window.addEventListener(API_EVENTS.unauthorized, onUnauth);
    fetchMock.mockResolvedValueOnce(errorResponse(401, 'unauthorized'));
    await jobs.list().catch(() => undefined);
    expect(onUnauth).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(errorResponse(401, 'unauthorized'));
    await getMe().catch(() => undefined);
    expect(onUnauth).toHaveBeenCalledTimes(1);
    window.removeEventListener(API_EVENTS.unauthorized, onUnauth);
  });

  it('dispatches entrashift:forbidden on 403 forbidden', async () => {
    const onForbidden = vi.fn();
    window.addEventListener(API_EVENTS.forbidden, onForbidden);
    fetchMock.mockResolvedValueOnce(errorResponse(403, 'forbidden'));
    await jobs.list().catch(() => undefined);
    expect(onForbidden).toHaveBeenCalledTimes(1);
    window.removeEventListener(API_EVENTS.forbidden, onForbidden);
  });

  it('dispatches entrashift:budget-exhausted when a write hits the cap', async () => {
    const onCap = vi.fn();
    window.addEventListener(API_EVENTS.budgetExhausted, onCap);
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(errorResponse(429, 'budget_exhausted', 'cap'));
    const err = (await jobs.retry('j1').catch((e) => e)) as ApiError;
    expect(err.code).toBe('budget_exhausted');
    expect(onCap).toHaveBeenCalledTimes(1);
    window.removeEventListener(API_EVENTS.budgetExhausted, onCap);
  });
});

describe('describeError', () => {
  it('explains rate limits with the retry delay', () => {
    expect(describeError(new ApiError('rate_limited', 'x', 429, undefined, 12))).toMatch(/12s/);
  });
  it('explains the budget cap and expired sessions', () => {
    expect(describeError(new ApiError('budget_exhausted', 'x', 429))).toMatch(/00:00 UTC/);
    expect(describeError(new ApiError('unauthorized', 'x', 401))).toMatch(/session has expired/i);
  });
  it('uses the envelope message otherwise, and the fallback for non-API errors', () => {
    expect(describeError(new ApiError('validation', 'tenantId is required', 400))).toBe(
      'tenantId is required',
    );
    expect(describeError(new Error('boom'), 'Fallback')).toBe('Fallback');
  });
});

describe('CSRF', () => {
  it('fetches the token lazily and sends X-CSRF-Token on state-changing requests', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    await jobs.cancel('job 1');
    expect(calls()[0]![0]).toBe('/api/me');
    expect(calls()[1]![0]).toBe('/api/jobs/job%201/cancel');
    expect(calls()[1]![1].method).toBe('POST');
    expect(headersOf(1)['X-CSRF-Token']).toBe('tok-1');
    expect(calls()[1]![1].credentials).toBe('include');
  });

  it('sends the header on PATCH and DELETE too, but never on GET', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse([]));
    await tenants.disconnect('t1');
    await jobs.list();
    expect(calls()[1]![1].method).toBe('DELETE');
    expect(headersOf(1)['X-CSRF-Token']).toBe('tok-1');
    expect(headersOf(2)['X-CSRF-Token']).toBeUndefined();
  });

  it('fetches /api/me only once for concurrent writes', async () => {
    fetchMock.mockImplementation((url: string) =>
      Promise.resolve(url === '/api/me' ? jsonResponse(ME) : jsonResponse({ ok: true })),
    );
    await Promise.all([jobs.retry('a'), jobs.retry('b'), jobs.retry('c')]);
    expect(calls().filter(([u]) => u === '/api/me')).toHaveLength(1);
    for (const [u, init] of calls()) {
      if (u !== '/api/me') expect((init.headers as Record<string, string>)['X-CSRF-Token']).toBe('tok-1');
    }
  });

  it('refreshes a stale token once and retries the write', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(errorResponse(403, 'csrf'))
      .mockResolvedValueOnce(jsonResponse({ ...ME, csrfToken: 'tok-2' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    await expect(jobs.delta('j')).resolves.toEqual({ ok: true });
    expect(headersOf(3)['X-CSRF-Token']).toBe('tok-2');
  });

  it('does not loop when the retried write is also rejected', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(errorResponse(403, 'csrf'))
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(errorResponse(403, 'csrf'));
    const err = (await jobs.delta('j').catch((e) => e)) as ApiError;
    expect(err.code).toBe('csrf');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('endpoint bindings', () => {
  it('sends the CSV import as a raw text body (the Worker reads c.req.text())', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(jsonResponse({ accepted: 1, rejected: [] }));
    const csv = 'SourceEmail,TargetEmail,MigrateExchange,MigrateOneDrive,AutoCreateTarget\na@x.com,,true,true,false';
    await migrationUsers.importCsv(csv);
    const init = calls()[1]![1];
    expect(init.body).toBe(csv);
    expect((init.headers as Record<string, string>)['Content-Type']).toMatch(/^text\/csv/);
  });

  it('downloads the one-time password CSV as a Blob via POST with the CSRF token', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(
        new Response('TargetUpn,TemporaryPassword\n', { status: 200, headers: { 'content-type': 'text/csv' } }),
      );
    const blob = await provisioning.downloadPasswords(true);
    expect(blob).toBeInstanceOf(Blob);
    const [path, init] = calls()[1]!;
    expect(path).toBe('/api/passwords/download');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ acknowledge: true });
    expect(headersOf(1).Accept).toBe('text/csv');
    expect(headersOf(1)['X-CSRF-Token']).toBe(ME.csrfToken);
  });

  it('reads how many credentials are pending (GET /api/passwords)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ pending: 3 }));
    expect(await provisioning.pending()).toEqual({ pending: 3 });
    expect(calls()[0]![0]).toBe('/api/passwords');
  });

  it('surfaces a not_found envelope from the password download', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(ME))
      .mockResolvedValueOnce(errorResponse(404, 'not_found', 'No temporary passwords are pending download'));
    const err = (await provisioning.downloadPasswords(true).catch((e) => e)) as ApiError;
    expect(err.code).toBe('not_found');
  });

  it('builds the audit query string from filters', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [], cursor: null }));
    await audit.list({ actor: 'a@b.c', action: 'job_start', from: '2026-01-01T00:00:00.000Z', cursor: 'c1' });
    const u = new URL(calls()[0]![0], 'http://x');
    expect(u.pathname).toBe('/api/audit');
    expect(u.searchParams.get('actor')).toBe('a@b.c');
    expect(u.searchParams.get('action')).toBe('job_start');
    expect(u.searchParams.get('cursor')).toBe('c1');
  });
});

describe('sign-in redirect', () => {
  it('rejects protocol-relative and auth paths as return targets', () => {
    expect(safeReturnPath('/monitor?view=active')).toBe('/monitor?view=active');
    expect(safeReturnPath('//evil.example')).toBeNull();
    expect(safeReturnPath('/\\evil.example')).toBeNull();
    expect(safeReturnPath('https://evil.example')).toBeNull();
    expect(safeReturnPath('/auth/logout')).toBeNull();
  });

  it('passes a safe return path to /auth/login', () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    signInRedirect('/monitor');
    expect(assign).toHaveBeenCalledWith('/auth/login?redirect_to=%2Fmonitor');
    signInRedirect('//evil.example');
    expect(assign).toHaveBeenLastCalledWith('/auth/login');
  });
});
