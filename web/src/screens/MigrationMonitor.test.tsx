/**
 * Migration Monitor: the job grid, progress tones, bulk actions (including
 * partial failure), the "Needs attention" grouping, the screen-reader poll
 * diff and client-side pagination.
 */
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MigrationMonitor } from './MigrationMonitor';
import {
  attentionGroups,
  describeStatusChanges,
  pageSlice,
  progressText,
  runBulk,
  snapshot,
} from './monitor/jobModel';
import { ApiError, config, jobs } from '../lib/api';
import type { AppConfig } from '../lib/api';
import { renderScreen } from '../test/utils';
import type { Job } from '@shared/contracts';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  jobs: { list: vi.fn(), create: vi.fn(), get: vi.fn(), cancel: vi.fn(), retry: vi.fn(), delta: vi.fn() },
  config: { get: vi.fn(), update: vi.fn() },
}));

function job(p: Partial<Job> & { id: string; status: Job['status'] }): Job {
  return {
    migrationUserId: `mu-${p.id}`,
    sourceEmail: `${p.id}@src.test`,
    targetUpn: `${p.id}@dst.test`,
    workload: 'exchange',
    phaseText: null,
    progressCurrent: 0,
    progressTotal: null,
    bytesDone: 0,
    bytesTotal: null,
    deltaToken: null,
    checkpoint: null,
    attempts: 0,
    dispatchSeq: 1,
    errorClass: null,
    errorDetail: null,
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    startedAt: null,
    completedAt: null,
    ...p,
  };
}

function setup(list: Job[], route = '/monitor?view=all') {
  vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
  vi.mocked(jobs.list).mockResolvedValue(list);
  const user = userEvent.setup();
  const utils = renderScreen(<MigrationMonitor />, { route });
  return { user, ...utils };
}

const GB = 1024 ** 3;

