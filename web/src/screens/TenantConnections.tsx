/**
 * Screen 3 — Tenant Connections (branding §8.3, SoW Phase 1).
 *
 * One column per tenant (source, destination): the dual-state StatusCard
 * (§5.1, display name first, GUIDs in the details) with Test / Rotate /
 * Disconnect, and under it that tenant's per-scope consent checklist from the
 * last connection test. The Worker keeps only `lastTestedAt`, so the per-scope
 * result is cached per tenant id in sessionStorage (tenants/testResultCache.ts)
 * and the card says honestly when no detail is available.
 *
 * Disconnect needs the tenant's display name (or its GUID when there is no
 * name) typed to confirm. Failures inside a dialog are reported in the dialog.
 *
 * SECURITY (org policy + SoW Phase 0): the client secret is a write-only field.
 * It is POSTed once to the Worker (which AES-256-GCM envelope-encrypts it in D1)
 * and is NEVER read back — there is no reveal, only masked metadata + expiry.
 * Nothing sensitive is retained in the browser (the cached test result holds
 * scope names and grant flags only).
 */
import { useRef, useState } from 'react';
import {
  CheckCircle2,
  XCircle,
  PlugZap,
  RefreshCw,
  Unplug,
  KeyRound,
  ShieldQuestion,
} from 'lucide-react';
import {
  Card,
  PageHeader,
  StatusCard,
  Button,
  Input,
  Modal,
  ConfirmModal,
  Banner,
  Icon,
  Time,
  useToast,
  useModalClose,
  useFocusFirstInvalid,
} from '../components';
import { useAsync } from '../lib/useAsync';
import {
  tenants as tenantsApi,
  describeError,
  type TenantSummary,
  type TenantTestResult,
} from '../lib/api';
import { isGuid, todayUtc } from '../lib/validate';
import type { TenantRole } from '@shared/contracts';
import {
  clearCachedTest,
  isSupersededBy,
  readCachedTest,
  writeCachedTest,
  type CachedTest,
} from './tenants/testResultCache';
import './TenantConnections.css';

const ROLES: TenantRole[] = ['source', 'destination'];

const ROLE_LABEL: Record<TenantRole, string> = {
  source: 'source tenant',
  destination: 'destination tenant',
};

/** The tenant's display name, or null when Entra hasn't reported one. */
export function tenantName(t: Pick<TenantSummary, 'displayName'>): string | null {
  return t.displayName?.trim() || null;
}

/**
 * What the engineer types to confirm a disconnect: the display name they
 * recognise, or the tenant GUID when there is no name.
 */
export function disconnectPhrase(t: Pick<TenantSummary, 'displayName' | 'tenantId'>): string {
  return tenantName(t) ?? t.tenantId;
}

