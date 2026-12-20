import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { Sparkline } from './Sparkline';
import { Logo } from './Logo';

describe('Sparkline', () => {
  const times = ['2026-12-20T00:00:00Z', '2026-12-20T01:00:00Z', '2026-12-20T02:00:00Z'];

  it('uses a unique gradient id per chart and a non-scaling stroke', () => {
    const { container } = render(
      <>
        <Sparkline data={[1, 5, 2]} ariaLabel="A" />
        <Sparkline data={[3, 1, 4]} ariaLabel="B" />
      </>,
    );
    const ids = Array.from(container.querySelectorAll('linearGradient')).map((g) => g.id);
    expect(new Set(ids).size).toBe(2);
    const line = screen.getByRole('img', { name: 'A' }).querySelectorAll('path')[1]!;
    expect(line).toHaveAttribute('vector-effect', 'non-scaling-stroke');
  });

  it('labels start, peak and end, and offers the data as a table', () => {
    render(<Sparkline data={[10, 50, 20]} times={times} formatValue={(v) => `${v} B`} ariaLabel="Bytes per hour" />);
    const axis = document.querySelector('.sparkline__axis')!;
    expect(axis).toHaveTextContent('00:00');
    expect(axis).toHaveTextContent('02:00');
    expect(screen.getByText('Peak 50 B')).toBeInTheDocument();
    expect(screen.getByText('View data')).toBeInTheDocument();
    const table = screen.getByRole('table', { hidden: true });
    expect(within(table).getAllByRole('row', { hidden: true })).toHaveLength(4);
    expect(within(table).getByText('20 B')).toBeInTheDocument();
  });
});

describe('Logo', () => {
  it('announces the name once: SVG hidden when the wordmark is shown', () => {
    const { rerender, container } = render(<Logo />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('img')).toBeNull();
    rerender(<Logo withWordmark={false} />);
    expect(screen.getByRole('img', { name: 'EntraShift' })).toBeInTheDocument();
  });
});
