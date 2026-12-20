/**
 * URL-synced UI state (filters, search, selected row) so a view can be
 * bookmarked, shared with a colleague, or survive a reload. Uses `replace`
 * navigation so typing in a filter doesn't flood the history stack.
 */
import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export function useQueryState(
  key: string,
  defaultValue = '',
): [string, (next: string) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(key) ?? defaultValue;

  const setValue = useCallback(
    (next: string) => {
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (next === '' || next === defaultValue) p.delete(key);
          else p.set(key, next);
          return p;
        },
        { replace: true },
      );
    },
    [key, defaultValue, setParams],
  );

  return [value, setValue];
}

/**
 * Update several query keys in ONE navigation. (react-router's functional
 * setter is not queued, so two `useQueryState` setters called in the same
 * event would overwrite each other.) Empty string / null removes the key.
 */
export function useSetQuery(): (updates: Record<string, string | null>) => void {
  const [, setParams] = useSearchParams();
  return useCallback(
    (updates) => {
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(updates)) {
            if (v == null || v === '') p.delete(k);
            else p.set(k, v);
          }
          return p;
        },
        { replace: true },
      );
    },
    [setParams],
  );
}
