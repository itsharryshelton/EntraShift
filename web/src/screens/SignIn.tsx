/**
 * Screen 1 — Sign-in (branding §8.1, SoW Phase 0).
 *
 * Entra ID SSO redirect page ONLY. Centered logo, a single "Sign in with
 * Microsoft" button (Microsoft identity branding, see
 * signin/MicrosoftSignInButton.tsx), and a security posture one-liner. There are NO local
 * credential fields here, ever — authentication is delegated entirely to Entra
 * ID (OIDC Auth-Code + PKCE, handled by the Worker). This is a hard rule from
 * the org security policy and the SoW.
 */
import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { Icon } from '../components/Icon';
import { Banner } from '../components/Banner';
import { Logo } from '../components/Logo';
import { signInRedirect } from '../lib/api';
import { useAppInfo } from '../lib/appInfo';
import { MicrosoftSignInButton } from './signin/MicrosoftSignInButton';
import './SignIn.css';

export function SignIn({
  forbidden = false,
  expired = false,
}: {
  forbidden?: boolean;
  /** The session ended while the console was open (401 mid-use). */
  expired?: boolean;
}) {
  const { projectName } = useAppInfo();
  const location = useLocation();
  // After an expiry, come back to the screen the engineer was on.
  const returnTo = `${location.pathname}${location.search}`;
  // Ignore double clicks while the browser leaves for Entra ID, but re-arm the
  // button if the page comes back from the back/forward cache.
  const [redirecting, setRedirecting] = useState(false);
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) setRedirecting(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);
  return (
    <div className="signin">
      <div className="signin__card">
        {/* Wordmark visible → the mark is aria-hidden, so "EntraShift" is read once. */}
        <Logo size={40} />

        {/* Per-customer project — one Worker per customer, obvious before sign-in. */}
        <div className="signin__project" title="This EntraShift instance serves one customer">
          <span className="signin__project-kicker">Project</span>
          <span className="signin__project-name">{projectName}</span>
        </div>

        <div className="stack gap-2" style={{ alignItems: 'center' }}>
          <h1 style={{ fontSize: 'var(--fs-lg)' }}>Migration Console</h1>
          <p className="muted text-sm" style={{ maxWidth: '32ch' }}>
            Secure Microsoft 365 tenant-to-tenant migration. Access is restricted
            to authorised MSP engineers.
          </p>
        </div>

        {forbidden && (
          <Banner tone="error" title="Access denied">
            Your account signed in successfully but is not a member of the
            authorised MSP security group. Contact an administrator, or sign in
            with a different work or school account.
          </Banner>
        )}

        {expired && !forbidden && (
          <Banner tone="warning" title="Session expired">
            Your session ended. Sign in again to return to where you were. Migration
            jobs keep running on the engine while you are signed out.
          </Banner>
        )}

        {/* Single SSO action. No username/password fields — by design. */}
        <MicrosoftSignInButton
          busy={redirecting}
          onClick={() => {
            setRedirecting(true);
            signInRedirect(returnTo);
          }}
        />
        <p className="signin__hint">Use your work or school account.</p>

        <div className="signin__security">
          <Icon icon={ShieldCheck} size={16} />
          <span>
            Single sign-on with Microsoft Entra ID. No passwords are entered or
            stored on this page.
          </span>
        </div>
      </div>
    </div>
  );
}
