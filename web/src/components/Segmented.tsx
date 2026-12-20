/**
 * Segmented control for mutually exclusive views ("Active / Failed /
 * Completed / All", "24h / 7d"): a native radio group in a <fieldset> with a
 * visually hidden <legend>. Native radios give one tab stop for the group and
 * arrow keys to move the selection, with no roving-tabindex code. Each radio
 * sits in its label; the checked segment is styled with `label:has(:checked)`.
 */
import { useId } from 'react';

export interface SegmentedOption<V extends string> {
  value: V;
  label: string;
  count?: number;
}

export interface SegmentedProps<V extends string> {
  /** Group name (the hidden legend), e.g. "Job status". */
  label: string;
  value: V;
  options: SegmentedOption<V>[];
  onChange: (value: V) => void;
  /** Radio `name`; generated when omitted. */
  name?: string;
  className?: string;
}

export function Segmented<V extends string>({
  label,
  value,
  options,
  onChange,
  name,
  className,
}: SegmentedProps<V>) {
  const autoName = useId();
  const groupName = name ?? `segmented-${autoName}`;
  return (
    <fieldset className={`segmented ${className ?? ''}`.trim()}>
      <legend className="sr-only">{label}</legend>
      {options.map((o) => (
        <label key={o.value} className="segmented__option">
          <input
            type="radio"
            className="segmented__input"
            name={groupName}
            value={o.value}
            checked={o.value === value}
            onChange={() => onChange(o.value)}
          />
          <span className="segmented__label">{o.label}</span>
          {o.count != null && (
            <>
              <span className="segmented__count tabular-nums" aria-hidden="true">
                {o.count}
              </span>
              <span className="sr-only"> ({o.count})</span>
            </>
          )}
        </label>
      ))}
    </fieldset>
  );
}
