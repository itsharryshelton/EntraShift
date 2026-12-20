import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AuditLog, isSensitive } from './AuditLog';
import { audit } from '../lib/api';
import { renderScreen } from '../test/utils';
import type { AuditEntry } from '@shared/contracts';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  audit: { list: vi.fn(), exportCsv: vi.fn() },
}));

const entry = (id: string, action: AuditEntry['action'], actorUpn = 'ada@msp.test'): AuditEntry => ({
  id,
  actorUpn,
  action,
  target: null,
  detail: null,
  createdAt: '2026-12-20T09:15:00.000Z',
});

/** Queries scoped to the results grid (the Action <select> repeats the labels). */
const grid = () => within(screen.getByRole('table'));

const ROWS = [
  entry('a1', 'sign_in'),
  entry('a2', 'secret_rotate', 'bob@msp.test'),
  entry('a3', 'job_start'),
  entry('a4', 'password_csv_download'),
];

beforeEach(() => {
  vi.mocked(audit.list).mockReset().mockResolvedValue({ items: ROWS, cursor: 'next' });
});

describe('Audit Log', () => {
  it('shows sensitive actions as neutral badges with an icon, never red', async () => {
    renderScreen(<AuditLog />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Audit Log' })).toBeInTheDocument();
    const badge = (await waitFor(() => grid().getByText('secret rotate'))).closest('.badge')!;
    expect(badge).toHaveClass('badge--neutral');
    expect(badge.querySelector('svg')).not.toBeNull();
    expect(badge).toHaveTextContent('secret rotate, sensitive');
    const plain = grid().getByText('sign in').closest('.badge')!;
    expect(plain.querySelector('svg')).toBeNull();
    expect(document.querySelector('.badge--error, .badge--warning')).toBeNull();
    expect(isSensitive({ action: 'tenant_disconnect' })).toBe(true);
    expect(isSensitive({ action: 'job_retry' })).toBe(false);
  });

  it('filters the loaded rows to sensitive actions and says it only covers loaded rows', async () => {
    const user = userEvent.setup();
    renderScreen(<AuditLog />);
    await waitFor(() => grid().getByText('job start'));
    const chip = screen.getByRole('button', { name: 'Sensitive' });
    expect(chip).toHaveAttribute('aria-pressed', 'false');

    await user.click(chip);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(grid().queryByText('job start')).toBeNull();
    expect(grid().getByText('secret rotate')).toBeInTheDocument();
    expect(grid().getByText('password csv download')).toBeInTheDocument();
    expect(document.querySelector('.audit-subbar__note')).toHaveTextContent(
      '2 sensitive of 4 loaded entries. Only loaded entries are filtered: load more to look further back.',
    );
    // Client-side: no refetch.
    expect(audit.list).toHaveBeenCalledTimes(1);
  });

  it('reads the Sensitive filter from the URL', async () => {
    renderScreen(<AuditLog />, { route: '/audit?sensitive=1' });
    await waitFor(() => grid().getByText('secret rotate'));
    expect(grid().queryByText('sign in')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sensitive' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('filters by actor from a link-styled button and shows timestamps in <time>', async () => {
    const user = userEvent.setup();
    renderScreen(<AuditLog />);
    const btn = await screen.findByRole('button', { name: 'Filter by bob@msp.test' });
    expect(btn).toHaveClass('audit-actor');

    const time = screen.getAllByText('2026-12-20 09:15:00 UTC')[0]!;
    expect(time.tagName).toBe('TIME');
    expect(time).toHaveAttribute('dateTime', '2026-12-20T09:15:00.000Z');
    expect(time).toHaveClass('tabular-nums');

    await user.click(btn);
    await waitFor(() =>
      expect(audit.list).toHaveBeenLastCalledWith(expect.objectContaining({ actor: 'bob@msp.test' }), expect.anything()),
    );
    expect(screen.getByLabelText(/Actor UPN/)).toHaveValue('bob@msp.test');
  });

  it('marks the actor field as the page search and keeps the date-range error without layout hacks', async () => {
    const user = userEvent.setup();
    const { container } = renderScreen(<AuditLog />);
    const actor = await screen.findByLabelText(/Actor UPN/);
    expect(actor).toHaveAttribute('data-page-search');

    fireEvent.change(screen.getByLabelText('From (UTC)'), { target: { value: '2026-12-10' } });
    fireEvent.change(screen.getByLabelText('To (UTC, inclusive)'), { target: { value: '2026-12-01' } });
    expect(screen.getByLabelText('From (UTC)')).toHaveValue('2026-12-10');
    expect(screen.getByLabelText('To (UTC, inclusive)')).toHaveValue('2026-12-01');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByText(/must be on or before/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('From (UTC)')).toHaveFocus());
    const form = within(container).getByRole('form', { name: 'Audit log filters' });
    expect(form.querySelector('[style*="padding-bottom"]')).toBeNull();
  });

  it('keeps keyset paging', async () => {
    const user = userEvent.setup();
    vi.mocked(audit.list)
      .mockResolvedValueOnce({ items: ROWS, cursor: 'c1' })
      .mockResolvedValueOnce({ items: [entry('a5', 'audit_export')], cursor: null });
    renderScreen(<AuditLog />);
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => grid().getByText('audit export'));
    expect(audit.list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c1' }));
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});
