import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { AUTO_DISMISS_MS, MAX_TOASTS, ToastProvider, useToast, type ToastApi } from './Toast';

let api!: ToastApi;
function Capture() {
  api = useToast();
  return null;
}

function setup() {
  render(
    <ToastProvider>
      <Capture />
    </ToastProvider>,
  );
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('Toast', () => {
  it('announces success politely and errors assertively', () => {
    setup();
    act(() => {
      api.success('Saved.');
      api.error('Rotation failed.', 'Error title');
    });
    const status = screen.getByRole('status');
    const alert = screen.getByRole('alert');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    expect(within(status).getByText('Saved.')).toBeInTheDocument();
    expect(within(alert).getByText('Rotation failed.')).toBeInTheDocument();
  });

  it('renders its live regions outside the app root (so an inert root does not silence them)', () => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    render(
      <ToastProvider>
        <Capture />
      </ToastProvider>,
      { container: root },
    );
    expect(root.contains(screen.getByRole('status'))).toBe(false);
  });

  it('auto-dismisses success/info after 5s but never errors', () => {
    setup();
    act(() => {
      api.info('FYI');
      api.error('Broken');
    });
    act(() => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS);
    });
    expect(screen.queryByText('FYI')).not.toBeInTheDocument();
    expect(screen.getByText('Broken')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Broken')).toBeInTheDocument();
  });

  it('pauses the timer while hovered (WCAG 2.2.1)', () => {
    setup();
    act(() => api.success('Hold on'));
    const toast = screen.getByText('Hold on').closest('.toast')!;
    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS * 2);
    });
    expect(screen.getByText('Hold on')).toBeInTheDocument();
    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS);
    });
    expect(screen.queryByText('Hold on')).not.toBeInTheDocument();
  });

  it('dismisses on the close button', () => {
    setup();
    act(() => api.error('Needs a click'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.queryByText('Needs a click')).not.toBeInTheDocument();
  });

  it('collapses duplicates and caps the stack', () => {
    setup();
    act(() => {
      api.error('Same');
      api.error('Same');
    });
    expect(screen.getAllByText('Same')).toHaveLength(1);
    act(() => {
      for (let i = 0; i < MAX_TOASTS + 3; i++) api.error(`E${i}`);
    });
    expect(document.querySelectorAll('.toast')).toHaveLength(MAX_TOASTS);
  });
});
