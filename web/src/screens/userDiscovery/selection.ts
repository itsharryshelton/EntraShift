/**
 * User Discovery selection model.
 *
 * The bulk bar holds one workload choice (Exchange / OneDrive / Archive) that
 * applies to every selected user. A row's own workload pills are overrides on
 * top of it: a row follows the bulk choice except for the keys it overrides.
 * Changing a bulk key clears that key's overrides, so "turn Exchange off for
 * everyone" really means everyone.
 *
 * Selections remember the discovered user record, so users picked before a new
 * search are still added correctly (the grid only holds the current page).
 */
import type { MigrationUser } from '@shared/contracts';
import type { DiscoveredUser } from '../../lib/api';

export type WorkloadKey = 'exchange' | 'onedrive' | 'archive';

export interface Workloads {
  exchange: boolean;
  onedrive: boolean;
  archive: boolean;
}

/** A selected user with its per-row overrides of the bulk choice. */
export interface Picked {
  user: DiscoveredUser;
  overrides: Partial<Workloads>;
}

/** A selected user with the workloads that will actually be queued. */
export interface Selection extends Workloads {
  user: DiscoveredUser;
}

/** Selecting a user turns both workloads on; Archive is opt-in. */
export const DEFAULT_BULK: Workloads = { exchange: true, onedrive: true, archive: false };

/** The bulk choice with a row's overrides applied. Archive only applies with Exchange. */
export function effectiveWorkloads(bulk: Workloads, overrides: Partial<Workloads> = {}): Workloads {
  const exchange = overrides.exchange ?? bulk.exchange;
  return {
    exchange,
    onedrive: overrides.onedrive ?? bulk.onedrive,
    archive: exchange && (overrides.archive ?? bulk.archive),
  };
}

export function hasWorkload(w: Workloads): boolean {
  return w.exchange || w.onedrive;
}

export function hasOverrides(p: Picked | undefined): boolean {
  return Boolean(p && Object.keys(p.overrides).length > 0);
}

/** Resolve every pick against the bulk choice. */
export function resolveSelection(
  picked: Record<string, Picked>,
  bulk: Workloads,
): Record<string, Selection> {
  const out: Record<string, Selection> = {};
  for (const [id, p] of Object.entries(picked)) {
    out[id] = { user: p.user, ...effectiveWorkloads(bulk, p.overrides) };
  }
  return out;
}

/**
 * Toggle one workload for one row. Unselected rows are selected first (with no
 * overrides). An override equal to the bulk choice is dropped, and a row left
 * with no workload is deselected.
 */
export function toggleRowWorkload(
  picked: Record<string, Picked>,
  bulk: Workloads,
  user: DiscoveredUser,
  key: WorkloadKey,
): Record<string, Picked> {
  const cur = picked[user.id] ?? { user, overrides: {} };
  const current = effectiveWorkloads(bulk, cur.overrides);
  const overrides: Partial<Workloads> = { ...cur.overrides, [key]: !current[key] };
  // Turning Exchange off also turns Archive off for this row.
  if (key === 'exchange' && !overrides.exchange && overrides.archive) delete overrides.archive;
  for (const k of Object.keys(overrides) as WorkloadKey[]) {
    if (overrides[k] === bulk[k]) delete overrides[k];
  }
  const next = { ...picked };
  if (!hasWorkload(effectiveWorkloads(bulk, overrides))) delete next[user.id];
  else next[user.id] = { user, overrides };
  return next;
}

/** Set a bulk key and clear that key's overrides on every selected row. */
export function setBulkWorkload(
  picked: Record<string, Picked>,
  bulk: Workloads,
  key: WorkloadKey,
  value: boolean,
): { picked: Record<string, Picked>; bulk: Workloads } {
  const nextBulk: Workloads = { ...bulk, [key]: value };
  if (key === 'exchange' && !value) nextBulk.archive = false;
  const nextPicked: Record<string, Picked> = {};
  for (const [id, p] of Object.entries(picked)) {
    const overrides = { ...p.overrides };
    delete overrides[key];
    if (key === 'exchange' && !value) delete overrides.archive;
    nextPicked[id] = { user: p.user, overrides };
  }
  return { picked: nextPicked, bulk: nextBulk };
}

/** Build the POST /api/migration-users payload from the resolved selection. */
export function selectionToPayload(
  selection: Record<string, Selection>,
): Array<Partial<MigrationUser>> {
  return Object.values(selection)
    .filter((s) => s.exchange || s.onedrive)
    .map((s) => ({
      sourceEmail: s.user.userPrincipalName,
      migrateExchange: s.exchange,
      migrateOneDrive: s.onedrive,
      includeArchive: s.exchange && s.archive,
      autoCreateTarget: false,
      mappingStatus: 'unmapped',
    }));
}
