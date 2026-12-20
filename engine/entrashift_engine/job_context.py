"""Per-job execution context shared by the workload migrators.

Bundles everything a migrator needs (Graph client, control-plane client,
throttle governor, dynamic config, the dispatch message, the checkpoint store,
the item ledger) and centralises the free-tier-critical write discipline:

    * ``report_progress`` -> at most one D1 progress write per job per
      ``minPollIntervalSec`` (enforced client-side in ``ControlPlaneClient``).
    * ``log_item`` -> item-level skip/fail records are buffered and flushed in
      batches (on size, on ``item_log_flush_sec``, before every checkpoint and
      at the end of the job), never one HTTP call per item.
    * ``heartbeat`` -> the single periodic call a migrator makes to flush the
      item buffer, persist a checkpoint and report progress at the configured
      interval.

Ordering guarantees:

    * Buffered item logs are flushed **before** a checkpoint is written. A
      checkpoint that has moved past a failed item therefore implies its
      skip/fail record is already in D1; a crash cannot lose it.
    * A failed item-log flush keeps the batch for the next attempt (and holds
      back the checkpoint) instead of dropping it.
    * Before each progress write the job's current status is read back. The
      progress endpoint writes ``status`` too, so without this check a progress
      write landing just after an engineer pressed Cancel would flip the job
      back to ``running`` and the cancellation would be lost.

Control-plane hiccups during a heartbeat never fail the job: transient and
rate-limit errors are logged and retried on the next heartbeat. A
``budget_exhausted`` refusal (or ``EngineConfig.paused``) pauses the job: the
migrator stops at the next item boundary and the worker re-queues it.

Keeping this here (rather than in ``worker.py``) lets both migrators import it
without a circular dependency on the worker loop.
"""

from __future__ import annotations

import asyncio
import time
from enum import StrEnum

from .checkpoint import CheckpointStore
from .config import Settings
from .contracts import (
    TERMINAL_STATUSES,
    EngineConfig,
    ItemLogEntry,
    ItemStatus,
    JobDispatchMessage,
    JobStatus,
    ProgressUpdate,
    TenantRole,
)
from .control_plane import ControlPlaneClient, ControlPlaneError
from .graph.client import GraphClient
from .graph.throttle import ThrottleGovernor
from .ledger import ItemLedger
from .logging_setup import get_logger

log = get_logger("job")


class StopReason(StrEnum):
    """Why a migrator was asked to stop before finishing its pass."""

    SHUTDOWN = "shutdown"  # SIGTERM / SIGINT: release the job for redelivery
    CANCELLED = "cancelled"  # engineer cancelled (or the job left our hands)
    PAUSED = "paused"  # budget governor paused the engine


