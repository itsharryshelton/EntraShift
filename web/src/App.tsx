/**
 * App — router + auth gate. Every route except the sign-in screen requires an
 * authenticated session (SoW Phase 0: no unauthenticated route other than the
 * sign-in redirect). While the session loads we show a neutral splash; if
 * unauthenticated we render the SignIn screen regardless of the requested path.
 */
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { AppShell } from './AppShell';
import { SessionProvider, useSession } from './lib/session';
import { ToastProvider } from './components/Toast';
import { Logo } from './components/Logo';
import { Banner } from './components/Banner';
import { Button } from './components/Button';

import { SignIn } from './screens/SignIn';
import { Dashboard } from './screens/Dashboard';
import { TenantConnections } from './screens/TenantConnections';
import { UserDiscovery } from './screens/UserDiscovery';
import { MappingProvisioning } from './screens/MappingProvisioning';
import { MigrationMonitor } from './screens/MigrationMonitor';
import { MigrationReports } from './screens/MigrationReports';
import { AuditLog } from './screens/AuditLog';
import { Settings } from './screens/Settings';

function Splash() {
  return (
    <div className="signin">
      <div className="row gap-3" aria-busy="true" role="status">
        <Logo size={32} />
        <span className="muted">Loading console…</span>
      </div>
    </div>
  );
}

/** The control plane could not be reached at boot: say so and offer a retry. */
function Unreachable({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="signin">
      <div className="signin__card">
        <Logo size={40} />
        <Banner tone="error" title="Control plane unreachable">
          {message} Your session may still be valid — retry once the Worker responds.
        </Banner>
        <Button variant="primary" leftIcon={RefreshCw} onClick={onRetry}>
          Retry
        </Button>
      </div>
    </div>
  );
}

/** Renders the authenticated shell, or the sign-in screen when unauthenticated. */
function Gate() {
  const { state, reload } = useSession();

  if (state.status === 'loading') return <Splash />;
  if (state.status === 'error') {
    return <Unreachable message={state.message} onRetry={() => void reload()} />;
  }
  if (state.status === 'unauthenticated') return <SignIn expired={state.expired} />;
  // Signed in but not in the MSP security group (403 forbidden from the Worker).
  if (state.status === 'forbidden') return <SignIn forbidden />;

  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<Dashboard />} />
        <Route path="/tenants" element={<TenantConnections />} />
        <Route path="/discovery" element={<UserDiscovery />} />
        <Route path="/mapping" element={<MappingProvisioning />} />
        <Route path="/monitor" element={<MigrationMonitor />} />
        <Route path="/reports" element={<MigrationReports />} />
        <Route path="/audit" element={<AuditLog />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <SessionProvider>
        <ToastProvider>
          <Gate />
        </ToastProvider>
      </SessionProvider>
    </BrowserRouter>
  );
}
