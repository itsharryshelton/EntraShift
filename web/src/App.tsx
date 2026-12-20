/**
 * App — router + auth gate. Every route except the sign-in screen requires an
 * authenticated session (SoW Phase 0: no unauthenticated route other than the
 * sign-in redirect). While the session loads we show the same splash that
 * index.html paints before the bundle runs; if unauthenticated we render the
 * SignIn screen regardless of the requested path.
 *
 * SignIn is bundled eagerly (it is the first thing most visits need); every
 * console screen is its own lazy chunk, loaded behind AppShell's <Suspense>.
 */
import { lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { AppShell } from './AppShell';
import { SessionProvider, useSession } from './lib/session';
import { ToastProvider } from './components/Toast';
import { Logo } from './components/Logo';
import { Banner } from './components/Banner';
import { Button } from './components/Button';
import { SignIn } from './screens/SignIn';

const Dashboard = lazy(() => import('./screens/Dashboard').then((m) => ({ default: m.Dashboard })));
const TenantConnections = lazy(() =>
  import('./screens/TenantConnections').then((m) => ({ default: m.TenantConnections })),
);
const UserDiscovery = lazy(() =>
  import('./screens/UserDiscovery').then((m) => ({ default: m.UserDiscovery })),
);
const MappingProvisioning = lazy(() =>
  import('./screens/MappingProvisioning').then((m) => ({ default: m.MappingProvisioning })),
);
const MigrationMonitor = lazy(() =>
  import('./screens/MigrationMonitor').then((m) => ({ default: m.MigrationMonitor })),
);
const MigrationReports = lazy(() =>
  import('./screens/MigrationReports').then((m) => ({ default: m.MigrationReports })),
);
const AuditLog = lazy(() => import('./screens/AuditLog').then((m) => ({ default: m.AuditLog })));
const Settings = lazy(() => import('./screens/Settings').then((m) => ({ default: m.Settings })));

/** Same markup and look as the static splash in index.html, so the hand-off doesn't flicker. */
function Splash() {
  return (
    <div className="boot-splash" role="status">
      <div className="boot-splash__inner">
        <Logo size={32} withWordmark={false} />
        <span>Loading EntraShift…</span>
      </div>
    </div>
  );
}

/** EntraShift could not be reached at boot: say so and offer a retry. */
function Unreachable({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="signin">
      <div className="signin__card">
        <Logo size={40} />
        <Banner tone="error" title="Can't reach EntraShift">
          {message} Your session may still be valid. Try again in a moment.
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
