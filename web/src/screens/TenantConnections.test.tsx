import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TenantConnections, disconnectPhrase } from './TenantConnections';
import { readCachedTest, writeCachedTest, isSupersededBy } from './tenants/testResultCache';
import { ApiError, tenants, type TenantSummary, type TenantTestResult } from '../lib/api';
import { renderScreen } from '../test/utils';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  tenants: { list: vi.fn(), create: vi.fn(), test: vi.fn(), rotateSecret: vi.fn(), disconnect: vi.fn() },
}));

const GUID = '72f988bf-86f1-41af-91ab-2d7cd011db47';
const GUID2 = '0b3c2f9e-1111-4a2b-9c3d-123456789abc';

const CONTOSO: TenantSummary = {
  id: 't1',
  role: 'source',
  tenantId: GUID,
  clientId: GUID2,
  displayName: 'Contoso Ltd',
  secretExpiry: null,
  status: 'connected',
  lastTestedAt: null,
};

const PASSED: TenantTestResult = {
  tokenAcquired: true,
  tenantId: GUID,
  scopes: [
    { scope: 'User.Read.All', granted: true },
    { scope: 'Mail.ReadWrite', granted: true },
  ],
  missingConsents: [],
};

beforeEach(() => {
  vi.mocked(tenants.list).mockReset().mockResolvedValue([CONTOSO]);
  vi.mocked(tenants.test).mockReset();
  vi.mocked(tenants.create).mockReset();
  vi.mocked(tenants.rotateSecret).mockReset();
  vi.mocked(tenants.disconnect).mockReset();
});

