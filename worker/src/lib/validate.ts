/**
 * Request-input validation helpers.
 *
 * Every route reads bodies through `readJson` / `readText` so that:
 *  - oversized bodies are refused before they are buffered into the isolate (free-tier CPU/memory),
 *  - malformed JSON is a 400 `validation` envelope (never an unhandled SyntaxError / 500),
 *  - field checks are consistent and produce the standard error envelope.
 */

import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { err } from './errors';

export const DEFAULT_MAX_JSON_BYTES = 256 * 1024;

async function readBounded(c: Context<AppEnv>, maxBytes: number): Promise<string> {
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw err.validation(`Request body too large (max ${maxBytes} bytes)`);
  }
  const text = await c.req.text();
  // Content-Length may be absent (chunked) or wrong — check the real size too.
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw err.validation(`Request body too large (max ${maxBytes} bytes)`);
  }
  return text;
}

/** Read + parse a JSON body (bounded). Throws a 400 validation envelope on malformed JSON. */
export async function readJson<T = unknown>(c: Context<AppEnv>, maxBytes = DEFAULT_MAX_JSON_BYTES): Promise<T> {
  const text = await readBounded(c, maxBytes);
  if (!text.trim()) throw err.validation('Request body is required');
  try {
    return JSON.parse(text) as T;
  } catch {
    throw err.validation('Malformed JSON body');
  }
}

/** Read a JSON body that must be a plain object. */
export async function readJsonObject(c: Context<AppEnv>, maxBytes = DEFAULT_MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const body = await readJson<unknown>(c, maxBytes);
  if (!isPlainObject(body)) throw err.validation('Request body must be a JSON object');
  return body;
}

/** Read a text body (bounded). */
export async function readText(c: Context<AppEnv>, maxBytes: number): Promise<string> {
  return readBounded(c, maxBytes);
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A verified-domain style tenant identifier (e.g. contoso.onmicrosoft.com). No slashes, no '?', etc.
const TENANT_DOMAIN_RE = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
// Pragmatic email shape (same rule as the CSV importer).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isGuid(v: unknown): v is string {
  return typeof v === 'string' && GUID_RE.test(v);
}

/** Tenant identifier: a GUID or a DNS domain. Used in a login.microsoftonline.com URL path. */
export function isTenantIdentifier(v: unknown): v is string {
  return typeof v === 'string' && (GUID_RE.test(v) || TENANT_DOMAIN_RE.test(v));
}

export function isEmail(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 320 && EMAIL_RE.test(v);
}

/** Optional bounded string: undefined/null pass through as null; otherwise must be a string ≤ max. */
export function optString(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw err.validation(`${field} must be a string`);
  if (v.length > max) throw err.validation(`${field} must be at most ${max} characters`);
  return v;
}

/** Required non-empty bounded string. */
export function reqString(v: unknown, field: string, max: number): string {
  const s = optString(v, field, max);
  if (s === null || s.trim() === '') throw err.validation(`${field} is required`);
  return s;
}

/** Optional ISO-8601 timestamp (normalised to UTC ISO). */
export function optIsoDate(v: unknown, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 64 || Number.isNaN(Date.parse(v))) {
    throw err.validation(`${field} must be an ISO-8601 date`);
  }
  return new Date(Date.parse(v)).toISOString();
}

/** Optional non-negative safe integer. */
export function optCount(v: unknown, field: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw err.validation(`${field} must be a non-negative integer`);
  }
  return v;
}

/** Optional nullable non-negative safe integer (null = "unknown"). */
export function optNullableCount(v: unknown, field: string): number | null | undefined {
  if (v === null) return null;
  return optCount(v, field);
}

/** Truncate a string to `max` characters (used for engine-supplied free text we must not reject). */
export function clip(v: string, max: number): string {
  return v.length > max ? v.slice(0, max) : v;
}

/** Validate an array of string ids (bounded). */
export function idList(v: unknown, field: string, max: number): string[] {
  if (!Array.isArray(v) || v.length === 0) throw err.validation(`${field}[] is required`);
  if (v.length > max) throw err.validation(`${field}[] may contain at most ${max} ids per request`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of v) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) throw err.validation(`${field}[] must contain id strings`);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Constant-time string comparison (CSRF tokens etc). */
export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.byteLength !== eb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ea.byteLength; i++) diff |= ea[i]! ^ eb[i]!;
  return diff === 0;
}

/** Split an array into chunks (D1 allows ≤100 bound parameters per statement). */
export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
