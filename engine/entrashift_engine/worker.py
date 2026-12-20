"""Engine main loop — the persistent service that runs on the Azure VM.

Responsibilities:
    * Poll dynamic config (``GET /api/vm/config``) and respect ``paused`` (the
      free-tier budget governor idles the engine), before and during a job.
    * Pull one job at a time from Cloudflare Queues (HTTP pull) — the only Queue
      traffic in the whole system.
    * Resume from the last durable checkpoint (fetched from the control plane)
      plus the local item ledger, so a reboot mid-migration continues rather
      than restarts.
    * Acquire short-lived Graph tokens from the Worker, dispatch to the Exchange
      or OneDrive migrator, stream batched progress, checkpoint periodically.
    * Decide every job's outcome exactly once and act on it (see ``_finish``):
      record the status, then ack or release the queue message. A message is
      only acked once its outcome is durably recorded in D1; if the status
      write fails, the message is released for a later retry instead.
    * Shut down gracefully on SIGTERM: stop claiming new work, let the
      in-flight job reach an item boundary (long backoff waits are cut short),
      flush item logs and the checkpoint, and release the queue lease so the
      job is redelivered and resumed straight away on the next start.

Outcomes:

    ============  ===============================================  ===========
    outcome       status written                                    message
    ============  ===============================================  ===========
    completed     ``completed``                                     ack
    cancelled     none (the engineer / control plane already did,   ack
                  or a newer dispatch superseded this run)
    paused        ``paused``                                        retry later
    shutdown      none (job stays ``running``; resumes on restart)  release now
    throttled     ``backing_off``                                   retry later
    transient     ``backing_off`` (or ``failed`` after N attempts)  retry later
    failed        ``auth_expired`` / ``permission_revoked`` / ...   ack
    ============  ===============================================  ===========

Free-tier discipline is enforced end-to-end: never poll faster than the config
floor, one progress write per job per interval, batched item logs, no state
through Queues.
"""

from __future__ import annotations

import asyncio
import contextlib
import signal
from dataclasses import dataclass

import httpx

from .checkpoint import CheckpointStore, ensure_run_id, resume_job
from .config import Settings, get_settings
from .contracts import (
    TERMINAL_STATUSES,
    ApiErrorCode,
    EngineConfig,
    JobDispatchMessage,
    JobStatus,
    StatusUpdate,
    TenantRole,
    VmTokenResponse,
    Workload,
)
from .control_plane import ControlPlaneClient, ControlPlaneError
from .exchange.migrator import ExchangeMigrator
from .graph.client import GraphClient
from .graph.errors import AuthExpired, GraphError, StopRequested, ThrottledError
from .graph.throttle import ThrottleGovernor
from .job_context import JobContext, StopReason
from .ledger import ItemLedger
from .logging_setup import get_logger, setup_logging
from .onedrive.migrator import OneDriveMigrator
from .queue_consumer import PulledMessage, QueueConsumer
from .secrets import SecretsProvider, build_secrets_provider

log = get_logger("worker")

_SECONDS_PER_DAY = 86_400


@dataclass(slots=True)
class _Outcome:
    """How a job attempt ended, decided once and then acted on in ``_finish``."""

    kind: str  # completed | cancelled | paused | shutdown | throttled | transient | failed
    status: JobStatus | None = None
    error_class: str | None = None
    error_detail: str | None = None
    retry_after: float | None = None


