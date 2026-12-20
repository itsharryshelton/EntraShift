/**
 * Focused tests for screen-level logic: form validation, config diffing,
 * audit date ranges, monitor filtering, and the honest dashboard metric.
 */
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { validateConnectForm, ConsentChecklist, TenantConnections } from './TenantConnections';
import { diffConfig, validateConfigForm, presentKeys, FIELD_BOUNDS } from './Settings';
import { toAuditQuery } from './AuditLog';
import { RETRYABLE, jobInView, MigrationMonitor } from './MigrationMonitor';
import { Dashboard } from './Dashboard';
import { budget, config, jobs, metrics, tenants } from '../lib/api';
import { renderScreen } from '../test/utils';
import type { Job, ThroughputSeries } from '@shared/contracts';
import type { AppConfig } from '../lib/api';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  jobs: { list: vi.fn(), create: vi.fn(), get: vi.fn(), cancel: vi.fn(), retry: vi.fn(), delta: vi.fn() },
  tenants: { list: vi.fn(), create: vi.fn(), test: vi.fn(), rotateSecret: vi.fn(), disconnect: vi.fn() },
  budget: { get: vi.fn() },
  config: { get: vi.fn(), update: vi.fn() },
  metrics: { throughput: vi.fn() },
}));

const GUID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const GUID2 = '0b3c2f9e-1111-4a2b-9c3d-123456789abc';

describe('validateConnectForm', () => {
  it('rejects non-GUID tenant/client IDs, including 36 dashes', () => {
    const e = validateConnectForm({ tenantId: '-'.repeat(36), clientId: 'abc', clientSecret: 'x'.repeat(20), secretExpiry: '' });
    expect(e.tenantId).toBeDefined();
    expect(e.clientId).toBeDefined();
  });
  it('catches the common copy-paste mistakes', () => {
    const e = validateConnectForm({ tenantId: GUID, clientId: GUID, clientSecret: GUID2, secretExpiry: '2000-01-01' });
    expect(e.clientId).toMatch(/same as the tenant ID/);
    expect(e.clientSecret).toMatch(/secret ID/);
    expect(e.secretExpiry).toMatch(/past/);
  });
  it('accepts a valid form', () => {
    expect(
      validateConnectForm({ tenantId: GUID, clientId: GUID2, clientSecret: 'Abc8Q~secretvalue', secretExpiry: '' }),
    ).toEqual({});
  });
});

