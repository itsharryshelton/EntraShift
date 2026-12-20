/**
 * AppShell (branding §6.2).
 *
 * - Sidebar: Console Slate, 240px at >= 1280px and 200px at 1024–1279px, labels
 *   always visible. The 64px icon rail exists only when the user collapses the
 *   sidebar (persisted); rail items show their label as a tooltip on hover and
 *   keyboard focus. Below 1024px the sidebar is an overlay drawer: while open it
 *   is a modal dialog, the rest of the shell is `inert`, and focus starts on the
 *   first link.
 * - Nav is grouped: Dashboard, "Migrate" (numbered workflow steps 1–4),
 *   "Review", then Settings.
 * - Route changes (pathname only, not query params) update the tab title and
 *   move focus to #main so screen readers land on the new page.
 * - Screens are lazy-loaded; <Suspense> around the outlet shows a quiet skeleton.
 * - Global keyboard shortcuts (see shell/useShortcuts.ts) and the `?` dialog.
 */
import { Component, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  Menu,
  Moon,
  Sun,
  LogOut,
  Keyboard,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
} from 'lucide-react';
import { Icon } from './components/Icon';
import { Logo } from './components/Logo';
import { Banner } from './components/Banner';
import { Button } from './components/Button';
import { useTheme } from './lib/theme';
import { useSession } from './lib/session';
import { useAppInfo } from './lib/appInfo';
import { setPageTitle } from './lib/documentTitle';
import { API_EVENTS, signOut } from './lib/api';
import { NAV_GROUPS, navLabelFor } from './shell/nav';
import { useMediaQuery } from './shell/useMediaQuery';
import { useSidebarCollapsed } from './shell/sidebarPrefs';
import { useShortcuts } from './shell/useShortcuts';
import { ShortcutsDialog } from './shell/ShortcutsDialog';

/** Matches the drawer breakpoint in app.css. */
export const DRAWER_QUERY = '(max-width: 1023px)';

/** "v0.1.0 · 1a2b3c4 · staging" — whatever parts the build knows. */
export function buildLabel(env: {
  VITE_APP_VERSION?: string;
  VITE_BUILD_ID?: string;
  VITE_APP_ENV?: string;
}): string {
  return [env.VITE_APP_VERSION && `v${env.VITE_APP_VERSION}`, env.VITE_BUILD_ID, env.VITE_APP_ENV]
    .filter(Boolean)
    .join(' · ');
}

/** Lazy screen chunk failed (usually a deploy replaced the hashed files): offer a reload. */
class RouteErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Banner
        tone="error"
        title="This page couldn't load"
        action={
          <Button variant="secondary" leftIcon={RefreshCw} onClick={() => window.location.reload()}>
            Reload
          </Button>
        }
      >
        A newer version of EntraShift may have been deployed. Reload to get it.
      </Banner>
    );
  }
}

function RouteFallback() {
  return (
    <div className="route-loading" role="status">
      <span className="sr-only">Loading page…</span>
      <div className="skeleton route-loading__title" />
      <div className="skeleton route-loading__line" />
      <div className="skeleton route-loading__block" />
    </div>
  );
}

