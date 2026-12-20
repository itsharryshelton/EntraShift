/**
 * Target mapping (`PATCH /api/migration-users/:id/mapping`, SoW Phase 3).
 *
 * The cutover model provisions/matches against the DESTINATION tenant's existing primary domain;
 * source and target never share a domain assumption. We resolve/validate the target UPN and clearly
 * persist the UPN that will actually be used. Mounted on the /migration-users prefix.
 *
 * `mapped` ALWAYS means "resolved to a real destination user": an explicit targetUpn is checked
 * against the destination directory exactly like a target email (previously an explicit UPN was
 * trusted blindly). `provisioned` is server-owned (POST /api/provision) and cannot be requested,
 * and a provisioned user's mapping is frozen.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { MappingStatus } from '@shared/contracts';
import type { AppEnv } from '../env';
import { err } from '../lib/errors';
import { billUsage } from '../lib/budget';
import { audit } from '../lib/audit';
import { tenantAppToken } from '../lib/tenantSecrets';
import { isEmail, readJsonObject } from '../lib/validate';
import { getDefaultDomain, getUserByEmail } from '../graph/client';
import * as usersDb from '../db/migrationUsers';
import * as jobsDb from '../db/jobs';

export const mappingRouter = new Hono<AppEnv>();

const REQUESTABLE: ReadonlySet<MappingStatus> = new Set<MappingStatus>(['unmapped', 'mapped', 'auto_create', 'invalid']);

/** Resolve an address to a real destination UPN (null if not connected / not found / unreachable). */
async function resolveDestinationUpn(c: Context<AppEnv>, address: string): Promise<string | null> {
  try {
    const { token } = await tenantAppToken(c.env, 'destination');
    const user = await getUserByEmail(token.accessToken, address);
    return user?.userPrincipalName ?? null;
  } catch {
    return null; // destination unreachable / not consented — leave unresolved
  }
}

/** `<source local part>@<destination primary domain>`, or null if the destination is unavailable. */
async function deriveDestinationUpn(c: Context<AppEnv>, sourceEmail: string): Promise<string | null> {
  const local = sourceEmail.split('@')[0];
  if (!local) return null;
  try {
    const { token } = await tenantAppToken(c.env, 'destination');
    const domain = await getDefaultDomain(token.accessToken);
    return domain ? `${local}@${domain}` : null;
  } catch {
    return null;
  }
}

function optAddress(v: unknown, field: string): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!isEmail(v)) throw err.validation(`${field} must be an email address / UPN`);
  return v;
}

mappingRouter.patch('/:id/mapping', async (c) => {
  const id = c.req.param('id');
  const existing = await usersDb.getById(c.env.DB, id);
  if (!existing) throw err.notFound('Migration user not found');

  const body = await readJsonObject(c, 8 * 1024);
  const bodyTargetEmail = optAddress(body.targetEmail, 'targetEmail');
  const bodyTargetUpn = optAddress(body.targetUpn, 'targetUpn');
  if (body.mappingStatus !== undefined && !REQUESTABLE.has(body.mappingStatus as MappingStatus)) {
    throw err.validation(`mappingStatus must be one of: ${[...REQUESTABLE].join(', ')}`);
  }
  if (existing.mappingStatus === 'provisioned') {
    throw err.conflict('This user was already provisioned in the destination; its mapping can no longer change');
  }
  if (await jobsDb.hasActiveJob(c.env.DB, id)) {
    throw err.conflict('This user has an active migration job — cancel it before changing the mapping');
  }

  const targetEmail = bodyTargetEmail !== undefined ? bodyTargetEmail : existing.targetEmail;
  const requested: MappingStatus = (body.mappingStatus as MappingStatus | undefined) ?? existing.mappingStatus;

  let targetUpn: string | null = bodyTargetUpn ?? null;
  let status: MappingStatus = requested;

  if (requested === 'auto_create') {
    // The UPN that WILL be created: explicit, else the target email, else the source mailbox's
    // local part on the DESTINATION tenant's primary domain (never the source domain).
    targetUpn = targetUpn ?? targetEmail ?? (await deriveDestinationUpn(c, existing.sourceEmail));
    if (!targetUpn) status = 'invalid';
  } else if (requested === 'mapped') {
    // Must resolve to a real destination user; otherwise flag invalid (never silently assume).
    const candidate = targetUpn ?? targetEmail;
    targetUpn = candidate ? await resolveDestinationUpn(c, candidate) : null;
    status = targetUpn ? 'mapped' : 'invalid';
  } else if (requested === 'unmapped') {
    targetUpn = null;
  }

  await usersDb.updateMapping(c.env.DB, id, {
    targetEmail,
    targetUpn,
    mappingStatus: status,
    autoCreateTarget: requested === 'auto_create',
  });
  await audit(
    c.env.DB,
    c.get('session').actorUpn,
    'mapping_change',
    existing.sourceEmail,
    `→ ${targetUpn ?? '(unresolved)'} [${status}]`,
  );
  billUsage(c.executionCtx, c.env, { d1Writes: 2 });

  return c.json(await usersDb.getById(c.env.DB, id));
});