describe('Tenant connection test result', () => {
  const failed = (errorCode: 'token_invalid_client' | 'token_error', message: string) => ({
    tokenAcquired: false,
    tenantId: GUID,
    scopes: [{ scope: 'User.Read.All', granted: false }],
    missingConsents: ['User.Read.All'],
    errorCode,
    message,
  });

  it('tells the engineer to rotate a rejected secret, with a Rotate action', async () => {
    const onRotate = vi.fn();
    renderScreen(<ConsentChecklist result={failed('token_invalid_client', 'AADSTS7000222: expired')} onRotate={onRotate} />);
    expect(screen.getByText(/Client secret rejected/)).toBeInTheDocument();
    expect(screen.getByText(/AADSTS7000222/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Rotate secret' }));
    expect(onRotate).toHaveBeenCalledOnce();
  });

  it('presents a transient failure as temporary, without asking for rotation', () => {
    renderScreen(<ConsentChecklist result={failed('token_error', 'identity provider unreachable')} />);
    expect(screen.getByText(/looks temporary/)).toBeInTheDocument();
    expect(screen.queryByText(/Client secret rejected/)).not.toBeInTheDocument();
  });

  it('opens the rotate dialog from a failed test on the Tenant Connections screen', async () => {
    vi.mocked(tenants.list).mockResolvedValue([
      {
        id: 't1',
        role: 'source',
        tenantId: GUID,
        clientId: GUID2,
        displayName: null,
        secretExpiry: null,
        status: 'error',
        lastTestedAt: null,
      },
    ]);
    vi.mocked(tenants.test).mockResolvedValue(failed('token_invalid_client', 'AADSTS7000215: invalid secret'));
    renderScreen(<TenantConnections />);
    await userEvent.click(await screen.findByRole('button', { name: 'Test' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Rotate secret' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

describe('Settings config diff', () => {
  const server: AppConfig = {
    minPollIntervalSec: 30,
    perMailboxConcurrency: 2,
    perTenantConcurrency: 4,
    exchangeExportBatchSize: 20,
    onedriveUploadSessionThresholdBytes: 4_194_304,
    itemMaxRetries: 3,
    paused: true,
    auditRetentionDays: 90,
  };
  const form = {
    minPollIntervalSec: '60',
    perMailboxConcurrency: '2',
    perTenantConcurrency: '4',
    exchangeExportBatchSize: '20',
    onedriveUploadSessionThresholdBytes: '4', // edited in MB (4 MB = 4,194,304 bytes)
    itemMaxRetries: '3',
    auditRetentionDays: '90',
  };

  it('sends only changed fields and never the governor-owned paused flag', () => {
    expect(diffConfig(server, form)).toEqual({ minPollIntervalSec: 60 });
  });

  it('validates against the Worker bounds', () => {
    const errors = validateConfigForm({ ...form, minPollIntervalSec: '10', exchangeExportBatchSize: '25', itemMaxRetries: '' });
    expect(Object.keys(errors).sort()).toEqual(['exchangeExportBatchSize', 'itemMaxRetries', 'minPollIntervalSec']);
  });

  it('holds audit retention to the Worker floor of 30 days (regression: the form allowed 1)', () => {
    expect(validateConfigForm({ ...form, auditRetentionDays: '29' })).toHaveProperty('auditRetentionDays');
    expect(validateConfigForm({ ...form, auditRetentionDays: '30' })).toEqual({});
    expect(FIELD_BOUNDS.auditRetentionDays).toEqual({ min: 30, max: 365 });
  });

  it('never invents fields the server did not return', () => {
    const { auditRetentionDays: _drop, ...noRetention } = server;
    void _drop;
    expect(presentKeys(noRetention)).not.toContain('auditRetentionDays');
    expect(diffConfig(noRetention, form)).toEqual({ minPollIntervalSec: 60 });
  });
});

describe('toAuditQuery', () => {
  it('makes the "To" day inclusive (regression: a bare date excluded that whole day)', () => {
    expect(toAuditQuery({ actor: ' a@b.c ', action: '', from: '2026-12-01', to: '2026-12-20' })).toEqual({
      actor: 'a@b.c',
      action: undefined,
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-20T23:59:59.999Z',
    });
  });
});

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

describe('Migration Monitor', () => {
  it('offers Retry wherever the Worker allows it (failures and cancelled)', () => {
    expect(RETRYABLE.has('cancelled')).toBe(true);
    expect(RETRYABLE.has('failed')).toBe(true);
    expect(RETRYABLE.has('completed')).toBe(false);
    expect(RETRYABLE.has('running')).toBe(false);
  });

  it('groups jobs into views', () => {
    expect(jobInView(job({ id: 'a', status: 'running' }), 'active')).toBe(true);
    expect(jobInView(job({ id: 'b', status: 'failed' }), 'active')).toBe(false);
    expect(jobInView(job({ id: 'b', status: 'failed' }), 'attention')).toBe(true);
    expect(jobInView(job({ id: 'c', status: 'backing_off' }), 'attention')).toBe(true);
    expect(jobInView(job({ id: 'd', status: 'completed' }), 'completed')).toBe(true);
  });

  it('refreshes right after an action and offers Retry for cancelled jobs', async () => {
    const user = userEvent.setup();
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(jobs.list).mockResolvedValue([
      job({ id: 'failed1', status: 'failed', errorClass: 'graph_5xx' }),
      job({ id: 'cancelled1', status: 'cancelled' }),
    ]);
    vi.mocked(jobs.retry).mockResolvedValue({ ok: true });
    renderScreen(<MigrationMonitor />, { route: '/monitor?view=all' });

    const retry = await screen.findByRole('button', { name: 'Retry exchange job for failed1@src.test' });
    const retryCancelled = screen.getByRole('button', { name: 'Retry exchange job for cancelled1@src.test' });
    // Bulk retry counts failures only, never the deliberately cancelled job.
    expect(screen.getByRole('button', { name: /Retry all failed \(1\)/ })).toBeInTheDocument();
    expect(jobs.list).toHaveBeenCalledTimes(1);
    await user.click(retry);
    await waitFor(() => expect(jobs.retry).toHaveBeenCalledWith('failed1'));
    await waitFor(() => expect(jobs.list).toHaveBeenCalledTimes(2));
    await user.click(retryCancelled);
    await waitFor(() => expect(jobs.retry).toHaveBeenCalledWith('cancelled1'));
    expect(await screen.findByText(/resumes from its checkpoint/, { selector: '.toast__msg' })).toBeInTheDocument();
  });

  it('reads the view from the URL (shareable filters)', async () => {
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(jobs.list).mockResolvedValue([
      job({ id: 'run1', status: 'running' }),
      job({ id: 'done1', status: 'completed' }),
    ]);
    renderScreen(<MigrationMonitor />, { route: '/monitor?view=completed' });
    expect(await screen.findByText('done1@src.test')).toBeInTheDocument();
    expect(screen.queryByText('run1@src.test')).not.toBeInTheDocument();
  });
});

function series(window: '24h' | '7d', bytes: number[]): ThroughputSeries {
  const total = bytes.reduce((a, b) => a + b, 0);
  return {
    window,
    bucketSeconds: window === '24h' ? 3600 : 21_600,
    from: '2026-12-19T15:00:00Z',
    to: '2026-12-20T15:00:00Z',
    points: bytes.map((b, i) => ({ start: `2026-12-20T${String(i % 24).padStart(2, '0')}:00:00Z`, items: b ? 1 : 0, bytes: b })),
    totals: { items: bytes.filter(Boolean).length, bytes: total },
    byWorkload: { exchange: { items: 0, bytes: 0 }, onedrive: { items: bytes.filter(Boolean).length, bytes: total } },
  };
}

describe('Dashboard', () => {
  it('draws the real throughput series and switches window', async () => {
    const user = userEvent.setup();
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(tenants.list).mockResolvedValue([]);
    vi.mocked(budget.get).mockReturnValue(new Promise(() => undefined));
    vi.mocked(jobs.list).mockResolvedValue([job({ id: 'a', status: 'running', bytesDone: 1024 ** 2 })]);
    vi.mocked(metrics.throughput).mockImplementation(async (w) =>
      w === '24h' ? series('24h', [...Array(23).fill(0), 1024 ** 2]) : series('7d', Array(28).fill(1024)),
    );
    renderScreen(<Dashboard />);
    const chart = await screen.findByRole('img', { name: /Bytes migrated per hour, last 24 hours: 1\.0 MB in total/ });
    expect(chart.querySelectorAll('path')).toHaveLength(2);
    expect(screen.getByText(/1 item in the last 24 hours/)).toBeInTheDocument();
    expect(metrics.throughput).toHaveBeenCalledWith('24h', expect.anything());

    await user.click(screen.getByRole('radio', { name: '7d' }));
    expect(await screen.findByRole('img', { name: /per 6 hours, last 7 days/ })).toBeInTheDocument();
    expect(metrics.throughput).toHaveBeenLastCalledWith('7d', expect.anything());
  });

  it('says so when no data moved, and offers a retry when the trend fails', async () => {
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(tenants.list).mockResolvedValue([]);
    vi.mocked(budget.get).mockReturnValue(new Promise(() => undefined));
    vi.mocked(jobs.list).mockResolvedValue([]);
    vi.mocked(metrics.throughput).mockResolvedValueOnce(series('24h', Array(24).fill(0)));
    const { unmount } = renderScreen(<Dashboard />);
    expect(await screen.findByText('No data moved in the last 24 hours.')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /Bytes migrated/ })).not.toBeInTheDocument();
    unmount();

    vi.mocked(metrics.throughput).mockRejectedValueOnce(new Error('boom')).mockResolvedValue(series('24h', [0, 5]));
    renderScreen(<Dashboard />);
    expect(await screen.findByText(/throughput trend is unavailable/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('img', { name: /Bytes migrated/ })).toBeInTheDocument();
  });

  it('shows real data moved and no synthetic throughput chart', async () => {
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(tenants.list).mockResolvedValue([]);
    vi.mocked(budget.get).mockResolvedValue({
      day: '2026-12-20',
      workers: { used: 10, limit: 100_000 },
      d1Writes: { used: 90_000, limit: 100_000 },
      queueOps: { used: 1, limit: 10_000 },
      degraded: false,
    });
    vi.mocked(jobs.list).mockResolvedValue([
      job({ id: 'a', status: 'running', bytesDone: 1024 ** 3 }),
      job({ id: 'b', status: 'failed', bytesDone: 1024 ** 3 }),
    ]);
    vi.mocked(metrics.throughput).mockResolvedValue(series('24h', Array(24).fill(0)));
    renderScreen(<Dashboard />);
    expect(await screen.findByText('2.0 GB')).toBeInTheDocument();
    expect(await screen.findByText('No data moved in the last 24 hours.')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /Bytes migrated/i })).not.toBeInTheDocument();
    expect(screen.getByRole('meter', { name: 'Database writes used today' })).toHaveAttribute('aria-valuenow', '90000');
    expect(screen.getByText('b@src.test')).toBeInTheDocument();
  });

  it('never shows tenants as disconnected while their state is unknown', async () => {
    vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
    vi.mocked(tenants.list).mockReturnValue(new Promise(() => undefined));
    vi.mocked(budget.get).mockReturnValue(new Promise(() => undefined));
    vi.mocked(jobs.list).mockReturnValue(new Promise(() => undefined));
    vi.mocked(metrics.throughput).mockReturnValue(new Promise(() => undefined));
    renderScreen(<Dashboard />);
    expect(screen.queryByRole('link', { name: 'Connect' })).not.toBeInTheDocument();
    expect(screen.getAllByText(/Loading .* connection/)).toHaveLength(2);
  });
});