/** "Contoso Ltd" or, without a name, "the source tenant". */
function nameOrRole(t: TenantSummary): string {
  return tenantName(t) ?? `the ${ROLE_LABEL[t.role]}`;
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function TenantConnections() {
  const toast = useToast();
  const { data, loading, error, reload } = useAsync<TenantSummary[]>(
    (s) => tenantsApi.list(s),
    [],
  );

  const [connectRole, setConnectRole] = useState<TenantRole | null>(null);
  const [rotateTenant, setRotateTenant] = useState<TenantSummary | null>(null);
  const [disconnectTenant, setDisconnectTenant] = useState<TenantSummary | null>(null);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  // Cached per tenant id in sessionStorage; this state mirrors it for rendering.
  const [testResults, setTestResults] = useState<Record<string, CachedTest | null>>({});
  const [testing, setTesting] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const byRole = (role: TenantRole) => data?.find((t) => t.role === role) ?? null;

  const cachedFor = (id: string): CachedTest | null =>
    id in testResults ? (testResults[id] ?? null) : readCachedTest(id);

  const forgetTest = (id: string) => {
    clearCachedTest(id);
    setTestResults((prev) => ({ ...prev, [id]: null }));
  };

  const runTest = async (t: TenantSummary) => {
    setTesting(t.id);
    const who = capitalise(nameOrRole(t));
    try {
      const result = await tenantsApi.test(t.id);
      const entry = writeCachedTest(t.id, result);
      setTestResults((prev) => ({ ...prev, [t.id]: entry }));
      if (result.tokenAcquired && result.missingConsents.length === 0) {
        toast.success(`${who}: every required permission is granted.`, 'Connection test passed');
      } else {
        toast.error(
          result.tokenAcquired
            ? `${who}: ${result.missingConsents.length} required permission${result.missingConsents.length === 1 ? ' is' : 's are'} missing admin consent.`
            : result.errorCode === 'token_invalid_client'
              ? `${who}: Entra ID rejected the client secret. Rotate the secret, then test again.`
              : `${who}: Entra ID could not issue a token right now. Try the test again shortly.`,
          'Connection test found issues',
        );
      }
      reload();
    } catch (e) {
      toast.error(describeError(e, 'Connection test could not run.'), 'Test failed');
    } finally {
      setTesting(null);
    }
  };

  const openDisconnect = (t: TenantSummary) => {
    setDisconnectError(null);
    setDisconnectTenant(t);
  };

  const closeDisconnect = () => {
    setDisconnectTenant(null);
    setDisconnectError(null);
  };

  const doDisconnect = async () => {
    const target = disconnectTenant;
    if (!target) return;
    setBusyId(target.id);
    setDisconnectError(null);
    try {
      await tenantsApi.disconnect(target.id);
      toast.success(`${capitalise(nameOrRole(target))} disconnected.`);
      closeDisconnect();
      forgetTest(target.id);
      reload();
    } catch (e) {
      setDisconnectError(describeError(e, 'The tenant could not be disconnected. Nothing was changed.'));
    } finally {
      setBusyId(null);
    }
  };

  const initialLoad = loading && !data;

  return (
    <div className="section-gap">
      <PageHeader
        title="Tenant Connections"
        description="Connect the source and destination Microsoft 365 tenants through App Registrations with admin-consented application permissions. Least-privilege scopes only, never global admin credentials."
      />

      {error && (
        <Banner
          tone="error"
          title="Could not load tenants"
          action={
            <Button variant="secondary" size="sm" leftIcon={RefreshCw} onClick={reload}>
              Retry
            </Button>
          }
        >
          {describeError(error, 'The EntraShift service could not be reached.')} Connection
          actions are disabled until the current state is known.
        </Banner>
      )}

      <div className="tenants-grid">
        {ROLES.map((role) => {
          const t = byRole(role);
          // Never show "disconnected" (and a Connect button) while the real
          // state is unknown — that invites connecting a second tenant.
          const status =
            initialLoad || (error && !data) ? 'loading' : (t?.status ?? 'disconnected');
          return (
            <div className="tenants-col" key={role}>
              <StatusCard
                role={role}
                status={status}
                displayName={t?.displayName}
                tenantId={t?.tenantId}
                clientId={t?.clientId}
                secretExpiry={t?.secretExpiry}
                lastTestedAt={t?.lastTestedAt}
                action={
                  t ? (
                    <div className="tenant-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        leftIcon={RefreshCw}
                        loading={testing === t.id}
                        loadingLabel="Testing…"
                        onClick={() => void runTest(t)}
                      >
                        Test
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        leftIcon={KeyRound}
                        onClick={() => setRotateTenant(t)}
                      >
                        Rotate
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="sm"
                        leftIcon={Unplug}
                        className="tenant-actions__end"
                        onClick={() => openDisconnect(t)}
                      >
                        Disconnect
                      </Button>
                    </div>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      leftIcon={PlugZap}
                      onClick={() => setConnectRole(role)}
                    >
                      Connect {ROLE_LABEL[role]}
                    </Button>
                  )
                }
              />

              {t && status !== 'loading' && (
                <ConsentCard
                  tenant={t}
                  cached={cachedFor(t.id)}
                  onRotate={() => setRotateTenant(t)}
                />
              )}
            </div>
          );
        })}
      </div>

      {connectRole && (
        <ConnectModal
          role={connectRole}
          onClose={() => setConnectRole(null)}
          onConnected={() => {
            setConnectRole(null);
            reload();
          }}
        />
      )}

      {rotateTenant && (
        <RotateModal
          tenant={rotateTenant}
          onClose={() => setRotateTenant(null)}
          onRotated={() => {
            // The cached result described the old secret.
            forgetTest(rotateTenant.id);
            setRotateTenant(null);
            reload();
          }}
        />
      )}

      <ConfirmModal
        open={Boolean(disconnectTenant)}
        onClose={closeDisconnect}
        onConfirm={doDisconnect}
        loading={Boolean(disconnectTenant) && busyId === disconnectTenant?.id}
        title="Disconnect tenant"
        confirmLabel="Disconnect tenant"
        dismissLabel="Keep connected"
        typedConfirmation={disconnectTenant ? disconnectPhrase(disconnectTenant) : undefined}
        error={disconnectError}
        consequence={
          disconnectTenant && (
            <>
              Disconnecting{' '}
              <strong>{tenantName(disconnectTenant) ?? `the ${ROLE_LABEL[disconnectTenant.role]}`}</strong>{' '}
              ({tenantName(disconnectTenant) ? `${ROLE_LABEL[disconnectTenant.role]}, ` : ''}
              <span className="mono text-xs">{disconnectTenant.tenantId}</span>) permanently deletes
              its stored client secret and connection details. Queued or running migration jobs
              that use this tenant fail at their next sign-in to Microsoft. This cannot be undone.
            </>
          )
        }
      />
    </div>
  );
}

/** Per-tenant consent checklist, in the tenant's own column. */
function ConsentCard({
  tenant,
  cached,
  onRotate,
}: {
  tenant: TenantSummary;
  cached: CachedTest | null;
  onRotate: () => void;
}) {
  const superseded = cached ? isSupersededBy(cached, tenant.lastTestedAt) : false;
  const showResult = cached && !superseded;
  return (
    <Card
      headingLevel={3}
      className="tenant-consent"
      title="Permission consent"
      subtitle={
        showResult ? (
          <>
            Tested <Time value={cached.testedAt} /> in this tab
          </>
        ) : tenant.lastTestedAt ? (
          <>
            Last tested <Time value={tenant.lastTestedAt} />
          </>
        ) : (
          'Not tested yet'
        )
      }
    >
      {showResult ? (
        <ConsentChecklist result={cached.result} onRotate={onRotate} />
      ) : (
        <p className="row gap-2 muted text-sm tenant-consent__empty">
          <Icon icon={ShieldQuestion} size={16} />
          {tenant.lastTestedAt
            ? 'Per-scope detail is only kept for tests run in this browser tab. Run Test again to see it.'
            : 'Run Test to sign in as the app and check each required Microsoft Graph permission.'}
        </p>
      )}
    </Card>
  );
}

export function ConsentChecklist({
  result,
  onRotate,
}: {
  result: TenantTestResult;
  onRotate?: () => void;
}) {
  const invalidClient = result.errorCode === 'token_invalid_client';
  return (
    <div className="stack gap-3">
      {!result.tokenAcquired &&
        (invalidClient ? (
          <Banner
            tone="error"
            title="Client secret rejected — rotate it"
            action={
              onRotate && (
                <Button variant="secondary" size="sm" leftIcon={KeyRound} onClick={onRotate}>
                  Rotate secret
                </Button>
              )
            }
          >
            Entra ID refused the stored credentials: the client secret is wrong or has expired,
            or the app registration no longer exists in this tenant. Create a new client secret
            on the App Registration, rotate it here, then run the test again. Migration jobs for
            this tenant fail with <span className="mono text-xs">auth_expired</span> until then.
            {result.message && (
              <span className="mono text-xs" style={{ display: 'block', marginTop: 'var(--space-2)' }}>
                {result.message}
              </span>
            )}
          </Banner>
        ) : (
          <Banner tone="error" title="Token acquisition failed">
            {result.message ??
              'The Worker could not acquire an app-only token. Verify the tenant ID, client ID, and client secret.'}
            {result.errorCode === 'token_error' &&
              ' This looks temporary (Entra ID unavailable or throttling) — test again shortly.'}
          </Banner>
        ))}
      <ul className="scope-list">
        {result.scopes.map((s) => (
          <li key={s.scope}>
            <Icon
              icon={s.granted ? CheckCircle2 : XCircle}
              size={16}
              color={
                s.granted ? 'var(--color-success-text)' : 'var(--color-error-text)'
              }
            />
            <span className="scope-list__scope">{s.scope}</span>
            <span className="sr-only">{s.granted ? ' — granted' : ' — not granted'}</span>
            {s.purpose && <span className="scope-list__purpose">{s.purpose}</span>}
          </li>
        ))}
      </ul>
      {result.missingConsents.length > 0 && (
        <Banner tone="warning" title="Missing admin consent">
          The following scopes require admin consent in the tenant:{' '}
          <span className="mono text-xs">{result.missingConsents.join(', ')}</span>
        </Banner>
      )}
    </div>
  );
}

/* ---- Connect modal (create tenant) ---- */
export function validateConnectForm(v: {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  secretExpiry: string;
}): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!isGuid(v.tenantId)) {
    errors.tenantId = 'Enter the Directory (tenant) ID as a GUID, e.g. 00000000-0000-0000-0000-000000000000.';
  }
  if (!isGuid(v.clientId)) {
    errors.clientId = 'Enter the Application (client) ID as a GUID.';
  } else if (isGuid(v.tenantId) && v.clientId.trim().toLowerCase() === v.tenantId.trim().toLowerCase()) {
    errors.clientId = 'The client ID is the same as the tenant ID — copy the Application (client) ID instead.';
  }
  if (isGuid(v.clientSecret)) {
    // A GUID here is almost always the secret's ID column, not its value.
    errors.clientSecret = 'This looks like the secret ID. Paste the secret VALUE instead.';
  } else if (v.clientSecret.trim().length < 8) {
    errors.clientSecret = 'Enter the client secret value.';
  }
  if (v.secretExpiry && v.secretExpiry < todayUtc()) {
    errors.secretExpiry = 'This date is in the past — the secret would already be expired.';
  }
  return errors;
}

