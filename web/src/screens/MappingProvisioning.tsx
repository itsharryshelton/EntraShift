/**
 * Screen 5 — Mapping & Provisioning (branding §8.5, SoW Phase 3).
 *
 * source→target mapping table that ALWAYS shows the resolved target UPN on the
 * destination primary domain (never assumes a shared domain — cutover model),
 * auto-create toggles, and the one-time temp-password CSV download modal (§7.4)
 * which requires an acknowledge checkbox (the file contains credentials) before
 * the download button enables.
 *
 * Mapping rules the UI follows (see worker/src/routes/mapping.ts):
 *  - "Map to existing user" sends the typed address as `targetEmail` with
 *    `targetUpn: null`, so the Worker resolves it against the destination
 *    tenant. Sending the typed text as `targetUpn` would skip that check.
 *  - Auto-create needs the UPN to create; without one the Worker marks the row
 *    `invalid`, so the UI asks for it first.
 *  - Users that already have jobs are excluded from "Start migration" (jobs are
 *    unique per user+workload; re-runs go through Retry/Delta in the Monitor).
 *
 * Feedback rules: an outcome is reported once — a banner when there is detail
 * to read (provisioning failures, skipped users), otherwise a short toast.
 * Failures of an action taken inside a dialog stay in that dialog's error slot.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  GitBranch,
  UserCog,
  KeyRound,
  Download,
  ShieldAlert,
  ArrowRight,
  Rocket,
  Trash2,
  X,
  RefreshCw,
  CircleDashed,
  Link as LinkIcon,
  UserPlus,
  UserCheck,
  XCircle,
  Play,
  type LucideIcon,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  DataGrid,
  Button,
  ButtonLink,
  Input,
  Badge,
  Banner,
  Modal,
  ConfirmModal,
  EmptyState,
  WorkloadPill,
  Segmented,
  Icon,
  useToast,
  useModalClose,
  useFocusFirstInvalid,
  type BadgeVariant,
  type Column,
} from '../components';
import { useAsync } from '../lib/useAsync';
import { useQueryState, useSetQuery } from '../lib/useQueryState';
import {
  migrationUsers as usersApi,
  provisioning,
  jobs as jobsApi,
  ApiError,
  describeError,
} from '../lib/api';
import { saveBlob } from '../lib/download';
import { isEmailLike, todayUtc } from '../lib/validate';
import type { Job, MigrationUser, MappingStatus, Workload } from '@shared/contracts';
import { TERMINAL_STATUSES } from '@shared/contracts';
import './MappingProvisioning.css';

export const MAP_BADGE: Record<MappingStatus, { label: string; variant: BadgeVariant; icon: LucideIcon }> = {
  unmapped: { label: 'Unmapped', variant: 'neutral', icon: CircleDashed },
  mapped: { label: 'Mapped', variant: 'success', icon: LinkIcon },
  auto_create: { label: 'Auto-create', variant: 'info', icon: UserPlus },
  provisioned: { label: 'Provisioned', variant: 'success', icon: UserCheck },
  invalid: { label: 'Invalid target', variant: 'error', icon: XCircle },
};

type StatusFilter = 'all' | MappingStatus;
const STATUS_FILTERS: StatusFilter[] = ['all', 'unmapped', 'mapped', 'auto_create', 'provisioned', 'invalid'];

const TERMINAL = new Set<Job['status']>(TERMINAL_STATUSES);

/** Users eligible for POST /api/jobs: mapped, a workload chosen, no existing job. */
export function readyToRun(users: MigrationUser[], jobs: Job[]): MigrationUser[] {
  const withJobs = new Set(jobs.map((j) => j.migrationUserId));
  return users.filter(
    (u) =>
      (u.mappingStatus === 'mapped' || u.mappingStatus === 'provisioned') &&
      Boolean(u.targetUpn ?? u.targetEmail) &&
      (u.migrateExchange || u.migrateOneDrive) &&
      !withJobs.has(u.id),
  );
}

