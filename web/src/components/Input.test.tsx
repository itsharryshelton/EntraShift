import { describe, expect, it } from 'vitest';
import { useRef, useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Input } from './Input';
import { focusFirstInvalid, useFocusFirstInvalid } from './focusFirstInvalid';

describe('Input', () => {
  it('sets aria-invalid explicitly and links the error without a live region', () => {
    const { rerender } = render(<Input label="Tenant ID" />);
    const input = screen.getByLabelText('Tenant ID');
    expect(input).toHaveAttribute('aria-invalid', 'false');

    rerender(<Input label="Tenant ID" error="Enter a tenant GUID." />);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Enter a tenant GUID.');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.querySelector('[aria-live]')).toBeNull();
  });
});

describe('focusFirstInvalid', () => {
  it('focuses the first invalid field and returns null when there is none', () => {
    render(
      <form>
        <Input label="A" />
        <Input label="B" error="Bad" />
        <Input label="C" error="Also bad" />
      </form>,
    );
    expect(focusFirstInvalid()).toBe(screen.getByLabelText('B'));
    expect(screen.getByLabelText('B')).toHaveFocus();
    expect(focusFirstInvalid(document.createElement('div'))).toBeNull();
  });

  it('useFocusFirstInvalid moves focus after the errors render, on every failed submit', async () => {
    const user = userEvent.setup();
    function Form() {
      const [errors, setErrors] = useState<Record<string, string>>({});
      const ref = useRef<HTMLFormElement>(null);
      const focusInvalid = useFocusFirstInvalid();
      return (
        <form
          ref={ref}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({ name: 'Enter a name.', email: 'Enter an email.' });
            focusInvalid(ref.current);
          }}
        >
          <Input label="Name" error={errors.name} />
          <Input label="Email" error={errors.email} />
          <button type="submit">Save</button>
        </form>
      );
    }
    render(<Form />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByLabelText('Name')).toHaveFocus();
    screen.getByLabelText('Email').focus();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByLabelText('Name')).toHaveFocus();
  });
});
