-- EntraShift D1 migration 0002 — query-efficiency indexes (free tier: 5M row-reads/day).
-- Additive only; 0001_init.sql is never edited because deployed databases already ran it.

-- Audit viewer/export order by (created_at DESC, id DESC) with a composite keyset cursor.
-- This index serves that ORDER BY and cursor predicate directly; it supersedes the
-- single-column created_at index (any created_at range scan can use it too).
CREATE INDEX IF NOT EXISTS idx_audit_created_id ON audit_log (created_at, id);
DROP INDEX IF EXISTS idx_audit_created;

-- Per-user report counts items by (job_id, status) — covered by this index without touching
-- the wide error_detail rows.
CREATE INDEX IF NOT EXISTS idx_job_items_job_status ON job_items (job_id, status);
DROP INDEX IF EXISTS idx_job_items_job;

-- Pending temporary credentials (count + one-time claim) filter on downloaded_at IS NULL.
CREATE INDEX IF NOT EXISTS idx_creds_pending ON provisioned_credentials (downloaded_at);

-- auth_flow is no longer written (login state moved to a sealed cookie); the daily maintenance
-- job prunes any rows left from before this release.
CREATE INDEX IF NOT EXISTS idx_auth_flow_expires ON auth_flow (expires_at);
