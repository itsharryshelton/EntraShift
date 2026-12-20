/**
 * Screen 9 — Settings (branding §8.9, SoW Phase 0/4/5).
 *
 * Engine/app configuration: concurrency caps, poll floor, retry budget, and
 * audit retention. Also surfaces secret-rotation (delegated to Tenant
 * Connections — secrets are never entered or shown here) and the VM ↔ control
 * -plane service-token auth model.
 *
 * Unsaved edits raise a sticky save bar at the bottom of the page (change
 * count, Discard, Save changes). A failed save lists every invalid field in an
 * error summary (links to the fields) and moves focus to the first one. The
 * OneDrive upload threshold is edited in MB and sent in bytes.
 *
 * Saving sends ONLY the fields the engineer changed, never `paused` (that flag
 * belongs to the budget governor — echoing a stale value back could un-pause
 * the engine). Every field is validated against the same bounds the Worker
 * enforces (worker/src/routes/config.ts) before anything is sent.
 *
 * SECURITY: this screen never displays or accepts secrets. The master
 * encryption key and OIDC/tenant secrets live only in the Worker (Worker Secret
 * + envelope-encrypted D1). Rotation happens via re-entry on the Tenant screen.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Save,
  KeyRound,
  ServerCog,
  Clock,
  Gauge,
  ArrowRight,
  RefreshCw,
  Undo2,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  Button,
  ButtonLink,
  Input,
  Banner,
  Icon,
  useToast,
  useFocusFirstInvalid,
} from '../components';
import { useAsync } from '../lib/useAsync';
import { setPollFloorSec } from '../lib/usePoll';
import {
  config as configApi,
  describeError,
  ApiError,
  type AppConfig,
  type AppConfigPatch,
} from '../lib/api';
import { formatCount } from '../lib/format';
import { validateIntRange } from '../lib/validate';
import { CONFIG_BOUNDS, type ConfigKey } from '@shared/contracts';
import './Settings.css';

/**
 * Editable numeric fields and the bounds the Worker enforces — the same table the Worker
 * validates PATCH /api/config against (shared/contracts.ts), so the two can't drift.
 * `budgetSoftFraction` is not edited here.
 */
const EDITABLE = [
  'perMailboxConcurrency',
  'perTenantConcurrency',
  'exchangeExportBatchSize',
  'itemMaxRetries',
  'onedriveUploadSessionThresholdBytes',
  'minPollIntervalSec',
  'auditRetentionDays',
] as const satisfies readonly ConfigKey[];

export const FIELD_BOUNDS = Object.fromEntries(
  EDITABLE.map((k) => [k, { min: CONFIG_BOUNDS[k].min, max: CONFIG_BOUNDS[k].max }]),
) as Record<(typeof EDITABLE)[number], { min: number; max: number }>;

export type FieldKey = keyof typeof FIELD_BOUNDS;
const FIELD_KEYS = Object.keys(FIELD_BOUNDS) as FieldKey[];

/**
 * Form values as typed. Every field holds the server value as text, except
 * the OneDrive threshold, which the engineer edits in MB (1 MB = 1,048,576
 * bytes) and which is converted back to bytes when saving.
 */
export type FormValues = Record<FieldKey, string>;

export const BYTES_PER_MB = 1_048_576;
const MB_FIELD = 'onedriveUploadSessionThresholdBytes' satisfies FieldKey;

/** Bytes → MB text: whole MB where exact, otherwise two decimals. */
export function bytesToMbText(bytes: number): string {
  const mb = bytes / BYTES_PER_MB;
  return Number.isInteger(mb) ? String(mb) : String(Math.round(mb * 100) / 100);
}

/** MB text → whole bytes (NaN when empty or not a number). */
export function mbTextToBytes(text: string): number {
  const t = text.trim();
  if (t === '') return Number.NaN;
  return Math.round(Number(t) * BYTES_PER_MB);
}

const FIELD_LABEL: Record<FieldKey, string> = {
  perMailboxConcurrency: 'Per-mailbox concurrency',
  perTenantConcurrency: 'Per-tenant concurrency',
  exchangeExportBatchSize: 'Exchange export batch size',
  itemMaxRetries: 'Item retry budget',
  onedriveUploadSessionThresholdBytes: 'OneDrive upload-session threshold (MB)',
  minPollIntervalSec: 'Minimum poll interval (seconds)',
  auditRetentionDays: 'Audit retention (days)',
};

