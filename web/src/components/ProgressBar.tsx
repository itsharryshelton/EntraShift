/**
 * ProgressBar (§5.3, §9) on a native <progress> element, fully restyled
 * (appearance: none + separate ::-webkit-progress-value / ::-moz-progress-bar
 * rules). Native gives the implicit progressbar role, value/max semantics and
 * an indeterminate state without ARIA plumbing.
 *
 * `tone` follows the job state, so colour means the same thing everywhere:
 *  - active  — running: Indigo→Cyan gradient; the indeterminate sweep (total
 *              unknown) only ever appears here
 *  - idle    — queued / not started: an empty track
 *  - success — completed
 *  - warning — paused or backing off
 *  - error   — failed: frozen at the last known value
 *  - neutral — cancelled
 *
 * No live region: progress changes every poll and would talk over everything.
 * Announce state changes (completed, failed) from the screen instead.
 */
import type { JobStatus } from '@shared/contracts';
import { formatBytes, formatCount } from '../lib/format';

export type ProgressTone = 'active' | 'idle' | 'success' | 'warning' | 'error' | 'neutral';

/** The progress tone for a job status. */
export function progressToneFor(status: JobStatus): ProgressTone {
  switch (status) {
    case 'provisioning':
    case 'running':
    case 'delta_running':
      return 'active';
    case 'queued':
    case 'delta_pending':
      return 'idle';
    case 'completed':
      return 'success';
    case 'backing_off':
    case 'paused':
      return 'warning';
    case 'cancelled':
      return 'neutral';
    case 'auth_expired':
    case 'permission_revoked':
    case 'quota_exceeded':
    case 'failed':
      return 'error';
    default:
      return 'neutral';
  }
}

const UNKNOWN_TEXT: Record<ProgressTone, string> = {
  active: 'Estimating',
  idle: 'Not started',
  success: 'Complete',
  warning: 'Paused',
  error: 'Stopped',
  neutral: 'Stopped',
};

export interface ProgressBarProps {
  /** 0–100. null/undefined = unknown. */
  percent?: number | null;
  /** State colour (see above). Default `active`. */
  tone?: ProgressTone;
  /** Contextual phase line, e.g. "Migrating Inbox [1.2 GB / 4.5 GB]". */
  phaseText?: string | null;
  /** Optional byte counters shown on the right of the meta row. */
  bytesDone?: number;
  bytesTotal?: number | null;
  /** Optional item counters. */
  current?: number;
  /** Item total; null = unknown (with tone `active`, shows the indeterminate sweep). */
  total?: number | null;
  /** Accessible name (default: phaseText, else "Migration progress"). */
  label?: string;
  /** Show the phase / counters row under the bar. Default true. */
  meta?: boolean;
  className?: string;
}

export function ProgressBar({
  percent,
  tone = 'active',
  phaseText,
  bytesDone,
  bytesTotal,
  current,
  total,
  label,
  meta = true,
  className,
}: ProgressBarProps) {
  const known = percent != null && total !== null;
  const clamped = known ? Math.min(100, Math.max(0, Math.round(percent!))) : 0;
  const indeterminate = !known && tone === 'active';
  // A completed job reads full even when the engine never reported a total.
  const value = tone === 'success' && !known ? 100 : clamped;

  const right =
    bytesDone != null
      ? `${formatBytes(bytesDone)}${bytesTotal != null ? ` / ${formatBytes(bytesTotal)}` : ''}`
      : current != null
        ? `${formatCount(current)}${total != null ? ` / ${formatCount(total)}` : ''} items`
        : known
          ? `${clamped}%`
          : indeterminate
            ? 'Estimating…'
            : '';

  return (
    <div className={`progress progress--${tone} ${className ?? ''}`.trim()}>
      <progress
        className="progress__bar"
        max={100}
        // Omitting value makes <progress> indeterminate.
        value={indeterminate ? undefined : value}
        aria-label={label ?? phaseText ?? 'Migration progress'}
        aria-valuetext={
          known || indeterminate || tone === 'success' ? undefined : UNKNOWN_TEXT[tone]
        }
      />
      {meta && (phaseText || right) && (
        <div className="progress__meta">
          <span className="progress__phase">{phaseText ?? ' '}</span>
          <span className="tabular-nums">{right}</span>
        </div>
      )}
    </div>
  );
}
