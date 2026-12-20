/**
 * Dashboard metrics (`/api/metrics`).
 *
 * GET /api/metrics/throughput?window=24h|7d — the zero-filled throughput series from the hourly
 * rollup (db/throughput.ts). One indexed range read; nothing is written.
 */

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { isThroughputWindow, series } from '../db/throughput';

export const metricsRouter = new Hono<AppEnv>();

metricsRouter.get('/throughput', async (c) => {
  const window = c.req.query('window') ?? '24h';
  if (!isThroughputWindow(window)) throw err.validation("window must be '24h' or '7d'");
  return c.json(await series(c.env.DB, window));
});
