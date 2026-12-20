-- EntraShift D1 migration 0003 — hourly throughput rollup for the Dashboard sparkline.
-- Additive only; earlier migrations are never edited.
--
-- One row per (UTC hour, workload). The Worker upserts it in the SAME D1 batch as an accepted
-- engine progress or checkpoint write, adding the increase in that job's progress_current /
-- bytes_done since the previous write (negative deltas from resets or new runs are ignored), so it
-- costs no extra round trip. The daily cron prunes buckets older than 8 days.
-- Read by GET /api/metrics/throughput?window=24h|7d.

CREATE TABLE IF NOT EXISTS throughput_hourly (
  hour      TEXT    NOT NULL,              -- bucket start, ISO-8601 UTC: 'YYYY-MM-DDTHH:00:00Z'
  workload  TEXT    NOT NULL CHECK (workload IN ('exchange', 'onedrive')),
  items     INTEGER NOT NULL DEFAULT 0,    -- items migrated in this hour
  bytes     INTEGER NOT NULL DEFAULT 0,    -- bytes migrated in this hour
  PRIMARY KEY (hour, workload)
) WITHOUT ROWID;
