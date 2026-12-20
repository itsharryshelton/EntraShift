import { describe, expect, it, vi } from 'vitest';
import { useEffect, useState } from 'react';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmModal, Modal } from './Modal';

function Harness({
  dismissable = true,
  tickParent = false,
}: {
  dismissable?: boolean;
  tickParent?: boolean;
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
        onClose={() => setOpen(false)}
        title="Rotate secret"
        description="Re-entry is required."
        dismissable={dismissable}
        footer={<button>Save</button>}
      >
        <input aria-label="Secret" />
        <input aria-label="Expiry" />
      </Modal>
    </>
  );
}

describe('Modal', () => {
  it('is a labelled, described aria-modal dialog', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByText('Open'));
    const dialog = screen.getByRole('dialog', { name: 'Rotate secret' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription('Re-entry is required.');
  });

  it('moves focus to the first field and restores it to the trigger on close', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByText('Open');
    await user.click(trigger);
    expect(screen.getByLabelText('Secret')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('ignores Escape and hides the close button when not dismissable', async () => {
    const user = userEvent.setup();
    render(<Harness dismissable={false} />);
    await user.click(screen.getByText('Open'));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByLabelText('Close dialog')).not.toBeInTheDocument();
  });

  it('traps Tab inside the dialog in both directions', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByText('Open'));
    // Last focusable is the footer button; Tab from it wraps to the first (close button).
    screen.getByText('Save').focus();
    await user.tab();
    expect(screen.getByLabelText('Close dialog')).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByText('Save')).toHaveFocus();
  });

  it('makes the app root inert while open', async () => {
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    const user = userEvent.setup();
    render(<Harness />, { container: root });
    await user.click(screen.getByText('Open'));
    expect(root).toHaveAttribute('inert');
    await user.keyboard('{Escape}');
    expect(root).not.toHaveAttribute('inert');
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

  it('cannot be dismissed while the action is running', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <ConfirmModal
        open
        loading
        onClose={onClose}
        onConfirm={() => undefined}
        title="Cancel migration job"
        consequence="Stops the pass."
      />,
    );
    await user.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });
});