describe('Tenant Connections layout', () => {
  it('names the tenant first and offers Test, Rotate, then Disconnect (danger-ghost)', async () => {
    renderScreen(<TenantConnections />);
    expect(await screen.findByRole('heading', { level: 2, name: /Source · Contoso Ltd/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Tenant Connections' })).toBeInTheDocument();

    const card = screen.getByRole('region', { name: /Source · Contoso Ltd/ });
    const names = within(card)
      .getAllByRole('button')
      .map((b) => b.textContent?.trim());
    expect(names).toEqual(['Test', 'Rotate', 'Disconnect']);
    expect(within(card).getByRole('button', { name: 'Disconnect' })).toHaveClass('btn--danger-ghost');
  });

  it('shows the disconnected copy and a Connect action for a missing tenant', async () => {
    renderScreen(<TenantConnections />);
    expect(
      await screen.findByText(/No destination tenant connected\. Add the App Registration.s tenant ID, client ID and secret\./),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect destination tenant' })).toBeInTheDocument();
  });
});

describe('Disconnect confirmation', () => {
  it('asks for the display name, names the tenant, and offers "Keep connected"', async () => {
    const user = userEvent.setup();
    vi.mocked(tenants.disconnect).mockResolvedValue(undefined);
    renderScreen(<TenantConnections />);
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));

    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByText('Contoso Ltd', { selector: 'strong' })).toBeInTheDocument();
    expect(within(dialog).getByText(GUID)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Keep connected' })).toBeInTheDocument();

    const confirm = within(dialog).getByRole('button', { name: 'Disconnect tenant' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type .*Contoso Ltd.* to confirm/), 'Contoso Ltd');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(tenants.disconnect).toHaveBeenCalledWith('t1'));
  });

  it('falls back to the tenant GUID when there is no display name', () => {
    expect(disconnectPhrase({ displayName: null, tenantId: GUID })).toBe(GUID);
    expect(disconnectPhrase({ displayName: '  ', tenantId: GUID })).toBe(GUID);
    expect(disconnectPhrase({ displayName: ' Fabrikam ', tenantId: GUID })).toBe('Fabrikam');
  });

  it('reports a failed disconnect inside the dialog, not as a toast', async () => {
    const user = userEvent.setup();
    vi.mocked(tenants.disconnect).mockRejectedValue(new ApiError('internal', 'Database busy', 500));
    const { container } = renderScreen(<TenantConnections />);
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const dialog = screen.getByRole('alertdialog');
    await user.type(within(dialog).getByRole('textbox'), 'Contoso Ltd');
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect tenant' }));

    expect(await within(dialog).findByText(/Database busy/)).toBeInTheDocument();
    expect(container.querySelector('.toast__msg')).toBeNull();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });
});

describe('Connection test result cache', () => {
  it('keeps the per-scope result for the tab after leaving the screen', async () => {
    const user = userEvent.setup();
    vi.mocked(tenants.test).mockResolvedValue(PASSED);
    const first = renderScreen(<TenantConnections />);
    await user.click(await screen.findByRole('button', { name: 'Test' }));
    expect(await screen.findByText('Mail.ReadWrite')).toBeInTheDocument();
    expect(readCachedTest('t1')?.result).toEqual(PASSED);
    first.unmount();

    renderScreen(<TenantConnections />);
    expect(await screen.findByText('Mail.ReadWrite')).toBeInTheDocument();
    expect(screen.getByText(/in this tab/)).toBeInTheDocument();
  });

  it('says honestly that no per-scope detail is cached', async () => {
    vi.mocked(tenants.list).mockResolvedValue([{ ...CONTOSO, lastTestedAt: '2026-12-01T10:00:00Z' }]);
    renderScreen(<TenantConnections />);
    expect(await screen.findByText(/Run Test again to see it/)).toBeInTheDocument();
    expect(screen.getByText(/Last tested/, { selector: '.card__subtitle' })).toBeInTheDocument();
  });

  it('drops a cached result that a newer test elsewhere has superseded', () => {
    const entry = writeCachedTest('t9', PASSED, new Date('2026-12-01T10:00:00Z'));
    expect(isSupersededBy(entry, '2026-12-01T10:01:00Z')).toBe(false); // clock skew / our own reload
    expect(isSupersededBy(entry, '2026-12-01T11:00:00Z')).toBe(true);
    expect(isSupersededBy(entry, null)).toBe(false);
  });

  it('ignores a malformed cache entry', () => {
    sessionStorage.setItem('entrashift:tenant-test:bad', '{"result":{"tokenAcquired":"yes"}}');
    expect(readCachedTest('bad')).toBeNull();
  });
});

describe('Connect and Rotate forms', () => {
  it('moves focus to the first invalid field on a failed submit', async () => {
    const user = userEvent.setup();
    vi.mocked(tenants.list).mockResolvedValue([]);
    renderScreen(<TenantConnections />);
    await user.click(await screen.findByRole('button', { name: 'Connect source tenant' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), GUID);
    await user.click(within(dialog).getByRole('button', { name: 'Save connection' }));

    const clientId = within(dialog).getByLabelText(/Application \(client\) ID/);
    await waitFor(() => expect(clientId).toHaveFocus());
    expect(clientId).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByLabelText(/Directory \(tenant\) ID/)).toHaveAttribute('aria-invalid', 'false');
    expect(tenants.create).not.toHaveBeenCalled();
  });

  it('asks before discarding typed values', async () => {
    const user = userEvent.setup();
    vi.mocked(tenants.list).mockResolvedValue([]);
    renderScreen(<TenantConnections />);
    await user.click(await screen.findByRole('button', { name: 'Connect source tenant' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), 'abc');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(within(dialog).getByText(/You have unsaved changes/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows a save failure inside the Connect dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(tenants.list).mockResolvedValue([]);
    vi.mocked(tenants.create).mockRejectedValue(new ApiError('conflict', 'A source tenant is already connected', 409));
    const { container } = renderScreen(<TenantConnections />);
    await user.click(await screen.findByRole('button', { name: 'Connect source tenant' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Directory \(tenant\) ID/), GUID);
    await user.type(within(dialog).getByLabelText(/Application \(client\) ID/), GUID2);
    await user.type(within(dialog).getByLabelText(/Client secret value/), 'Abc8Q~secretvalue');
    await user.click(within(dialog).getByRole('button', { name: 'Save connection' }));
    expect(await within(dialog).findByText(/already connected/)).toBeInTheDocument();
    expect(container.querySelector('.toast__msg')).toBeNull();
  });

  it('forgets the cached test result after rotating the secret', async () => {
    const user = userEvent.setup();
    writeCachedTest('t1', PASSED);
    vi.mocked(tenants.rotateSecret).mockResolvedValue(CONTOSO);
    renderScreen(<TenantConnections />);
    expect(await screen.findByText('Mail.ReadWrite')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rotate' }));
    const dialog = screen.getByRole('dialog', { name: /Rotate secret · Contoso Ltd/ });
    await user.type(within(dialog).getByLabelText(/New client secret value/), 'Abc8Q~newsecret');
    await user.click(within(dialog).getByRole('button', { name: 'Rotate secret' }));
    await waitFor(() => expect(screen.queryByText('Mail.ReadWrite')).toBeNull());
    expect(readCachedTest('t1')).toBeNull();
  });
});
