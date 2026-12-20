/**
 * Screen 9 — Settings (branding §8.9, SoW Phase 0/4/5).
 *
 * Engine/app configuration: concurrency caps, poll floor, retry budget, and
 * audit retention. Also surfaces secret-rotation (delegated to Tenant
 * Connections — secrets are never entered or shown here) and the VM ↔ control
 * -plane service-token auth model.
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
import { useEffect, useMemo, useState } from 'react';
import {
  Save,
  KeyRound,
  ServerCog,
  ShieldCheck,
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
  Badge,
  Icon,
  useToast,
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
import { formatBytes } from '../lib/format';
import { validateIntRange } from '../lib/validate';
import { CONFIG_BOUNDS, type ConfigKey } from '@shared/contracts';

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

type FormValues = Record<FieldKey, string>;

function toForm(cfg: AppConfig): FormValues {
  const out = {} as FormValues;
  for (const k of FIELD_KEYS) {
    const v = cfg[k as keyof AppConfig];
    out[k] = v == null ? '' : String(v);
  }
  return out;
}

/** Fields the server actually returned (others are not shown or sent). */
export function presentKeys(cfg: AppConfig): FieldKey[] {
  return FIELD_KEYS.filter((k) => typeof cfg[k as keyof AppConfig] === 'number');
}

/** Validate the given fields; returns per-field error messages. */
export function validateConfigForm(
  values: FormValues,
  keys: FieldKey[] = FIELD_KEYS,
): Partial<Record<FieldKey, string>> {
  const errors: Partial<Record<FieldKey, string>> = {};
  for (const k of keys) {
    const { min, max } = FIELD_BOUNDS[k];
    const err = validateIntRange(values[k], min, max);
    if (err) errors[k] = err;
  }
  return errors;
}

/** Only the fields that differ from the server copy — never `paused`. */
export function diffConfig(original: AppConfig, values: FormValues): AppConfigPatch {
  const patch: AppConfigPatch = {};
  for (const k of presentKeys(original)) {
    const next = Number(values[k]);
    if (values[k].trim() !== '' && next !== original[k as keyof AppConfig]) {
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
  const patch = useMemo(() => (form && data ? diffConfig(data, form) : {}), [form, data]);
  const dirty = Object.keys(patch).length > 0;
  const hasErrors = Object.keys(errors).length > 0;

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

  const save = async () => {
    setSubmitted(true);
    if (!form || !data || hasErrors || !dirty) return;
    setSaving(true);
    try {
      const saved = await configApi.update(patch);
      if (saved) {
        setData(() => saved);
        setPollFloorSec(saved.minPollIntervalSec);
      } else {
        reload();
      }
      toast.success(
        `Saved ${Object.keys(patch).length} setting${Object.keys(patch).length === 1 ? '' : 's'}. The engine picks changes up on its next config poll.`,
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

  const numberField = (
    key: FieldKey,
    label: string,
    hint: string,
    extra: { mono?: boolean } = {},
  ) => {
    const { min, max } = FIELD_BOUNDS[key];
    return (
      <Input
        label={label}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        required
        className={extra.mono ? 'input--mono' : undefined}
        value={form?.[key] ?? ''}
        onChange={(e) => set(key, e.target.value)}
        onBlur={() => setTouched((t) => ({ ...t, [key]: true }))}
        hint={hint}
        error={errorFor(key)}
      />
    );
  };

  const showForm = Boolean(form && data);

  return (
    <form
      className="section-gap"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <PageHeader
        title="Settings"
        description="Engine runtime configuration, secret rotation, and the VM service-token status. Conservative defaults are tuned to stay inside the Cloudflare Free Tier."
        actions={
          <>
            {dirty && (
              <Button
                variant="ghost"
                leftIcon={Undo2}
                disabled={saving}
                onClick={() => data && setForm(toForm(data))}
              >
                Discard changes
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              leftIcon={Save}
              loading={saving}
              loadingLabel="Saving…"
              disabled={!showForm || !dirty}
            >
              {dirty ? `Save changes (${Object.keys(patch).length})` : 'Save changes'}
            </Button>
          </>
        }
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
        <Banner tone="error" title="Fix the highlighted fields">
          Some values are outside the range the control plane accepts.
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
            {numberField('perMailboxConcurrency', 'Per-mailbox concurrency', 'Parallel operations against a single mailbox (1–10).')}
            {numberField('perTenantConcurrency', 'Per-tenant concurrency', 'Parallel mailboxes/drives per tenant (1–20).')}
            {numberField('exchangeExportBatchSize', 'Exchange export batch size', 'Graph hard limit is 20 items per exportItems call.')}
            {numberField('itemMaxRetries', 'Item retry budget', 'Retries before an item is skip-and-logged (0–20).')}
            {numberField(
              'onedriveUploadSessionThresholdBytes',
              'OneDrive upload-session threshold (bytes)',
              `Files above this use resumable sessions (currently ${formatBytes(Number(form?.onedriveUploadSessionThresholdBytes) || 0)}). Graph requires > 4 MB; range 1–256 MB.`,
              { mono: true },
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
              'Minimum poll interval (seconds)',
              'Floor is 30s — the engine and this console never poll faster (D1 write budget).',
            )}
            {keys.includes('auditRetentionDays') &&
              numberField(
                'auditRetentionDays',
                'Audit retention (days)',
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
        <div className="stack gap-4">
          <dl className="kv">
            <dt>Auth mechanism</dt>
            <dd className="row gap-2">
              <Badge variant="success" icon={ShieldCheck}>
                Cf-Access service token
              </Badge>
            </dd>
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
        </div>
      </Card>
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
