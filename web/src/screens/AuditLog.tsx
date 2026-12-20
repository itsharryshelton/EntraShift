/**
 * Screen 8 — Audit Log (branding §8.8, SoW Phase 5).
 *
 * Read-only viewer over the D1 audit log. Filter by actor / action / date range,
 * monospace detail column, and CSV export (used before the rolling retention
 * prune). Every administrative action across the console is recorded
 * server-side with actor UPN + UTC timestamp.
 *
 * Sensitive actions (tenant connect/disconnect, secret rotation, provisioning,
 * password CSV download, config change, audit export) get a neutral badge with
 * a ShieldAlert icon; red is reserved for failures. The "Sensitive" chip
 * (?sensitive=1) filters the rows already loaded, client-side, and says so.
 *
 * Applied filters live in the URL (?actor=&action=&from=&to=) so an
 * investigation can be bookmarked or shared. Dates are whole UTC days: the
 * "To" day is inclusive (sent as 23:59:59.999Z — a bare date would exclude
 * everything logged on that day, because the Worker compares ISO strings).
 */
import { useEffect, useRef, useState } from 'react';
import { ScrollText, Download, Search, X, RefreshCw, ShieldAlert } from 'lucide-react';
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
  Time,
  useToast,
  useFocusFirstInvalid,
  type Column,
} from '../components';
import { audit, describeError, isAbortError, type AuditQuery } from '../lib/api';
import { useSetQuery } from '../lib/useQueryState';
import { useSearchParams } from 'react-router-dom';
import { formatCount } from '../lib/format';
import { dayEndIso, dayStartIso, todayUtc } from '../lib/validate';
import type { AuditEntry, AuditAction } from '@shared/contracts';
import './AuditLog.css';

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

/**
 * Security-relevant actions: they change who or what can reach a tenant,
 * create accounts, expose credentials, or change or extract the record itself.
 * Shown neutral + ShieldAlert (they succeeded; red is for failures only).
 */
export const SENSITIVE_ACTIONS: ReadonlySet<AuditAction> = new Set<AuditAction>([
  'tenant_connect',
  'tenant_disconnect',
  'secret_rotate',
  'provision',
  'password_csv_download',
  'config_change',
  'audit_export',
]);

export const isSensitive = (e: Pick<AuditEntry, 'action'>) => SENSITIVE_ACTIONS.has(e.action);

const actionLabel = (a: AuditAction) => a.replace(/_/g, ' ');

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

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
  // Client-side over the loaded rows, so it is not part of `applied` (no refetch).
  const sensitiveOnly = params.get('sensitive') === '1';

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
  const filtersRef = useRef<HTMLFormElement>(null);
  const focusInvalid = useFocusFirstInvalid();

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
      focusInvalid(filtersRef.current);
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
    setQuery({ actor: null, action: null, from: null, to: null, sensitive: null });
  };

  const toggleSensitive = () => setQuery({ sensitive: sensitiveOnly ? null : '1' });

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
      width: '200px',
      cell: (e) => <Time value={e.createdAt} format="datetime" className="text-sm" />,
    },
    {
      key: 'actor',
      header: 'Actor',
      cell: (e) => (
        <button
          type="button"
          className="audit-actor"
          title={`Show only entries by ${e.actorUpn}`}
          onClick={() => setQuery({ actor: e.actorUpn })}
        >
          <span className="sr-only">Filter by </span>
          {e.actorUpn}
        </button>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      cell: (e) =>
        isSensitive(e) ? (
          <Badge variant="neutral" icon={ShieldAlert}>
            {actionLabel(e.action)}
            <span className="sr-only">, sensitive</span>
          </Badge>
        ) : (
          <Badge variant="neutral">{actionLabel(e.action)}</Badge>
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
      cell: (e) => <span className="mono text-xs audit-detail">{e.detail ?? '—'}</span>,
    },
  ];

  const hasApplied = Boolean(applied.actor || applied.action || applied.from || applied.to);
  const dirty = JSON.stringify({ ...form, actor: form.actor.trim() }) !== appliedKey;
  const rows = sensitiveOnly ? entries.filter(isSensitive) : entries;

  let note = '';
  if (!loading && error == null) {
    note = sensitiveOnly
      ? `${formatCount(rows.length)} sensitive of ${plural(entries.length, 'loaded entry', 'loaded entries')}.` +
        (cursor ? ' Only loaded entries are filtered: load more to look further back.' : '')
      : `${plural(entries.length, 'entry', 'entries')} loaded, newest first.` +
        (cursor ? ' More are available.' : '');
  }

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
          ref={filtersRef}
          className="audit-filters"
          aria-label="Audit log filters"
          // The date range is checked in apply(); native min/max validation
          // would block the submit with a browser bubble instead.
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <div className="audit-filters__actor">
            <Input
              label="Actor UPN"
              type="search"
              data-page-search=""
              placeholder="engineer@msp.com"
              autoComplete="off"
              spellCheck={false}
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
                  {actionLabel(a)}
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
          {/* An empty label row lines the buttons up with the inputs, whatever
              hints or errors sit under the fields. */}
          <div className="field">
            <span className="field__label" aria-hidden="true">
              &nbsp;
            </span>
            <div className="row gap-2">
              <Button type="submit" variant={dirty ? 'primary' : 'secondary'} leftIcon={Search}>
                Apply
              </Button>
              {(hasApplied || dirty || sensitiveOnly) && (
                <Button type="button" variant="ghost" leftIcon={X} onClick={clear}>
                  Clear
                </Button>
              )}
            </div>
          </div>
        </form>

        <div className="audit-subbar">
          <button
            type="button"
            className="audit-chip"
            aria-pressed={sensitiveOnly}
            onClick={toggleSensitive}
          >
            <Icon icon={ShieldAlert} size={16} />
            Sensitive
          </button>
          <p className="audit-subbar__note" role="status">
            {note}
          </p>
        </div>

        {error != null && (
          <div className="audit-banner">
            <Banner
              tone="error"
              live="polite"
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
          rows={rows}
          rowKey={(e) => e.id}
          loading={loading}
          caption={sensitiveOnly ? 'Sensitive audit log entries, newest first' : 'Audit log entries, newest first'}
          emptyState={
            <EmptyState
              icon={ScrollText}
              message={
                error != null
                  ? 'Audit entries are unavailable.'
                  : sensitiveOnly && entries.length > 0
                    ? `No sensitive actions among the ${plural(entries.length, 'loaded entry', 'loaded entries')}.`
                    : hasApplied || sensitiveOnly
                      ? 'No audit entries match the current filters.'
                      : 'No audit entries recorded yet.'
              }
              action={
                sensitiveOnly && entries.length > 0 ? (
                  <Button variant="secondary" onClick={toggleSensitive}>
                    Show all entries
                  </Button>
                ) : hasApplied || sensitiveOnly ? (
                  <Button variant="secondary" onClick={clear}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          }
        />

        {cursor && !loading && (
          <div className="audit-more">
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
