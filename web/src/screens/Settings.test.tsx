import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  Settings,
  bytesToMbText,
  changedKeys,
  diffConfig,
  mbTextToBytes,
  validateConfigForm,
  type FormValues,
} from './Settings';
import { config, type AppConfig } from '../lib/api';
import { renderScreen } from '../test/utils';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  config: { get: vi.fn(), update: vi.fn() },
}));

const SERVER: AppConfig = {
  minPollIntervalSec: 30,
  perMailboxConcurrency: 2,
  perTenantConcurrency: 4,
  exchangeExportBatchSize: 20,
  onedriveUploadSessionThresholdBytes: 10 * 1_048_576,
  itemMaxRetries: 3,
  paused: false,
  auditRetentionDays: 90,
};

const FORM: FormValues = {
  minPollIntervalSec: '30',
  perMailboxConcurrency: '2',
  perTenantConcurrency: '4',
  exchangeExportBatchSize: '20',
  onedriveUploadSessionThresholdBytes: '10',
  itemMaxRetries: '3',
  auditRetentionDays: '90',
};

beforeEach(() => {
  vi.mocked(config.get).mockReset().mockResolvedValue(SERVER);
  vi.mocked(config.update).mockReset();
});

describe('OneDrive threshold in MB', () => {
  it('converts between MB and bytes', () => {
    expect(bytesToMbText(4_194_304)).toBe('4');
    expect(bytesToMbText(5_000_000)).toBe('4.77');
    expect(mbTextToBytes('4')).toBe(4_194_304);
    expect(mbTextToBytes('10.5')).toBe(11_010_048);
    expect(mbTextToBytes(' ')).toBeNaN();
  });

  it('sends the threshold in bytes', () => {
    expect(diffConfig(SERVER, { ...FORM, onedriveUploadSessionThresholdBytes: '32' })).toEqual({
      onedriveUploadSessionThresholdBytes: 33_554_432,
    });
  });

  it("keeps the Worker's 1–256 MB bounds", () => {
    expect(validateConfigForm({ ...FORM, onedriveUploadSessionThresholdBytes: '1' })).toEqual({});
    expect(validateConfigForm({ ...FORM, onedriveUploadSessionThresholdBytes: '256' })).toEqual({});
    expect(validateConfigForm({ ...FORM, onedriveUploadSessionThresholdBytes: '0.5' })).toHaveProperty(
      'onedriveUploadSessionThresholdBytes',
      'Must be between 1 and 256 MB.',
    );
    expect(validateConfigForm({ ...FORM, onedriveUploadSessionThresholdBytes: '257' })).toHaveProperty(
      'onedriveUploadSessionThresholdBytes',
    );
  });

  it('does not count an untouched non-whole-MB value as a change', () => {
    const odd = { ...SERVER, onedriveUploadSessionThresholdBytes: 5_000_000 };
    const form = { ...FORM, onedriveUploadSessionThresholdBytes: '4.77' };
    expect(changedKeys(odd, form)).toEqual([]);
    expect(diffConfig(odd, form)).toEqual({});
  });
});

describe('Settings screen', () => {
  it('shows the sticky save bar only when there are unsaved changes, and Discard resets', async () => {
    const user = userEvent.setup();
    renderScreen(<Settings />);
    const poll = await screen.findByLabelText(/Minimum poll interval/);
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();

    await user.clear(poll);
    await user.type(poll, '60');
    await user.clear(screen.getByLabelText(/Per-mailbox concurrency/));
    await user.type(screen.getByLabelText(/Per-mailbox concurrency/), '3');
    const bar = screen.getByRole('region', { name: 'Unsaved changes' });
    expect(bar).toHaveTextContent('2 unsaved changes');

    await user.click(within(bar).getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();
    expect(poll).toHaveValue(30);
  });

  it('saves only the changed fields, converting MB to bytes', async () => {
    const user = userEvent.setup();
    vi.mocked(config.update).mockImplementation(async (patch) => ({ ...SERVER, ...patch }));
    renderScreen(<Settings />);
    const mb = await screen.findByLabelText(/OneDrive upload-session threshold \(MB\)/);
    expect(mb).toHaveValue(10);
    await user.clear(mb);
    await user.type(mb, '20');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(config.update).toHaveBeenCalledWith({ onedriveUploadSessionThresholdBytes: 20_971_520 }),
    );
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull());
  });

  it('lists invalid fields as links in an assertive summary and focuses the first one', async () => {
    const user = userEvent.setup();
    renderScreen(<Settings />);
    const poll = await screen.findByLabelText(/Minimum poll interval/);
    const retries = screen.getByLabelText(/Item retry budget/);
    await user.clear(retries);
    await user.type(retries, '99');
    await user.clear(poll);
    await user.type(poll, '5');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    const title = await screen.findByText('Fix 2 fields before saving');
    const summary = title.closest<HTMLElement>('[role="alert"]')!;
    expect(summary).toHaveClass('banner--error');
    const links = within(summary).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '#setting-itemMaxRetries',
      '#setting-minPollIntervalSec',
    ]);
    // Focus goes to the first invalid field in the form.
    await waitFor(() => expect(retries).toHaveFocus());
    expect(config.update).not.toHaveBeenCalled();

    await user.click(within(summary).getByRole('link', { name: 'Minimum poll interval (seconds)' }));
    expect(poll).toHaveFocus();
  });

  it('shows the Cf-Access mechanism as plain text, not a status badge', async () => {
    renderScreen(<Settings />);
    const dd = await screen.findByText(/Cloudflare Access service token \(Cf-Access headers\)/);
    expect(dd.tagName).toBe('DD');
    expect(dd.querySelector('.badge')).toBeNull();
  });

  it('guards against leaving with unsaved changes', async () => {
    const user = userEvent.setup();
    renderScreen(<Settings />);
    const poll = await screen.findByLabelText(/Minimum poll interval/);
    await user.clear(poll);
    await user.type(poll, '45');
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });
});
