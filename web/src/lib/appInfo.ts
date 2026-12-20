/**
 * Per-deployment branding hook. One EntraShift Worker serves ONE customer (no mixing) — the
 * Worker's PROJECT_NAME var identifies which one. Fetched once from the public GET /api/app-info
 * and cached module-side; the browser tab title is set to the project name so the customer is
 * obvious even from the taskbar.
 */
import { useEffect, useState } from 'react';
import { getAppInfo, type AppInfo } from './api';
import { setProjectTitle } from './documentTitle';

const DEFAULT: AppInfo = { projectName: 'EntraShift', product: 'EntraShift' };

let cached: AppInfo | null = null;

function applyTitle(info: AppInfo): void {
  // Composed with the current page label (see documentTitle.ts).
  setProjectTitle(info);
}

export function useAppInfo(): AppInfo {
  const [info, setInfo] = useState<AppInfo>(cached ?? DEFAULT);

  useEffect(() => {
    if (cached) {
      applyTitle(cached);
      return;
    }
    let alive = true;
    getAppInfo()
      .then((i) => {
        cached = i;
        if (!alive) return;
        setInfo(i);
        applyTitle(i);
      })
      .catch(() => {
        /* keep the default; app-info is non-critical branding */
      });
    return () => {
      alive = false;
    };
  }, []);

  return info;
}