class EngineWorker:
    """Owns the long-lived clients and the poll/dispatch loop."""

    def __init__(
        self,
        settings: Settings,
        *,
        secrets: SecretsProvider | None = None,
        control: ControlPlaneClient | None = None,
        queue: QueueConsumer | None = None,
        ledger: ItemLedger | None = None,
        graph_transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._settings = settings
        self._stop = asyncio.Event()
        self._secrets = secrets or build_secrets_provider(
            settings.secrets_provider,
            settings.key_vault_url or None,
            settings.secrets_cache_ttl_sec,
        )
        self._control = control or ControlPlaneClient(settings, self._secrets)
        self._queue = queue or QueueConsumer(settings, self._secrets)
        self._ledger = ledger
        self._graph_transport = graph_transport
        self._governor: ThrottleGovernor | None = None
        self._graph: GraphClient | None = None

    # ---- lifecycle --------------------------------------------------------

    @property
    def stopping(self) -> bool:
        return self._stop.is_set()

    def request_stop(self) -> None:
        """Signal a graceful shutdown (idempotent)."""
        if not self._stop.is_set():
            log.info("shutdown_requested")
            self._stop.set()

    async def _startup(self) -> bool:
        """Fetch config and build the Graph stack. Retries until the control
        plane answers (or a stop is requested). False if stopped first."""
        cfg: EngineConfig | None = None
        while cfg is None:
            try:
                cfg = await self._control.get_config()
            except (ControlPlaneError, httpx.HTTPError, KeyError) as exc:
                log.error("engine_startup_config_failed", extra={"error": str(exc)[:300]})
                await self._idle()
                if self._stop.is_set():
                    return False
        self._governor = ThrottleGovernor(
            per_tenant=cfg.per_tenant_concurrency,
            per_mailbox=cfg.per_mailbox_concurrency,
        )
        self._graph = GraphClient(
            token_provider=self._token_provider,
            governor=self._governor,
            timeout_sec=self._settings.http_timeout_sec,
            max_retries=self._settings.graph_max_retries,
            backoff_max_sec=self._settings.graph_backoff_max_sec,
            max_retry_after_sec=self._settings.graph_max_retry_after_sec,
            transport=self._graph_transport,
            stop_event=self._stop,
        )
        if self._ledger is None:
            self._ledger = ItemLedger.open_in(self._settings.state_dir)
        self._ledger.prune(self._settings.ledger_retention_days * _SECONDS_PER_DAY)
        log.info(
            "engine_started",
            extra={
                "control_plane": self._settings.control_plane_base_url,
                "per_tenant_concurrency": cfg.per_tenant_concurrency,
                "per_mailbox_concurrency": cfg.per_mailbox_concurrency,
                "paused": cfg.paused,
            },
        )
        return True

    async def _shutdown(self) -> None:
        if self._graph:
            await self._graph.aclose()
        await self._queue.aclose()
        await self._control.aclose()
        if self._ledger is not None:
            self._ledger.close()
        log.info("engine_stopped")

    async def _token_provider(self, role: TenantRole) -> VmTokenResponse:
        """Fetch a Graph token via the Worker.

        * ``token_invalid_client``: Entra rejected the tenant's stored app
          credentials (wrong / expired client secret, unknown app or tenant).
          Retrying cannot help, so the job fails as ``auth_expired`` with a
          reason that tells the engineer to rotate the secret.
        * 404: the tenant is not connected (disconnected mid-migration) —
          also ``auth_expired``.
        * ``token_error`` (and any other 5xx / network failure): Entra was
          unavailable or throttling. The ``ControlPlaneError`` propagates, so
          the job backs off and is re-queued (``transient`` outcome).
        """
        try:
            return await self._control.get_token(role)
        except ControlPlaneError as exc:
            if exc.code == ApiErrorCode.TOKEN_INVALID_CLIENT:
                raise AuthExpired(
                    f"Entra ID rejected the {role.value} tenant's app credentials "
                    f"(wrong or expired client secret). Rotate the client secret in "
                    f"Tenant Connections, then retry the job. {exc.message}",
                    status_code=exc.status_code,
                    graph_code="TenantCredentialsRejected",
                ) from exc
            if exc.not_found:
                raise AuthExpired(
                    f"the {role.value} tenant is not connected: {exc.message}",
                    status_code=exc.status_code,
                    graph_code="TenantNotConnected",
                ) from exc
            raise

    # ---- main loop --------------------------------------------------------

    async def run(self) -> None:
        try:
            if not await self._startup():
                return
            while not self._stop.is_set():
                try:
                    await self._tick()
                except ControlPlaneError as exc:
                    # Rate-limited or transient control-plane error — back off.
                    log.warning(
                        "control_plane_error",
                        extra={"code": exc.code, "status": exc.status_code},
                    )
                    await self._idle()
                except Exception as exc:  # noqa: BLE001 - loop must not die
                    log.error(
                        "worker_tick_failed",
                        extra={"error": f"{type(exc).__name__}: {exc}"[:500]},
                    )
                    await self._idle()
        finally:
            await self._shutdown()

    async def _tick(self) -> None:
        """One iteration: refresh config, honour pause, claim + run a job."""
        cfg = await self._control.get_config()
        if cfg.paused:
            log.info("engine_paused_by_governor")
            await self._idle()
            return

        pulled = await self._queue.pull()
        if not pulled:
            await self._idle()
            return

        for i, message in enumerate(pulled):
            if self._stop.is_set():
                # Hand the rest back straight away rather than waiting for
                # their leases to lapse.
                for rest in pulled[i:]:
                    await self._queue.retry(rest.lease_id, 0)
                break
            await self._handle(message)

    async def _idle(self) -> None:
        """Sleep for the configured poll interval, interruptible by shutdown."""
        interval = max(
            self._control.min_poll_interval,
            float(self._settings.config_refresh_sec),
        )
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._stop.wait(), timeout=interval)

    # ---- per-job handling -------------------------------------------------

    async def _handle(self, pulled: PulledMessage) -> None:
        dispatch = pulled.message
        assert self._graph is not None and self._governor is not None
        assert self._ledger is not None
        log.info(
            "job_claimed",
            extra={
                "job_id": dispatch.job_id,
                "workload": dispatch.workload.value,
                "pass": dispatch.pass_,
                "attempts": pulled.attempts,
                "dispatch_seq": dispatch.dispatch_seq,
            },
        )

        try:
            # Refresh dynamic config for this job (limits / pause may have moved).
            cfg = await self._control.get_config()
            job, checkpoint = await resume_job(self._control, dispatch.job_id, dispatch.pass_)
        except ControlPlaneError as exc:
            if exc.not_found:
                log.warning("job_not_found_acked", extra={"job_id": dispatch.job_id})
                await self._queue.ack([pulled.lease_id])
                return
            log.warning(
                "job_fetch_failed_requeue",
                extra={"job_id": dispatch.job_id, "code": exc.code},
            )
            await self._queue.retry(pulled.lease_id, self._settings.job_requeue_delay_sec)
            return

        # Stale dispatch: a newer dispatch exists (a redelivered message from
        # before a retry / re-issue / delta), the job already reached a terminal
        # state (or was cancelled), or a delta pass superseded this full-pass
        # message. Ack it without doing any work.
        superseded = dispatch.dispatch_seq < job.dispatch_seq
        stale = (
            superseded
            or job.status in TERMINAL_STATUSES
            or (dispatch.pass_ != "delta" and job.status == JobStatus.DELTA_PENDING)
        )
        if stale:
            log.info(
                "stale_dispatch_acked",
                extra={
                    "job_id": job.id,
                    "status": job.status.value,
                    "pass": dispatch.pass_,
                    "dispatch_seq": dispatch.dispatch_seq,
                    "job_dispatch_seq": job.dispatch_seq,
                    "superseded": superseded,
                },
            )
            await self._queue.ack([pulled.lease_id])
            return
        if cfg.paused:
            await self._queue.retry(pulled.lease_id, self._settings.job_requeue_delay_sec)
            return

        run_id, new_run = ensure_run_id(checkpoint)
        store = CheckpointStore(
            self._control,
            dispatch.job_id,
            checkpoint,
            interval_sec=self._settings.checkpoint_interval_sec,
        )
        ctx = JobContext(
            settings=self._settings,
            config=cfg,
            dispatch=dispatch,
            graph=self._graph,
            control_plane=self._control,
            governor=self._governor,
            store=store,
            stop_event=self._stop,
            ledger=self._ledger,
            run_id=run_id,
        )
        outcome = await self._run_job(ctx, dispatch, new_run, pulled.attempts)
        # Whatever happened, persist the item log + resume point first.
        if not await ctx.save_checkpoint():
            log.warning("final_checkpoint_not_saved", extra={"job_id": dispatch.job_id})
        await self._finish(ctx, pulled, outcome)
        self._control.forget_job(dispatch.job_id)

    async def _run_job(
        self, ctx: JobContext, dispatch: JobDispatchMessage, new_run: bool, attempts: int
    ) -> _Outcome:
        """Run the migrator and classify how it ended. Never raises."""
        assert self._graph is not None
        try:
            if new_run:
                # Persist the run id before anything lands in the ledger
                # under it, so a crash cannot orphan the ledger scope.
                await ctx.store.flush(force=True)
            source_tid = await self._graph.ensure_tenant_id(TenantRole.SOURCE)
            dest_tid = await self._graph.ensure_tenant_id(TenantRole.DESTINATION)
            ctx.tenant_ids = [source_tid, dest_tid]

            await self._control.update_status(
                dispatch.job_id, StatusUpdate(status=ctx.running_status)
            )
            final = await self._run_migrator(ctx, dispatch, source_tid, dest_tid)
        except StopRequested:
            final = ctx.running_status
        except ThrottledError as exc:
            # Graph retry budget exhausted (or Retry-After too long to wait
            # in-process): back the job off and let the queue redeliver it.
            return _Outcome(
                "throttled",
                error_class=exc.error_class,
                error_detail=exc.detail,
                retry_after=exc.retry_after,
            )
        except GraphError as exc:
            if not exc.job_fatal and exc.transient:
                return self._transient(exc.error_class, exc.detail, attempts)
            return _Outcome(
                "failed",
                status=exc.job_status,
                error_class=exc.error_class,
                error_detail=exc.detail,
            )
        except ControlPlaneError as exc:
            if exc.budget_exhausted:
                ctx.paused = True
                final = ctx.running_status
            elif exc.not_found:
                ctx.cancelled = True  # the job was deleted under us
                final = ctx.running_status
            elif exc.transient or exc.rate_limited:
                return self._transient(f"ControlPlane:{exc.code}", exc.message, attempts)
            else:
                return _Outcome(
                    "failed",
                    status=JobStatus.FAILED,
                    error_class=f"ControlPlane:{exc.code}",
                    error_detail=exc.message,
                )
        except (
            Exception
        ) as exc:  # an engine bug fails the job, not the loop (logged with traceback)
            log.exception("job_failed_unexpected", extra={"job_id": dispatch.job_id})
            return _Outcome(
                "failed",
                status=JobStatus.FAILED,
                error_class="EngineError",
                error_detail=f"{type(exc).__name__}: {exc}"[:2000],
            )

        if final == JobStatus.COMPLETED and not ctx.cancelled:
            return _Outcome("completed", status=JobStatus.COMPLETED)
        reason = ctx.stop_reason
        if reason == StopReason.CANCELLED:
            return _Outcome("cancelled")
        if reason == StopReason.PAUSED:
            return _Outcome("paused", status=JobStatus.PAUSED)
        if reason == StopReason.SHUTDOWN:
            return _Outcome("shutdown")
        # A migrator returned early without a stop reason: treat as transient.
        return self._transient("IncompletePass", "migrator stopped before completing", attempts)

    def _transient(self, error_class: str, detail: str, attempts: int) -> _Outcome:
        if attempts >= self._settings.job_max_transient_attempts:
            return _Outcome(
                "failed",
                status=JobStatus.FAILED,
                error_class=error_class,
                error_detail=f"gave up after {attempts} attempts: {detail}"[:2000],
            )
        return _Outcome("transient", error_class=error_class, error_detail=detail)

    async def _set_status(self, job_id: str, update: StatusUpdate) -> bool:
        try:
            await self._control.update_status(job_id, update)
            return True
        except ControlPlaneError as exc:
            log.warning(
                "job_status_write_failed",
                extra={"job_id": job_id, "status": update.status.value, "code": exc.code},
            )
            return False

    async def _finish(self, ctx: JobContext, pulled: PulledMessage, outcome: _Outcome) -> None:
        """Record the outcome and settle the queue message (see module table)."""
        job_id = ctx.job_id
        requeue = self._settings.job_requeue_delay_sec
        extra = {
            "job_id": job_id,
            "outcome": outcome.kind,
            "items_succeeded": ctx.items_succeeded,
            "items_skipped": ctx.items_skipped,
            "items_failed": ctx.items_failed,
            "error_class": outcome.error_class,
        }

        if outcome.kind == "cancelled":
            log.info("job_cancelled", extra=extra)
            await self._queue.ack([pulled.lease_id])
            return
        if outcome.kind == "shutdown":
            log.info("job_deferred_on_shutdown", extra=extra)
            await self._queue.retry(pulled.lease_id, 0)
            return
        if outcome.kind in ("paused", "throttled", "transient"):
            status = JobStatus.PAUSED if outcome.kind == "paused" else JobStatus.BACKING_OFF
            await self._set_status(
                job_id,
                StatusUpdate(
                    status=status,
                    error_class=outcome.error_class,
                    error_detail=outcome.error_detail,
                ),
            )
            delay = requeue
            if outcome.retry_after is not None:
                delay = max(delay, int(outcome.retry_after) + 1)
            log.warning("job_requeued", extra={**extra, "delay_sec": delay})
            await self._queue.retry(pulled.lease_id, delay)
            return

        # completed / failed: terminal. Ack only once D1 has the outcome.
        assert outcome.status is not None
        if ctx.cancelled:
            # Cancelled while we were finishing: do not overwrite it.
            await self._queue.ack([pulled.lease_id])
            return
        recorded = await self._set_status(
            job_id,
            StatusUpdate(
                status=outcome.status,
                error_class=outcome.error_class,
                error_detail=outcome.error_detail,
            ),
        )
        if not recorded:
            log.warning("job_outcome_unrecorded_requeue", extra=extra)
            await self._queue.retry(pulled.lease_id, requeue)
            return
        if outcome.kind == "completed":
            log.info("job_completed", extra=extra)
        else:
            log.error("job_failed", extra={**extra, "status": outcome.status.value})
        await self._queue.ack([pulled.lease_id])

    async def _run_migrator(
        self,
        ctx: JobContext,
        dispatch: JobDispatchMessage,
        source_tid: str,
        dest_tid: str,
    ) -> JobStatus:
        """Dispatch to the workload migrator and return the terminal-ish status."""
        if dispatch.workload == Workload.EXCHANGE:
            return await ExchangeMigrator(ctx, source_tid, dest_tid).run()
        if dispatch.workload == Workload.ONEDRIVE:
            migrator = OneDriveMigrator(ctx, source_tid, dest_tid)
            try:
                return await migrator.run()
            finally:
                await migrator.aclose()
        raise GraphError(f"unsupported workload: {dispatch.workload}")


def _install_signal_handlers(worker: EngineWorker) -> None:
    """Wire SIGTERM/SIGINT to a graceful stop where the platform supports it."""
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, worker.request_stop)
        except NotImplementedError:
            # add_signal_handler is unavailable on Windows dev boxes. A plain
            # signal handler runs between bytecodes, so hand the stop to the
            # loop thread-safely (it also wakes a loop blocked in select).
            signal.signal(sig, lambda *_: loop.call_soon_threadsafe(worker.request_stop))


async def run_engine() -> None:
    """Async entrypoint: configure logging, build the worker, run until stopped."""
    settings = get_settings()
    setup_logging(
        settings.log_dir,
        level=settings.log_level,
        max_bytes=settings.log_file_max_bytes,
        backup_count=settings.log_file_backup_count,
    )
    worker = EngineWorker(settings)
    _install_signal_handlers(worker)
    await worker.run()