/** Users that will be provisioned: marked auto-create and not yet created. */
export function pendingAutoCreate(users: MigrationUser[]): MigrationUser[] {
  return users.filter((u) => u.mappingStatus === 'auto_create');
}

export function MappingProvisioning() {
  const toast = useToast();
  const usersState = useAsync<MigrationUser[]>((s) => usersApi.list(s), []);
  const jobsState = useAsync<Job[]>((s) => jobsApi.list(s), []);

  const [statusFilter, setStatusFilter] = useQueryState('status', 'all');
  const [search, setSearch] = useQueryState('q');
  const setQuery = useSetQuery();

  const [editing, setEditing] = useState<{ user: MigrationUser; mode: 'map' | 'create' } | null>(null);
  const [provisioningBusy, setProvisioningBusy] = useState(false);
  const [provisionFailures, setProvisionFailures] = useState<Array<{ email: string; reason: string }>>([]);
  const [provisionedCount, setProvisionedCount] = useState(0);
  const [jobSkips, setJobSkips] = useState<Array<{ email: string; workload?: Workload; reason: string }>>([]);
  const [pwModalOpen, setPwModalOpen] = useState(false);
  // Server-driven (GET /api/passwords): survives reloads and other browsers,
  // and clears once anyone has downloaded the CSV.
  const pendingState = useAsync((s) => provisioning.pending(s), []);
  const credentialsPending = (pendingState.data?.pending ?? 0) > 0;
  const [confirmStart, setConfirmStart] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [pendingRows, setPendingRows] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  /** Optimistically show/clear the reminder, then confirm with the Worker. */
  const setCredentialsPending = (v: boolean) => {
    pendingState.setData((prev) => ({ pending: v ? Math.max(prev?.pending ?? 0, 1) : 0 }));
    pendingState.reload();
  };

  const rows = usersState.data ?? [];
  const jobs = jobsState.data ?? [];
  const byId = useMemo(() => new Map(rows.map((u) => [u.id, u])), [rows]);

  const activeJobUsers = useMemo(
    () => new Set(jobs.filter((j) => !TERMINAL.has(j.status)).map((j) => j.migrationUserId)),
    [jobs],
  );
  const autoCreate = pendingAutoCreate(rows);
  // Until the job list is known, don't offer to start anything (duplicates fail).
  const ready = jobsState.data ? readyToRun(rows, jobs) : [];
  const readyJobCount = ready.reduce(
    (n, u) => n + (u.migrateExchange ? 1 : 0) + (u.migrateOneDrive ? 1 : 0),
    0,
  );
  const anyProvisioned = rows.some((u) => u.mappingStatus === 'provisioned');

  const counts = useMemo(() => {
    const c: Record<StatusFilter, number> = {
      all: rows.length, unmapped: 0, mapped: 0, auto_create: 0, provisioned: 0, invalid: 0,
    };
    for (const u of rows) c[u.mappingStatus] += 1;
    return c;
  }, [rows]);

  const filter = (STATUS_FILTERS as string[]).includes(statusFilter)
    ? (statusFilter as StatusFilter)
    : 'all';
  const needle = search.trim().toLowerCase();
  const visible = rows.filter(
    (u) =>
      (filter === 'all' || u.mappingStatus === filter) &&
      (!needle ||
        u.sourceEmail.toLowerCase().includes(needle) ||
        (u.targetUpn ?? u.targetEmail ?? '').toLowerCase().includes(needle)),
  );

  // Drop selections for rows that no longer exist (removed / reloaded).
  useEffect(() => {
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => byId.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [byId]);

  const markPending = (id: string, on: boolean) =>
    setPendingRows((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  /** Replace one row with the Worker's authoritative version. */
  const applyUpdated = (updated: MigrationUser | undefined) => {
    if (!updated?.id) return;
    usersState.setData((prev) => prev?.map((u) => (u.id === updated.id ? updated : u)) ?? prev);
  };

  const setAutoCreate = async (u: MigrationUser, next: boolean) => {
    if (next && !(u.targetEmail || u.targetUpn)) {
      // The Worker needs the UPN to create; ask for it instead of saving an invalid row.
      setEditing({ user: u, mode: 'create' });
      return;
    }
    markPending(u.id, true);
    try {
      const updated = await usersApi.updateMapping(u.id, {
        targetEmail: u.targetEmail ?? u.targetUpn,
        // Turning auto-create off re-resolves the address against the destination.
        targetUpn: null,
        mappingStatus: next ? 'auto_create' : u.targetEmail ? 'mapped' : 'unmapped',
      });
      applyUpdated(updated);
      if (updated?.mappingStatus === 'invalid') {
        toast.error(
          `${u.sourceEmail}: the target could not be resolved on the destination tenant.`,
          'Mapping invalid',
        );
      }
    } catch (e) {
      toast.error(describeError(e, 'Could not update mapping.'), 'Mapping not saved');
    } finally {
      markPending(u.id, false);
    }
  };

  const provisionAutoCreate = async () => {
    const ids = autoCreate.map((r) => r.id);
    if (ids.length === 0) {
      toast.info('No users are marked for auto-create.');
      return;
    }
    setProvisioningBusy(true);
    setProvisionFailures([]);
    try {
      const res = await provisioning.provision(ids);
      if (res.failed.length) {
        // Reported once, in the banner (it lists who failed and why).
        setProvisionFailures(
          res.failed.map((f) => ({
            email: byId.get(f.migrationUserId)?.sourceEmail ?? f.migrationUserId,
            reason: f.reason,
          })),
        );
        setProvisionedCount(res.provisioned.length);
      } else {
        toast.success(
          `${res.provisioned.length} user${res.provisioned.length === 1 ? '' : 's'} provisioned in the destination tenant.`,
        );
      }
      if (res.credentialsPending) setCredentialsPending(true);
      usersState.reload();
    } catch (e) {
      toast.error(describeError(e, 'Provisioning failed.'), 'Provisioning failed');
    } finally {
      setProvisioningBusy(false);
    }
  };

  const startMigration = async () => {
    if (ready.length === 0) return;
    setStarting(true);
    setStartError(null);
    try {
      const { created, skipped } = await jobsApi.create(ready.map((r) => r.id));
      if (created.length) {
        toast.success(
          `${created.length} job${created.length === 1 ? '' : 's'} queued. Track them in the Migration Monitor.`,
        );
      }
      // Skipped users are reported once, in the banner.
      setJobSkips(
        skipped.map((k) => ({
          email: byId.get(k.migrationUserId)?.sourceEmail ?? k.migrationUserId,
          workload: k.workload,
          reason: k.reason,
        })),
      );
      setConfirmStart(false);
      jobsState.reload();
    } catch (e) {
      setStartError(describeError(e, 'Could not queue jobs. Nothing was started.'));
    } finally {
      setStarting(false);
    }
  };

  const removeSelected = async () => {
    const ids = [...selected];
    setRemoving(true);
    let removed = 0;
    const failed: string[] = [];
    for (const id of ids) {
      try {
        await usersApi.remove(id);
        removed += 1;
      } catch (e) {
        failed.push(byId.get(id)?.sourceEmail ?? id);
        // Stop on cap / session problems instead of hammering the Worker.
        if (e instanceof ApiError && ['budget_exhausted', 'unauthorized', 'forbidden', 'rate_limited'].includes(e.code)) {
          toast.error(describeError(e), 'Removal stopped');
          break;
        }
      }
    }
    setRemoving(false);
    setConfirmRemove(false);
    setSelected(new Set());
    if (removed) toast.success(`${removed} user${removed === 1 ? '' : 's'} removed from the queue.`);
    if (failed.length) toast.error(`Could not remove: ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? '…' : ''}`, 'Some removals failed');
    usersState.reload();
    jobsState.reload();
  };

  const columns: Column<MigrationUser>[] = [
    {
      key: 'source',
      header: 'Source user',
      sortValue: (u) => u.sourceEmail,
      cell: (u) => <span className="mp-email">{u.sourceEmail}</span>,
    },
    {
      key: 'arrow',
      header: <span className="sr-only">maps to</span>,
      width: '32px',
      cell: () => <Icon icon={ArrowRight} size={16} className="mp-arrow" />,
    },
    {
      key: 'target',
      header: 'Target UPN (destination primary domain)',
      sortValue: (u) => u.targetUpn ?? u.targetEmail,
      cell: (u) =>
        u.targetUpn ? (
          <span className="mp-email mp-email--target">{u.targetUpn}</span>
        ) : u.targetEmail ? (
          <span className="stack">
            <span className="mp-email mp-email--target">{u.targetEmail}</span>
            <span className="text-xs muted">Not resolved</span>
          </span>
        ) : (
          <span className="muted text-sm">Not set</span>
        ),
    },
    {
      key: 'workloads',
      header: 'Workloads',
      cell: (u) => (
        <div className="row gap-2">
          {u.migrateExchange && <WorkloadPill workload="exchange" active />}
          {u.migrateOneDrive && <WorkloadPill workload="onedrive" active />}
          {!u.migrateExchange && !u.migrateOneDrive && <span className="text-xs muted">None</span>}
        </div>
      ),
    },
    {
      key: 'auto',
      header: 'Auto-create',
      cell: (u) => {
        const on = u.mappingStatus === 'auto_create';
        const busy = pendingRows.has(u.id);
        const locked = u.mappingStatus === 'provisioned' || activeJobUsers.has(u.id);
        return (
          <label className="checkbox-row">
            <input
              type="checkbox"
              role="switch"
              aria-checked={on}
              aria-label={`Auto-create ${u.sourceEmail} in the destination tenant`}
              checked={on}
              disabled={locked || busy}
              aria-busy={busy || undefined}
              onChange={(e) => void setAutoCreate(u, e.target.checked)}
            />
            <span className="text-xs muted" aria-hidden="true">
              {u.mappingStatus === 'provisioned' ? 'provisioned' : busy ? 'saving…' : 'create in dest'}
            </span>
          </label>
        );
      },
    },
    {
      key: 'status',
      header: 'Mapping',
      sortValue: (u) => MAP_BADGE[u.mappingStatus].label,
      cell: (u) => {
        const m = MAP_BADGE[u.mappingStatus];
        return (
          <div className="row gap-2 wrap">
            <Badge variant={m.variant} icon={m.icon}>
              {m.label}
            </Badge>
            {activeJobUsers.has(u.id) && (
              <Badge variant="neutral" icon={Play}>
                Migrating
              </Badge>
            )}
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      actions: true,
      cell: (u) => (
        <Button
          variant="ghost"
          size="sm"
          leftIcon={UserCog}
          disabled={u.mappingStatus === 'provisioned' || activeJobUsers.has(u.id)}
          aria-label={`Map ${u.sourceEmail}`}
          onClick={() => setEditing({ user: u, mode: 'map' })}
        >
          Map
        </Button>
      ),
    },
  ];

  const loadingInitial = usersState.loading && !usersState.data;

  return (
    <div className="section-gap">
      <PageHeader
        title="Mapping & Provisioning"
        description="Map each source user to a destination identity. Migrated users are matched against the destination tenant's existing primary domain — source-domain cutover is performed manually by an engineer afterwards and is out of scope for the tool."
        actions={
          <>
            {(anyProvisioned || credentialsPending) && (
              <Button variant="ghost" leftIcon={KeyRound} onClick={() => setPwModalOpen(true)}>
                Temp credentials
              </Button>
            )}
            <Button
              variant="secondary"
              leftIcon={UserCog}
              disabled={autoCreate.length === 0}
              loading={provisioningBusy}
              loadingLabel="Provisioning…"
              onClick={() => void provisionAutoCreate()}
            >
              {autoCreate.length ? `Provision ${autoCreate.length} auto-create` : 'Provision auto-create'}
            </Button>
            <Button
              variant="primary"
              leftIcon={Rocket}
              disabled={ready.length === 0}
              onClick={() => setConfirmStart(true)}
            >
              Start migration ({ready.length})
            </Button>
          </>
        }
      />

      {credentialsPending && (
        <Banner
          tone="warning"
          title="Temporary credentials pending one-time download"
          action={
            <Button variant="secondary" size="sm" leftIcon={Download} onClick={() => setPwModalOpen(true)}>
              Download CSV
            </Button>
          }
        >
          Auto-created accounts were given random temporary passwords that must be
          changed at next sign-in. They are stored encrypted and deleted after a
          single CSV download.
        </Banner>
      )}

      {provisionFailures.length > 0 && (
        <Banner
          tone="error"
          live="assertive"
          title={`${provisionFailures.length} user${provisionFailures.length === 1 ? ' was' : 's were'} not provisioned${
            provisionedCount ? ` · ${provisionedCount} succeeded` : ''
          }`}
          onClose={() => setProvisionFailures([])}
        >
          <ul className="remediation-list">
            {provisionFailures.slice(0, 10).map((f) => (
              <li key={f.email}>
                <span className="mp-email">{f.email}</span> — {f.reason}
              </li>
            ))}
            {provisionFailures.length > 10 && <li>…and {provisionFailures.length - 10} more.</li>}
          </ul>
        </Banner>
      )}

      {jobSkips.length > 0 && (
        <Banner tone="warning" live="polite" title="Some users were not started" onClose={() => setJobSkips([])}>
          <ul className="remediation-list">
            {jobSkips.slice(0, 10).map((k) => (
              <li key={`${k.email}:${k.workload ?? ''}`}>
                <span className="mp-email">{k.email}</span>
                {k.workload && <> ({k.workload})</>} — {k.reason}
              </li>
            ))}
            {jobSkips.length > 10 && <li>…and {jobSkips.length - 10} more.</li>}
          </ul>
        </Banner>
      )}

      {usersState.error && (
        <Banner
          tone="error"
          title="Could not load the migration queue"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={usersState.reload}>
              Retry
            </Button>
          }
        >
          {describeError(usersState.error, 'EntraShift could not be reached.')}
        </Banner>
      )}

      {jobsState.error && !jobsState.data && (
        <Banner
          tone="warning"
          title="Job state unknown"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={jobsState.reload}>
              Retry
            </Button>
          }
        >
          Existing jobs could not be loaded, so starting a migration is disabled to
          avoid queueing duplicates.
        </Banner>
      )}

      <Card flush>
        {rows.length > 0 && (
          <div className="toolbar mp-toolbar">
            <search className="mp-search">
              <Input
                type="search"
                aria-label="Filter by source or target address"
                placeholder="Filter by address…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                data-page-search
              />
            </search>
            <Segmented<StatusFilter>
              label="Filter by mapping status"
              value={filter}
              onChange={(v) => setStatusFilter(v)}
              options={STATUS_FILTERS.map((f) => ({
                value: f,
                label: f === 'all' ? 'All' : MAP_BADGE[f].label,
                count: counts[f],
              }))}
            />
            {(filter !== 'all' || needle) && (
              <Button variant="ghost" size="sm" leftIcon={X} onClick={() => setQuery({ status: null, q: null })}>
                Clear filters
              </Button>
            )}
          </div>
        )}

        {selected.size > 0 && (
          <div className="bulk-bar" role="region" aria-label="Selected users">
            <span className="bulk-bar__count" role="status">
              {selected.size} selected
            </span>
            <Button variant="danger-ghost" size="sm" leftIcon={Trash2} onClick={() => setConfirmRemove(true)}>
              Remove from queue
            </Button>
            <Button variant="ghost" size="sm" leftIcon={X} onClick={() => setSelected(new Set())}>
              Clear selection
            </Button>
          </div>
        )}

        <DataGrid
          columns={columns}
          rows={visible}
          rowKey={(u) => u.id}
          loading={loadingInitial}
          caption="Source-to-target user mapping"
          selection={{
            selected,
            onChange: setSelected,
            // Removing a user deletes its jobs too, so active migrations are protected.
            isSelectable: (u) => !activeJobUsers.has(u.id),
            rowLabel: (u) => u.sourceEmail,
          }}
          onRowActivate={(u) => {
            if (u.mappingStatus !== 'provisioned' && !activeJobUsers.has(u.id)) {
              setEditing({ user: u, mode: 'map' });
            }
          }}
          emptyState={
            rows.length === 0 ? (
              <EmptyState
                icon={GitBranch}
                message={
                  usersState.error
                    ? 'The migration queue could not be loaded.'
                    : 'No users in the migration queue yet. Discover or import users first.'
                }
                action={
                  <ButtonLink to="/discovery" variant="primary" leftIcon={ArrowRight}>
                    Go to User Discovery
                  </ButtonLink>
                }
              />
            ) : (
              <EmptyState
                icon={GitBranch}
                message="No users match the current filters."
                action={
                  <Button variant="secondary" onClick={() => setQuery({ status: null, q: null })}>
                    Clear filters
                  </Button>
                }
              />
            )
          }
        />
      </Card>

      {editing && (
        <MapModal
          user={editing.user}
          initialMode={editing.mode}
          onClose={() => setEditing(null)}
          onUpdated={applyUpdated}
          onSaved={(updated) => {
            setEditing(null);
            applyUpdated(updated);
          }}
        />
      )}

      <ConfirmModal
        open={confirmStart}
        onClose={() => {
          setConfirmStart(false);
          setStartError(null);
        }}
        onConfirm={startMigration}
        loading={starting}
        error={startError}
        destructive={false}
        title="Start migration"
        confirmLabel={`Queue ${readyJobCount} job${readyJobCount === 1 ? '' : 's'}`}
        consequence={
          <>
            This queues <strong>{readyJobCount}</strong> job{readyJobCount === 1 ? '' : 's'} for{' '}
            <strong>{ready.length}</strong> user{ready.length === 1 ? '' : 's'} (one per user and
            workload). The engine starts a full pass as soon as it picks them up. Users
            that already have jobs are not re-queued — use Retry or Delta pass in the
            Migration Monitor for those.
          </>
        }
      />

      <ConfirmModal
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        onConfirm={removeSelected}
        loading={removing}
        title="Remove users from the queue"
        confirmLabel={`Remove ${selected.size} user${selected.size === 1 ? '' : 's'}`}
        consequence={
          <>
            Removes <strong>{selected.size}</strong> user{selected.size === 1 ? '' : 's'} from the
            migration queue. Any finished jobs, progress and report history for them are
            deleted with them. Data already copied to the destination is not touched.
          </>
        }
      />

      <PasswordDownloadModal
        open={pwModalOpen}
        onClose={() => setPwModalOpen(false)}
        onDownloaded={() => {
          setPwModalOpen(false);
          setCredentialsPending(false);
        }}
        onNothingPending={() => {
          setPwModalOpen(false);
          setCredentialsPending(false);
        }}
      />
    </div>
  );
}

/* ---- Map a single user to a destination identity ---- */
type MapMode = 'map' | 'create';

const MODE_COPY: Record<MapMode, { title: string; desc: string; field: string; hint: string; submit: string; busy: string }> = {
  map: {
    title: 'Map to existing user',
    desc: 'The address is looked up in the destination tenant and its UPN is stored.',
    field: 'Target email / UPN (destination tenant)',
    hint: 'Source and destination never share a domain here: enter the address on the destination tenant.',
    submit: 'Map to existing user',
    busy: 'Resolving…',
  },
  create: {
    title: 'Create new user',
    desc: 'The account is created when you provision, with a temporary password that must be changed at next sign-in.',
    field: 'UPN to create (destination tenant)',
    hint: 'Use the destination tenant’s primary domain, e.g. jane.doe@destination-domain.com.',
    submit: 'Mark for auto-create',
    busy: 'Saving…',
  },
};

function MapModal({
  user,
  initialMode,
  onClose,
  onUpdated,
  onSaved,
}: {
  user: MigrationUser;
  /** "create" when opened from the auto-create toggle. */
  initialMode: MapMode;
  onClose: () => void;
  /** The Worker changed the row but the dialog stays open (e.g. target not found). */
  onUpdated: (updated: MigrationUser) => void;
  onSaved: (updated: MigrationUser) => void;
}) {
  const toast = useToast();
  const focusInvalid = useFocusFirstInvalid();
  const formRef = useRef<HTMLDivElement>(null);
  const groupName = useId();
  const descId = useId();
  const [mode, setMode] = useState<MapMode>(initialMode);
  const [targetEmail, setTargetEmail] = useState(user.targetEmail ?? user.targetUpn ?? '');
  const [saving, setSaving] = useState<MapMode | 'clear' | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hasTarget = Boolean(user.targetEmail || user.targetUpn);
  const copy = MODE_COPY[mode];

  const save = async (action: MapMode | 'clear') => {
    if (saving) return;
    const value = targetEmail.trim();
    setError(null);
    if (action !== 'clear' && !isEmailLike(value)) {
      setFieldError(
        action === 'create'
          ? 'Enter the UPN to create, e.g. jane.doe@destination-domain.com.'
          : 'Enter the destination address, e.g. jane.doe@destination-domain.com.',
      );
      focusInvalid(formRef.current);
      return;
    }
    setFieldError(null);
    setSaving(action);
    try {
      const updated = await usersApi.updateMapping(user.id, {
        targetEmail: action === 'clear' ? null : value,
        // null lets the Worker resolve (map) or derive (create) the UPN itself.
        targetUpn: null,
        mappingStatus: action === 'create' ? 'auto_create' : action === 'map' ? 'mapped' : 'unmapped',
      });
      if (updated?.mappingStatus === 'invalid') {
        // Keep the dialog open so the address can be fixed or switched to "Create new user".
        onUpdated(updated);
        setError(
          action === 'map'
            ? `${value} was not found in the destination tenant. Check the address, or choose “Create new user”.`
            : `The mapping for ${user.sourceEmail} is invalid. Check the address.`,
        );
        return;
      }
      toast.success(
        action === 'create'
          ? `${user.sourceEmail} will be created as ${updated?.targetUpn ?? value}.`
          : action === 'map'
            ? `Mapped to ${updated?.targetUpn ?? value}.`
            : 'Mapping cleared.',
      );
      onSaved(updated);
    } catch (e) {
      setError(describeError(e, 'The mapping could not be saved.'));
    } finally {
      setSaving(null);
    }
  };

  const busy = saving !== null;

  return (
    <Modal
      open
      onClose={onClose}
      dismissable={!busy}
      onSubmit={() => void save(mode)}
      title="Map user to destination"
      error={error}
      footer={
        <>
          {hasTarget && (
            <Button
              variant="ghost"
              className="mp-footer-lead"
              onClick={() => void save('clear')}
              loading={saving === 'clear'}
              loadingLabel="Clearing…"
              disabled={busy && saving !== 'clear'}
            >
              Clear mapping
            </Button>
          )}
          <ModalCancel disabled={busy} />
          <Button
            type="submit"
            variant="primary"
            leftIcon={mode === 'create' ? UserPlus : LinkIcon}
            loading={saving === mode}
            disabled={busy && saving !== mode}
            loadingLabel={copy.busy}
          >
            {copy.submit}
          </Button>
        </>
      }
    >
      <div ref={formRef} className="mp-map">
        <dl className="kv">
          <dt>Source user</dt>
          <dd className="mp-email">{user.sourceEmail}</dd>
          <dt>Current target</dt>
          <dd className="mp-email mp-email--target">{user.targetUpn ?? <span className="muted">Not resolved</span>}</dd>
        </dl>

        <fieldset className="mp-choice" disabled={busy}>
          <legend className="field__label">Destination account</legend>
          {(['map', 'create'] as const).map((m) => (
            <label key={m} className="mp-choice__option">
              <input
                type="radio"
                name={groupName}
                value={m}
                checked={mode === m}
                aria-labelledby={`${descId}-${m}-title`}
                aria-describedby={`${descId}-${m}`}
                onChange={() => {
                  setMode(m);
                  setFieldError(null);
                  setError(null);
                }}
              />
              <span className="mp-choice__text">
                <span className="mp-choice__title" id={`${descId}-${m}-title`}>
                  <Icon icon={m === 'create' ? UserPlus : LinkIcon} size={16} />
                  {MODE_COPY[m].title}
                </span>
                <span className="mp-choice__desc" id={`${descId}-${m}`}>
                  {MODE_COPY[m].desc}
                </span>
              </span>
            </label>
          ))}
        </fieldset>

        <Input
          label={copy.field}
          type="email"
          autoComplete="off"
          spellCheck={false}
          value={targetEmail}
          onChange={(e) => {
            setTargetEmail(e.target.value);
            setFieldError(null);
          }}
          placeholder="user@destination-primary-domain.com"
          error={fieldError}
          hint={copy.hint}
          data-autofocus
        />
      </div>
    </Modal>
  );
}

/** Footer Cancel that closes like Esc (honours the dialog's dismissable state). */
function ModalCancel({ disabled, label = 'Cancel' }: { disabled?: boolean; label?: string }) {
  const close = useModalClose();
  return (
    <Button variant="ghost" onClick={close} disabled={disabled}>
      {label}
    </Button>
  );
}

/* ---- One-time temp-password CSV download (§7.4) ---- */
function PasswordDownloadModal({
  open,
  onClose,
  onDownloaded,
  onNothingPending,
}: {
  open: boolean;
  onClose: () => void;
  onDownloaded: () => void;
  onNothingPending: () => void;
}) {
  const toast = useToast();
  const [ack, setAck] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every way of closing resets the acknowledgement (it is per download).
  useEffect(() => {
    if (!open) {
      setAck(false);
      setError(null);
    }
  }, [open]);

  const doDownload = async () => {
    if (!ack || downloading) return;
    setDownloading(true);
    setError(null);
    try {
      // Blob straight to the download manager: the plaintext never becomes a
      // JS string, React state or DOM text in this app.
      const blob = await provisioning.downloadPasswords(true);
      saveBlob(blob, `entrashift-temp-credentials-${todayUtc()}.csv`);
      toast.success(
        'Credentials downloaded. EntraShift no longer holds the passwords.',
        'One-time download complete',
      );
      onDownloaded();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'not_found') {
        toast.info(
          'No temporary passwords are pending. They may already have been downloaded (check the Audit Log for password_csv_download).',
        );
        onNothingPending();
      } else {
        setError(`${describeError(e, 'The download failed.')} The credentials are still pending.`);
      }
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      dismissable={!downloading}
      alert
      onSubmit={() => void doDownload()}
      error={error}
      title="Download temporary credentials"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={downloading}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="danger"
            leftIcon={Download}
            disabled={!ack}
            loading={downloading}
            loadingLabel="Preparing…"
          >
            Download CSV
          </Button>
        </>
      }
    >
      <div className="modal__consequence">
        <span style={{ flex: 'none' }}>
          <ShieldAlert size={20} strokeWidth={1.75} aria-hidden="true" />
        </span>
        <div>
          <strong>This file contains plaintext credentials.</strong> It is a{' '}
          <strong>one-time download</strong> — after it completes, the encrypted
          passwords are deleted and cannot be retrieved again. Every account
          is set to force a password change at next sign-in. Handle and delete the
          file per your credential-handling policy. The download is audit-logged.
        </div>
      </div>
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={ack}
          disabled={downloading}
          onChange={(e) => setAck(e.target.checked)}
          data-autofocus
        />
        <span>
          I understand this file contains credentials, it is a one-time download,
          and I will store and delete it securely.
        </span>
      </label>
      <p className="row gap-2 muted text-xs" style={{ marginTop: 'var(--space-4)' }}>
        <KeyRound size={14} strokeWidth={1.75} aria-hidden="true" />
        Passwords never appear in the browser UI — only in the downloaded file.
      </p>
    </Modal>
  );
}
