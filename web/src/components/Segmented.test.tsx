import { describe, expect, it } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Segmented } from './Segmented';

type View = 'active' | 'failed' | 'all';

function Harness() {
  const [value, setValue] = useState<View>('active');
  return (
    <>
      <button>Before</button>
      <Segmented<View>
        label="Job status"
        value={value}
        onChange={setValue}
        options={[
          { value: 'active', label: 'Active', count: 4 },
          { value: 'failed', label: 'Failed', count: 1 },
          { value: 'all', label: 'All' },
        ]}
      />
      <button>After</button>
      <output data-testid="value">{value}</output>
    </>
  );
}

describe('Segmented', () => {
  it('is a named radio group with the current value checked', () => {
    render(<Harness />);
    expect(screen.getByRole('group', { name: 'Job status' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Active\s*\(4\)$/ })).toBeChecked();
    expect(screen.getAllByRole('radio')).toHaveLength(3);
  });

  it('is a single tab stop and arrow keys move the selection', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    screen.getByRole('button', { name: 'Before' }).focus();
    await user.tab();
    const active = screen.getByRole('radio', { name: /Active/ });
    expect(active).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    const failed = screen.getByRole('radio', { name: /Failed/ });
    expect(failed).toHaveFocus();
    expect(failed).toBeChecked();
    expect(screen.getByTestId('value')).toHaveTextContent('failed');

    await user.tab();
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
  });

  it('changes on click', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByText('All'));
    expect(screen.getByRole('radio', { name: 'All' })).toBeChecked();
    expect(screen.getByTestId('value')).toHaveTextContent('all');
  });
});
