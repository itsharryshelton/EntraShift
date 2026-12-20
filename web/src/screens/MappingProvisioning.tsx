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
 */
import { useEffect, useMemo, useState } from 'react';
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
  useToast,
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

const MAP_BADGE: Record<MappingStatus, { label: string; variant: 'neutral' | 'success' | 'warning' | 'error' | 'info' }> = {
  unmapped: { label: 'Unmapped', variant: 'warning' },
  mapped: { label: 'Mapped', variant: 'success' },
  auto_create: { label: 'Auto-create', variant: 'info' },
  provisioned: { label: 'Provisioned', variant: 'success' },
  invalid: { label: 'Invalid target', variant: 'error' },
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

  const [editing, setEditing] = useState<{ user: MigrationUser; autoCreate: boolean } | null>(null);
  const [provisioningBusy, setProvisioningBusy] = useState(false);
  const [provisionFailures, setProvisionFailures] = useState<Array<{ email: string; reason: string }>>([]);
  const [jobSkips, setJobSkips] = useState<Array<{ email: string; workload?: Workload; reason: string }>>([]);
  const [pwModalOpen, setPwModalOpen] = useState(false);
  // Server-driven (GET /api/passwords): survives reloads and other browsers,
  // and clears once anyone has downloaded the CSV.
  const pendingState = useAsync((s) => provisioning.pending(s), []);
  const credentialsPending = (pendingState.data?.pending ?? 0) > 0;
  const [confirmStart, setConfirmStart] = useState(false);
  const [starting, setStarting] = useState(false);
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
      setEditing({ user: u, autoCreate: true });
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
        setProvisionFailures(
          res.failed.map((f) => ({
            email: byId.get(f.migrationUserId)?.sourceEmail ?? f.migrationUserId,
            reason: f.reason,
          })),
        );
        toast.error(
          `${res.failed.length} user${res.failed.length === 1 ? '' : 's'} failed to provision${
            res.provisioned.length ? `; ${res.provisioned.length} succeeded` : ''
          }. See the details above the table.`,
          'Provisioning incomplete',
        );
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
    try {
      const { created, skipped } = await jobsApi.create(ready.map((r) => r.id));
      toast.success(
        `${created.length} job${created.length === 1 ? '' : 's'} queued. Track them in the Migration Monitor.`,
      );
      setJobSkips(
        skipped.map((k) => ({
          email: byId.get(k.migrationUserId)?.sourceEmail ?? k.migrationUserId,
          workload: k.workload,
          reason: k.reason,
        })),
      );
      if (skipped.length) {
        toast.info(
          `${skipped.length} ${skipped.length === 1 ? 'entry was' : 'entries were'} skipped by the control plane. See the details above the table.`,
          'Some jobs not started',
        );
      }
      setConfirmStart(false);
      jobsState.reload();
    } catch (e) {
      toast.error(describeError(e, 'Could not queue jobs.'), 'Jobs not queued');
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
      mono: true,
      sortValue: (u) => u.sourceEmail,
      cell: (u) => <span className="mono text-xs">{u.sourceEmail}</span>,
    },
    {
      key: 'arrow',
      header: <span className="sr-only">maps to</span>,
      width: '32px',
      cell: () => <ArrowRight size={16} strokeWidth={1.75} color="var(--brand-shift-cyan)" aria-hidden="true" />,
    },
    {
      key: 'target',
      header: 'Target UPN (destination primary domain)',
      sortValue: (u) => u.targetUpn ?? u.targetEmail,
      cell: (u) =>
        u.targetUpn ? (
          <span className="mono text-xs">{u.targetUpn}</span>
        ) : u.targetEmail ? (
          <span className="stack">
            <span className="mono text-xs">{u.targetEmail}</span>
            <span className="text-xs muted">not resolved</span>
          </span>
        ) : (
          <span className="muted text-xs">— not set —</span>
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
            <Badge variant={m.variant}>{m.label}</Badge>
            {activeJobUsers.has(u.id) && <Badge variant="neutral">Migrating</Badge>}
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
          onClick={() => setEditing({ user: u, autoCreate: false })}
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
          Auto-created accounts were assigned random temporary passwords (force
          change at next sign-in). They are held encrypted and purged from D1 after
          a single CSV download.
        </Banner>
      )}

      {provisionFailures.length > 0 && (
        <Banner tone="error" title="Some users were not provisioned" onClose={() => setProvisionFailures([])}>
          <ul className="remediation-list">
            {provisionFailures.slice(0, 10).map((f) => (
              <li key={f.email}>
                <span className="mono text-xs">{f.email}</span> — {f.reason}
              </li>
            ))}
            {provisionFailures.length > 10 && <li>…and {provisionFailures.length - 10} more.</li>}
          </ul>
        </Banner>
      )}

      {jobSkips.length > 0 && (
        <Banner tone="warning" title="Some users were not started" onClose={() => setJobSkips([])}>
          <ul className="remediation-list">
            {jobSkips.slice(0, 10).map((k) => (
              <li key={`${k.email}:${k.workload ?? ''}`}>
                <span className="mono text-xs">{k.email}</span>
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
          {describeError(usersState.error, 'The control plane is unreachable.')}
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
          <div className="toolbar" style={{ padding: 'var(--space-4) var(--space-6) 0' }}>
            <div style={{ width: 280, maxWidth: '100%' }} role="search">
              <Input
                type="search"
                aria-label="Filter by source or target address"
                placeholder="Filter by address…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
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
          <div className="bulk-bar" role="status">
            <span className="bulk-bar__count">{selected.size} selected</span>
            <Button variant="ghost" size="sm" leftIcon={Trash2} onClick={() => setConfirmRemove(true)}>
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
              setEditing({ user: u, autoCreate: false });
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
          autoCreate={editing.autoCreate}
          onClose={() => setEditing(null)}
          onSaved={(updated) => {
            setEditing(null);
            applyUpdated(updated);
          }}
        />
      )}

      <ConfirmModal
        open={confirmStart}
        onClose={() => setConfirmStart(false)}
        onConfirm={startMigration}
        loading={starting}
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
function MapModal({
  user,
  autoCreate: autoCreateMode,
  onClose,
  onSaved,
}: {
  user: MigrationUser;
  /** Opened from the auto-create toggle: the address is the UPN to create. */
  autoCreate: boolean;
  onClose: () => void;
  onSaved: (updated: MigrationUser) => void;
}) {
  const toast = useToast();
  const [targetEmail, setTargetEmail] = useState(user.targetEmail ?? user.targetUpn ?? '');
  const [saving, setSaving] = useState<'map' | 'create' | 'clear' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (mode: 'map' | 'create' | 'clear') => {
    const value = targetEmail.trim();
    if (mode !== 'clear' && !isEmailLike(value)) {
      setError(
        mode === 'create'
          ? 'Enter the UPN to create, e.g. jane.doe@destination-domain.com.'
          : 'Enter the destination address, e.g. jane.doe@destination-domain.com.',
      );
      return;
    }
    setError(null);
    setSaving(mode);
    try {
      const updated = await usersApi.updateMapping(user.id, {
        targetEmail: mode === 'clear' ? null : value,
        // null lets the Worker resolve (map) or derive (create) the UPN itself.
        targetUpn: null,
        mappingStatus: mode === 'create' ? 'auto_create' : mode === 'map' ? 'mapped' : 'unmapped',
      });
      if (updated?.mappingStatus === 'invalid') {
        toast.error(
          mode === 'map'
            ? `${value} was not found in the destination tenant. Check the address, or create the user instead.`
            : `The mapping for ${user.sourceEmail} is invalid.`,
          'Target not resolved',
        );
      } else {
        toast.success(
          mode === 'create'
            ? `${user.sourceEmail} will be created as ${updated?.targetUpn ?? value}.`
            : mode === 'map'
              ? `Mapped to ${updated?.targetUpn ?? value}.`
              : 'Mapping cleared.',
        );
      }
      onSaved(updated);
    } catch (e) {
      toast.error(describeError(e, 'Could not save mapping.'), 'Mapping not saved');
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
      onSubmit={() => void save(autoCreateMode ? 'create' : 'map')}
      title={autoCreateMode ? 'Auto-create in destination' : 'Map user to destination'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          {!autoCreateMode && (user.targetEmail || user.targetUpn) && (
            <Button variant="ghost" onClick={() => void save('clear')} loading={saving === 'clear'} disabled={busy}>
              Clear mapping
            </Button>
          )}
          {autoCreateMode ? (
            <Button type="submit" variant="primary" leftIcon={UserCog} loading={saving === 'create'} disabled={busy} loadingLabel="Saving…">
              Mark for auto-create
            </Button>
          ) : (
            <>
              <Button variant="secondary" leftIcon={UserCog} onClick={() => void save('create')} loading={saving === 'create'} disabled={busy} loadingLabel="Saving…">
                Create instead
              </Button>
              <Button type="submit" variant="primary" loading={saving === 'map'} disabled={busy} loadingLabel="Resolving…">
                Map to existing user
              </Button>
            </>
          )}
        </>
      }
    >
      <dl className="kv" style={{ marginBottom: 'var(--space-4)' }}>
        <dt>Source user</dt>
        <dd className="mono text-xs">{user.sourceEmail}</dd>
        <dt>Current target</dt>
        <dd className="mono text-xs">{user.targetUpn ?? '— not resolved —'}</dd>
      </dl>
      <Input
        label={autoCreateMode ? 'UPN to create (destination tenant)' : 'Target email / UPN (destination tenant)'}
        className="input--mono"
        type="email"
        autoComplete="off"
        spellCheck={false}
        value={targetEmail}
        onChange={(e) => {
          setTargetEmail(e.target.value);
          setError(null);
        }}
        placeholder="user@destination-primary-domain.com"
        error={error}
        hint={
          autoCreateMode
            ? 'The account is created on provisioning with a random temporary password and force-change at next sign-in.'
            : 'The control plane looks this address up in the destination tenant and stores the resolved UPN. The tool never assumes source and target share a domain.'
        }
      />
    </Modal>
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

  // Every way of closing resets the acknowledgement (it is per download).
  useEffect(() => {
    if (!open) setAck(false);
  }, [open]);

  const doDownload = async () => {
    if (!ack || downloading) return;
    setDownloading(true);
    try {
      // Blob straight to the download manager: the plaintext never becomes a
      // JS string, React state or DOM text in this app.
      const blob = await provisioning.downloadPasswords(true);
      saveBlob(blob, `entrashift-temp-credentials-${todayUtc()}.csv`);
      toast.success(
        'Credentials downloaded. The plaintext has been purged from the control plane.',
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
        toast.error(
          `${describeError(e, 'Download failed.')} The credentials are still pending.`,
          'Download failed',
        );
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
          passwords are purged from D1 and cannot be retrieved again. Every account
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
