import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Time } from './Time';
import { formatBytes, formatCount, textCollator } from '../lib/format';

describe('Time', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');

  it('renders a relative time in <time> with the absolute UTC time as its title', () => {
    render(<Time value="2026-12-20T11:55:00Z" now={now} />);
    const t = screen.getByText('5m ago');
    expect(t.tagName).toBe('TIME');
    expect(t).toHaveAttribute('datetime', '2026-12-20T11:55:00.000Z');
    expect(t).toHaveAttribute('title', '2026-12-20 11:55:00 UTC');
    expect(t).toHaveClass('tabular-nums');
  });

  it('renders absolute formats and a dash for missing values', () => {
    const { container } = render(
      <>
        <Time value="2026-07-09T14:32:05Z" format="datetime" />
        <Time value="2026-07-09T14:32:05Z" format="date" />
        <Time value={null} />
      </>,
    );
    expect(screen.getByText('2026-07-09 14:32:05 UTC')).not.toHaveAttribute('title');
    expect(screen.getByText('2026-07-09')).toHaveAttribute('title', '2026-07-09 14:32:05 UTC');
    expect(container).toHaveTextContent('—');
  });
});

describe('cached Intl formatters', () => {
  it('keep existing copy', () => {
    expect(formatCount(1242)).toBe('1,242');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(4.5 * 1024 ** 3, 2)).toBe('4.50 GB');
    expect(['item 10', 'Item 2', 'item 1'].sort(textCollator.compare)).toEqual(['item 1', 'Item 2', 'item 10']);
  });
});
