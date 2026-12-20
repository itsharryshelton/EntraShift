/**
 * "Needs attention (n)" — one card for every failed job, grouped by failure
 * state, instead of a stack of remediation banners. One row per group: the
 * state's icon and label with a count, what to do, the first three users and
 * the fix. More than three groups collapse behind "Show n more".
 */
import { useState } from 'react';
import { PlugZap, RotateCcw } from 'lucide-react';
import { Button, ButtonLink, Card, Icon, STATUS_META, statusRemediation } from '../../components';
import type { JobStatus } from '@shared/contracts';
import { plural, type AttentionGroup } from './jobModel';

const VISIBLE_GROUPS = 3;

function remediationFor(status: JobStatus): string {
  return (
    statusRemediation(status) ??
    'Open a job’s details to see the error. Fix the cause, then retry; the job resumes from its last checkpoint.'
  );
}

export function AttentionPanel({
  groups,
  onRetryGroup,
  busy,
}: {
  groups: AttentionGroup[];
  onRetryGroup: (group: AttentionGroup) => void;
  busy: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!groups.length) return null;
  const total = groups.reduce((n, g) => n + g.jobs.length, 0);
  const shown = expanded ? groups : groups.slice(0, VISIBLE_GROUPS);
  const hidden = groups.length - shown.length;

  return (
    <Card title={`Needs attention (${total})`} className="monitor-attention" flush>
      <ul className="monitor-attention__list">
        {shown.map((g) => {
          const meta = STATUS_META[g.status];
          const users = g.jobs.slice(0, 3).map((j) => j.sourceEmail);
          const more = g.jobs.length - users.length;
          const tenantFix = g.status === 'auth_expired' || g.status === 'permission_revoked';
          return (
            <li key={g.status} className="monitor-attention__row" data-status={g.status}>
              <span className="monitor-attention__icon">
                <Icon icon={meta.icon} size={20} />
              </span>
              <div className="monitor-attention__body">
                <h3 className="monitor-attention__title">
                  {meta.label} · {plural(g.jobs.length, 'job')}
                </h3>
                <p className="monitor-attention__hint">{remediationFor(g.status)}</p>
                <p className="monitor-attention__users">
                  {users.join(', ')}
                  {more > 0 ? ` and ${more} more` : ''}
                </p>
              </div>
              <div className="monitor-attention__actions">
                {tenantFix && (
                  <ButtonLink to="/tenants" variant="secondary" size="sm" leftIcon={PlugZap}>
                    Tenant Connections
                  </ButtonLink>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={RotateCcw}
                  disabled={busy}
                  onClick={() => onRetryGroup(g)}
                  aria-label={`Retry ${plural(g.jobs.length, 'job')}: ${meta.label}`}
                >
                  Retry {g.jobs.length}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      {groups.length > VISIBLE_GROUPS && (
        <div className="monitor-attention__more">
          <Button variant="ghost" size="sm" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
            {expanded ? 'Show fewer' : `Show ${hidden} more`}
          </Button>
        </div>
      )}
    </Card>
  );
}
