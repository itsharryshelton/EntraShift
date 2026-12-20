/**
 * Meter — a gauge for a quantity within a known range (budget / quota usage),
 * not task progress. role="meter" on a styled track rather than a native
 * <meter>: the native element's fill colour depends on low/high/optimum and is
 * styled through three engine-specific pseudo-elements per range (and not at
 * all in some engines), while this needs exact state colours plus a
 * human-readable aria-valuetext.
 *
 * Levels: normal (primary text colour), warning from `warningAt`% (amber 700 /
 * amber 400), danger from `dangerAt`% (red 700 / red 400). From the warning
 * level a note with an icon explains the consequence — never colour alone.
 */
import type { ReactNode } from 'react';
import { AlertTriangle, OctagonAlert } from 'lucide-react';
import { Icon } from './Icon';
import { formatCount } from '../lib/format';

export type MeterLevel = 'normal' | 'warning' | 'danger';

export interface MeterProps {
  /** Visible label, e.g. "D1 writes". */
  label: ReactNode;
  value: number;
  max: number;
  /** Accessible name (default: `label` when it is a string). */
  ariaLabel?: string;
  /** Readout on the right; default "1,234 / 5,000 (25%)". Also used as aria-valuetext. */
  valueText?: string;
  /** Percent at which the meter turns warning. Default 70. */
  warningAt?: number;
  /** Percent at which the meter turns danger. Default 85. */
  dangerAt?: number;
  /** Note shown (with an icon) from the warning level; receives the level and percent. */
  note?: (level: Exclude<MeterLevel, 'normal'>, percent: number) => ReactNode;
  className?: string;
}

export function meterLevel(percent: number, warningAt = 70, dangerAt = 85): MeterLevel {
  if (percent >= dangerAt) return 'danger';
  if (percent >= warningAt) return 'warning';
  return 'normal';
}

export function Meter({
  label,
  value,
  max,
  ariaLabel,
  valueText,
  warningAt = 70,
  dangerAt = 85,
  note,
  className,
}: MeterProps) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  const level = meterLevel(pct, warningAt, dangerAt);
  const text = valueText ?? `${formatCount(value)} / ${formatCount(max)} (${pct}%)`;
  const spoken = valueText ?? `${formatCount(value)} of ${formatCount(max)} (${pct}%)`;
  const noteContent = level !== 'normal' && note ? note(level, pct) : null;

  return (
    <div className={`meter meter--${level} ${className ?? ''}`.trim()}>
      <div className="meter__head">
        <span className="meter__label">{label}</span>
        <span className="meter__value tabular-nums">{text}</span>
      </div>
      <div
        className="meter__track"
        role="meter"
        aria-label={ariaLabel ?? (typeof label === 'string' ? label : undefined)}
        aria-valuemin={0}
        aria-valuemax={max > 0 ? max : 100}
        aria-valuenow={max > 0 ? Math.min(value, max) : 0}
        aria-valuetext={spoken}
      >
        <div className="meter__fill" style={{ inlineSize: `${pct}%` }} />
      </div>
      {noteContent && (
        <span className="meter__note">
          <Icon icon={level === 'danger' ? OctagonAlert : AlertTriangle} size={14} />
          {noteContent}
        </span>
      )}
    </div>
  );
}
