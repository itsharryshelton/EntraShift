import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MigrationReports } from './MigrationReports';
import { jobs, migrationUsers, reports } from '../lib/api';
import { renderScreen } from '../test/utils';
import { outcomeFor, summarize, worstStatus } from './migrationReports/summary';
import type { Job, MigrationUser, PerUserReport } from '@shared/contracts';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  migrationUsers: { list: vi.fn(), add: vi.fn(), importCsv: vi.fn(), remove: vi.fn(), updateMapping: vi.fn() },
  jobs: { list: vi.fn(), create: vi.fn(), get: vi.fn(), cancel: vi.fn(), retry: vi.fn(), delta: vi.fn() },
  reports: { get: vi.fn(), exportCsv: vi.fn() },
}));

function mu(id: string): MigrationUser {
  return {
    id,
    sourceEmail: `${id}@src.test`,
    targetEmail: null,
    targetUpn: `${id}@dst.test`,
    migrateExchange: true,
    migrateOneDrive: true,
    autoCreateTarget: false,
    includeArchive: false,
    mappingStatus: 'mapped',
    createdAt: '2026-12-01T00:00:00Z',
  };
}

function job(migrationUserId: string, status: Job['status'], p: Partial<Job> = {}): Job {
  return {
    id: `${migrationUserId}-${status}-${p.workload ?? 'exchange'}`,
    migrationUserId,
    sourceEmail: `${migrationUserId}@src.test`,
    targetUpn: `${migrationUserId}@dst.test`,
    workload: 'exchange',
    status,
    phaseText: null,
    progressCurrent: 0,
    progressTotal: null,
    bytesDone: 0,
    bytesTotal: null,
    deltaToken: null,
    checkpoint: null,
    attempts: 1,
    dispatchSeq: 1,
    errorClass: null,
    errorDetail: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    startedAt: null,
    completedAt: null,
    ...p,
  };
}

const USERS = [mu('done'), mu('broken'), mu('busy'), mu('idle')];
const JOBS: Job[] = [
  job('done', 'completed', { progressCurrent: 100, bytesDone: 1024 * 1024 }),
  job('done', 'completed', { workload: 'onedrive', progressCurrent: 50, bytesDone: 1024 * 1024 }),
  job('broken', 'completed', { progressCurrent: 10 }),
  job('broken', 'auth_expired', { workload: 'onedrive', errorClass: 'InvalidAuthenticationToken' }),
  job('busy', 'running', { progressCurrent: 5 }),
];

function report(id: string, w: Partial<PerUserReport['workloads'][number]> = {}): PerUserReport {
  return {
    migrationUserId: id,
    sourceEmail: `${id}@src.test`,
    targetUpn: `${id}@dst.test`,
    workloads: [
      {
        workload: 'exchange',
        status: 'completed',
        itemsSucceeded: 120,
        itemsSkipped: 0,
        itemsFailed: 0,
        bytes: 2048,
        durationSec: 90,
        deltaPasses: 1,
        ...w,
      },
    ],
  };
}

beforeEach(() => {
  vi.mocked(migrationUsers.list).mockResolvedValue(USERS);
  vi.mocked(jobs.list).mockResolvedValue(JOBS);
  vi.mocked(reports.get).mockImplementation(async (id) => report(id));
  vi.mocked(reports.exportCsv).mockResolvedValue(undefined);
});

describe('report roll-ups', () => {
  it('takes a user\'s worst job status', () => {
    expect(worstStatus([job('a', 'completed'), job('a', 'failed')])).toBe('failed');
    expect(worstStatus([job('a', 'completed'), job('a', 'paused')])).toBe('paused');
    expect(worstStatus([])).toBeNull();
  });

  it('maps worst status to an outcome like the Monitor does', () => {
    expect(outcomeFor('quota_exceeded')).toBe('failed');
    expect(outcomeFor('delta_pending')).toBe('in_progress');
    expect(outcomeFor('backing_off')).toBe('in_progress');
    expect(outcomeFor('completed')).toBe('completed');
    expect(outcomeFor(null)).toBe('not_started');
  });

  it('summarises users, items, volume and failure classes', () => {
    expect(summarize(USERS, JOBS)).toEqual({
      users: 4,
      completed: 1,
      failed: 1,
      inProgress: 1,
      items: 165,
      bytes: 2 * 1024 * 1024,
      errorClasses: [{ errorClass: 'InvalidAuthenticationToken', jobs: 1 }],
    });
  });
});

