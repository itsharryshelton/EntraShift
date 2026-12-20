import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MappingProvisioning, pendingAutoCreate, readyToRun } from './MappingProvisioning';
import { ApiError, jobs, migrationUsers, provisioning } from '../lib/api';
import { saveBlob } from '../lib/download';
import { renderScreen } from '../test/utils';
import type { Job, MigrationUser } from '@shared/contracts';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  migrationUsers: { list: vi.fn(), add: vi.fn(), importCsv: vi.fn(), remove: vi.fn(), updateMapping: vi.fn() },
  jobs: { list: vi.fn(), create: vi.fn(), get: vi.fn(), cancel: vi.fn(), retry: vi.fn(), delta: vi.fn() },
  provisioning: { provision: vi.fn(), downloadPasswords: vi.fn(), pending: vi.fn() },
}));
vi.mock('../lib/download', async (orig) => ({
  ...(await orig<typeof import('../lib/download')>()),
  saveBlob: vi.fn(),
}));

function mu(p: Partial<MigrationUser> & { id: string }): MigrationUser {
  return {
    sourceEmail: `${p.id}@src.test`,
    targetEmail: null,
    targetUpn: null,
    migrateExchange: true,
    migrateOneDrive: false,
    autoCreateTarget: false,
    includeArchive: false,
    mappingStatus: 'unmapped',
    createdAt: '2026-12-01T00:00:00Z',
    ...p,
  };
}

const MAPPED = mu({ id: 'mapped', mappingStatus: 'mapped', targetUpn: 'm@dst.test' });
const HAS_JOB = mu({ id: 'hasjob', mappingStatus: 'mapped', targetUpn: 'h@dst.test' });
const NO_WORKLOAD = mu({ id: 'none', mappingStatus: 'mapped', targetUpn: 'n@dst.test', migrateExchange: false });
const UNMAPPED = mu({ id: 'unmapped' });
const JOB = { id: 'j1', migrationUserId: 'hasjob', status: 'completed' } as Job;

beforeEach(() => {
  vi.mocked(migrationUsers.list).mockResolvedValue([MAPPED, HAS_JOB, NO_WORKLOAD, UNMAPPED]);
  vi.mocked(jobs.list).mockResolvedValue([JOB]);
  vi.mocked(provisioning.pending).mockResolvedValue({ pending: 0 });
});

describe('readyToRun / pendingAutoCreate', () => {
  it('excludes unmapped users, users without a workload, and users that already have jobs', () => {
    expect(readyToRun([MAPPED, HAS_JOB, NO_WORKLOAD, UNMAPPED], [JOB]).map((u) => u.id)).toEqual(['mapped']);
  });
  it('provisions by mapping status (auto-create set in the UI counts)', () => {
    const a = mu({ id: 'a', mappingStatus: 'auto_create', targetEmail: 'a@dst.test' });
    const p = mu({ id: 'p', mappingStatus: 'provisioned', autoCreateTarget: true });
    expect(pendingAutoCreate([a, p, UNMAPPED]).map((u) => u.id)).toEqual(['a']);
  });
});

