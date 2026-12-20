/**
 * Freshness line for polled screens: "Updated 2m ago · every 30s" plus a
 * manual Refresh button. When the latest poll failed but older data is still
 * on screen, it turns amber and says so (never colour alone — icon + text).
 */
import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Icon } from './Icon';
import { Button } from './Button';
import { formatRelative } from '../lib/format';

/** Re-render every `ms` so relative times stay current. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

interface FreshnessProps {
  lastUpdated: Date | null;
  /** The most recent poll failed. */
  stale: boolean;
  intervalSec: number;
  /** Changes whenever a poll settles; clears the Refresh button's busy state. */
  settled: number;
  onRefresh: () => void;
}

export function Freshness({ lastUpdated, stale, intervalSec, settled, onRefresh }: FreshnessProps) {
  const now = useNow();
  const [refreshing, setRefreshing] = useState(false);

  // Clear the button's busy state when a new result (or failure) arrives.
  useEffect(() => setRefreshing(false), [settled]);

  return (
    <span className={`freshness ${stale ? 'freshness--stale' : ''}`}>
      {stale && <Icon icon={AlertTriangle} size={14} />}
      <span>
        {stale
          ? lastUpdated
            ? `Refresh failed — showing data from ${formatRelative(lastUpdated, now)}`
            : 'Waiting for the control plane'
          : lastUpdated
            ? `Updated ${formatRelative(lastUpdated, now)} · auto-refresh every ${intervalSec}s`
            : 'Loading…'}
      </span>
      <Button
        variant="ghost"
        size="sm"
        leftIcon={RefreshCw}
        loading={refreshing}
        loadingLabel="Refreshing…"
        onClick={() => {
          setRefreshing(true);
          onRefresh();
        }}
      >
        Refresh
      </Button>
    </span>
  );
}