/** Footer Cancel that behaves like Esc (asks before discarding typed values). */
function ModalCancel({ disabled }: { disabled?: boolean }) {
  const close = useModalClose();
  return (
    <Button variant="ghost" onClick={close} disabled={disabled}>
      Cancel
    </Button>
  );
}

type ConnectValues = { tenantId: string; clientId: string; clientSecret: string; secretExpiry: string };

function ConnectModal({
  role,
  onClose,
  onConnected,
}: {
  role: TenantRole;
  onClose: () => void;
  onConnected: () => void;
}) {
  const toast = useToast();
  const [values, setValues] = useState<ConnectValues>({
    tenantId: '',
    clientId: '',
    clientSecret: '',
    secretExpiry: '',
  });
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const focusInvalid = useFocusFirstInvalid();

  const dirty = Object.values(values).some((v) => v.trim() !== '');

  // Typing clears a field's error once the value is fixed; it never adds one.
  const set = (key: keyof ConnectValues, value: string) => {
    const next = { ...values, [key]: value };
    setValues(next);
    setErrors((prev) => {
      if (!Object.keys(prev).length) return prev;
      const now = validateConnectForm(next);
      return Object.fromEntries(Object.entries(prev).filter(([k]) => now[k]));
    });
  };

  const submit = async () => {
    const next = validateConnectForm(values);
    setErrors(next);
    setSubmitError(null);
    if (Object.keys(next).length) {
      focusInvalid(fieldsRef.current);
      return;
    }

    setSubmitting(true);
    try {
      await tenantsApi.create({
        role,
        tenantId: values.tenantId.trim(),
        clientId: values.clientId.trim(),
        clientSecret: values.clientSecret.trim(),
        ...(values.secretExpiry ? { secretExpiry: values.secretExpiry } : {}),
      });
      // Clear the plaintext secret from state immediately after send.
      setValues((v) => ({ ...v, clientSecret: '' }));
      toast.success(`${capitalise(ROLE_LABEL[role])} connected. Run Test to check its permissions.`);
      onConnected();
    } catch (e) {
      setSubmitError(describeError(e, 'The connection could not be saved. Nothing was stored.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      dismissable={!submitting}
      dirty={dirty}
      onSubmit={() => void submit()}
      error={submitError}
      title={`Connect ${ROLE_LABEL[role]}`}
      footer={
        <>
          <ModalCancel disabled={submitting} />
          <Button
            type="submit"
            variant="primary"
            loading={submitting}
            loadingLabel="Encrypting & saving…"
          >
            Save connection
          </Button>
        </>
      }
    >
      <Banner tone="info" title="How the secret is handled">
        The client secret is sent once over TLS and encrypted (AES-256-GCM) before it is
        stored. It is never shown again or logged. To change it later, rotate it: there is
        no reveal.
      </Banner>
      <div ref={fieldsRef} className="stack gap-4" style={{ marginTop: 'var(--space-4)' }}>
        <Input
          label="Directory (tenant) ID"
          required
          value={values.tenantId}
          onChange={(e) => set('tenantId', e.target.value)}
          placeholder="00000000-0000-0000-0000-000000000000"
          className="input--mono"
          autoComplete="off"
          spellCheck={false}
          error={errors.tenantId}
        />
        <Input
          label="Application (client) ID"
          required
          value={values.clientId}
          onChange={(e) => set('clientId', e.target.value)}
          placeholder="00000000-0000-0000-0000-000000000000"
          className="input--mono"
          autoComplete="off"
          spellCheck={false}
          error={errors.clientId}
        />
        <Input
          label="Client secret value"
          required
          secret
          value={values.clientSecret}
          onChange={(e) => set('clientSecret', e.target.value)}
          placeholder="Paste the secret value (write-only)"
          hint="Stored encrypted. Only its expiry date is shown after saving."
          error={errors.clientSecret}
        />
        <Input
          label="Secret expiry (optional)"
          type="date"
          value={values.secretExpiry}
          min={todayUtc()}
          onChange={(e) => set('secretExpiry', e.target.value)}
          hint="From the App Registration's Certificates & secrets blade. Lets the console warn 30 days before it lapses."
          error={errors.secretExpiry}
        />
      </div>
    </Modal>
  );
}

/* ---- Rotate secret modal ---- */
export function validateRotateForm(v: { secret: string; expiry: string }): { secret?: string; expiry?: string } {
  const errors: { secret?: string; expiry?: string } = {};
  if (isGuid(v.secret)) errors.secret = 'This looks like the secret ID. Paste the secret VALUE instead.';
  else if (v.secret.trim().length < 8) errors.secret = 'Enter the new client secret value.';
  if (v.expiry && v.expiry < todayUtc()) errors.expiry = 'This date is in the past.';
  return errors;
}

function RotateModal({
  tenant,
  onClose,
  onRotated,
}: {
  tenant: TenantSummary;
  onClose: () => void;
  onRotated: () => void;
}) {
  const toast = useToast();
  const [clientSecret, setClientSecret] = useState('');
  const [expiry, setExpiry] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<{ secret?: string; expiry?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fieldsRef = useRef<HTMLDivElement>(null);
  const focusInvalid = useFocusFirstInvalid();
  const name = tenantName(tenant);

  const dirty = clientSecret.trim() !== '' || expiry !== '';

  const update = (next: { secret: string; expiry: string }) => {
    setClientSecret(next.secret);
    setExpiry(next.expiry);
    setErrors((prev) => {
      const now = validateRotateForm(next);
      return {
        ...(prev.secret && now.secret ? { secret: now.secret } : {}),
        ...(prev.expiry && now.expiry ? { expiry: now.expiry } : {}),
      };
    });
  };

  const submit = async () => {
    const next = validateRotateForm({ secret: clientSecret, expiry });
    setErrors(next);
    setSubmitError(null);
    if (next.secret || next.expiry) {
      focusInvalid(fieldsRef.current);
      return;
    }

    setSubmitting(true);
    try {
      await tenantsApi.rotateSecret(tenant.id, {
        clientSecret: clientSecret.trim(),
        ...(expiry ? { secretExpiry: expiry } : {}),
      });
      setClientSecret('');
      toast.success(`Client secret rotated for ${nameOrRole(tenant)}. Run Test to verify it.`);
      onRotated();
    } catch (e) {
      setSubmitError(describeError(e, 'The secret could not be rotated. The current secret is still in use.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      dismissable={!submitting}
      dirty={dirty}
      onSubmit={() => void submit()}
      error={submitError}
      title={name ? `Rotate secret · ${name}` : `Rotate secret · ${capitalise(ROLE_LABEL[tenant.role])}`}
      description={
        <>
          {capitalise(ROLE_LABEL[tenant.role])} <span className="mono text-xs">{tenant.tenantId}</span>
        </>
      }
      footer={
        <>
          <ModalCancel disabled={submitting} />
          <Button type="submit" variant="primary" loading={submitting} loadingLabel="Encrypting…">
            Rotate secret
          </Button>
        </>
      }
    >
      <Banner tone="info">
        Rotation replaces the stored encrypted secret. The current secret can&apos;t be
        revealed, so paste the new value from the App Registration.
      </Banner>
      <div ref={fieldsRef} className="stack gap-4" style={{ marginTop: 'var(--space-4)' }}>
        <Input
          label="New client secret value"
          required
          secret
          value={clientSecret}
          onChange={(e) => update({ secret: e.target.value, expiry })}
          error={errors.secret}
        />
        <Input
          label="Secret expiry (optional)"
          type="date"
          value={expiry}
          min={todayUtc()}
          onChange={(e) => update({ secret: clientSecret, expiry: e.target.value })}
          hint="Leave blank to keep the current expiry date."
          error={errors.expiry}
        />
      </div>
    </Modal>
  );
}
