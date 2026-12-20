import { describe, expect, it, vi } from 'vitest';
import { StrictMode, useEffect, useState } from 'react';
import { render, screen, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmModal, Modal, useModalClose } from './Modal';

function Harness({
  dismissable = true,
  tickParent = false,
  dirty = false,
  error,
  onCloseSpy,
}: {
  dismissable?: boolean;
  tickParent?: boolean;
  dirty?: boolean;
  error?: string;
  onCloseSpy?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [, setTick] = useState(0);
  // Simulates a polling parent re-rendering with a fresh onClose every time.
  useEffect(() => {
    if (!tickParent || !open) return;
    const t = setInterval(() => setTick((n) => n + 1), 20);
    return () => clearInterval(t);
  }, [tickParent, open]);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <Modal
        open={open}
        onClose={() => {
          onCloseSpy?.();
          setOpen(false);
        }}
        title="Rotate secret"
        description="Re-entry is required."
        dismissable={dismissable}
        dirty={dirty}
        error={error}
        footer={<button>Save</button>}
      >
        <input aria-label="Secret" />
        <input aria-label="Expiry" />
      </Modal>
    </>
  );
}

const flushCloseEvent = () => act(async () => new Promise((r) => setTimeout(r, 0)));

describe('Modal', () => {
  it('opens a native modal <dialog>, labelled and described, without manual aria-modal', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByText('Open'));
    const dialog = screen.getByRole('dialog', { name: 'Rotate secret' });
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog).toHaveAttribute('open');
    expect(dialog).not.toHaveAttribute('aria-modal');
    expect(dialog).toHaveAccessibleDescription('Re-entry is required.');
    expect(dialog).toHaveAttribute('closedby', 'closerequest');
    expect(screen.getByRole('heading', { level: 1, name: 'Rotate secret' })).toBeInTheDocument();
  });

  it('moves focus to the first field (not the close button) and back to the trigger on Esc', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByText('Open');
    await user.click(trigger);
    expect(screen.getByLabelText('Secret')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes from the header close button', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness onCloseSpy={onClose} />);
    await user.click(screen.getByText('Open'));
    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('prevents the native cancel and ignores Esc while not dismissable', async () => {
    const user = userEvent.setup();
    render(<Harness dismissable={false} />);
    await user.click(screen.getByText('Open'));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('closedby', 'none');
    const cancel = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toHaveAttribute('open');
    expect(screen.queryByLabelText('Close dialog')).not.toBeInTheDocument();
  });

  it('asks before discarding when dirty, and closes only on Discard', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness dirty onCloseSpy={onClose} />);
    await user.click(screen.getByText('Open'));
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    const discard = screen.getByRole('button', { name: 'Discard changes' });
    expect(discard).toHaveFocus();
    expect(discard).toHaveAccessibleDescription('You have unsaved changes. Discard them?');

    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('button', { name: 'Discard changes' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Secret')).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Close dialog' }));
    await user.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows an in-dialog error in an assertive region above the footer', async () => {
    const user = userEvent.setup();
    render(<Harness error="Rotation failed: the secret was rejected." />);
    await user.click(screen.getByText('Open'));
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Rotation failed: the secret was rejected.');
    // Rendered before the footer in DOM order.
    const footer = screen.getByText('Save').closest('footer')!;
    expect(alert.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('calls onClose when the browser closes the dialog itself', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<Harness onCloseSpy={onClose} />);
    await user.click(screen.getByText('Open'));
    const dialog = screen.getByRole('dialog') as HTMLDialogElement;
    act(() => dialog.close());
    await flushCloseEvent();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open under StrictMode (mount → cleanup → mount) without a spurious onClose', async () => {
    const onClose = vi.fn();
    render(
      <StrictMode>
        <Modal open onClose={onClose} title="Strict">
          <input aria-label="Field" />
        </Modal>
      </StrictMode>,
    );
    await flushCloseEvent();
    expect(screen.getByRole('dialog')).toHaveAttribute('open');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('light-dismisses only when asked to', () => {
    const { rerender } = render(
      <Modal open onClose={() => undefined} title="Shortcuts" lightDismiss>
        <p>Read only</p>
      </Modal>,
    );
    expect(screen.getByRole('dialog')).toHaveAttribute('closedby', 'any');
    rerender(
      <Modal open onClose={() => undefined} title="Shortcuts" lightDismiss dirty>
        <p>Read only</p>
      </Modal>,
    );
    expect(screen.getByRole('dialog')).toHaveAttribute('closedby', 'closerequest');
  });

  it('routes a footer Cancel through useModalClose (honours dirty)', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    function Cancel() {
      const close = useModalClose();
      return <button onClick={close}>Cancel</button>;
    }
    render(
      <Modal open onClose={onClose} title="Edit" dirty footer={<Cancel />}>
        <input aria-label="Name" />
      </Modal>,
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Discard changes' })).toBeInTheDocument();
  });

  it('does not steal focus back when the parent re-renders (regression)', async () => {
    const user = userEvent.setup();
    render(<Harness tickParent />);
    await user.click(screen.getByText('Open'));
    const expiry = screen.getByLabelText('Expiry');
    expiry.focus();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120)); // several parent re-renders
    });
    expect(expiry).toHaveFocus();
  });
});

