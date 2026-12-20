import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SignIn } from './SignIn';
import { signInRedirect } from '../lib/api';
import { renderScreen } from '../test/utils';

vi.mock('../lib/api', async (orig) => ({
  ...(await orig<typeof import('../lib/api')>()),
  signInRedirect: vi.fn(),
}));

beforeEach(() => vi.mocked(signInRedirect).mockClear());

describe('SignIn', () => {
  it('offers a single Microsoft-branded button whose name is only its text', () => {
    const { container } = renderScreen(<SignIn />);
    const btn = screen.getByRole('button', { name: 'Sign in with Microsoft' });
    expect(btn).toHaveClass('ms-signin');
    // Four-square logo, decorative.
    const logo = btn.querySelector('svg');
    expect(logo).toHaveAttribute('aria-hidden', 'true');
    expect(logo?.querySelectorAll('rect')).toHaveLength(4);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    // No credential fields, ever.
    expect(container.querySelector('input')).toBeNull();
  });

  it('announces the product logo once (no extra named image beside the wordmark)', () => {
    const { container } = renderScreen(<SignIn />);
    expect(screen.queryByRole('img', { name: 'EntraShift' })).toBeNull();
    expect(container.querySelectorAll('svg:not([aria-hidden="true"])')).toHaveLength(0);
  });

  it('returns to the requested screen after sign-in (redirect_to) and ignores a double click', async () => {
    renderScreen(<SignIn expired />, { route: '/monitor?view=attention' });
    const btn = screen.getByRole('button', { name: 'Sign in with Microsoft' });
    await userEvent.click(btn);
    await userEvent.click(btn);
    expect(signInRedirect).toHaveBeenCalledTimes(1);
    expect(signInRedirect).toHaveBeenCalledWith('/monitor?view=attention');
    expect(btn).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps the session-expired and not-authorised states', () => {
    const { unmount } = renderScreen(<SignIn expired />);
    expect(screen.getByText('Session expired')).toBeInTheDocument();
    unmount();
    renderScreen(<SignIn forbidden expired />);
    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('Session expired')).toBeNull();
  });
});
