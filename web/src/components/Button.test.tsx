import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from './Button';

describe('Button', () => {
  it('keeps focus while loading: aria-disabled, not disabled, and swallows clicks', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const { rerender } = render(<Button onClick={onClick}>Test</Button>);
    const btn = screen.getByRole('button', { name: 'Test' });
    btn.focus();

    rerender(
      <Button onClick={onClick} loading loadingLabel="Testing…">
        Test
      </Button>,
    );
    const busy = screen.getByRole('button', { name: 'Testing…' });
    expect(busy).toBe(btn);
    expect(busy).toHaveFocus();
    expect(busy).not.toBeDisabled();
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    expect(busy).toHaveAttribute('aria-busy', 'true');
    await user.click(busy);
    await user.keyboard('{Enter}');
    expect(onClick).not.toHaveBeenCalled();

    rerender(<Button onClick={onClick}>Test</Button>);
    expect(btn).not.toHaveAttribute('aria-disabled');
    await user.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('does not submit its form while loading', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <input aria-label="Name" />
        <Button type="submit" loading>
          Save
        </Button>
      </form>,
    );
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('still uses the real disabled attribute for an explicit disabled prop', () => {
    render(<Button disabled>Nope</Button>);
    expect(screen.getByRole('button', { name: 'Nope' })).toBeDisabled();
  });

  it('renders the danger-ghost variant', () => {
    render(<Button variant="danger-ghost">Disconnect</Button>);
    expect(screen.getByRole('button', { name: 'Disconnect' })).toHaveClass('btn--danger-ghost');
  });
});
