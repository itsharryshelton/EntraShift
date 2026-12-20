/**
 * Engine/app configuration (`/api/config`, SoW Phase 4/5 — Settings screen).
 * GET returns the effective EngineConfig (+ retention); PATCH updates tunables.
 *
 * PATCH validates EVERY recognised key before writing anything, then writes them in one atomic
 * D1 batch (previously a bad later key left earlier keys half-applied). Unknown keys — including
 * the read-only `paused` the UI echoes back — are ignored.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { billUsage, getEngineConfig } from '../lib/budget';
import { audit } from '../lib/audit';
import { readJsonObject } from '../lib/validate';
import { getAllConfigCached, num, setConfigValues } from '../db/config';
import { CONFIG_BOUNDS } from '@shared/contracts';

export const configRouter = new Hono<AppEnv>();

// Numeric tunables the UI may change, with bounds shared with the Settings screen
// (shared/contracts.ts). auditRetentionDays has a hard floor: lowering it deletes audit evidence
// at the next daily prune.
export const NUMERIC_KEYS: Record<string, { min: number; max: number; integer: boolean }> = CONFIG_BOUNDS;

async function view(c: Context<AppEnv>) {
  const engine = await getEngineConfig(c.env);
  const cfg = await getAllConfigCached(c.env.DB);
  return { ...engine, auditRetentionDays: num(cfg, 'auditRetentionDays', 90) };
}

/** GET /api/config */
configRouter.get('/', async (c) => c.json(await view(c)));

/** PATCH /api/config */
configRouter.patch('/', async (c) => {
  const body = await readJsonObject(c, 8 * 1024);
  const current = await getAllConfigCached(c.env.DB);
  const updates: Array<[string, string]> = [];
  const changed: string[] = [];

  for (const [key, bounds] of Object.entries(NUMERIC_KEYS)) {
    if (!(key in body)) continue;
    const raw = body[key];
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(value) || value < bounds.min || value > bounds.max || (bounds.integer && !Number.isInteger(value))) {
      throw err.validation(`${key} must be ${bounds.integer ? 'an integer' : 'a number'} in [${bounds.min}, ${bounds.max}]`);
    }
    if (current[key] !== undefined && Number(current[key]) === value) continue; // no-op
    updates.push([key, String(value)]);
    changed.push(`${key}: ${current[key] ?? '(default)'} → ${value}`);
  }

  if (updates.length > 0) {
    await setConfigValues(c.env.DB, updates);
    await audit(c.env.DB, c.get('session').actorUpn, 'config_change', null, changed.join(', '));
    billUsage(c.executionCtx, c.env, { d1Writes: updates.length + 1 });
  } else if (!Object.keys(NUMERIC_KEYS).some((k) => k in body)) {
    throw err.validation('No recognised config keys to update');
  }

  return c.json(await view(c));
});
