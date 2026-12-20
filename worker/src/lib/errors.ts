/**
 * Standard error envelope (api-spec.md):
 *   { "error": { "code": "string_code", "message": "human readable", "detail": "optional" } }
 *
 * Every failure path in the Worker throws an ApiError; the global Hono error handler
 * (src/index.ts) serialises it to this envelope with the mapped HTTP status.
 * The code list is shared with the UI and engine (`ApiErrorCode` in shared/contracts.ts).
 */

import type { ApiErrorCode, ErrorEnvelope } from '@shared/contracts';

export type ErrorCode = ApiErrorCode;
export type { ErrorEnvelope };

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  csrf: 403,
  rate_limited: 429,
  budget_exhausted: 429,
  not_found: 404,
  validation: 400,
  graph_error: 502,
  token_error: 502,
  // Not 5xx (callers must not retry: only a new client secret helps) and not 401/403 (those mean
  // the caller's own session / Access token).
  token_invalid_client: 424,
  conflict: 409,
  internal: 500,
};

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly detail?: string;
  /** Seconds for a `Retry-After` header (429s). */
  readonly retryAfterSec?: number;

  constructor(code: ErrorCode, message: string, detail?: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.detail = detail;
    this.retryAfterSec = retryAfterSec;
  }

  toEnvelope(): ErrorEnvelope {
    return { error: { code: this.code, message: this.message, ...(this.detail ? { detail: this.detail } : {}) } };
  }
}

/** Concise constructors so route code reads cleanly. */
export const err = {
  unauthorized: (m = 'Authentication required', d?: string) => new ApiError('unauthorized', m, d),
  forbidden: (m = 'Forbidden', d?: string) => new ApiError('forbidden', m, d),
  csrf: (m = 'Invalid or missing CSRF token', d?: string) => new ApiError('csrf', m, d),
  rateLimited: (m = 'Too many requests', d?: string, retryAfterSec?: number) =>
    new ApiError('rate_limited', m, d, retryAfterSec),
  budgetExhausted: (m = 'Daily free-tier budget exhausted', d?: string) => new ApiError('budget_exhausted', m, d),
  notFound: (m = 'Not found', d?: string) => new ApiError('not_found', m, d),
  validation: (m = 'Validation failed', d?: string) => new ApiError('validation', m, d),
  graph: (m = 'Microsoft Graph request failed', d?: string) => new ApiError('graph_error', m, d),
  /** Transient token failure (Entra unreachable, 5xx, throttled) — worth retrying later. */
  token: (m = 'Token acquisition failed', d?: string) => new ApiError('token_error', m, d),
  /** Entra rejected the stored app credentials (bad/expired secret, unknown app) — rotate the secret. */
  tokenInvalidClient: (m = 'Tenant app credentials were rejected', d?: string) =>
    new ApiError('token_invalid_client', m, d),
  conflict: (m = 'Conflict', d?: string) => new ApiError('conflict', m, d),
};
