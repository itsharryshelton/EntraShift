/**
 * Primary navigation model: one source for the sidebar, page titles and the
 * `g <key>` keyboard shortcuts. Labels here ARE the page titles (S6): screen
 * <h1>s should match them.
 */
import {
  LayoutDashboard,
  PlugZap,
  Users,
  GitBranch,
  Activity,
  FileBarChart2,
  ScrollText,
  Settings as SettingsIcon,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Second key of the `g <key>` shortcut. */
  key: string;
  /** Exact-match routing (Dashboard only). */
  end?: boolean;
}

export interface NavGroup {
  id: string;
  /** Visible group label; omitted for the ungrouped first/last sections. */
  label?: string;
  /** Show 1..n step numbers (the migration workflow is ordered). */
  numbered?: boolean;
  items: NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: 'home',
    items: [{ to: '/', label: 'Dashboard', icon: LayoutDashboard, key: 'd', end: true }],
  },
  {
    id: 'migrate',
    label: 'Migrate',
    numbered: true,
    items: [
      { to: '/tenants', label: 'Tenant Connections', icon: PlugZap, key: 't' },
      { to: '/discovery', label: 'User Discovery', icon: Users, key: 'u' },
      { to: '/mapping', label: 'Mapping & Provisioning', icon: GitBranch, key: 'm' },
      { to: '/monitor', label: 'Migration Monitor', icon: Activity, key: 'o' },
    ],
  },
  {
    id: 'review',
    label: 'Review',
    items: [
      { to: '/reports', label: 'Reports', icon: FileBarChart2, key: 'r' },
      { to: '/audit', label: 'Audit Log', icon: ScrollText, key: 'a' },
    ],
  },
  {
    id: 'system',
    items: [{ to: '/settings', label: 'Settings', icon: SettingsIcon, key: 's' }],
  },
];

export const NAV_ITEMS: readonly NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

/** The nav label for a pathname ("/monitor" and "/monitor/x" → "Migration Monitor"), or null. */
export function navLabelFor(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  const hit = NAV_ITEMS.find((i) =>
    i.end || i.to === '/' ? path === i.to : path === i.to || path.startsWith(`${i.to}/`),
  );
  return hit?.label ?? null;
}
