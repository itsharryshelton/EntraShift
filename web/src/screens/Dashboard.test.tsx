/**
 * Dashboard: throughput headline, Recent errors links into the Monitor, the
 * compact "No failures" line, tenant names and calm throttling copy.
 */
import { describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { Dashboard, monitorLinkFor, throughputHeadline } from './Dashboard';
import { budget, config, jobs, metrics, tenants } from '../lib/api';
import type { AppConfig, TenantSummary } from '../lib/api';
import { renderScreen } from '../test/utils';
import type { Job, ThroughputSeries } from '@shared/contracts';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  jobs: { list: vi.fn(), create: vi.fn(), get: vi.fn(), cancel: vi.fn(), retry: vi.fn(), delta: vi.fn() },
  tenants: { list: vi.fn(), create: vi.fn(), test: vi.fn(), rotateSecret: vi.fn(), disconnect: vi.fn() },
  budget: { get: vi.fn() },
  config: { get: vi.fn(), update: vi.fn() },
  metrics: { throughput: vi.fn() },
}));

const MB = 1024 ** 2;
const GB = 1024 ** 3;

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

function tenant(role: TenantSummary['role'], displayName: string | null): TenantSummary {
  return {
    id: role,
    role,
    tenantId: role === 'source' ? '72f988bf-86f1-41af-91ab-2d7cd011db47' : '0b3c2f9e-1111-4a2b-9c3d-123456789abc',
    clientId: '11111111-2222-3333-4444-555555555555',
    displayName,
    secretExpiry: null,
    status: 'connected',
    lastTestedAt: null,
  };
}

function setup({
  jobList = [] as Job[],
  tenantList = [] as TenantSummary[],
  trend = series('24h', Array(24).fill(0)),
} = {}) {
  vi.mocked(config.get).mockResolvedValue({ minPollIntervalSec: 30 } as AppConfig);
  vi.mocked(tenants.list).mockResolvedValue(tenantList);
  vi.mocked(budget.get).mockReturnValue(new Promise(() => undefined));
  vi.mocked(jobs.list).mockResolvedValue(jobList);
  vi.mocked(metrics.throughput).mockResolvedValue(trend);
  return renderScreen(<Dashboard />);
}

describe('throughputHeadline', () => {
  it('states the hourly peak and the window total', () => {
    expect(throughputHeadline(series('24h', [0, 512 * MB, 2 * GB, GB]))).toBe('2.0 GB/h peak · 3.5 GB in 24h');
    // 7-day buckets are six hours: the peak is still per hour.
    expect(throughputHeadline(series('7d', [6 * GB, 0]))).toBe('1.0 GB/h peak · 6.0 GB in 7d');
  });
});

describe('Dashboard', () => {
  it('gives throughput its own card with a headline, the window switch and the time range', async () => {
    setup({ trend: series('24h', [...Array(22).fill(0), GB, 2 * GB]) });
    const card = await screen.findByRole('region', { name: 'Throughput' });
    expect(await within(card).findByText('2.0 GB/h peak · 3.0 GB in 24h')).toBeInTheDocument();
    expect(within(card).getByRole('radio', { name: '24h' })).toBeChecked();
    const times = card.querySelectorAll('.card__subtitle time');
    expect([...times].map((t) => t.getAttribute('datetime'))).toEqual([
      '2026-12-19T15:00:00.000Z',
      '2026-12-20T15:00:00.000Z',
    ]);
    expect(within(card).getByText(/2 items in the last 24 hours/)).toBeInTheDocument();
  });

  it('links each recent error into the Monitor, filtered to that user', async () => {
    setup({
      jobList: [
        job({ id: 'ann', status: 'auth_expired', errorClass: 'token_invalid_client', updatedAt: '2026-12-20T02:00:00Z' }),
        job({ id: 'bob+x', status: 'failed', workload: 'onedrive', updatedAt: '2026-12-20T01:00:00Z' }),
        job({ id: 'ok', status: 'running' }),
      ],
    });
    const card = await screen.findByRole('region', { name: 'Recent errors' });
    const ann = await within(card).findByRole('link', { name: 'ann@src.test' });
    expect(ann).toHaveAttribute('href', '/monitor?view=attention&q=ann%40src.test');
    expect(within(card).getByRole('link', { name: 'bob+x@src.test' })).toHaveAttribute(
      'href',
      '/monitor?view=attention&q=bob%2Bx%40src.test',
    );
    expect(within(card).getByRole('link', { name: 'Open Monitor' })).toHaveAttribute('href', '/monitor?view=attention');
    // Newest first; workloads are quiet static labels, not toggles.
    const rows = within(card).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('ann@src.test');
    expect(within(card).queryByRole('switch')).not.toBeInTheDocument();
    expect(within(rows[1]!).getByText('OneDrive')).toHaveClass('workload-label');
    expect(screen.queryByText('ok@src.test')).not.toBeInTheDocument();
  });

  it('round-trips the Monitor link parameters', () => {
    const url = new URL(monitorLinkFor({ sourceEmail: 'a b@c.test' }), 'https://x.test');
    expect(url.pathname).toBe('/monitor');
    expect(url.searchParams.get('view')).toBe('attention');
    expect(url.searchParams.get('q')).toBe('a b@c.test');
  });

  it('shows a compact "No failures" line when nothing has failed', async () => {
    setup({ jobList: [job({ id: 'a', status: 'running' }), job({ id: 'b', status: 'completed' })] });
    const line = await screen.findByRole('region', { name: 'No failures' });
    expect(line).toHaveTextContent('All 2 jobs are running cleanly or finished.');
    expect(screen.queryByRole('region', { name: 'Recent errors' })).not.toBeInTheDocument();
  });

  it('names the tenants and keeps infrastructure terms out of the copy', async () => {
    setup({
      tenantList: [tenant('source', 'Contoso Ltd'), tenant('destination', 'Fabrikam Inc')],
      jobList: [job({ id: 'slow', status: 'backing_off' }), job({ id: 'p', status: 'paused' })],
    });
    expect(await screen.findByRole('heading', { name: /Source · Contoso Ltd/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Destination · Fabrikam Inc/ })).toBeInTheDocument();
    expect(screen.getByText(/Migrating/)).toHaveTextContent('Migrating Contoso Ltd to Fabrikam Inc');
    // Throttling is a calm note on the tile, not a banner.
    const note = await screen.findByRole('link', { name: /1 slowed by Microsoft 365 · 1 paused for the daily limit/ });
    expect(note).toHaveAttribute('href', '/monitor?view=attention');
    expect(document.querySelector('.banner')).toBeNull();
    expect(document.body).not.toHaveTextContent(/\bD1\b|control plane|Cloudflare/);
  });
});
