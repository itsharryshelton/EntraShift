/**
 * The user's sidebar collapse choice (icon rail), persisted per browser. The
 * rail is never automatic: at every width >= 1024px labels show unless the user
 * collapsed the sidebar themselves.
 */
import { useCallback, useEffect, useState } from 'react';

export const SIDEBAR_STORAGE_KEY = 'entrashift.sidebar';

export function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function writeSidebarCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(SIDEBAR_STORAGE_KEY, 'collapsed');
    else localStorage.removeItem(SIDEBAR_STORAGE_KEY);
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
}

export function useSidebarCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed);
  useEffect(() => writeSidebarCollapsed(collapsed), [collapsed]);
  const toggle = useCallback(() => setCollapsed((c) => !c), []);
  return [collapsed, toggle];
}
