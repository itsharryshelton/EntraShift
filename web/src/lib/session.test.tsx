import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { SessionProvider, useSession } from './session';
import { API_EVENTS, ApiError, getMe } from './api';

vi.mock('./api', async (orig) => ({
  ...(await orig<typeof import('./api')>()),
  getMe: vi.fn(),
}));

function Probe() {
  const { state } = useSession();
  return (
    <span data-testid="state">
      {state.status}
      {state.status === 'unauthenticated' && state.expired ? ':expired' : ''}
    </span>
  );
}

const ME = { upn: 'e@m.t', displayName: 'E', groupOk: true, csrfToken: 't' };

describe('SessionProvider', () => {
  it('is authenticated when /api/me succeeds', async () => {
    vi.mocked(getMe).mockResolvedValue(ME);
    render(<SessionProvider><Probe /></SessionProvider>);
    expect(await screen.findByText('authenticated')).toBeInTheDocument();
  });

  it('shows access denied (not a sign-in loop) when /api/me is 403 forbidden', async () => {
    vi.mocked(getMe).mockRejectedValue(new ApiError('forbidden', 'not in group', 403));
    render(<SessionProvider><Probe /></SessionProvider>);
    expect(await screen.findByText('forbidden')).toBeInTheDocument();
  });

  it('reports an unreachable control plane as an error, not as signed out', async () => {
    vi.mocked(getMe).mockRejectedValue(new ApiError('network', 'down', 0));
    render(<SessionProvider><Probe /></SessionProvider>);
    expect(await screen.findByText('error')).toBeInTheDocument();
  });

  it('marks the session expired when a request gets 401 mid-use', async () => {
    vi.mocked(getMe).mockResolvedValue(ME);
    render(<SessionProvider><Probe /></SessionProvider>);
    await screen.findByText('authenticated');
    act(() => {
      window.dispatchEvent(new CustomEvent(API_EVENTS.unauthorized));
    });
    expect(screen.getByTestId('state')).toHaveTextContent('unauthenticated:expired');
  });

  it('switches to forbidden when any request reports the account lost access', async () => {
    vi.mocked(getMe).mockResolvedValue(ME);
    render(<SessionProvider><Probe /></SessionProvider>);
    await screen.findByText('authenticated');
    act(() => {
      window.dispatchEvent(new CustomEvent(API_EVENTS.forbidden));
    });
    expect(screen.getByTestId('state')).toHaveTextContent('forbidden');
  });
});
