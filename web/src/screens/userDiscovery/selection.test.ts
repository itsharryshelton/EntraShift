import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BULK,
  effectiveWorkloads,
  resolveSelection,
  setBulkWorkload,
  toggleRowWorkload,
  type Picked,
} from './selection';
import type { DiscoveredUser } from '../../lib/api';

const ADA: DiscoveredUser = { id: 'u1', displayName: 'Ada', userPrincipalName: 'ada@src.test', mail: null, accountEnabled: true };
const BOB: DiscoveredUser = { id: 'u2', displayName: 'Bob', userPrincipalName: 'bob@src.test', mail: null, accountEnabled: true };

describe('User Discovery selection', () => {
  it('never keeps Archive without Exchange', () => {
    expect(effectiveWorkloads({ exchange: true, onedrive: false, archive: true }, { exchange: false })).toEqual({
      exchange: false,
      onedrive: false,
      archive: false,
    });
  });

  it('selects an unselected row when one of its pills is toggled', () => {
    const next = toggleRowWorkload({}, DEFAULT_BULK, ADA, 'onedrive');
    expect(next.u1).toEqual({ user: ADA, overrides: { onedrive: false } });
    expect(resolveSelection(next, DEFAULT_BULK).u1).toMatchObject({ exchange: true, onedrive: false });
  });

  it('drops an override that matches the bulk choice', () => {
    let picked = toggleRowWorkload({}, DEFAULT_BULK, ADA, 'onedrive');
    picked = toggleRowWorkload(picked, DEFAULT_BULK, ADA, 'onedrive');
    expect(picked.u1!.overrides).toEqual({});
  });

  it('deselects a row left with no workload', () => {
    let picked: Record<string, Picked> = { u1: { user: ADA, overrides: { onedrive: false } } };
    picked = toggleRowWorkload(picked, DEFAULT_BULK, ADA, 'exchange');
    expect(picked.u1).toBeUndefined();
  });

  it('clears a key\'s overrides on every row when the bulk key changes', () => {
    const picked: Record<string, Picked> = {
      u1: { user: ADA, overrides: { onedrive: false, archive: true } },
      u2: { user: BOB, overrides: {} },
    };
    const next = setBulkWorkload(picked, DEFAULT_BULK, 'onedrive', false);
    expect(next.bulk).toEqual({ exchange: true, onedrive: false, archive: false });
    expect(next.picked.u1!.overrides).toEqual({ archive: true });
    const off = setBulkWorkload(next.picked, next.bulk, 'exchange', false);
    expect(off.bulk.archive).toBe(false);
    expect(off.picked.u1!.overrides).toEqual({});
  });
});
