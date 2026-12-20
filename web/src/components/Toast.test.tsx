import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import {
  AUTO_DISMISS_MS,
  EXIT_MS,
  MAX_TOASTS,
  ToastProvider,
  useToast,
  type ToastApi,
} from './Toast';

let api!: ToastApi;
function Capture() {
  api = useToast();
  return null;
}

function setup(extra?: React.ReactNode) {
  render(
    <ToastProvider>
      <Capture />
      {extra}
    </ToastProvider>,
  );
}

const toasts = () => Array.from(document.querySelectorAll('.toast:not(.toast--leaving)'));
const visible = (text: string) => toasts().some((t) => t.textContent?.includes(text));
const exit = () =>
  act(() => {
    vi.advanceTimersByTime(EXIT_MS);
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('Toast', () => {
  it('lives in a named region and announces only the text (no buttons in live regions)', () => {
    setup();
    act(() => {
      api.success('Saved.');
      api.error('Rotation failed.', 'Error title');
    });
    expect(screen.getByRole('region', { name: 'Notifications' })).toBeInTheDocument();
    const status = screen.getByRole('status');
    const alert = screen.getByRole('alert');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    expect(status).toHaveTextContent('Success: Saved.');
    expect(alert).toHaveTextContent('Error: Error title. Rotation failed.');
    expect(within(status).queryByRole('button')).toBeNull();
    expect(within(alert).queryByRole('button')).toBeNull();
  });

  it('renders outside the app root', () => {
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

  it('auto-dismisses success/info after 5s (after the exit animation) but never errors', () => {
    setup();
    act(() => {
      api.info('FYI');
      api.error('Broken');
    });
    act(() => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS);
    });
    expect(visible('FYI')).toBe(false);
    expect(screen.getByText('FYI', { selector: '.toast__msg' })).toBeInTheDocument(); // still fading
    exit();
    expect(screen.queryByText('FYI', { selector: '.toast__msg' })).not.toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(visible('Broken')).toBe(true);
  });

  it('pauses the timer while hovered (WCAG 2.2.1)', () => {
    setup();
    act(() => api.success('Hold on'));
    const toast = document.querySelector('.toast')!;
    fireEvent.mouseEnter(toast);
    act(() => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS * 2);
    });
    expect(visible('Hold on')).toBe(true);
    fireEvent.mouseLeave(toast);
    act(() => {
      vi.advanceTimersByTime(AUTO_DISMISS_MS + EXIT_MS);
    });
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('dismisses on the close button', () => {
    setup();
    act(() => api.error('Needs a click'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(visible('Needs a click')).toBe(false);
    exit();
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('moves focus to the next toast, then back to where it came from', () => {
    setup(<button>Save settings</button>);
    const origin = screen.getByRole('button', { name: 'Save settings' });
    origin.focus();
    act(() => {
      api.error('First');
      api.error('Second');
    });
    const [firstClose, secondClose] = screen.getAllByRole('button', { name: 'Dismiss notification' });
    act(() => firstClose!.focus());

    fireEvent.click(firstClose!);
    expect(secondClose).toHaveFocus();
    exit();

    fireEvent.click(secondClose!);
    expect(origin).toHaveFocus();
    exit();
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('collapses duplicates and caps the stack', () => {
    setup();
    act(() => {
      api.error('Same');
      api.error('Same');
    });
    expect(toasts()).toHaveLength(1);
    act(() => {
      for (let i = 0; i < MAX_TOASTS + 3; i++) api.error(`E${i}`);
    });
    expect(document.querySelectorAll('.toast')).toHaveLength(MAX_TOASTS);
  });
});
