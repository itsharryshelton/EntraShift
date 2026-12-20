/**
 * Time — a timestamp in a <time dateTime> element with tabular numerals.
 * Relative times ("5m ago") carry the absolute UTC timestamp as a tooltip
 * (`title`) so the exact moment is always one hover away; absolute formats
 * render the UTC text directly. Renders "—" (no <time>) for a missing or
 * invalid value.
 */
import { formatDateTimeUtc, formatDateUtc, formatRelative } from '../lib/format';

interface TimeProps {
  value: string | Date | null | undefined;
  /** relative (default) | datetime ("2026-07-09 14:32:05 UTC") | date ("2026-07-09"). */
  format?: 'relative' | 'datetime' | 'date';
  /** Clock for relative times (pass useNow() so it stays current). */
  now?: number;
  className?: string;
}

export function Time({ value, format = 'relative', now, className }: TimeProps) {
  if (!value) return <>—</>;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return <>—</>;
  const iso = d.toISOString();
  const absolute = formatDateTimeUtc(iso);
  const text =
    format === 'datetime' ? absolute : format === 'date' ? formatDateUtc(iso) : formatRelative(d, now);
  return (
    <time
      dateTime={iso}
      title={format === 'datetime' ? undefined : absolute}
      className={`tabular-nums ${className ?? ''}`.trim()}
    >
      {text}
    </time>
  );
}
