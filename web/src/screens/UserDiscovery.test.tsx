import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { UserDiscovery, selectionToPayload } from './UserDiscovery';
import { discovery, migrationUsers } from '../lib/api';
import { deferred, renderScreen } from '../test/utils';
import type { DiscoveredUser, Paged } from '../lib/api';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  discovery: { users: vi.fn() },
  migrationUsers: { list: vi.fn(), add: vi.fn(), importCsv: vi.fn(), remove: vi.fn(), updateMapping: vi.fn() },
}));

const ADA: DiscoveredUser = { id: 'u1', displayName: 'Ada Lovelace', userPrincipalName: 'ada@src.test', mail: null, accountEnabled: true };
const BOB: DiscoveredUser = { id: 'u2', displayName: 'Bob Byte', userPrincipalName: 'bob@src.test', mail: null, accountEnabled: true };
const QUEUED: DiscoveredUser = { id: 'u3', displayName: 'Queued Quinn', userPrincipalName: 'quinn@src.test', mail: null, accountEnabled: true };

beforeEach(() => {
  vi.mocked(migrationUsers.list).mockResolvedValue([
    { id: 'm3', sourceEmail: 'QUINN@src.test' } as never,
  ]);
  vi.mocked(migrationUsers.add).mockResolvedValue([]);
});

describe('selectionToPayload', () => {
  it('only sends users with a workload and never archive without Exchange', () => {
    expect(
      selectionToPayload({
        u1: { user: ADA, exchange: false, onedrive: true, archive: true },
        u2: { user: BOB, exchange: false, onedrive: false, archive: false },
      }),
    ).toEqual([
      {
        sourceEmail: 'ada@src.test',
        migrateExchange: false,
        migrateOneDrive: true,
        includeArchive: false,
        autoCreateTarget: false,
        mappingStatus: 'unmapped',
      },
    ]);
  });
});

describe('UserDiscovery', () => {
  it('adds users selected before a new search (regression: used to crash)', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockImplementation(async ({ search } = {}) =>
      ({ items: search === 'bob' ? [BOB] : [ADA, BOB, QUEUED], cursor: null }) as Paged<DiscoveredUser>,
    );
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByLabelText('Select ada@src.test'));

    await user.type(screen.getByLabelText('Search users by name or UPN'), 'bob');
    await waitFor(() => expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument(), { timeout: 2000 });
    expect(screen.getByText(/1 selected \(1 not in the current results\)/)).toBeInTheDocument();

    await user.click(screen.getByLabelText('Select bob@src.test'));
    await user.click(screen.getByRole('button', { name: 'Add 2 to queue' }));

    await waitFor(() => expect(migrationUsers.add).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(migrationUsers.add).mock.calls[0]![0];
    expect(payload.map((p) => p.sourceEmail).sort()).toEqual(['ada@src.test', 'bob@src.test']);
  });

  it('marks queued users and prevents selecting them again', async () => {
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA, QUEUED], cursor: null });
    renderScreen(<UserDiscovery />);
    expect(await screen.findByLabelText('Select quinn@src.test')).toBeDisabled();
    const row = screen.getByText('Queued Quinn').closest('tr')!;
    expect(within(row).getByText('In queue')).toBeInTheDocument();
  });

  it('discards a stale response from a superseded search', async () => {
    const user = userEvent.setup();
    const first = deferred<Paged<DiscoveredUser>>();
    vi.mocked(discovery.users).mockImplementation(({ search } = {}) =>
      search ? Promise.resolve({ items: [BOB], cursor: null }) : first.promise,
    );
    renderScreen(<UserDiscovery />);
    await user.type(screen.getByLabelText('Search users by name or UPN'), 'bob');
    expect(await screen.findByText('Bob Byte', {}, { timeout: 2000 })).toBeInTheDocument();
    first.resolve({ items: [ADA], cursor: null }); // late answer for the empty search
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Ada Lovelace')).not.toBeInTheDocument();
  });

  it('explains a missing source tenant (Worker answers 400 validation)', async () => {
    const { ApiError } = await import('../lib/api');
    vi.mocked(discovery.users).mockRejectedValue(new ApiError('validation', 'No source tenant is connected', 400));
    renderScreen(<UserDiscovery />);
    expect(await screen.findByText('No source tenant connected')).toBeInTheDocument();
  });

  it('appends "Load more" pages without duplicates and ignores double clicks', async () => {
    const user = userEvent.setup();
    const more = deferred<Paged<DiscoveredUser>>();
    vi.mocked(discovery.users).mockImplementation(({ cursor } = {}) =>
      cursor ? more.promise : Promise.resolve({ items: [ADA], cursor: 'next' }),
    );
    renderScreen(<UserDiscovery />);
    const btn = await screen.findByRole('button', { name: 'Load more' });
    await user.click(btn);
    await user.click(screen.getByRole('button', { name: /Loading/ }));
    more.resolve({ items: [ADA, BOB], cursor: null });
    expect(await screen.findByText('Bob Byte')).toBeInTheDocument();
    expect(screen.getAllByText('Ada Lovelace')).toHaveLength(1);
    expect(vi.mocked(discovery.users).mock.calls.filter(([p]) => p?.cursor)).toHaveLength(1);
  });

  it('shows each rejected CSV row with its original text', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [], cursor: null });
    vi.mocked(migrationUsers.importCsv).mockResolvedValue({
      accepted: 1,
      rejected: [{ line: 3, reason: 'Malformed SourceEmail: bad', raw: 'bad,,true,true,false' }],
    });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByRole('button', { name: /Import CSV/ }));
    await user.click(screen.getByRole('button', { name: 'Insert sample' }));
    await user.click(screen.getByRole('button', { name: /Validate & import/ }));

    const grid = await screen.findByRole('table', { name: 'Rejected CSV rows' });
    const row = within(grid).getByText('Malformed SourceEmail: bad').closest('tr')!;
    expect(within(row).getByText('3')).toBeInTheDocument();
    expect(within(row).getByText('bad,,true,true,false')).toBeInTheDocument();
  });
});