/** DOM id of a field's input, for the error summary links. */
export const fieldId = (key: FieldKey) => `setting-${key}`;

function toFormValue(key: FieldKey, v: unknown): string {
  if (typeof v !== 'number') return v == null ? '' : String(v);
  return key === MB_FIELD ? bytesToMbText(v) : String(v);
}

function toForm(cfg: AppConfig): FormValues {
  const out = {} as FormValues;
  for (const k of FIELD_KEYS) out[k] = toFormValue(k, cfg[k as keyof AppConfig]);
  return out;
}

/** The value the Worker receives for a field. */
function toServerValue(key: FieldKey, text: string): number {
  return key === MB_FIELD ? mbTextToBytes(text) : Number(text.trim());
}

/** Fields the server actually returned (others are not shown or sent). */
export function presentKeys(cfg: AppConfig): FieldKey[] {
  return FIELD_KEYS.filter((k) => typeof cfg[k as keyof AppConfig] === 'number');
}

function validateMb(text: string, minBytes: number, maxBytes: number): string | null {
  const t = text.trim();
  if (t === '') return 'Enter a value.';
  const n = Number(t);
  if (!Number.isFinite(n)) return 'Enter a number of MB, e.g. 4 or 10.5.';
  const bytes = Math.round(n * BYTES_PER_MB);
  if (bytes < minBytes || bytes > maxBytes) {
    return `Must be between ${bytesToMbText(minBytes)} and ${bytesToMbText(maxBytes)} MB.`;
  }
  return null;
}

/** Validate the given fields; returns per-field error messages. */
export function validateConfigForm(
  values: FormValues,
  keys: FieldKey[] = FIELD_KEYS,
): Partial<Record<FieldKey, string>> {
  const errors: Partial<Record<FieldKey, string>> = {};
  for (const k of keys) {
    const { min, max } = FIELD_BOUNDS[k];
    const err =
      k === MB_FIELD ? validateMb(values[k], min, max) : validateIntRange(values[k], min, max);
    if (err) errors[k] = err;
  }
  return errors;
}

/** Fields whose text differs from what the server sent (what the save bar counts). */
export function changedKeys(original: AppConfig, values: FormValues): FieldKey[] {
  return presentKeys(original).filter(
    (k) => values[k].trim() !== toFormValue(k, original[k as keyof AppConfig]),
  );
}

/** Only the fields that differ from the server copy, in server units — never `paused`. */
export function diffConfig(original: AppConfig, values: FormValues): AppConfigPatch {
  const patch: AppConfigPatch = {};
  for (const k of changedKeys(original, values)) {
    if (values[k].trim() === '') continue;
    const next = toServerValue(k, values[k]);
    if (next !== original[k as keyof AppConfig]) {
      (patch as Record<string, number>)[k] = next;
    }
  }
  return patch;
}