export function AppShell() {
  const { theme, toggle } = useTheme();
  const { state } = useSession();
  const { projectName } = useAppInfo();
  const location = useLocation();
  const navigate = useNavigate();
  const isDrawer = useMediaQuery(DRAWER_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [tipsOff, setTipsOff] = useState(false);
  const [budgetCapHit, setBudgetCapHit] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const mainColRef = useRef<HTMLDivElement>(null);
  const skipRef = useRef<HTMLAnchorElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const tipTarget = useRef<Element | null>(null);
  const lastPath = useRef(location.pathname);

  const drawerActive = isDrawer && drawerOpen;
  const rail = collapsed && !isDrawer;

  // Leaving drawer widths closes the drawer, so nothing stays inert.
  useEffect(() => {
    if (!isDrawer) setDrawerOpen(false);
  }, [isDrawer]);

  // Close the drawer on navigation (also covers back/forward).
  useEffect(() => setDrawerOpen(false), [location.pathname]);

  // Drawer modality: everything else inert, focus the first link. Declared
  // before the route-focus effect so inert is gone before #main is focused.
  useEffect(() => {
    const others = [mainColRef.current, skipRef.current];
    if (!drawerActive) {
      others.forEach((el) => el?.removeAttribute('inert'));
      return;
    }
    others.forEach((el) => el?.setAttribute('inert', ''));
    sidebarRef.current?.querySelector<HTMLElement>('a[href]')?.focus();
  }, [drawerActive]);

  // Esc closes the overlay drawer and returns focus to its toggle.
  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        menuBtn.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  // Tab title follows the page; the project part comes from useAppInfo.
  useEffect(() => {
    setPageTitle(navLabelFor(location.pathname));
  }, [location.pathname]);
  useEffect(() => () => setPageTitle(null), []);

  // Move focus to the new page on pathname changes only (not ?query edits, not
  // first mount). Compared against the last path so StrictMode's double effect
  // run on mount doesn't count as a navigation.
  useEffect(() => {
    if (lastPath.current === location.pathname) return;
    lastPath.current = location.pathname;
    // Back/forward with the drawer open: the drawer closes on this render, so
    // lift inert now or the focus call below would be ignored.
    mainColRef.current?.removeAttribute('inert');
    mainRef.current?.focus();
  }, [location.pathname]);

  // Any write refused with `budget_exhausted` raises a persistent banner (§7.3:
  // quota warnings persist until resolved — the counters reset at 00:00 UTC).
  useEffect(() => {
    const onCap = () => setBudgetCapHit(true);
    window.addEventListener(API_EVENTS.budgetExhausted, onCap);
    return () => window.removeEventListener(API_EVENTS.budgetExhausted, onCap);
  }, []);

  useShortcuts({ onHelp: () => setHelpOpen(true), navigate });

  const me = state.status === 'authenticated' ? state.me : null;
  const initials = me?.displayName
    ? me.displayName
        .split(/\s+/)
        .map((s) => s[0])
        .slice(0, 2)
        .join('')
        .toUpperCase()
    : '··';
  const build = buildLabel(import.meta.env);

  // Rail tooltips must be dismissible without moving the pointer (WCAG 1.4.13):
  // Esc hides them until the pointer or focus moves to another item.
  const trackTip = (target: EventTarget) => {
    const item = target instanceof Element ? target.closest('.has-tip') : null;
    if (item !== tipTarget.current) {
      tipTarget.current = item;
      setTipsOff(false);
    }
  };

  const closeDrawerToToggle = () => {
    setDrawerOpen(false);
    menuBtn.current?.focus();
  };

  return (
    <div className={`app-shell${rail ? ' app-shell--rail' : ''}`}>
      <a ref={skipRef} className="skip-link" href="#main">
        Skip to content
      </a>

      {drawerOpen && <div className="drawer-backdrop" onClick={closeDrawerToToggle} />}

      <div
        ref={sidebarRef}
        id="primary-nav"
        className={`sidebar${drawerOpen ? ' sidebar--open' : ''}`}
        role={drawerActive ? 'dialog' : undefined}
        aria-modal={drawerActive ? true : undefined}
        aria-label={drawerActive ? 'Navigation' : undefined}
        data-tips={tipsOff ? 'off' : undefined}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && rail) setTipsOff(true);
        }}
        onPointerOver={(e) => trackTip(e.target)}
        onFocus={(e) => trackTip(e.target)}
      >
        <div className="sidebar__brand">
          <Logo size={26} onDark withWordmark={!rail} />
        </div>
        <nav className="sidebar__nav" aria-label="Primary">
          {NAV_GROUPS.map((group) => {
            const labelId = group.label ? `nav-group-${group.id}` : undefined;
            const List = group.numbered ? 'ol' : 'ul';
            return (
              <div className="nav-group" key={group.id}>
                {group.label && (
                  <div className="nav-group__label" id={labelId}>
                    {group.label}
                  </div>
                )}
                <List className="nav-list" aria-labelledby={labelId}>
                  {group.items.map((item, i) => (
                    <li key={item.to}>
                      <NavLink
                        to={item.to}
                        end={item.end}
                        className="nav-item has-tip"
                        onClick={() => setDrawerOpen(false)}
                      >
                        <Icon icon={item.icon} size={20} />
                        <span className="nav-item__label tip">{item.label}</span>
                        {group.numbered && (
                          <span className="nav-item__step" aria-hidden="true">
                            {i + 1}
                          </span>
                        )}
                      </NavLink>
                    </li>
                  ))}
                </List>
              </div>
            );
          })}
        </nav>
        <div className="sidebar__footer">
          {build && (
            <div className="sidebar__build tabular-nums" title={`EntraShift ${build}`}>
              {build}
            </div>
          )}
          <button
            type="button"
            className="sidebar__collapse has-tip"
            onClick={toggleCollapsed}
            aria-controls="primary-nav"
          >
            <Icon icon={rail ? PanelLeftOpen : PanelLeftClose} size={20} />
            <span className="tip">{rail ? 'Expand sidebar' : 'Collapse sidebar'}</span>
          </button>
        </div>
      </div>

      <div className="main-col" ref={mainColRef}>
        <header className="topbar">
          <button
            ref={menuBtn}
            type="button"
            className="topbar__menu-btn"
            onClick={() => setDrawerOpen((o) => !o)}
            aria-label={drawerOpen ? 'Close navigation' : 'Open navigation'}
            aria-expanded={drawerOpen}
            aria-controls="primary-nav"
          >
            <Icon icon={Menu} size={20} />
          </button>

          {/* Per-customer project label — one Worker per customer, so make the target obvious. */}
          <div
            className="topbar__project"
            title={`Project: ${projectName} — this EntraShift instance serves one customer`}
          >
            <span className="topbar__project-kicker">Project</span>
            <span className="topbar__project-name">{projectName}</span>
          </div>

          <div className="topbar__spacer" />
          <button
            type="button"
            className="icon-btn"
            onClick={() => setHelpOpen(true)}
            aria-label="Keyboard shortcuts"
            aria-keyshortcuts="?"
            title="Keyboard shortcuts (?)"
          >
            <Icon icon={Keyboard} size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={toggle}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
          >
            <Icon icon={theme === 'dark' ? Sun : Moon} size={18} />
          </button>
          {me && (
            <div className="user-chip" title={me.upn}>
              <span className="user-chip__avatar" aria-hidden="true">
                {initials}
              </span>
              <span className="user-chip__name">{me.displayName || me.upn}</span>
              <button
                type="button"
                className="icon-btn icon-btn--bare"
                aria-label="Sign out"
                title="Sign out"
                disabled={signingOut}
                onClick={() => {
                  setSigningOut(true);
                  // Leave even if the logout call fails: the server session is
                  // HttpOnly, so the sign-in screen re-validates it either way.
                  void signOut()
                    .catch(() => undefined)
                    .finally(() => window.location.assign('/'));
                }}
              >
                <Icon icon={LogOut} size={16} />
              </button>
            </div>
          )}
        </header>

        <main className="content" id="main" tabIndex={-1} ref={mainRef}>
          {budgetCapHit && (
            <div className="global-alerts">
              <Banner tone="warning" title="Daily usage limit reached — changes paused">
                EntraShift has used today's free-tier allowance, so changes are refused until
                the counters reset at 00:00 UTC. You can still view everything, and running
                migrations keep going as far as the allowance permits.
              </Banner>
            </div>
          )}
          <RouteErrorBoundary key={location.pathname}>
            <Suspense fallback={<RouteFallback />}>
              <Outlet />
            </Suspense>
          </RouteErrorBoundary>
        </main>
      </div>

      <ShortcutsDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  );
}
