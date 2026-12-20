"""Opaque resume state — build, persist, and re-apply after a VM reboot.

D1 is the source of truth for job state (SoW Phase 4): the ``jobs.checkpoint``
column stores an engine-defined JSON blob that lets a migration resume from the
last successful cursor after a reboot or crash. The control plane treats this
blob as opaque; only the engine interprets it.

``Checkpoint.cursor`` is a free-form dict whose shape is owned by each migrator.
Every cursor carries ``run_id`` (see ``ensure_run_id``), which scopes the local
item ledger (``ledger.py``): the ledger, not the checkpoint, records which
source items already exist in the destination and under which id, so the
checkpoint stays small however large the mailbox or drive is.

    Exchange (exchange/migrator.py):
        {
          "run_id":        "<hex>",
          "folder_map":    {"<srcFolderId>": "<dstFolderId>"},
          "folders_done":  ["<srcFolderId>", ...],     # finished in this pass
          "item_deltas":   {"<srcFolderId>": "<deltaLink>"},  # next pass baseline
          "current":       {"mailbox": "<id>", "folder": "<srcFolderId>",
                            "page_url": "<delta page URL>",
                            "page_done": ["<srcItemId>", ...]} | absent
        }

    OneDrive (onedrive/migrator.py):
        {
          "run_id":        "<hex>",
          "page_url":      "<delta page URL being processed>" | absent,
          "delta_link":    "<opaque delta URL>" | absent   # next pass baseline
        }

    Older OneDrive cursors (``folder_map`` / ``items_done``) are migrated into
    the ledger on first resume.

The store rate-limits checkpoint writes to the configured interval so it never
breaches the D1 write budget.
"""

from __future__ import annotations

import time
import uuid
from typing import Any

from pydantic import BaseModel, Field

from .contracts import CheckpointUpdate, Job, Workload
from .logging_setup import get_logger

log = get_logger("checkpoint")

CHECKPOINT_VERSION = 1


class Checkpoint(BaseModel):
    """Engine-defined resume state stored (as JSON) in ``jobs.checkpoint``."""

    version: int = CHECKPOINT_VERSION
    workload: Workload
    pass_: str = Field(default="full")
    cursor: dict[str, Any] = Field(default_factory=dict)
    progress_current: int = 0
    bytes_done: int = 0

    def to_json(self) -> dict[str, Any]:
        """JSON-safe deep copy (later cursor mutations do not leak into it)."""
        return self.model_dump(mode="json")

    @classmethod
    def empty(cls, workload: Workload, pass_: str) -> Checkpoint:
        return cls(workload=workload, pass_=pass_)


def load_checkpoint(job: Job, pass_: str) -> Checkpoint:
    """Reconstruct a :class:`Checkpoint` from a job fetched from the control plane.

    Called on start-up / resume. If the job carries no checkpoint (fresh job) or
    the stored version is incompatible, a fresh empty checkpoint is returned so
    the migration restarts cleanly rather than resuming from a bad cursor.
    """
    raw = job.checkpoint
    if not raw:
        return Checkpoint.empty(job.workload, pass_)
    try:
        cp = Checkpoint.model_validate(raw)
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "checkpoint_parse_failed_restarting",
            extra={"job_id": job.id, "error": str(exc)},
        )
        return Checkpoint.empty(job.workload, pass_)
    if cp.version != CHECKPOINT_VERSION:
        log.warning(
            "checkpoint_version_mismatch_restarting",
            extra={"job_id": job.id, "found": cp.version, "want": CHECKPOINT_VERSION},
        )
        return Checkpoint.empty(job.workload, pass_)
    # A resumed delta checkpoint must match the pass being run.
    cp.pass_ = pass_
    return cp


class CheckpointStore:
    """Persists a checkpoint to the control plane, rate-limited to an interval.

    The migrator mutates ``store.checkpoint.cursor`` in place as it progresses
    and calls :meth:`maybe_flush` periodically; the store batches those into at
    most one D1 write per ``interval_sec``. :meth:`flush` forces a write (used
    at pass boundaries and on graceful shutdown).
    """

    def __init__(
        self,
        control_plane: Any,  # ControlPlaneClient (untyped to avoid a cycle)
        job_id: str,
        checkpoint: Checkpoint,
        interval_sec: int,
    ) -> None:
        self._cp = control_plane
        self._job_id = job_id
        self.checkpoint = checkpoint
        self._interval = interval_sec
        self._last_flush: float | None = None
        self._last_payload: dict[str, Any] | None = None

    def update(self, *, progress_current: int, bytes_done: int) -> None:
        """Record the latest cumulative counters onto the checkpoint."""
        self.checkpoint.progress_current = progress_current
        self.checkpoint.bytes_done = bytes_done

    def due(self) -> bool:
        """True when the interval has elapsed since the last write (or none yet)."""
        if self._last_flush is None:
            return True
        return (time.monotonic() - self._last_flush) >= self._interval

    async def maybe_flush(self) -> bool:
        """Flush if the interval has elapsed. Returns True if it wrote."""
        if not self.due():
            return False
        await self.flush()
        return True

    async def flush(self, *, force: bool = False) -> bool:
        """Persist the current checkpoint. Returns True if a write was sent.

        An unchanged checkpoint is not re-sent (it would only spend a D1 write)
        unless ``force``; the interval timer restarts either way.
        """
        payload = self.checkpoint.to_json()
        if not force and payload == self._last_payload:
            self._last_flush = time.monotonic()
            return False
        update = CheckpointUpdate(
            checkpoint=payload,
            progress_current=self.checkpoint.progress_current,
            bytes_done=self.checkpoint.bytes_done,
        )
        await self._cp.checkpoint(self._job_id, update)
        self._last_flush = time.monotonic()
        self._last_payload = payload
        return True


def ensure_run_id(checkpoint: Checkpoint) -> tuple[str, bool]:
    """Return the checkpoint's run id, minting one for a fresh checkpoint.

    The run id scopes the local item ledger (see ``ledger.py``). It lives in
    the checkpoint, so it survives a reboot and is kept by delta passes, but a
    re-issued full job (whose checkpoint the control plane wipes) gets a new
    one. Returns ``(run_id, created)``; when ``created`` the caller should
    flush the checkpoint promptly so a crash cannot orphan the new scope.
    """
    run_id = checkpoint.cursor.get("run_id")
    if isinstance(run_id, str) and run_id:
        return run_id, False
    run_id = uuid.uuid4().hex
    checkpoint.cursor["run_id"] = run_id
    return run_id, True


async def resume_job(control_plane: Any, job_id: str, pass_: str) -> tuple[Job, Checkpoint]:
    """Fetch a job from the control plane and rebuild its checkpoint.

    Used both on normal claim and on reboot recovery.
    """
    job = await control_plane.get_job(job_id)
    checkpoint = load_checkpoint(job, pass_)
    log.info(
        "job_resumed",
        extra={
            "job_id": job_id,
            "status": job.status.value,
            "pass": pass_,
            "progress_current": checkpoint.progress_current,
        },
    )
    return job, checkpoint
