/**
 * useAsync — tiny data-loading helper for screens. Runs an async loader on
 * mount (and when `deps` change), tracks loading/error, and degrades gracefully
 * so an unreachable Worker yields an error state (screens fall back to
 * empty/skeleton UI rather than crashing).
 *
 * - Only the latest request may update state: earlier ones are aborted and
 *   their results ignored, so a slow response can't overwrite a newer one.
 * - When `deps` change, the previous data is cleared (it belongs to another
 *   query). `reload()` keeps the current data on screen while refetching, so
 *   grids don't flash back to skeletons after every action.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError, type ApiError } from './api';

export interface AsyncState<T> {
  data: T | null;
  /** A request is in flight (initial load, deps change, or reload). */
  loading: boolean;
  error: ApiError | Error | null;
  reload: () => void;
  /** Replace the cached data locally (optimistic updates). */
  setData: (updater: (prev: T | null) => T | null) => void;
}

export function useAsync<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: unknown[] = [],
): AsyncState<T> {
  const [data, setDataState] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const depsKey = useRef<unknown[] | null>(null);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const setData = useCallback(
    (updater: (prev: T | null) => T | null) => setDataState(updater),
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    const depsChanged =
      depsKey.current !== null &&
      (depsKey.current.length !== deps.length ||
        deps.some((d, i) => !Object.is(d, depsKey.current![i])));
    depsKey.current = deps;
    if (depsChanged) setDataState(null);

    setLoading(true);
    setError(null);
    loaderRef
      .current(controller.signal)
      .then((result) => {
        if (!active) return;
        setDataState(result);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err : new Error(String(err)));
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  return { data, loading, error, reload, setData };
}