describe('Migration Monitor grid', () => {
  it('renders one dense row per job with user, workload, status, progress and phase', async () => {
    setup([
      job({
        id: 'ann',
        status: 'running',
        progressCurrent: 42,
        progressTotal: 100,
        bytesDone: 1.2 * GB,
        bytesTotal: 4.5 * GB,
        phaseText: 'Migrating Inbox',
      }),
      job({ id: 'bob', status: 'queued', workload: 'onedrive' }),
    ]);
    const table = await screen.findByRole('table', { name: 'Migration jobs' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3); // header + 2 jobs
    expect(screen.getByRole('heading', { level: 1, name: 'Migration Monitor' })).toBeInTheDocument();

    const ann = rows.find((r) => within(r).queryByText('ann@src.test'))!;
    expect(within(ann).getByText('ann@dst.test')).toBeInTheDocument();
    // Emails are Inter (C14): never in a mono cell.
    expect(within(ann).getByText('ann@src.test').closest('.mono')).toBeNull();
    expect(within(ann).getByText('Exchange')).toBeInTheDocument();
    expect(within(ann).getByText('Running')).toBeInTheDocument();
    expect(within(ann).getByText('42% · 1.2/4.5 GB')).toBeInTheDocument();
    expect(within(ann).getByText('Migrating Inbox')).toHaveAttribute('title', 'Migrating Inbox');
    expect(within(ann).getByRole('button', { name: 'Cancel exchange job for ann@src.test' })).toHaveClass(
      'btn--danger-ghost',
    );
    // Fallback phase copy when the engine has not written one.
    const bob = rows.find((r) => within(r).queryByText('bob@src.test'))!;
    expect(within(bob).getByText('Waiting to start')).toBeInTheDocument();
    expect(within(bob).getByText('OneDrive')).toBeInTheDocument();
  });

  it('marks the search for the "/" shortcut and keeps the new copy', async () => {
    setup([job({ id: 'a', status: 'running' })]);
    expect(await screen.findByRole('searchbox', { name: /Filter jobs/ })).toHaveAttribute('data-page-search');
    expect(screen.getByText(/Live status for every migration job/)).toBeInTheDocument();
    expect(screen.queryByText(/D1/)).not.toBeInTheDocument();
  });

  it('colours each progress bar by job state', async () => {
    setup([
      job({ id: 'run', status: 'running', progressCurrent: 5, progressTotal: 10 }),
      job({ id: 'que', status: 'queued' }),
      job({ id: 'done', status: 'completed' }),
      job({ id: 'slow', status: 'backing_off', progressCurrent: 3, progressTotal: 10 }),
      job({ id: 'bad', status: 'failed', progressCurrent: 7, progressTotal: 10 }),
      job({ id: 'stop', status: 'cancelled' }),
    ]);
    await screen.findByRole('table', { name: 'Migration jobs' });
    const tone = (id: string) =>
      screen.getByRole('progressbar', { name: `exchange migration for ${id}@src.test` }).closest('.progress');
    expect(tone('run')).toHaveClass('progress--active');
    expect(tone('que')).toHaveClass('progress--idle');
    expect(tone('done')).toHaveClass('progress--success');
    expect(tone('slow')).toHaveClass('progress--warning');
    expect(tone('bad')).toHaveClass('progress--error');
    expect(tone('stop')).toHaveClass('progress--neutral');
    // A failed bar stays frozen at its last value.
    expect(screen.getByRole('progressbar', { name: 'exchange migration for bad@src.test' })).toHaveAttribute(
      'value',
      '70',
    );
  });

  it('shows "Delta ready" as a neutral label on completed jobs with a delta token', async () => {
    setup([job({ id: 'd', status: 'completed', deltaToken: 'tok' }), job({ id: 'e', status: 'completed' })]);
    const badge = await screen.findByText('Delta ready');
    expect(badge.closest('.badge')).toHaveClass('badge--neutral');
    expect(screen.getAllByText('Delta ready')).toHaveLength(1);
  });

  it('expands a row to show the error detail and what to do', async () => {
    const { user } = setup([
      job({ id: 'f', status: 'auth_expired', errorClass: 'token_invalid_client', errorDetail: 'AADSTS7000222: secret expired' }),
    ]);
    const toggle = await screen.findByRole('button', { name: 'Error details: exchange job for f@src.test' });
    expect(screen.queryByText('AADSTS7000222: secret expired')).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('AADSTS7000222: secret expired')).toBeInTheDocument();
    expect(screen.getAllByText(/Rotate it in Tenant Connections/).length).toBeGreaterThan(0);
  });

  it('asks before cancelling one job, with "Keep running" as the safe choice', async () => {
    const { user } = setup([job({ id: 'r', status: 'running' })]);
    await user.click(await screen.findByRole('button', { name: 'Cancel exchange job for r@src.test' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Keep running' }));
    expect(jobs.cancel).not.toHaveBeenCalled();
  });
});

describe('progressText', () => {
  it('formats percent and bytes compactly', () => {
    expect(progressText(job({ id: 'a', status: 'running', progressCurrent: 1, progressTotal: 4, bytesDone: GB / 2, bytesTotal: 2 * GB }))).toBe(
      '25% · 512.0 MB / 2.0 GB',
    );
    expect(progressText(job({ id: 'b', status: 'running', progressCurrent: 30 }))).toBe('30 items');
    expect(progressText(job({ id: 'c', status: 'queued' }))).toBe('');
  });
});

describe('Bulk actions', () => {
  it('retries the selected jobs and reports a partial failure per job', async () => {
    const list = [
      job({ id: 'f1', status: 'failed' }),
      job({ id: 'f2', status: 'failed' }),
      job({ id: 'f3', status: 'quota_exceeded' }),
      job({ id: 'run', status: 'running' }),
    ];
    const { user } = setup(list);
    vi.mocked(jobs.retry).mockImplementation(async (id) => {
      if (id === 'f2') throw new ApiError('conflict', 'Job is already running.', 409);
      return { ok: true };
    });

    await screen.findByRole('table', { name: 'Migration jobs' });
    for (const id of ['f1', 'f2', 'f3', 'run']) {
      await user.click(screen.getByRole('checkbox', { name: `Select exchange job for ${id}@src.test` }));
    }
    expect(screen.getByText('4 selected')).toBeInTheDocument();
    // Retry counts only retryable jobs; Cancel only jobs still in flight.
    expect(screen.getByRole('button', { name: 'Cancel selected (1)' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Retry selected (3)' }));

    const dialog = await screen.findByRole('dialog', { name: 'Retry selected jobs' });
    expect(within(dialog).getByText(/1 selected job can’t be retried/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Retry 3 jobs' }));

    expect(await screen.findByText('Retried 2 of 3 jobs')).toBeInTheDocument();
    expect(jobs.retry).toHaveBeenCalledTimes(3);
    expect(jobs.retry).not.toHaveBeenCalledWith('run');
    const failure = screen.getByText('f2@src.test', { selector: '.monitor-bulk-result__user' });
    expect(failure.closest('li')).toHaveTextContent('Job is already running.');
    // What failed stays selected so it can be retried again; what worked is cleared.
    expect(screen.getByRole('checkbox', { name: 'Select exchange job for f2@src.test' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select exchange job for f1@src.test' })).not.toBeChecked();
    await waitFor(() => expect(jobs.list).toHaveBeenCalledTimes(2));
  });

  it('cancels selected jobs behind a "Keep running" confirmation', async () => {
    const { user } = setup([job({ id: 'a', status: 'running' }), job({ id: 'b', status: 'queued' })]);
    vi.mocked(jobs.cancel).mockResolvedValue({ ok: true });
    await screen.findByRole('table', { name: 'Migration jobs' });
    await user.click(screen.getByRole('checkbox', { name: 'Select all rows' }));
    await user.click(screen.getByRole('button', { name: 'Cancel selected (2)' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Cancel selected jobs' });
    expect(within(dialog).getByRole('button', { name: 'Keep running' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel 2 jobs' }));
    expect(await screen.findByText('Cancellation requested for 2 jobs')).toBeInTheDocument();
    expect(jobs.cancel).toHaveBeenCalledWith('a');
    expect(jobs.cancel).toHaveBeenCalledWith('b');
  });

  it('keeps "Retry all failed" for failures only and stops early on an account-wide error', async () => {
    const { user } = setup([
      job({ id: 'f1', status: 'failed' }),
      job({ id: 'f2', status: 'failed' }),
      job({ id: 'f3', status: 'failed' }),
      job({ id: 'c', status: 'cancelled' }),
    ]);
    vi.mocked(jobs.retry)
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new ApiError('budget_exhausted', 'cap', 429));
    await user.click(await screen.findByRole('button', { name: 'Retry all failed (3)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Retry all failed jobs' });
    await user.click(within(dialog).getByRole('button', { name: 'Retry 3 jobs' }));
    expect(await screen.findByText('Retried 1 of 3 jobs')).toBeInTheDocument();
    expect(jobs.retry).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/Stopped early; 1 job not attempted/)).toBeInTheDocument();
  });

  it('runBulk collects item failures without throwing', async () => {
    const a = job({ id: 'a', status: 'failed' });
    const b = job({ id: 'b', status: 'failed' });
    const out = await runBulk('retry', [a, b], async (id) => {
      if (id === 'a') throw new ApiError('conflict', 'nope', 409);
    });
    expect(out.succeeded).toEqual([b]);
    expect(out.failed).toEqual([{ job: a, message: 'nope' }]);
    expect(out.skipped).toEqual([]);
  });
});

describe('Needs attention', () => {
  it('groups failures by state, credentials first, newest first', () => {
    const groups = attentionGroups([
      job({ id: 'x', status: 'failed' }),
      job({ id: 'y', status: 'auth_expired', updatedAt: '2026-12-20T01:00:00Z' }),
      job({ id: 'z', status: 'auth_expired', updatedAt: '2026-12-20T02:00:00Z' }),
      job({ id: 'r', status: 'running' }),
      job({ id: 'p', status: 'paused' }),
    ]);
    expect(groups.map((g) => [g.status, g.jobs.map((j) => j.id)])).toEqual([
      ['auth_expired', ['z', 'y']],
      ['failed', ['x']],
    ]);
  });

  it('shows one card instead of a banner per state, with the fix for each group', async () => {
    setup([
      job({ id: 'a1', status: 'auth_expired' }),
      job({ id: 'a2', status: 'auth_expired' }),
      job({ id: 'a3', status: 'auth_expired' }),
      job({ id: 'a4', status: 'auth_expired' }),
      job({ id: 'q', status: 'quota_exceeded' }),
      job({ id: 'slow', status: 'backing_off' }),
      job({ id: 'pz', status: 'paused' }),
    ]);
    const card = await screen.findByRole('region', { name: 'Needs attention (5)' });
    expect(within(card).getByRole('heading', { name: 'Auth expired · 4 jobs' })).toBeInTheDocument();
    expect(within(card).getByRole('heading', { name: 'Quota exceeded · 1 job' })).toBeInTheDocument();
    expect(within(card).getByText(/and 1 more/)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Tenant Connections' })).toHaveAttribute('href', '/tenants');
    // Throttled / paused are toolbar chips, not banners.
    expect(screen.getByText('1 throttled')).toBeInTheDocument();
    expect(screen.getByText('1 paused')).toBeInTheDocument();
    expect(screen.queryByText(/backing off on/)).not.toBeInTheDocument();
  });

  it('collapses after three groups', async () => {
    const { user } = setup([
      job({ id: 'a', status: 'auth_expired' }),
      job({ id: 'b', status: 'permission_revoked' }),
      job({ id: 'c', status: 'quota_exceeded' }),
      job({ id: 'd', status: 'failed' }),
    ]);
    const card = await screen.findByRole('region', { name: 'Needs attention (4)' });
    expect(within(card).getAllByRole('heading', { level: 3 })).toHaveLength(3);
    await user.click(within(card).getByRole('button', { name: 'Show 1 more' }));
    expect(within(card).getAllByRole('heading', { level: 3 })).toHaveLength(4);
  });

  it('retries one group from the card', async () => {
    const { user } = setup([job({ id: 'a', status: 'quota_exceeded' }), job({ id: 'b', status: 'failed' })]);
    vi.mocked(jobs.retry).mockResolvedValue({ ok: true });
    await user.click(await screen.findByRole('button', { name: 'Retry 1 job: Quota exceeded' }));
    const dialog = await screen.findByRole('dialog', { name: 'Retry “Quota exceeded” jobs' });
    await user.click(within(dialog).getByRole('button', { name: 'Retry 1 job' }));
    await waitFor(() => expect(jobs.retry).toHaveBeenCalledWith('a'));
    expect(jobs.retry).not.toHaveBeenCalledWith('b');
  });
});

describe('Screen-reader poll summary', () => {
  it('describes what changed between two polls in one sentence', () => {
    const before = snapshot([
      job({ id: 'a', status: 'running' }),
      job({ id: 'b', status: 'running' }),
      job({ id: 'c', status: 'running' }),
      job({ id: 'd', status: 'queued' }),
    ]);
    const after = [
      job({ id: 'a', status: 'completed' }),
      job({ id: 'b', status: 'completed' }),
      job({ id: 'c', status: 'failed' }),
      job({ id: 'd', status: 'queued' }),
      job({ id: 'e', status: 'queued' }), // new and not failed: not news
    ];
    expect(describeStatusChanges(before, after)).toBe('2 jobs completed, 1 failed since the last refresh.');
    expect(describeStatusChanges(null, after)).toBe('');
    expect(describeStatusChanges(snapshot(after), after)).toBe('');
    expect(describeStatusChanges(before, [job({ id: 'd', status: 'running' })])).toBe(
      '1 job started since the last refresh.',
    );
  });

  it('announces status changes after a refresh', async () => {
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(jobs.list)
      .mockResolvedValueOnce([job({ id: 'a', status: 'running' }), job({ id: 'b', status: 'running' })])
      .mockResolvedValue([job({ id: 'a', status: 'completed' }), job({ id: 'b', status: 'auth_expired' })]);
    const user = userEvent.setup();
    renderScreen(<MigrationMonitor />, { route: '/monitor?view=all' });
    await screen.findByRole('table', { name: 'Migration jobs' });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    const note = await screen.findByText('1 job completed, 1 failed since the last refresh.');
    expect(note).toHaveAttribute('aria-live', 'polite');
    expect(note).toHaveClass('sr-only');
  });
});

describe('Pagination', () => {
  const many = Array.from({ length: 120 }, (_, i) =>
    job({ id: `u${String(i).padStart(3, '0')}`, status: 'running', updatedAt: `2026-12-20T00:00:${String(59 - (i % 60)).padStart(2, '0')}Z` }),
  );

  it('slices pages and clamps out-of-range pages', () => {
    expect(pageSlice(many, 1)).toHaveLength(50);
    expect(pageSlice(many, 3)).toHaveLength(20);
    expect(pageSlice(many, 9)).toEqual(pageSlice(many, 3));
  });

  it('shows 50 rows per page and returns to page 1 when the filter changes', async () => {
    const { user } = setup(many);
    const table = await screen.findByRole('table', { name: 'Migration jobs' });
    expect(within(table).getAllByRole('checkbox', { name: /^Select exchange job/ })).toHaveLength(50);
    expect(screen.getByText('1–50 of 120')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('51–100 of 120')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('101–120 of 120')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(within(table).getAllByRole('checkbox', { name: /^Select exchange job/ })).toHaveLength(20);

    await user.type(screen.getByRole('searchbox', { name: /Filter jobs/ }), 'u0');
    expect(await screen.findByText('1–50 of 100')).toBeInTheDocument();
  });
});
