/**
 * Migration-user queue (`/api/migration-users`, SoW Phase 2).
 * Ad-hoc selection, bulk CSV import (line-level validation), listing, removal.
 *
 * Server-owned fields are never taken from the client: row ids are always generated here, and a
 * client may only request the `unmapped` / `mapped` / `auto_create` mapping states — `provisioned`
 * is set exclusively by POST /api/provision, `invalid` by mapping validation.
 */

import { Hono } from 'hono';
import type { MappingStatus } from '@shared/contracts';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { uuid } from '../lib/ids';
import { nowIso } from '../lib/time';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import { validateImportCsv } from '../lib/csv';
import { isEmail, isPlainObject, readJson, readText } from '../lib/validate';
import * as usersDb from '../db/migrationUsers';
import * as jobsDb from '../db/jobs';

export const usersRouter = new Hono<AppEnv>();

/** Max users per POST /api/migration-users and rows per CSV import (one D1 batch). */
export const MAX_USERS_PER_REQUEST = 1000;
const MAX_CSV_BYTES = 1024 * 1024;
const CLIENT_SETTABLE: ReadonlySet<MappingStatus> = new Set<MappingStatus>(['unmapped', 'mapped', 'auto_create']);

/** Derive the initial mapping status from the workload/target flags. */
function deriveMappingStatus(u: { targetEmail: string | null; autoCreateTarget: boolean }): MappingStatus {
  if (u.autoCreateTarget) return 'auto_create';
  if (u.targetEmail) return 'mapped';
  return 'unmapped';
}

/** GET /api/migration-users — list the queue. */
usersRouter.get('/', async (c) => {
  return c.json(await usersDb.list(c.env.DB));
});

/** POST /api/migration-users — add selected users (partial MigrationUser[]). */
usersRouter.post('/', async (c) => {
  // api-spec documents the body as a (partial) `MigrationUser[]`; we also accept `{ users: [...] }`
  // so both a spec-literal array and the wrapped form interoperate.
  const raw = await readJson<unknown>(c, 1024 * 1024);
  const input = Array.isArray(raw) ? raw : isPlainObject(raw) && Array.isArray(raw.users) ? raw.users : null;
  if (!input || input.length === 0) throw err.validation('a non-empty MigrationUser[] (or { users: [...] }) is required');
  if (input.length > MAX_USERS_PER_REQUEST) throw err.validation(`at most ${MAX_USERS_PER_REQUEST} users per request`);

  const now = nowIso();
  const seen = new Set<string>();
  const stmts = input.map((u, i) => {
    if (!isPlainObject(u)) throw err.validation(`users[${i}] must be an object`);
    if (!isEmail(u.sourceEmail)) throw err.validation(`users[${i}].sourceEmail must be an email address`);
    const key = u.sourceEmail.toLowerCase();
    if (seen.has(key)) throw err.validation(`users[${i}].sourceEmail is duplicated in this request`);
    seen.add(key);
    if (u.targetEmail !== undefined && u.targetEmail !== null && u.targetEmail !== '' && !isEmail(u.targetEmail)) {
      throw err.validation(`users[${i}].targetEmail must be an email address`);
    }
    if (u.targetUpn !== undefined && u.targetUpn !== null && u.targetUpn !== '' && !isEmail(u.targetUpn)) {
      throw err.validation(`users[${i}].targetUpn must be a UPN (user@domain)`);
    }
    const targetEmail = typeof u.targetEmail === 'string' && u.targetEmail ? u.targetEmail : null;
    const autoCreateTarget = u.autoCreateTarget === true;
    const requested = u.mappingStatus;
    if (requested !== undefined && !CLIENT_SETTABLE.has(requested as MappingStatus)) {
      throw err.validation(`users[${i}].mappingStatus must be one of: ${[...CLIENT_SETTABLE].join(', ')}`);
    }
    const derived = deriveMappingStatus({ targetEmail, autoCreateTarget });
    // An explicit request may only downgrade ('unmapped'); it never claims 'mapped' without a target.
    const mappingStatus: MappingStatus = requested === 'unmapped' && derived === 'mapped' ? 'unmapped' : derived;
    return usersDb.upsertStmt(c.env.DB, {
      id: uuid(),
      sourceEmail: u.sourceEmail,
      targetEmail,
      targetUpn: typeof u.targetUpn === 'string' && u.targetUpn ? u.targetUpn : null,
      migrateExchange: u.migrateExchange === true,
      migrateOneDrive: u.migrateOneDrive === true,
      autoCreateTarget,
      includeArchive: u.includeArchive === true,
      mappingStatus,
      createdAt: now,
    });
  });
  await c.env.DB.batch(stmts);

  await audit(c.env.DB, c.get('session').actorUpn, 'user_select', null, `added ${stmts.length} user(s)`);
  billUsage(c.executionCtx, c.env, { d1Writes: stmts.length + 1 });

  return c.json(await usersDb.list(c.env.DB), 201);
});

/** POST /api/migration-users/import — CSV upload with line-level validation. */
usersRouter.post('/import', async (c) => {
  const csvText = await readText(c, MAX_CSV_BYTES);
  if (!csvText.trim()) throw err.validation('Empty CSV body');

  const existing = await usersDb.listSourceEmails(c.env.DB);
  const { accepted, rejected } = validateImportCsv(csvText, { existingSourceEmails: existing });
  if (accepted.length > MAX_USERS_PER_REQUEST) {
    throw err.validation(`at most ${MAX_USERS_PER_REQUEST} rows per import — split the file`);
  }

  if (accepted.length > 0) {
    const now = nowIso();
    const stmts = accepted.map((r) =>
      usersDb.upsertStmt(c.env.DB, {
        id: uuid(),
        sourceEmail: r.sourceEmail,
        targetEmail: r.targetEmail,
        targetUpn: null, // resolved later in the mapping step
        migrateExchange: r.migrateExchange,
        migrateOneDrive: r.migrateOneDrive,
        autoCreateTarget: r.autoCreateTarget,
        includeArchive: false,
        mappingStatus: deriveMappingStatus({ targetEmail: r.targetEmail, autoCreateTarget: r.autoCreateTarget }),
        createdAt: now,
      }),
    );
    await c.env.DB.batch(stmts);
    billUsage(c.executionCtx, c.env, { d1Writes: stmts.length });
  }

  await audit(
    c.env.DB,
    c.get('session').actorUpn,
    'csv_import',
    null,
    `accepted ${accepted.length}, rejected ${rejected.length}`,
  );
  billUsage(c.executionCtx, c.env, { d1Writes: 1 });

  // Shape matches api-spec: { accepted, rejected: [{ line, reason }] }.
  return c.json({ accepted: accepted.length, rejected });
});

/** DELETE /api/migration-users/:id — remove from queue. */
usersRouter.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const existing = await usersDb.getById(c.env.DB, id);
  if (!existing) throw err.notFound('Migration user not found');
  // Deleting cascades to jobs; never pull the row out from under a job the engine is running.
  if (await jobsDb.hasActiveJob(c.env.DB, id)) {
    throw err.conflict('This user has an active migration job — cancel it before removing the user');
  }

  await usersDb.remove(c.env.DB, id);
  await audit(c.env.DB, c.get('session').actorUpn, 'user_select', existing.sourceEmail, 'removed');
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });

  return c.json({ ok: true });
});