describe('ConfirmModal', () => {
  it('keeps the destructive action disabled until the typed confirmation matches', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <ConfirmModal
        open
        onClose={() => undefined}
        onConfirm={onConfirm}
        title="Disconnect tenant"
        consequence="Permanently removes the secret."
        confirmLabel="Disconnect tenant"
        typedConfirmation="72f988bf-86f1-41af-91ab-2d7cd011db47"
      />,
    );
    expect(screen.getByRole('alertdialog', { name: 'Disconnect tenant' })).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Disconnect tenant' });
    expect(confirm).toBeDisabled();

    const input = screen.getByLabelText(/to confirm/);
    expect(input).toHaveFocus();
    await user.type(input, '72f988bf');
    expect(confirm).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(onConfirm).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, '72f988bf-86f1-41af-91ab-2d7cd011db47');
    expect(confirm).toBeEnabled();
    await user.keyboard('{Enter}'); // Enter submits once it matches
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('focuses the safe action first and uses dismissLabel', () => {
    render(
      <ConfirmModal
        open
        onClose={() => undefined}
        onConfirm={() => undefined}
        title="Cancel migration job"
        consequence="Stops the pass."
        confirmLabel="Cancel job"
        dismissLabel="Keep running"
      />,
    );
    expect(screen.getByRole('button', { name: 'Keep running' })).toHaveFocus();
  });

  it('cannot be dismissed while the action is running, and ignores repeat submits', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmModal
        open
        loading
        onClose={onClose}
        onConfirm={onConfirm}
        title="Cancel migration job"
        consequence="Stops the pass."
        confirmLabel="Cancel job"
      />,
    );
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const working = screen.getByRole('button', { name: 'Working…' });
    expect(working).toHaveAttribute('aria-disabled', 'true');
    await user.click(working);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('passes an error through to the dialog', () => {
    render(
      <ConfirmModal
        open
        onClose={() => undefined}
        onConfirm={() => undefined}
        title="Disconnect tenant"
        consequence="Removes it."
        error="Disconnect failed. Try again."
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Disconnect failed. Try again.');
  });
});

describe('Modal light dismiss fallback', () => {
  it('closes on a press and release outside the dialog box (no closedby support)', () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="Shortcuts" lightDismiss>
        <p>Read only</p>
      </Modal>,
    );
    const dialog = screen.getByRole('dialog');
    dialog.getBoundingClientRect = () =>
      ({ left: 100, right: 300, top: 100, bottom: 300, width: 200, height: 200, x: 100, y: 100 }) as DOMRect;
    // jsdom has no PointerEvent; a MouseEvent carries the coordinates.
    const press = (type: string, x: number) =>
      fireEvent(dialog, new MouseEvent(type, { bubbles: true, clientX: x, clientY: x }));
    press('pointerdown', 150); // inside the box (e.g. a text-selection drag start)
    press('pointerup', 10);
    expect(onClose).not.toHaveBeenCalled();
    press('pointerdown', 10);
    press('pointerup', 10);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
