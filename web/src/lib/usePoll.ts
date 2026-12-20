/**
 * Polling cadence + the usePoll hook used by the Dashboard and Monitor.
 *
 * The cadence is `max(30s, EngineConfig.minPollIntervalSec)`: the Worker's
 * server-side floor applies to the UI as well as the engine. The value is read
 * once per page load from GET /api/config (shared by every poller) and updated
 * in place when Settings saves a new floor.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { config as configApi, poll, MIN_POLL_MS, type PollHandle } from './api';

let floorSec: number | null = null;
let floorLoad: Promise<number> | null = null;

/** Current poll interval in ms (never below the 30s floor). */
export function getPollIntervalMs(): number {
  return Math.max(MIN_POLL_MS, (floorSec ?? 0) * 1000);
}

/** Record a new floor (e.g. after Settings saves `minPollIntervalSec`). */
export function setPollFloorSec(sec: number | null | undefined): void {
  if (typeof sec === 'number' && Number.isFinite(sec) && sec > 0) floorSec = sec;
}

/** Load the floor from GET /api/config once; failures keep the 30s default. */
export function loadPollFloor(): Promise<number> {
  if (floorSec != null) return Promise.resolve(getPollIntervalMs());
  if (!floorLoad) {
    floorLoad = configApi
      .get()
      .then((c) => {
        setPollFloorSec(c?.minPollIntervalSec);
        return getPollIntervalMs();
      })
      .catch(() => {
        floorLoad = null; // try again on the next mount
        return getPollIntervalMs();
      });
  }
  return floorLoad;
}

/** Test hook. */
export function _resetPollFloorForTests(): void {
  floorSec = null;
  floorLoad = null;
}

export interface PollState<T> {
  data: T | null;
  error: unknown;
  /** True until the first response (success or failure) arrives. */
  loading: boolean;
  /** When the last successful response arrived. */
  lastUpdated: Date | null;
  /** Increments every time a poll settles (success or failure). */
  settled: number;
  /** Fetch now, then resume the normal cadence. */
  refresh: () => void;
}

/**
 * Poll `fetcher` at the configured cadence for as long as the component is
 * mounted. Requests never overlap, are aborted on unmount, pause while the tab
 * is hidden and back off on 429 Retry-After (see `poll` in api.ts).
 */
export function usePoll<T>(fetcher: (signal: AbortSignal) => Promise<T>): PollState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [settled, setSettled] = useState(0);
  const handle = useRef<PollHandle | null>(null);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    void loadPollFloor();
    const h = poll<T>(
      (signal) => fetcherRef.current(signal),
      (result) => {
        setData(result);
        setError(null);
        setLoading(false);
        setLastUpdated(new Date());
        setSettled((n) => n + 1);
      },
      (err) => {
        setError(err);
        setLoading(false);
        setSettled((n) => n + 1);
      },
      getPollIntervalMs,
    );
    handle.current = h;
    return () => {
      h.stop();
      handle.current = null;
    };
  }, []);

  const refresh = useCallback(() => handle.current?.refresh(), []);

  return { data, error, loading, lastUpdated, settled, refresh };
}
