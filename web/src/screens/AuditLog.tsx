/**
 * Screen 8 — Audit Log (branding §8.8, SoW Phase 5).
 *
 * Read-only viewer over the D1 audit log. Filter by actor / action / date range,
 * monospace detail column, and CSV export (used before the rolling retention
 * prune). Every administrative action across the console is recorded
 * server-side with actor UPN + UTC timestamp.
 *
 * Applied filters live in the URL (?actor=&action=&from=&to=) so an
 * investigation can be bookmarked or shared. Dates are whole UTC days: the
 * "To" day is inclusive (sent as 23:59:59.999Z — a bare date would exclude
 * everything logged on that day, because the Worker compares ISO strings).
 */
import { useEffect, useRef, useState } from 'react';
import { ScrollText, Download, Search, X, RefreshCw } from 'lucide-react';
import {
  Card,
  PageHeader,
  Button,
  Input,
  Badge,
  Banner,
  DataGrid,
  EmptyState,
  Icon,
  useToast,
  type Column,
} from '../components';
import { audit, describeError, isAbortError, type AuditQuery } from '../lib/api';
import { useSetQuery } from '../lib/useQueryState';
import { useSearchParams } from 'react-router-dom';
import { formatDateTimeUtc } from '../lib/format';
import { dayEndIso, dayStartIso, todayUtc } from '../lib/validate';
import type { AuditEntry, AuditAction } from '@shared/contracts';

// All audit actions from contracts.ts, for the filter dropdown.
const ACTIONS: AuditAction[] = [
  'sign_in',
  'sign_out',
  'tenant_connect',
  'tenant_disconnect',
  'tenant_test',
  'secret_rotate',
  'user_select',
  'csv_import',
  'mapping_change',
  'provision',
  'password_csv_download',
  'job_start',
  'job_cancel',
  'job_retry',
  'config_change',
  'audit_export',
];

// Sensitive/notable actions get a colored badge; the rest are neutral.
const ACTION_VARIANT: Partial<Record<AuditAction, 'warning' | 'error' | 'info'>> = {
  tenant_disconnect: 'error',
  secret_rotate: 'warning',
  password_csv_download: 'error',
  provision: 'info',
  job_cancel: 'warning',
};

/** Form values: dates are YYYY-MM-DD as typed into <input type="date">. */
export interface AuditFilters {
  actor: string;
  action: AuditAction | '';
  from: string;
  to: string;
}

/** Turn the form's whole-day dates into the inclusive ISO range the Worker expects. */
export function toAuditQuery(f: AuditFilters): AuditQuery {
  return {
    actor: f.actor.trim() || undefined,
    action: f.action || undefined,
    from: f.from ? dayStartIso(f.from) : undefined,
    to: f.to ? dayEndIso(f.to) : undefined,
  };
}

function readFilters(params: URLSearchParams): AuditFilters {
  const action = params.get('action') ?? '';
  return {
    actor: params.get('actor') ?? '',
    action: (ACTIONS as string[]).includes(action) ? (action as AuditAction) : '',
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
  };
}

