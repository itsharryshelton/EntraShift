/**
 * Directory discovery (`/api/discovery`, SoW Phase 2).
 * Live source-tenant users via Graph `User.Read.All`, run Worker-side and paginated.
 * Read-only — no budget writes. The source app token is cached per isolate (lib/tenantSecrets.ts),
 * so paging through the directory does not re-run the client-credentials flow on every page.
 */

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { ApiError, err } from '../lib/errors';
import { tenantAppToken } from '../lib/tenantSecrets';
import { discoverUsers } from '../graph/client';

export const discoveryRouter = new Hono<AppEnv>();

/** GET /api/discovery/users?search=&cursor= */
discoveryRouter.get('/users', async (c) => {
  const search = c.req.query('search')?.trim() || undefined;
  const cursor = c.req.query('cursor') || undefined;
  if (search && search.length > 128) throw err.validation('search must be at most 128 characters');
  if (cursor && (cursor.length > 2048 || /[\s&#]/.test(cursor))) throw err.validation('Malformed cursor');

  const { token } = await tenantAppToken(c.env, 'source').catch((e: unknown) => {
    if (e instanceof ApiError && e.code === 'not_found') throw err.validation('No source tenant is connected');
    throw e;
  });
  const { users, nextCursor } = await discoverUsers(token.accessToken, { search, cursor });

  // Client contract: Paged<T> = { items, cursor }.
  return c.json({ items: users, cursor: nextCursor });
});