class JobContext:
    """Everything a migrator needs to run one job, plus write batching."""

    def __init__(
        self,
        *,
        settings: Settings,
        config: EngineConfig,
        dispatch: JobDispatchMessage,
        graph: GraphClient,
        control_plane: ControlPlaneClient,
        governor: ThrottleGovernor,
        store: CheckpointStore,
        stop_event: asyncio.Event,
        ledger: ItemLedger,
        run_id: str,
    ) -> None:
        self.settings = settings
        self.config = config
        self.dispatch = dispatch
        self.graph = graph
        self.control_plane = control_plane
        self.governor = governor
        self.store = store
        self.ledger = ledger
        self.run_id = run_id
        self._stop = stop_event

        self.job_id = dispatch.job_id
        self.ledger_scope = f"{dispatch.job_id}:{run_id}"
        self.is_delta = dispatch.pass_ == "delta"
        self.running_status = JobStatus.DELTA_RUNNING if self.is_delta else JobStatus.RUNNING
        # v1 convention: read always from source tenant, write to destination.
        self.source_role = TenantRole.SOURCE
        self.dest_role = TenantRole.DESTINATION
        # Tenant GUIDs (set by the worker) for governor back-off reporting.
        self.tenant_ids: list[str] = []

        # Set when the control plane reports this job cancelled / taken over,
        # or when the budget governor pauses the engine mid-job.
        self.cancelled = False
        self.observed_status: JobStatus | None = None
        self.paused = False

        # Cumulative counters (authoritative for progress + checkpoint).
        self.progress_current = store.checkpoint.progress_current
        self.progress_total: int | None = None
        self.bytes_done = store.checkpoint.bytes_done
        self.bytes_total: int | None = None
        self.items_succeeded = 0
        self.items_skipped = 0
        self.items_failed = 0

        self._item_buffer: list[ItemLogEntry] = []
        self._last_item_flush = time.monotonic()
        self._last_config_check = time.monotonic()

    # --- lifecycle ---------------------------------------------------------

    @property
    def stop_reason(self) -> StopReason | None:
        if self.cancelled:
            return StopReason.CANCELLED
        if self.paused:
            return StopReason.PAUSED
        if self._stop.is_set():
            return StopReason.SHUTDOWN
        return None

    def should_stop(self) -> bool:
        """True when the migrator should stop early: graceful shutdown
        (SIGTERM), a control-plane cancellation, or a budget pause."""
        return self.stop_reason is not None

    async def _check_job_state(self) -> None:
        """Read the job back from the control plane (a D1 read, not a write).

        ``cancelled`` (or any terminal status we did not set ourselves, which
        means someone else owns the outcome now) stops the migrator. A 404
        means the job was deleted. A higher ``dispatchSeq`` than our message's
        means the job was re-dispatched (e.g. cancelled and retried before we
        noticed the cancel): the newer message owns the job, so this run stops
        and leaves it to resume from the checkpoint.
        """
        try:
            job = await self.control_plane.get_job(self.job_id)
        except ControlPlaneError as exc:
            if exc.not_found:
                self._mark_cancelled(None)
            else:
                log.debug(
                    "job_state_check_failed", extra={"job_id": self.job_id, "error": str(exc)}
                )
            return
        if job.status in TERMINAL_STATUSES:
            self._mark_cancelled(job.status)
        elif job.dispatch_seq > self.dispatch.dispatch_seq:
            log.info(
                "job_superseded_by_newer_dispatch",
                extra={
                    "job_id": self.job_id,
                    "dispatch_seq": self.dispatch.dispatch_seq,
                    "job_dispatch_seq": job.dispatch_seq,
                },
            )
            self._mark_cancelled(job.status)

    def _mark_cancelled(self, status: JobStatus | None) -> None:
        if not self.cancelled:
            log.info(
                "job_cancellation_observed",
                extra={"job_id": self.job_id, "status": status.value if status else "deleted"},
            )
        self.cancelled = True
        self.observed_status = status

    async def _maybe_check_config(self) -> None:
        """Re-read EngineConfig every ``config_refresh_sec`` to observe a pause."""
        now = time.monotonic()
        if (now - self._last_config_check) < self.settings.config_refresh_sec:
            return
        self._last_config_check = now
        try:
            cfg = await self.control_plane.get_config()
        except ControlPlaneError as exc:
            log.debug("config_check_failed", extra={"job_id": self.job_id, "error": str(exc)})
            return
        if cfg.paused and not self.paused:
            log.info("job_paused_by_governor", extra={"job_id": self.job_id})
            self.paused = True

    def _on_budget_exhausted(self, exc: ControlPlaneError) -> None:
        if not self.paused:
            log.warning(
                "job_paused_budget_exhausted",
                extra={"job_id": self.job_id, "error": exc.message},
            )
        self.paused = True

    # --- progress ----------------------------------------------------------

    def _heartbeat_status(self, status: JobStatus) -> JobStatus:
        """Show ``backing_off`` while the governor is throttling a tenant."""
        if status in (JobStatus.RUNNING, JobStatus.DELTA_RUNNING) and any(
            self.governor.is_backing_off(t) for t in self.tenant_ids
        ):
            return JobStatus.BACKING_OFF
        return status

    async def report_progress(
        self,
        status: JobStatus,
        *,
        phase_text: str | None = None,
        delta_token: str | None = None,
        force: bool = False,
    ) -> bool:
        """Send a batched progress update (respecting the 30 s floor).

        Returns True if a write was sent. Reads the job state first so a
        cancellation is never overwritten. ``force`` waits for the floor (use
        at pass boundaries, e.g. to persist the delta token). Never raises for
        control-plane trouble except ``StopRequested``-style cancellation.
        """
        if self.cancelled:
            return False
        if not force and not self.control_plane.progress_due(self.job_id):
            return False
        await self._check_job_state()
        if self.cancelled:
            return False
        update = ProgressUpdate(
            status=status,
            phase_text=phase_text,
            progress_current=self.progress_current,
            progress_total=self.progress_total,
            bytes_done=self.bytes_done,
            bytes_total=self.bytes_total,
            delta_token=delta_token,
        )
        try:
            return await self.control_plane.update_progress(self.job_id, update, force=force)
        except ControlPlaneError as exc:
            if exc.budget_exhausted:
                self._on_budget_exhausted(exc)
            elif exc.not_found:
                self._mark_cancelled(None)
            else:
                log.warning(
                    "progress_write_failed",
                    extra={"job_id": self.job_id, "status": exc.status_code, "code": exc.code},
                )
            return False

    # --- item skip-and-log -------------------------------------------------

    def log_item(
        self,
        item_id: str,
        *,
        status: ItemStatus,
        error_class: str,
        error_detail: str,
        folder_path: str | None = None,
    ) -> None:
        """Buffer an item-level skip/fail record (SoW Phase 4 skip-and-log).

        A failed item is recorded here and NEVER raised into the job flow, so a
        single bad item can never fail the whole mailbox/drive job.
        """
        self._item_buffer.append(
            ItemLogEntry(
                item_id=item_id,
                folder_path=folder_path,
                status=status,
                error_class=error_class[:200],
                error_detail=(error_detail or error_class)[:2000],  # keep D1 rows bounded
            )
        )
        if status == ItemStatus.SKIPPED:
            self.items_skipped += 1
        else:
            self.items_failed += 1
        log.info(
            "item_skipped" if status == ItemStatus.SKIPPED else "item_failed",
            extra={
                "job_id": self.job_id,
                "item_id": item_id,
                "status": status.value,
                "error_class": error_class,
                "folder_path": folder_path,
            },
        )

    @property
    def pending_item_logs(self) -> int:
        return len(self._item_buffer)

    async def flush_items(self) -> bool:
        """Flush the buffered item log. Returns True when the buffer is empty.

        On failure the batch is put back (ahead of anything logged meanwhile)
        so it is retried rather than lost.
        """
        self._last_item_flush = time.monotonic()
        if not self._item_buffer:
            return True
        batch = self._item_buffer
        self._item_buffer = []
        try:
            await self.control_plane.log_items(self.job_id, batch)
        except ControlPlaneError as exc:
            self._item_buffer = batch + self._item_buffer
            if exc.budget_exhausted:
                self._on_budget_exhausted(exc)
            log.warning(
                "item_log_flush_failed",
                extra={"job_id": self.job_id, "pending": len(self._item_buffer), "code": exc.code},
            )
            return False
        return True

    async def save_checkpoint(self) -> bool:
        """Flush item logs, then persist the checkpoint. True if both landed.

        Use at pass boundaries and on shutdown. Never raises for control-plane
        trouble (the next attempt, or the worker's final flush, retries).
        """
        self.store.update(progress_current=self.progress_current, bytes_done=self.bytes_done)
        if not await self.flush_items():
            return False
        try:
            await self.store.flush()
        except ControlPlaneError as exc:
            if exc.budget_exhausted:
                self._on_budget_exhausted(exc)
            log.warning(
                "checkpoint_write_failed",
                extra={"job_id": self.job_id, "status": exc.status_code, "code": exc.code},
            )
            return False
        return True

    # --- periodic heartbeat ------------------------------------------------

    async def heartbeat(self, status: JobStatus, *, phase_text: str | None = None) -> None:
        """Periodic maintenance: flush items, persist checkpoint, report progress.

        Migrators call this frequently (after every batch / file / chunk); the
        rate limiters inside ensure it maps to at most one checkpoint write and
        one progress write per interval.
        """
        items_due = self.pending_item_logs >= self.settings.item_log_flush_size or (
            self.pending_item_logs
            and (time.monotonic() - self._last_item_flush) >= self.settings.item_log_flush_sec
        )
        if self.store.due():
            await self.save_checkpoint()
        elif items_due:
            await self.flush_items()
        await self._maybe_check_config()
        await self.report_progress(self._heartbeat_status(status), phase_text=phase_text)
