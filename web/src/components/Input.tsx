/**
 * Input (§7.3, §7.4). Inline error = crimson border + icon + text (never color
 * alone). Secret fields render in JetBrains Mono and mask input; there is no
 * post-save "reveal" anywhere in the product (§7.4) — masking here is only for
 * shoulder-surfing while typing a value that will be sent once and encrypted
 * server-side.
 *
 * Errors: `aria-invalid` is always explicit (false until there is an error, so
 * Firefox/Safari don't announce an empty required field as invalid), and the
 * message is linked with aria-describedby but is NOT a live region — after a
 * failed submit, move focus to the first invalid field (useFocusFirstInvalid)
 * and its error is read with it.
 */
import { useId, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { AlertCircle, Eye, EyeOff } from 'lucide-react';
import { Icon } from './Icon';

interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  label?: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  /** Monospace + secret handling: type=password, optional show-while-typing. */
  secret?: boolean;
  /** Allow toggling visibility WHILE ENTERING only (never after save). */
  allowPeek?: boolean;
}

export function Input({
  label,
  hint,
  error,
  required,
  secret,
  allowPeek = true,
  id,
  className,
  ...rest
}: InputProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const [peek, setPeek] = useState(false);

  const showToggle = secret && allowPeek;
  const inputType = secret && !peek ? 'password' : (rest.type ?? 'text');

  const classes = [
    'input',
    secret && 'input--mono',
    error && 'input--error',
    showToggle && 'input--has-icon',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  // Only reference elements that are actually rendered (the hint is hidden
  // while an error is shown), plus any describedby the caller passed.
  const describedBy =
    [error ? errorId : null, hint && !error ? hintId : null, rest['aria-describedby']]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <div className="field">
      {label && (
        <label className="field__label" htmlFor={inputId}>
          {label}
          {required && (
            <span className="field__req" aria-hidden="true">
              *
            </span>
          )}
        </label>
      )}
      <div className="input-wrap">
        <input
          {...rest}
          id={inputId}
          type={inputType}
          className={classes}
          required={required}
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
          autoComplete={secret ? 'off' : rest.autoComplete}
          spellCheck={secret ? false : rest.spellCheck}
          // Discourage password managers from capturing tenant client secrets.
          data-1p-ignore={secret ? true : undefined}
          data-lpignore={secret ? 'true' : undefined}
        />
        {showToggle && (
          <button
            type="button"
            className="input__icon-btn"
            onClick={() => setPeek((p) => !p)}
            aria-label={peek ? 'Hide value' : 'Show value while typing'}
            aria-pressed={peek}
          >
            <Icon icon={peek ? EyeOff : Eye} size={16} />
          </button>
        )}
      </div>
      {hint && !error && (
        <span className="field__hint" id={hintId}>
          {hint}
        </span>
      )}
      {error && (
        <span className="field__error" id={errorId}>
          <Icon icon={AlertCircle} size={14} />
          {error}
        </span>
      )}
    </div>
  );
}
