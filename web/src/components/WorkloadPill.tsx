/**
 * WorkloadPill (§5.2). Workload glyphs: envelope = Exchange, cloud = OneDrive
 * (§6.5).
 *
 *  - Interactive (`onToggle` given): a switch-like toggle. ACTIVE = Entra
 *    Indigo fill + white text — the only place a workload gets colour. We
 *    NEVER put white text on Shift Cyan (fails AA).
 *  - Static (no `onToggle`): a quiet label — 16px icon + 13px secondary text,
 *    no fill or border — for tables and reports. A static pill that is not
 *    `active` is dimmed and says "(not selected)" to screen readers.
 */
import { Mail, Cloud } from 'lucide-react';
import { Icon } from './Icon';
import type { Workload } from '@shared/contracts';

const GLYPH = { exchange: Mail, onedrive: Cloud } as const;
const LABEL = { exchange: 'Exchange', onedrive: 'OneDrive' } as const;

interface WorkloadPillProps {
  workload: Workload;
  active?: boolean;
  onToggle?: (next: boolean) => void;
  disabled?: boolean;
}

export function WorkloadPill({
  workload,
  active = false,
  onToggle,
  disabled,
}: WorkloadPillProps) {
  if (!onToggle) {
    return (
      <span className={`workload-label ${active ? '' : 'workload-label--off'}`.trim()}>
        <Icon icon={GLYPH[workload]} size={16} />
        {LABEL[workload]}
        {!active && <span className="sr-only"> (not selected)</span>}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={`workload-pill ${active ? 'workload-pill--active' : ''}`.trim()}
      role="switch"
      aria-checked={active}
      aria-label={`${LABEL[workload]} workload`}
      disabled={disabled}
      onClick={() => onToggle(!active)}
    >
      <Icon icon={GLYPH[workload]} size={16} />
      {LABEL[workload]}
    </button>
  );
}
