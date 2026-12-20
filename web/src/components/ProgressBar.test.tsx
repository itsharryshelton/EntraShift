import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProgressBar, progressToneFor } from './ProgressBar';
import { Meter } from './Meter';

const bar = () => screen.getByRole('progressbar') as HTMLProgressElement;

describe('ProgressBar', () => {
  it('is a native <progress> with value/max and no live region', () => {
    const { container } = render(
      <ProgressBar percent={42} total={100} current={42} phaseText="Migrating Inbox" label="Exchange for a@b" />,
    );
    expect(bar().tagName).toBe('PROGRESS');
    expect(bar()).toHaveAttribute('value', '42');
    expect(bar()).toHaveAttribute('max', '100');
    expect(bar()).toHaveAccessibleName('Exchange for a@b');
    expect(container.querySelector('[aria-live]')).toBeNull();
    expect(screen.getByText('42 / 100 items')).toBeInTheDocument();
  });

  it('shows the indeterminate sweep only for an active job with an unknown total', () => {
    const { rerender } = render(<ProgressBar percent={null} total={null} tone="active" />);
    expect(bar()).not.toHaveAttribute('value');
    expect(screen.getByText('Estimating…')).toBeInTheDocument();

    rerender(<ProgressBar percent={null} total={null} tone="idle" />);
    expect(bar()).toHaveAttribute('value', '0');
    expect(bar()).toHaveAttribute('aria-valuetext', 'Not started');

    rerender(<ProgressBar percent={null} total={null} tone="error" />);
    expect(bar()).toHaveAttribute('value', '0');
    expect(bar()).toHaveAttribute('aria-valuetext', 'Stopped');
  });

  it('applies the tone class and freezes failed progress at its last value', () => {
    const { container, rerender } = render(<ProgressBar percent={63} total={10} tone="error" />);
    expect(container.firstChild).toHaveClass('progress--error');
    expect(bar()).toHaveAttribute('value', '63');
    rerender(<ProgressBar percent={null} total={null} tone="success" />);
    expect(container.firstChild).toHaveClass('progress--success');
    expect(bar()).toHaveAttribute('value', '100');
  });

  it('maps job statuses to tones', () => {
    expect(progressToneFor('running')).toBe('active');
    expect(progressToneFor('provisioning')).toBe('active');
    expect(progressToneFor('queued')).toBe('idle');
    expect(progressToneFor('completed')).toBe('success');
    expect(progressToneFor('paused')).toBe('warning');
    expect(progressToneFor('backing_off')).toBe('warning');
    expect(progressToneFor('failed')).toBe('error');
    expect(progressToneFor('auth_expired')).toBe('error');
    expect(progressToneFor('cancelled')).toBe('neutral');
  });

  it('can hide the meta row for inline use', () => {
    const { container } = render(<ProgressBar percent={10} total={1} phaseText="x" meta={false} />);
    expect(container.querySelector('.progress__meta')).toBeNull();
  });
});

describe('Meter', () => {
  it('exposes role=meter with a spoken value and no note below the warning level', () => {
    render(<Meter label="D1 writes" value={500} max={1000} note={() => 'Near cap'} />);
    const m = screen.getByRole('meter', { name: 'D1 writes' });
    expect(m).toHaveAttribute('aria-valuenow', '500');
    expect(m).toHaveAttribute('aria-valuetext', '500 of 1,000 (50%)');
    expect(screen.queryByText('Near cap')).toBeNull();
  });

  it('turns warning from 70% and danger from 85%, with a note', () => {
    const { container, rerender } = render(
      <Meter label="Queue ops" value={700} max={1000} note={(level) => `level ${level}`} />,
    );
    expect(container.firstChild).toHaveClass('meter--warning');
    expect(screen.getByText('level warning')).toBeInTheDocument();
    rerender(<Meter label="Queue ops" value={900} max={1000} note={(level) => `level ${level}`} />);
    expect(container.firstChild).toHaveClass('meter--danger');
    expect(screen.getByText('level danger')).toBeInTheDocument();
  });
});