describe('MappingProvisioning', () => {
  it('lets the Worker resolve the target: "Map to existing user" sends targetUpn null', async () => {
    const user = userEvent.setup();
    vi.mocked(migrationUsers.updateMapping).mockResolvedValue({ ...UNMAPPED, mappingStatus: 'mapped', targetUpn: 'jane@dst.test' });
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Map unmapped@src.test' }));

    const input = screen.getByLabelText(/Target email \/ UPN/);
    await user.type(input, 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Map to existing user' }));
    expect(await screen.findByText(/Enter the destination address/)).toBeInTheDocument();
    expect(migrationUsers.updateMapping).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, 'jane@dst.test{Enter}');
    await waitFor(() =>
      expect(migrationUsers.updateMapping).toHaveBeenCalledWith('unmapped', {
        targetEmail: 'jane@dst.test',
        targetUpn: null,
        mappingStatus: 'mapped',
      }),
    );
  });

  it('asks for the UPN before turning on auto-create for a user with no target', async () => {
    const user = userEvent.setup();
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByLabelText('Auto-create unmapped@src.test in the destination tenant'));
    const dialog = screen.getByRole('dialog', { name: 'Map user to destination' });
    expect(within(dialog).getByRole('radio', { name: 'Create new user' })).toBeChecked();
    expect(within(dialog).getByLabelText(/UPN to create/)).toHaveFocus();
    expect(migrationUsers.updateMapping).not.toHaveBeenCalled();
  });

  it('confirms before starting and only queues users without jobs', async () => {
    const user = userEvent.setup();
    vi.mocked(jobs.create).mockResolvedValue({ created: [{ id: 'new' } as Job], skipped: [] });
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Start migration (1)' }));
    expect(jobs.create).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Queue 1 job' }));
    await waitFor(() => expect(jobs.create).toHaveBeenCalledWith(['mapped']));
  });

  it('shows the users the control plane skipped, with their reasons', async () => {
    const user = userEvent.setup();
    vi.mocked(jobs.create).mockResolvedValue({
      created: [],
      skipped: [{ migrationUserId: 'mapped', workload: 'exchange', reason: 'exchange job already in progress' }],
    });
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Start migration (1)' }));
    await user.click(screen.getByRole('button', { name: 'Queue 1 job' }));
    const banner = (await screen.findByText('Some users were not started')).closest('[role="alert"], [role="status"], .banner')!;
    expect(banner).toHaveTextContent('mapped@src.test (exchange) — exchange job already in progress');
  });

  it('downloads temp credentials only after acknowledgement, as a Blob', async () => {
    const user = userEvent.setup();
    vi.mocked(provisioning.pending).mockResolvedValueOnce({ pending: 2 }).mockResolvedValue({ pending: 0 });
    const blob = new Blob(['TargetUpn,TemporaryPassword\n']);
    vi.mocked(provisioning.downloadPasswords).mockResolvedValue(blob);
    renderScreen(<MappingProvisioning />);

    await user.click(await screen.findByRole('button', { name: 'Download CSV' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Download temporary credentials' });
    const download = dialog.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(download).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /contains credentials/ }));
    expect(download).toBeEnabled();
    await user.click(download);

    await waitFor(() => expect(saveBlob).toHaveBeenCalledWith(blob, expect.stringMatching(/\.csv$/)));
    expect(provisioning.downloadPasswords).toHaveBeenCalledWith(true);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText(/credentials pending one-time download/)).not.toBeInTheDocument());
    expect(provisioning.pending).toHaveBeenCalledTimes(2); // re-checked with the Worker
  });

  it('resets the acknowledgement when the dialog is cancelled', async () => {
    const user = userEvent.setup();
    vi.mocked(provisioning.pending).mockResolvedValue({ pending: 1 });
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Download CSV' }));
    await user.click(screen.getByRole('checkbox', { name: /contains credentials/ }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(screen.getByRole('checkbox', { name: /contains credentials/ })).not.toBeChecked();
  });

  it('clears the pending flag when the Worker says nothing is pending', async () => {
    const user = userEvent.setup();
    vi.mocked(provisioning.pending).mockResolvedValueOnce({ pending: 1 }).mockResolvedValue({ pending: 0 });
    vi.mocked(provisioning.downloadPasswords).mockRejectedValue(new ApiError('not_found', 'none', 404));
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Download CSV' }));
    await user.click(screen.getByRole('checkbox', { name: /contains credentials/ }));
    await user.click(screen.getByRole('alertdialog').querySelector('button[type="submit"]')!);
    expect(await screen.findByText(/No temporary passwords are pending/, { selector: '.toast__msg' })).toBeInTheDocument();
    expect(saveBlob).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(/credentials pending one-time download/)).not.toBeInTheDocument());
  });

  it('shows the pending-credentials reminder from the Worker, not browser storage', async () => {
    vi.mocked(provisioning.pending).mockResolvedValue({ pending: 4 });
    renderScreen(<MappingProvisioning />);
    expect(await screen.findByText(/credentials pending one-time download/)).toBeInTheDocument();
    expect(sessionStorage.getItem('entrashift.credentialsPending')).toBeNull();
  });

  it('shows no reminder when nothing is pending', async () => {
    renderScreen(<MappingProvisioning />);
    await screen.findByRole('button', { name: 'Map unmapped@src.test' });
    await waitFor(() => expect(provisioning.pending).toHaveBeenCalled());
    expect(screen.queryByText(/credentials pending one-time download/)).not.toBeInTheDocument();
  });

  it('Map dialog: the primary button follows the chosen option', async () => {
    const user = userEvent.setup();
    vi.mocked(migrationUsers.updateMapping).mockResolvedValue({ ...UNMAPPED, mappingStatus: 'auto_create', targetUpn: 'new@dst.test' });
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Map unmapped@src.test' }));
    const dialog = screen.getByRole('dialog', { name: 'Map user to destination' });
    expect(within(dialog).getByRole('radio', { name: 'Map to existing user' })).toBeChecked();
    expect(within(dialog).queryByRole('button', { name: 'Clear mapping' })).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('radio', { name: 'Create new user' }));
    expect(within(dialog).queryByRole('button', { name: 'Map to existing user' })).not.toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/UPN to create/), 'new@dst.test');
    await user.click(within(dialog).getByRole('button', { name: 'Mark for auto-create' }));
    await waitFor(() =>
      expect(migrationUsers.updateMapping).toHaveBeenCalledWith('unmapped', {
        targetEmail: 'new@dst.test',
        targetUpn: null,
        mappingStatus: 'auto_create',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('Map dialog: "Clear mapping" leads the footer for a mapped user', async () => {
    const user = userEvent.setup();
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Map mapped@src.test' }));
    const footer = screen.getByRole('dialog').querySelector('.modal__footer')!;
    const buttons = within(footer as HTMLElement).getAllByRole('button');
    expect(buttons[0]).toHaveTextContent('Clear mapping');
    expect(buttons[0]).toHaveClass('btn--ghost');
  });

  it('Map dialog: keeps failures inside the dialog (unresolved target, request error)', async () => {
    const user = userEvent.setup();
    vi.mocked(migrationUsers.updateMapping)
      .mockResolvedValueOnce({ ...UNMAPPED, mappingStatus: 'invalid', targetEmail: 'ghost@dst.test' })
      .mockRejectedValueOnce(new ApiError('conflict', 'Mapping changed elsewhere', 409));
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Map unmapped@src.test' }));
    await user.type(screen.getByLabelText(/Target email \/ UPN/), 'ghost@dst.test{Enter}');

    const dialog = await screen.findByRole('dialog', { name: 'Map user to destination' });
    expect(await within(dialog).findByText(/ghost@dst\.test was not found in the destination tenant/)).toBeInTheDocument();
    // The row reflects the Worker's verdict behind the dialog.
    expect(screen.getAllByText('Invalid target').length).toBeGreaterThan(0);

    await user.click(within(dialog).getByRole('button', { name: 'Map to existing user' }));
    expect(await within(dialog).findByText(/Mapping changed elsewhere/)).toBeInTheDocument();
    expect(document.querySelector('.toast__msg')).toBeNull();
  });

  it('shows emails in the text face with icon badges for mapping status', async () => {
    renderScreen(<MappingProvisioning />);
    const source = await screen.findByText('unmapped@src.test');
    expect(source.closest('.mono')).toBeNull();
    const target = screen.getByText('m@dst.test');
    expect(target).toHaveClass('mp-email--target');
    const row = source.closest('tr')!;
    const badge = within(row).getByText('Unmapped').closest('.badge')!;
    expect(badge).toHaveClass('badge--neutral');
    expect(badge.querySelector('svg')).not.toBeNull();
  });

  it('reports provisioning failures once, in a live banner (no toast)', async () => {
    const user = userEvent.setup();
    vi.mocked(migrationUsers.list).mockResolvedValue([
      mu({ id: 'a', mappingStatus: 'auto_create', targetEmail: 'a@dst.test' }),
      mu({ id: 'b', mappingStatus: 'auto_create', targetEmail: 'b@dst.test' }),
    ]);
    vi.mocked(provisioning.provision).mockResolvedValue({
      provisioned: [{ migrationUserId: 'a', targetUpn: 'a@dst.test' }],
      failed: [{ migrationUserId: 'b', reason: 'UPN already exists' }],
      credentialsPending: false,
    });
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Provision 2 auto-create' }));
    const title = await screen.findByText('1 user was not provisioned · 1 succeeded');
    expect(title.closest('[role="alert"]')).not.toBeNull();
    expect(title.closest('.banner')).toHaveTextContent('b@src.test — UPN already exists');
    expect(document.querySelector('.toast__msg')).toBeNull();
  });

  it('keeps a failed start inside the confirmation dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(jobs.create).mockRejectedValue(new ApiError('validation', 'No destination tenant is connected', 400));
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByRole('button', { name: 'Start migration (1)' }));
    await user.click(screen.getByRole('button', { name: 'Queue 1 job' }));
    const dialog = await screen.findByRole('dialog', { name: 'Start migration' });
    expect(await within(dialog).findByText(/No destination tenant is connected/)).toBeInTheDocument();
    expect(document.querySelector('.toast__msg')).toBeNull();
  });

  it('offers Remove from queue as a danger-ghost bulk action', async () => {
    const user = userEvent.setup();
    renderScreen(<MappingProvisioning />);
    await user.click(await screen.findByLabelText('Select unmapped@src.test'));
    const bar = screen.getByRole('region', { name: 'Selected users' });
    expect(within(bar).getByRole('button', { name: 'Remove from queue' })).toHaveClass('btn--danger-ghost');
  });

  it('marks the filter input for the "/" shortcut inside <search>', async () => {
    renderScreen(<MappingProvisioning />);
    const input = await screen.findByLabelText('Filter by source or target address');
    expect(input).toHaveAttribute('data-page-search');
    expect(input.closest('search')).not.toBeNull();
  });
});

