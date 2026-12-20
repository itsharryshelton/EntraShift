/**
 * StatusCard (§5.1). Dual-state tenant connection container.
 *  - Heading: role + the tenant's display name ("Source · Contoso Ltd"), so
 *    the engineer never doubts which customer they act on. Falls back to the
 *    tenant ID when the name is unknown. IDs live in the details list.
 *  - Disconnected: 2px dashed input-border, inset surface, and what to add.
 *  - Connected: solid 1px Entra Indigo border + inline green "Connected via
 *    App Reg" badge; shows Tenant ID + client-secret expiry date (metadata
 *    only — never the secret itself, per §7.4 / SoW Phase 0).
 */
import { useId, type ReactNode } from 'react';
import { PlugZap, ShieldCheck, ShieldAlert, Database, HardDrive } from 'lucide-react';
import { Icon } from './Icon';
import { Badge } from './Badge';
import type { HeadingLevel } from './Card';
import { formatDateTimeUtc, formatDateUtc } from '../lib/format';
import type { TenantRole } from '@shared/contracts';

interface StatusCardProps {
  role: TenantRole;
  /** `loading` renders a skeleton so a pending fetch never looks "disconnected". */
  status: 'connected' | 'disconnected' | 'error' | 'loading';
  /** Tenant display name (primary identifier); falls back to `tenantId`. */
  displayName?: string | null;
  tenantId?: string | null;
  clientId?: string | null;
  secretExpiry?: string | null;
  lastTestedAt?: string | null;
  /** Action slot (Connect / Test / Manage buttons). */
  action?: ReactNode;
  /** Heading level for the card title. Default 2. */
  headingLevel?: HeadingLevel;
}

const ROLE_SHORT: Record<TenantRole, string> = {
  source: 'Source',
  destination: 'Destination',
};

export function StatusCard({
  role,
  status,
  displayName,
  tenantId,
  clientId,
  secretExpiry,
  lastTestedAt,
  action,
  headingLevel = 2,
}: StatusCardProps) {
  const headingId = useId();
  const Heading = `h${headingLevel}` as const;
  const roleIcon = role === 'source' ? HardDrive : Database;
  const name = displayName?.trim() || tenantId || null;
  const showName = status !== 'loading' && status !== 'disconnected' && name;

  // Expiry proximity: warn within 30 days, error if past.
  let expiryBadge: ReactNode = null;
  if (secretExpiry) {
    const days = Math.floor(
      (new Date(secretExpiry).getTime() - Date.now()) / 86_400_000,
    );
    if (days < 0) {
      expiryBadge = (
        <Badge variant="error" icon={ShieldAlert}>
          Secret expired
        </Badge>
      );
    } else if (days <= 30) {
      expiryBadge = (
        <Badge variant="warning" icon={ShieldAlert}>
          Expires in {days}d
        </Badge>
      );
    }
  }

  const heading = (
    <Heading className="status-card__role" id={headingId}>
      <Icon icon={roleIcon} size={20} />
      <span className="status-card__name">
        {ROLE_SHORT[role]}
        {showName ? (
          <>
            {' · '}
            <span className={displayName?.trim() ? undefined : 'mono'}>{name}</span>
          </>
        ) : (
          ' tenant'
        )}
      </span>
    </Heading>
  );

  if (status === 'loading') {
    return (
      <section
        className="status-card status-card--loading"
        aria-labelledby={headingId}
        aria-busy="true"
      >
        <div className="status-card__head">{heading}</div>
        <span className="sr-only">Loading {ROLE_SHORT[role].toLowerCase()} tenant connection…</span>
        <div className="stack gap-2" aria-hidden="true">
          <div className="skeleton" style={{ height: 14, width: '70%' }} />
          <div className="skeleton" style={{ height: 14, width: '60%' }} />
          <div className="skeleton" style={{ height: 14, width: '40%' }} />
        </div>
      </section>
    );
  }

  return (
    <section className={`status-card status-card--${status}`} aria-labelledby={headingId}>
      <div className="status-card__head">
        {heading}
        {status === 'connected' && (
          <Badge variant="success" icon={ShieldCheck}>
            Connected via App Reg
          </Badge>
        )}
        {status === 'error' && (
          <Badge variant="error" icon={ShieldAlert}>
            Connection error
          </Badge>
        )}
      </div>

      {status === 'disconnected' ? (
        <div className="status-card__empty">
          <span className="muted">
            No {role} tenant connected. Add the App Registration&apos;s tenant ID, client ID
            and secret.
          </span>
          {action}
        </div>
      ) : (
        <>
          <dl className="status-card__meta">
            <dt>Tenant ID</dt>
            <dd className="mono">{tenantId ?? '—'}</dd>
            <dt>Client ID</dt>
            <dd className="mono">{clientId ?? '—'}</dd>
            <dt>Secret expiry</dt>
            <dd className="tabular-nums">{formatDateUtc(secretExpiry)}</dd>
            {lastTestedAt !== undefined && (
              <>
                <dt>Last tested</dt>
                <dd className="tabular-nums">{formatDateTimeUtc(lastTestedAt)}</dd>
              </>
            )}
          </dl>
          <div className="row spread gap-3 wrap" style={{ marginTop: 'var(--space-4)' }}>
            <div className="row gap-2">{expiryBadge}</div>
            <div className="row gap-2 wrap">{action}</div>
          </div>
        </>
      )}
    </section>
  );
}

/** Small icon-forward hint used when no tenant exists at all. */
export function ConnectHint() {
  return (
    <span className="row gap-2 muted text-sm">
      <Icon icon={PlugZap} size={16} />
      Connect a tenant to begin
    </span>
  );
}