export function AuditLog() {
  const toast = useToast();
  const [params] = useSearchParams();
  const setQuery = useSetQuery();
  const applied = readFilters(params);
  const appliedKey = JSON.stringify(applied);

  const [form, setForm] = useState<AuditFilters>(applied);
  const [formError, setFormError] = useState<string | null>(null);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [exporting, setExporting] = useState(false);
  const [nonce, setNonce] = useState(0);
  const generation = useRef(0);

  // Keep the form in step with the URL (back/forward, shared links).
  useEffect(() => {
    setForm(applied);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedKey]);

  useEffect(() => {
    const gen = ++generation.current;
    const controller = new AbortController();
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    audit
      .list(toAuditQuery(applied), controller.signal)
      .then((page) => {
        if (gen !== generation.current) return;
        setEntries(page.items);
        setCursor(page.cursor);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (isAbortError(e) || gen !== generation.current) return;
        setError(e);
        setEntries([]);
        setCursor(null);
        setLoading(false);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedKey, nonce]);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    const gen = generation.current;
    setLoadingMore(true);
    try {
      const page = await audit.list({ ...toAuditQuery(applied), cursor });
      if (gen !== generation.current) return; // filters changed meanwhile
      setEntries((prev) => {
        const seen = new Set(prev.map((e) => e.id));
        return [...prev, ...page.items.filter((e) => !seen.has(e.id))];
      });
      setCursor(page.cursor);
    } catch (e) {
      if (gen === generation.current) toast.error(describeError(e, 'Could not load more entries.'));
    } finally {
      if (gen === generation.current) setLoadingMore(false);
    }
  };

  const apply = () => {
    if (form.from && form.to && form.from > form.to) {
      setFormError('“From” must be on or before “To”.');
      return;
    }
    setFormError(null);
    setQuery({
      actor: form.actor.trim() || null,
      action: form.action || null,
      from: form.from || null,
      to: form.to || null,
    });
    // Re-applying identical filters should still refetch.
    if (JSON.stringify({ ...form, actor: form.actor.trim() }) === appliedKey) setNonce((n) => n + 1);
  };

  const clear = () => {
    setFormError(null);
    setForm({ actor: '', action: '', from: '', to: '' });
    setQuery({ actor: null, action: null, from: null, to: null });
  };

  const exportCsv = async () => {
    setExporting(true);
    try {
      await audit.exportCsv(toAuditQuery(applied));
      toast.success('Audit log exported. The export itself is recorded in the log.');
    } catch (e) {
      toast.error(describeError(e, 'The audit log could not be exported.'), 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  const columns: Column<AuditEntry>[] = [
    {
      key: 'time',
      header: 'Timestamp (UTC)',
      width: '210px',
      cell: (e) => <span className="mono text-xs">{formatDateTimeUtc(e.createdAt)}</span>,
    },
    {
      key: 'actor',
      header: 'Actor',
      cell: (e) => (
        <button
          type="button"
          className="list-btn"
          style={{ padding: 0, width: 'auto', display: 'inline' }}
          title={`Show only entries by ${e.actorUpn}`}
          onClick={() => setQuery({ actor: e.actorUpn })}
        >
          {e.actorUpn}
        </button>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      cell: (e) => (
        <Badge variant={ACTION_VARIANT[e.action] ?? 'neutral'}>
          {e.action.replace(/_/g, ' ')}
        </Badge>
      ),
    },
    {
      key: 'target',
      header: 'Target',
      cell: (e) => <span className="text-sm">{e.target ?? '—'}</span>,
    },
    {
      key: 'detail',
      header: 'Detail',
      mono: true,
      cell: (e) => (
        <span className="mono text-xs" style={{ wordBreak: 'break-all' }}>
          {e.detail ?? '—'}
        </span>
      ),
    },
  ];

  const hasApplied = Boolean(applied.actor || applied.action || applied.from || applied.to);
  const dirty = JSON.stringify({ ...form, actor: form.actor.trim() }) !== appliedKey;

  return (
    <div className="section-gap">
      <PageHeader
        title="Audit Log"
        description="Read-only record of every administrative action. Rolling retention window — export to CSV before pruning."
        actions={
          <Button
            variant="secondary"
            leftIcon={Download}
            loading={exporting}
            loadingLabel="Exporting…"
            onClick={() => void exportCsv()}
          >
            {hasApplied ? 'Export filtered CSV' : 'Export CSV'}
          </Button>
        }
      />

      <Card flush>
        <form
          className="toolbar"
          style={{ padding: 'var(--space-4) var(--space-6)', alignItems: 'flex-start' }}
          aria-label="Audit log filters"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <div style={{ width: 240 }}>
            <Input
              label="Actor UPN"
              placeholder="engineer@msp.com"
              value={form.actor}
              onChange={(e) => setForm((f) => ({ ...f, actor: e.target.value }))}
              hint="Exact match"
            />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="audit-action">
              Action
            </label>
            <select
              id="audit-action"
              className="select"
              value={form.action}
              onChange={(e) =>
                setForm((f) => ({ ...f, action: e.target.value as AuditAction | '' }))
              }
            >
              <option value="">All actions</option>
              {ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {a.replace(/_/g, ' ')}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Input
              label="From (UTC)"
              type="date"
              value={form.from}
              max={form.to || todayUtc()}
              onChange={(e) => setForm((f) => ({ ...f, from: e.target.value }))}
              error={formError}
            />
          </div>
          <div>
            <Input
              label="To (UTC, inclusive)"
              type="date"
              value={form.to}
              min={form.from || undefined}
              onChange={(e) => setForm((f) => ({ ...f, to: e.target.value }))}
            />
          </div>
          <div className="row gap-2" style={{ alignSelf: 'flex-end', paddingBottom: formError ? 22 : 0 }}>
            <Button type="submit" variant={dirty ? 'primary' : 'secondary'} leftIcon={Search}>
              Apply
            </Button>
            {(hasApplied || dirty) && (
              <Button type="button" variant="ghost" leftIcon={X} onClick={clear}>
                Clear
              </Button>
            )}
          </div>
        </form>

        {error != null && (
          <div style={{ padding: '0 var(--space-6) var(--space-4)' }}>
            <Banner
              tone="error"
              title="Could not load the audit log"
              action={
                <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={() => setNonce((n) => n + 1)}>
                  Retry
                </Button>
              }
            >
              {describeError(error, 'The control plane is unreachable.')}
            </Banner>
          </div>
        )}

        <DataGrid
          columns={columns}
          rows={entries}
          rowKey={(e) => e.id}
          loading={loading}
          caption="Audit log entries, newest first"
          emptyState={
            <EmptyState
              icon={ScrollText}
              message={
                error != null
                  ? 'Audit entries are unavailable.'
                  : hasApplied
                    ? 'No audit entries match the current filters.'
                    : 'No audit entries recorded yet.'
              }
              action={
                hasApplied ? (
                  <Button variant="secondary" onClick={clear}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          }
        />

        {cursor && !loading && (
          <div className="row" style={{ justifyContent: 'center', padding: 'var(--space-4)' }}>
            <Button
              variant="secondary"
              loading={loadingMore}
              loadingLabel="Loading…"
              onClick={() => void loadMore()}
            >
              Load more
            </Button>
          </div>
        )}
      </Card>

      <p className="panel-note row gap-2">
        <Icon icon={ScrollText} size={14} />
        The engine writes its own structured JSON-lines log on the VM (job
        lifecycle, throttling, item errors). This viewer shows only the
        control-plane audit trail from D1.
      </p>
    </div>
  );
}