describe('Reports', () => {
  it('has an h1 matching the nav label', async () => {
    renderScreen(<MigrationReports />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Reports' })).toBeInTheDocument();
  });

  it('summarises outcomes above the split view', async () => {
    renderScreen(<MigrationReports />);
    const summary = await screen.findByRole('region', { name: 'Summary' });
    await waitFor(() => expect(within(summary).getByText('Completed').closest('.rp-stat')).toHaveTextContent('1of 4 users'));
    expect(within(summary).getByText('Failed').closest('.rp-stat')).toHaveTextContent('1of 4 users');
    expect(within(summary).getByText('In progress').closest('.rp-stat')).toHaveTextContent('1of 4 users');
    expect(within(summary).getByText('Items processed').closest('.rp-stat')).toHaveTextContent('165');
    expect(within(summary).getByText('Data moved').closest('.rp-stat')).toHaveTextContent('2.0 MB');
    expect(within(summary).getByText('InvalidAuthenticationToken')).toHaveClass('mono');
  });

  it('shows zero failures as neutral', async () => {
    vi.mocked(jobs.list).mockResolvedValue([job('done', 'completed')]);
    renderScreen(<MigrationReports />);
    const summary = await screen.findByRole('region', { name: 'Summary' });
    const failed = await within(summary).findByText('Failed');
    expect(failed.closest('.rp-stat')).toHaveAttribute('data-tone', 'neutral');
  });

  it('labels each user with their worst job status', async () => {
    renderScreen(<MigrationReports />);
    const list = await screen.findByRole('list', { name: 'Migration users' });
    await waitFor(() => expect(within(list).getByRole('button', { name: /broken@src\.test/ })).toHaveTextContent('Auth expired'));
    expect(within(list).getByRole('button', { name: /done@src\.test/ })).toHaveTextContent('Completed');
    expect(within(list).getByRole('button', { name: /busy@src\.test/ })).toHaveTextContent('Running');
    expect(within(list).getByRole('button', { name: /idle@src\.test/ })).toHaveTextContent('Not started');
  });

  it('filters the user list to failed or completed users', async () => {
    const user = userEvent.setup();
    renderScreen(<MigrationReports />);
    await user.click(await screen.findByRole('radio', { name: /Failed/ }));
    const list = screen.getByRole('list', { name: 'Migration users' });
    expect(within(list).getAllByRole('button').map((b) => b.title)).toEqual(['broken@src.test']);

    await user.click(screen.getByRole('radio', { name: /Completed/ }));
    expect(within(screen.getByRole('list', { name: 'Migration users' })).getAllByRole('button').map((b) => b.title)).toEqual([
      'done@src.test',
    ]);
  });

  it('reads the outcome filter from the URL', async () => {
    renderScreen(<MigrationReports />, { route: '/reports?show=failed' });
    const list = await screen.findByRole('list', { name: 'Migration users' });
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(1));
    expect(screen.getByRole('radio', { name: /Failed/ })).toBeChecked();
  });

  it('right-aligns numeric columns and keeps zero counts neutral', async () => {
    renderScreen(<MigrationReports />);
    const grid = await screen.findByRole('table', { name: 'Per-workload report for done@src.test' });
    const header = within(grid).getByRole('columnheader', { name: /Succeeded/ });
    expect(header).toHaveClass('col-end');
    const row = within(grid).getAllByRole('row')[1]!;
    const failedCell = within(row).getAllByRole('cell').find((c) => c.querySelector('.rp-count') && c.textContent === '0');
    expect(failedCell?.querySelector('.rp-count')).toHaveClass('rp-tone--neutral');
    expect(screen.getByText('0 failed').closest('.badge')).toHaveClass('badge--neutral');
    expect(screen.getByText('120 succeeded').closest('.badge')).toHaveClass('badge--success');
  });

  it('exports the selected user\'s report', async () => {
    const user = userEvent.setup();
    renderScreen(<MigrationReports />);
    await user.click(await screen.findByRole('button', { name: 'Export CSV' }));
    expect(reports.exportCsv).toHaveBeenCalledWith('done');
  });

  it('still lists users when jobs cannot be loaded', async () => {
    const { ApiError } = await import('../lib/api');
    vi.mocked(jobs.list).mockRejectedValue(new ApiError('network', 'offline', 0));
    renderScreen(<MigrationReports />);
    expect(await screen.findByText('Job outcomes unavailable')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Migration users' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /Failed/ })).not.toBeInTheDocument();
  });

  it('stacks via a layout class, not an inline grid', async () => {
    renderScreen(<MigrationReports />);
    await screen.findByRole('list', { name: 'Migration users' });
    const split = document.querySelector('.rp-split') as HTMLElement;
    expect(split).not.toBeNull();
    expect(split.getAttribute('style')).toBeNull();
  });
});
