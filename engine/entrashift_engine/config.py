"""Engine settings.

Two layers of configuration:

    * **Static settings** (this module) — where the control plane lives, which
      Queue to pull, which secrets provider to use, and safety floors. Sourced
      from environment variables / ``.env`` (see ``.env.example``). These change
      only on redeploy.
    * **Dynamic config** (``contracts.EngineConfig``) — concurrency caps, poll
      interval, batch sizes, the ``paused`` flag — fetched at runtime from
      ``GET /api/vm/config`` and editable by an engineer in the UI Settings
      screen. The control plane is authoritative for these.

Nothing secret is stored here; credentials come from the secrets provider.
"""

from __future__ import annotations

from functools import lru_cache

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Static engine settings loaded from the environment / ``.env``."""

    model_config = SettingsConfigDict(
        env_prefix="ENTRASHIFT_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # --- Control plane (Cloudflare Worker) ---------------------------------
    # Base URL of the Worker, e.g. https://entrashift.example.com
    control_plane_base_url: str = Field(default="https://entrashift.example.com")

    # --- Cloudflare Queues HTTP pull ---------------------------------------
    # Account id + queue id identify the pull endpoint; the scoped API token
    # comes from the secrets provider, never from here.
    cf_account_id: str = Field(default="")
    cf_queue_id: str = Field(default="")
    # How many messages to pull per batch (engine processes one at a time but
    # may pull a small batch). Keep low to respect the 10k ops/day free-tier cap.
    queue_pull_batch_size: int = Field(default=1, ge=1, le=10)
    # Visibility timeout requested on pull, in seconds (Cloudflare max: 12 h).
    # A job may outlive its lease: that is harmless because the engine runs one
    # job at a time and a redelivered message for a finished job is acked as
    # stale. Graceful shutdown releases the lease immediately instead.
    queue_visibility_timeout_sec: int = Field(default=600, ge=30, le=43_200)
    # A message that cannot be decoded is released with this delay (so a newer
    # engine build may still pick it up) and acked (dropped, with an error log)
    # once it has been delivered this many times.
    queue_poison_max_attempts: int = Field(default=3, ge=1)
    queue_poison_retry_delay_sec: int = Field(default=3600, ge=0, le=43_200)
    # Delay before a job re-queued for a transient reason (throttling, control
    # plane outage, budget pause) is redelivered.
    job_requeue_delay_sec: int = Field(default=300, ge=0, le=43_200)
    # A job that keeps hitting transient errors is failed after this many
    # deliveries rather than re-queued forever.
    job_max_transient_attempts: int = Field(default=5, ge=1)

    # --- Secrets provider ---------------------------------------------------
    # 'keyvault' (production, managed identity) or 'env' (local dev).
    secrets_provider: str = Field(default="env")
    key_vault_url: str = Field(default="")
    secrets_cache_ttl_sec: int = Field(default=300, ge=0)

    # --- Poll / write discipline (free-tier safety) ------------------------
    # Absolute client-side floor between control-plane polls and progress
    # writes, regardless of what the server reports. Never below 30 s (SoW
    # §1.1). The effective interval is max(this, EngineConfig.minPollIntervalSec).
    poll_interval_floor_sec: int = Field(default=30, ge=30)
    # How often to re-fetch dynamic EngineConfig (to observe pause/unpause and
    # concurrency changes) while idle-polling for work.
    config_refresh_sec: int = Field(default=60, ge=30)
    # How often to flush the batched item-log while a job runs.
    item_log_flush_sec: int = Field(default=30, ge=10)
    item_log_flush_size: int = Field(default=100, ge=1)
    # How often the running job pushes a checkpoint + progress update.
    checkpoint_interval_sec: int = Field(default=30, ge=30)

    # --- HTTP client tuning -------------------------------------------------
    http_timeout_sec: float = Field(default=120.0, gt=0)
    # Max backoff ceiling for Graph retries without Retry-After (seconds).
    graph_backoff_max_sec: float = Field(default=300.0, gt=0)
    graph_max_retries: int = Field(default=8, ge=0)
    # Longest Retry-After honoured in-process. A longer one re-queues the job
    # with that delay instead of holding the request open.
    graph_max_retry_after_sec: float = Field(default=900.0, gt=0)
    # Attempts for a control-plane call that fails with a network error / 5xx.
    control_plane_max_attempts: int = Field(default=4, ge=1)

    # --- Local state ----------------------------------------------------------
    # Directory for the item ledger (SQLite): source -> destination item ids,
    # used for exact resume, delta updates and deletion replay. Not secret.
    state_dir: str = Field(default="./state")
    # Ledger scopes (one per job run) untouched for this long are pruned.
    ledger_retention_days: int = Field(default=365, ge=1)

    # --- OneDrive -------------------------------------------------------------
    # Upload-session chunk size. Graph requires a multiple of 320 KiB and
    # < 60 MiB per request; 32 x 320 KiB = 10 MiB.
    onedrive_upload_chunk_bytes: int = Field(default=32 * 327_680, ge=327_680, le=60 * 1024 * 1024)
    # Replay source deletions seen on a delta pass by deleting the copy the
    # engine created in the destination. Off by default (destructive).
    onedrive_replay_deletions: bool = Field(default=False)

    # --- Local logging ------------------------------------------------------
    log_dir: str = Field(default="./logs")
    log_file_max_bytes: int = Field(default=10_485_760, ge=1024)  # 10 MB
    log_file_backup_count: int = Field(default=10, ge=0)
    log_level: str = Field(default="INFO")

    @field_validator("onedrive_upload_chunk_bytes")
    @classmethod
    def _chunk_multiple_of_320_kib(cls, value: int) -> int:
        if value % 327_680:
            raise ValueError("onedrive_upload_chunk_bytes must be a multiple of 320 KiB (327680)")
        return value


@lru_cache
def get_settings() -> Settings:
    """Cached settings singleton."""
    return Settings()
