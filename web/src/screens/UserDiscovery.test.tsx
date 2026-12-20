import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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
const DISABLED: DiscoveredUser = { id: 'u4', displayName: 'Dormant Dee', userPrincipalName: 'dee@src.test', mail: null, accountEnabled: false };

/** jsdom's File has no text(); the screen reads files with file.text(). */
function csvFile(content: string, name = 'users.csv', size?: number): File {
  const file = new File([content], name, { type: 'text/csv' });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(content) });
  if (size !== undefined) Object.defineProperty(file, 'size', { value: size });
  return file;
}

function chooseFile(file: File) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, { target: { files: [file] } });
}

function payloadFor(email: string) {
  const payload = vi.mocked(migrationUsers.add).mock.calls.at(-1)![0];
  return payload.find((p) => p.sourceEmail === email);
}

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

  it('labels only disabled accounts, with a neutral badge (no green "Enabled")', async () => {
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA, DISABLED], cursor: null });
    renderScreen(<UserDiscovery />);
    const row = (await screen.findByText('Dormant Dee')).closest('tr')!;
    const badge = within(row).getByText('Disabled').closest('.badge')!;
    expect(badge).toHaveClass('badge--neutral');
    expect(screen.queryByText('Enabled')).not.toBeInTheDocument();
  });

  it('shows UPNs in the text face, not mono', async () => {
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA], cursor: null });
    renderScreen(<UserDiscovery />);
    const upn = await screen.findByText('ada@src.test');
    expect(upn).not.toHaveClass('mono');
    expect(upn.closest('.mono')).toBeNull();
  });

  it('wraps the page search in <search> and marks it for the "/" shortcut', async () => {
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA], cursor: null });
    renderScreen(<UserDiscovery />);
    const input = await screen.findByLabelText('Search users by name or UPN');
    expect(input).toHaveAttribute('data-page-search');
    expect(input.closest('search')).not.toBeNull();
  });

  it('keeps "Add to queue" in the bulk bar, which only appears with a selection', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA, BOB], cursor: null });
    renderScreen(<UserDiscovery />);
    await screen.findByText('Ada Lovelace');
    expect(screen.queryByRole('button', { name: /to queue/ })).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Select ada@src.test'));
    const bar = screen.getByRole('region', { name: 'Selected users' });
    expect(within(bar).getByRole('button', { name: 'Add 1 to queue' })).toBeEnabled();
  });

  it('applies the bulk workloads to every selected user, with row pills as overrides', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA, BOB], cursor: null });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByLabelText('Select ada@src.test'));
    await user.click(screen.getByLabelText('Select bob@src.test'));

    const bulk = screen.getByRole('group', { name: 'Workloads for all selected users' });
    await user.click(within(bulk).getByRole('checkbox', { name: 'Archive' }));

    // Ada: OneDrive off for her only.
    const ada = screen.getByRole('group', { name: 'Workloads for ada@src.test' });
    await user.click(within(ada).getByRole('switch', { name: 'OneDrive workload' }));
    expect(within(ada).getByText('Custom')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add 2 to queue' }));
    await waitFor(() => expect(migrationUsers.add).toHaveBeenCalledTimes(1));
    expect(payloadFor('ada@src.test')).toMatchObject({ migrateExchange: true, migrateOneDrive: false, includeArchive: true });
    expect(payloadFor('bob@src.test')).toMatchObject({ migrateExchange: true, migrateOneDrive: true, includeArchive: true });
  });

  it('a bulk change overrides earlier row choices for that workload', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA, BOB], cursor: null });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByLabelText('Select ada@src.test'));
    await user.click(screen.getByLabelText('Select bob@src.test'));
    const ada = screen.getByRole('group', { name: 'Workloads for ada@src.test' });
    await user.click(within(ada).getByRole('switch', { name: 'OneDrive workload' }));

    const bulk = screen.getByRole('group', { name: 'Workloads for all selected users' });
    await user.click(within(bulk).getByRole('switch', { name: 'OneDrive workload' })); // off for all
    await user.click(within(bulk).getByRole('switch', { name: 'OneDrive workload' })); // back on for all
    expect(within(ada).queryByText('Custom')).not.toBeInTheDocument();
    expect(within(ada).getByRole('switch', { name: 'OneDrive workload' })).toHaveAttribute('aria-checked', 'true');
  });

  it('disables "Add" when the bulk choice leaves no workload', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [ADA], cursor: null });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByLabelText('Select ada@src.test'));
    const bulk = screen.getByRole('group', { name: 'Workloads for all selected users' });
    await user.click(within(bulk).getByRole('switch', { name: 'Exchange workload' }));
    await user.click(within(bulk).getByRole('switch', { name: 'OneDrive workload' }));
    expect(screen.getByText('Choose at least one workload.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add 0 to queue' })).toBeDisabled();
  });

  it('reads a chosen CSV file with file.text() and shows its name and size', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [], cursor: null });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByRole('button', { name: /Import CSV/ }));
    expect(screen.getByRole('button', { name: /Choose file/ })).toBeInTheDocument();
    expect(document.querySelector('input[type="file"]')).toHaveAttribute('hidden');

    chooseFile(csvFile('SourceEmail\na@src.test', 'batch-1.csv'));
    expect(await screen.findByText('batch-1.csv')).toBeInTheDocument();
    expect(screen.getByText(/· 22 B/)).toBeInTheDocument();
    expect(screen.getByLabelText('CSV content')).toHaveValue('SourceEmail\na@src.test');
  });

  it('refuses a CSV file over 1 MB inside the dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [], cursor: null });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByRole('button', { name: /Import CSV/ }));
    chooseFile(csvFile('x', 'huge.csv', 2 * 1024 * 1024));
    const dialog = screen.getByRole('dialog', { name: 'Bulk CSV import' });
    expect(await within(dialog).findByText(/huge\.csv is 2(\.0)? MB/)).toBeInTheDocument();
    expect(screen.getByLabelText('CSV content')).toHaveValue('');
  });

  it('focuses the empty CSV field instead of sending it', async () => {
    const user = userEvent.setup();
    vi.mocked(discovery.users).mockResolvedValue({ items: [], cursor: null });
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByRole('button', { name: /Import CSV/ }));
    await user.click(screen.getByRole('button', { name: /Validate & import/ }));
    const field = screen.getByLabelText('CSV content');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveFocus();
    expect(migrationUsers.importCsv).not.toHaveBeenCalled();
  });

  it('reports a failed import inside the dialog, not as a toast', async () => {
    const user = userEvent.setup();
    const { ApiError } = await import('../lib/api');
    vi.mocked(discovery.users).mockResolvedValue({ items: [], cursor: null });
    vi.mocked(migrationUsers.importCsv).mockRejectedValue(new ApiError('validation', 'CSV header is missing SourceEmail', 400));
    renderScreen(<UserDiscovery />);
    await user.click(await screen.findByRole('button', { name: /Import CSV/ }));
    await user.click(screen.getByRole('button', { name: 'Insert sample' }));
    await user.click(screen.getByRole('button', { name: /Validate & import/ }));
    const dialog = screen.getByRole('dialog', { name: 'Bulk CSV import' });
    expect(await within(dialog).findByText(/CSV header is missing SourceEmail/)).toBeInTheDocument();
    expect(document.querySelector('.toast__msg')).toBeNull();
  });
});