export function Settings() {
  const toast = useToast();
  const { data, loading, error, reload, setData } = useAsync<AppConfig>((s) => configApi.get(s), []);
  const [form, setForm] = useState<FormValues | null>(null);
  const [touched, setTouched] = useState<Partial<Record<FieldKey, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const focusInvalid = useFocusFirstInvalid();

  // Seed the form from the server copy (initial load and after a reload).
  useEffect(() => {
    if (data) {
      setForm(toForm(data));
      setTouched({});
      setSubmitted(false);
    }
  }, [data]);

  const keys = useMemo(() => (data ? presentKeys(data) : []), [data]);
  const errors = useMemo(() => (form ? validateConfigForm(form, keys) : {}), [form, keys]);
  const changed = useMemo(() => (form && data ? changedKeys(data, form) : []), [form, data]);
  const patch = useMemo(() => (form && data ? diffConfig(data, form) : {}), [form, data]);
  const dirty = changed.length > 0;
  const errorKeys = keys.filter((k) => errors[k]);
  const hasErrors = errorKeys.length > 0;

  // Warn before leaving with unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const set = (key: FieldKey, value: string) =>
    setForm((f) => (f ? { ...f, [key]: value } : f));

  const errorFor = (key: FieldKey) =>
    (touched[key] || submitted) && errors[key] ? errors[key]! : null;

  const discard = () => {
    if (!data) return;
    setForm(toForm(data));
    setTouched({});
    setSubmitted(false);
  };

  /** The save bar is about to unmount; keep focus in the page, not on <body>. */
  const keepFocusAfterSave = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('.settings-savebar')) {
      document.getElementById('main')?.focus({ preventScroll: true });
    }
  };

  const save = async () => {
    setSubmitted(true);
    if (!form || !data) return;
    if (hasErrors) {
      focusInvalid(formRef.current);
      return;
    }
    const count = Object.keys(patch).length;
    if (!count) {
      discard(); // only equivalent values (e.g. "4.0" for 4) were typed
      return;
    }
    setSaving(true);
    try {
      const saved = await configApi.update(patch);
      keepFocusAfterSave();
      if (saved) {
        setData(() => saved);
        setPollFloorSec(saved.minPollIntervalSec);
      } else {
        reload();
      }
      toast.success(
        `Saved ${count} setting${count === 1 ? '' : 's'}. The engine picks changes up on its next config poll.`,
      );
    } catch (e) {
      toast.error(
        e instanceof ApiError && e.code === 'validation'
          ? `The control plane rejected the change: ${e.message}`
          : describeError(e, 'Could not save configuration.'),
        'Settings not saved',
      );
    } finally {
      setSaving(false);
    }
  };

  const numberField = (key: FieldKey, hint: ReactNode) => {
    const { min, max } = FIELD_BOUNDS[key];
    const mb = key === MB_FIELD;
    return (
      <Input
        id={fieldId(key)}
        label={FIELD_LABEL[key]}
        type="number"
        inputMode={mb ? 'decimal' : 'numeric'}
        min={mb ? min / BYTES_PER_MB : min}
        max={mb ? max / BYTES_PER_MB : max}
        step={mb ? 'any' : 1}
        required
        value={form?.[key] ?? ''}
        onChange={(e) => set(key, e.target.value)}
        onBlur={() => setTouched((t) => ({ ...t, [key]: true }))}
        hint={hint}
        error={errorFor(key)}
      />
    );
  };

  const showForm = Boolean(form && data);
  const mbBytes = form ? mbTextToBytes(form[MB_FIELD]) : Number.NaN;

  return (
    <form
      ref={formRef}
      className="section-gap settings-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <PageHeader
        title="Settings"
        description="Engine runtime configuration, secret rotation, and the VM service-token status. Conservative defaults are tuned to stay inside the Cloudflare Free Tier."
      />

      {error && !data && (
        <Banner
          tone="error"
          title="Could not load configuration"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={reload}>
              Retry
            </Button>
          }
        >
          {describeError(error, 'The control plane is unreachable.')} Settings can’t be
          edited until the current values are known.
        </Banner>
      )}

      {submitted && hasErrors && (
        <Banner
          tone="error"
          live="assertive"
          className="settings-errors"
          title={`Fix ${errorKeys.length} field${errorKeys.length === 1 ? '' : 's'} before saving`}
        >
          <ul className="settings-errors__list">
            {errorKeys.map((k) => (
              <li key={k}>
                <a
                  href={`#${fieldId(k)}`}
                  onClick={(e) => {
                    // Focus the field itself: a bare fragment jump only scrolls,
                    // and would add the hash to the router's URL.
                    e.preventDefault();
                    document.getElementById(fieldId(k))?.focus();
                  }}
                >
                  {FIELD_LABEL[k]}
                </a>
                : {errors[k]}
              </li>
            ))}
          </ul>
        </Banner>
      )}

      {data?.paused && (
        <Banner tone="warning" title="Budget governor active">
          The free-tier budget governor has paused non-essential work. The engine is
          idling until daily counters reset (UTC) or usage falls below the soft
          threshold. This flag is managed by the governor and can’t be changed here.
        </Banner>
      )}

      {/* Engine throughput / throttling */}
      <Card
        title={
          <span className="row gap-2">
            <Icon icon={Gauge} size={18} /> Engine throughput & throttling
          </span>
        }
        subtitle="Concurrency caps and retry budget. Lower values are gentler on Graph throttling."
      >
        {!showForm ? (
          <SkeletonForm failed={Boolean(error) && !loading} />
        ) : (
          <div className="grid-cards grid-2">
            {numberField('perMailboxConcurrency', 'Parallel operations against a single mailbox (1–10).')}
            {numberField('perTenantConcurrency', 'Parallel mailboxes/drives per tenant (1–20).')}
            {numberField('exchangeExportBatchSize', 'Graph hard limit is 20 items per exportItems call.')}
            {numberField('itemMaxRetries', 'Retries before an item is skip-and-logged (0–20).')}
            {numberField(
              MB_FIELD,
              <>
                Files larger than this use resumable upload sessions (Graph requires them
                above 4 MB). Range {bytesToMbText(FIELD_BOUNDS[MB_FIELD].min)}–
                {bytesToMbText(FIELD_BOUNDS[MB_FIELD].max)} MB
                {Number.isFinite(mbBytes) && (
                  <>
                    , sent as <span className="tabular-nums">{formatCount(mbBytes)}</span> bytes
                  </>
                )}
                .
              </>,
            )}
          </div>
        )}
      </Card>

      {/* Poll floor + retention (free-tier discipline) */}
      <Card
        title={
          <span className="row gap-2">
            <Icon icon={Clock} size={18} /> Free-tier discipline
          </span>
        }
        subtitle="Server-enforced poll floor and audit retention keep Cloudflare usage inside Free Tier."
      >
        {!showForm ? (
          <SkeletonForm failed={Boolean(error) && !loading} />
        ) : (
          <div className="grid-cards grid-2">
            {numberField(
              'minPollIntervalSec',
              'Floor is 30s — the engine and this console never poll faster (D1 write budget).',
            )}
            {keys.includes('auditRetentionDays') &&
              numberField(
                'auditRetentionDays',
                `Rolling window; export to CSV before pruning. Default 90, range ${FIELD_BOUNDS.auditRetentionDays.min}–${FIELD_BOUNDS.auditRetentionDays.max}.`,
              )}
          </div>
        )}
      </Card>

      {/* Secret rotation — delegated, never here */}
      <Card
        title={
          <span className="row gap-2">
            <Icon icon={KeyRound} size={18} /> Secret rotation
          </span>
        }
        actions={
          <ButtonLink to="/tenants" variant="secondary" size="sm" rightIcon={ArrowRight}>
            Tenant Connections
          </ButtonLink>
        }
      >
        <Banner tone="info" title="Secrets are never entered or shown on this screen">
          Tenant client secrets are rotated by re-entry on the Tenant Connections
          screen and are AES-256-GCM envelope-encrypted in the Worker. The master
          encryption key is a Cloudflare Worker Secret set out-of-band via{' '}
          <span className="mono text-xs">wrangler secret put</span> — it is never
          in source, the dashboard, or the browser.
        </Banner>
      </Card>

      {/* VM / service-token status */}
      <Card
        title={
          <span className="row gap-2">
            <Icon icon={ServerCog} size={18} /> Migration engine (Azure VM)
          </span>
        }
        subtitle="Authenticated to the control plane via a Cloudflare Access service token."
      >
        <dl className="kv">
          <dt>Auth mechanism</dt>
          <dd className="text-sm">Cloudflare Access service token (Cf-Access headers)</dd>
          <dt>Queue consumption</dt>
          <dd className="text-sm muted">
            HTTP pull with a queue-consume-scoped Cloudflare API token (not a Worker
            consumer). Job dispatch only — all progress flows through D1.
          </dd>
          <dt>Credential store</dt>
          <dd className="text-sm muted">
            Azure Key Vault, accessed by the VM via managed identity. Each
            credential is independently revocable.
          </dd>
          <dt>Live health</dt>
          <dd className="text-sm muted">
            Not reported to the console yet. Check job “Updated” times in the
            Migration Monitor: jobs that stop updating suggest the engine is down.
          </dd>
        </dl>
      </Card>

      {showForm && (dirty || saving) && (
        <div className="settings-savebar" role="region" aria-label="Unsaved changes">
          <p className="settings-savebar__count">
            <span className="tabular-nums">{changed.length}</span> unsaved change
            {changed.length === 1 ? '' : 's'}
          </p>
          <div className="row gap-2">
            <Button variant="ghost" leftIcon={Undo2} disabled={saving} onClick={discard}>
              Discard
            </Button>
            <Button type="submit" variant="primary" leftIcon={Save} loading={saving} loadingLabel="Saving…">
              Save changes
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}

function SkeletonForm({ failed }: { failed: boolean }) {
  if (failed) {
    return <p className="text-sm muted">Unavailable until the configuration loads.</p>;
  }
  return (
    <div className="grid-cards grid-2" aria-busy="true">
      <span className="sr-only">Loading configuration…</span>
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="stack gap-2" aria-hidden="true">
          <div className="skeleton" style={{ height: 14, width: 140 }} />
          <div className="skeleton" style={{ height: 36 }} />
        </div>
      ))}
    </div>
  );
}
