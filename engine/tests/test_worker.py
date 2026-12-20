"""EngineWorker end to end: queue message -> control plane -> migrator -> outcome.

Each outcome must be recorded exactly once and the queue message settled to
match: ack only after D1 has the outcome, re-queue on transient trouble, and
hand the lease straight back on graceful shutdown.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from entrashift_engine.control_plane import ControlPlaneClient
from entrashift_engine.ledger import ItemLedger
from entrashift_engine.queue_consumer import QueueConsumer
from entrashift_engine.worker import EngineWorker

from .fakes import (
    FakeControlPlaneAPI,
    FakeExchange,
    FakeOneDrive,
    FakeQueueAPI,
    FakeSecrets,
    Router,
    job_wire,
    make_settings,
)

pytestmark = pytest.mark.usefixtures("fast_waits")


def _message(job: dict[str, Any], pass_: str = "full", seq: int = 1) -> dict[str, Any]:
    return {
        "jobId": job["id"],
        "migrationUserId": job["migrationUserId"],
        "workload": job["workload"],
        "sourceEmail": job["sourceEmail"],
        "targetUpn": job["targetUpn"],
        "includeArchive": False,
        "pass": pass_,
        "dispatchSeq": seq,
    }


class World:
    def __init__(self, tmp_path: Any, workload: str = "onedrive", **job: Any) -> None:
        self.job = job_wire(workload=workload, **job)
        self.api = FakeControlPlaneAPI([self.job])
        self.queue = FakeQueueAPI()
        self.router = Router()
        if workload == "onedrive":
            self.drive = FakeOneDrive(self.router)
            self.drive.add_folder("docs", "Docs")
            self.drive.add_file("f1", "a.txt", b"aaa", parent="docs")
            self.drive.add_file("f2", "b.txt", b"bbb")
        else:
            self.exchange = FakeExchange(self.router)
            self.exchange.add_folder(self.exchange.dst, "dst-inbox", "Inbox")
            self.exchange.add_folder(self.exchange.src, "inbox", "Inbox")
            for i in range(5):
                self.exchange.add_item("inbox", f"m{i}")
        settings = make_settings(tmp_path)
        secrets = FakeSecrets()
        self.worker = EngineWorker(
            settings,
            secrets=secrets,
            control=ControlPlaneClient(
                settings, secrets, transport=httpx.MockTransport(self.api.handler)
            ),
            queue=QueueConsumer(
                settings, secrets, transport=httpx.MockTransport(self.queue.handler)
            ),
            ledger=ItemLedger(":memory:"),
            graph_transport=httpx.MockTransport(self.router),
        )

    async def tick(self, pass_: str = "full", attempts: int = 1, seq: int = 1) -> None:
        self.queue.enqueue(_message(self.job, pass_, seq), attempts=attempts)
        if self.worker._graph is None:
            assert await self.worker._startup()
        await self.worker._tick()

    async def close(self) -> None:
        await self.worker._shutdown()


async def test_completed_job_records_status_then_acks(tmp_path: Any) -> None:
    w = World(tmp_path)
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["running", "completed"]
    assert w.queue.acks == ["lease-1"]
    assert w.drive.dest_content("Docs/a.txt") == b"aaa"
    cursor = w.api.jobs["job-1"]["checkpoint"]["cursor"]
    assert cursor["run_id"] and cursor["delta_link"]


async def test_exchange_job_completes(tmp_path: Any) -> None:
    w = World(tmp_path, workload="exchange")
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["running", "completed"]
    assert len(w.exchange.dest_items("dst-inbox")) == 5


async def test_failed_ack_after_completion_does_not_mark_job_failed(tmp_path: Any) -> None:
    """Regression: an ack error (e.g. a lease that expired during a long job)
    used to fall into the catch-all and overwrite COMPLETED with FAILED."""
    w = World(tmp_path)
    w.queue.ack_status = 400
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["running", "completed"]


async def test_unrecorded_outcome_is_requeued_not_acked(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.api.fail("POST", "/status", httpx.Response(200, json={"ok": True}))  # running ok
    w.api.fail("POST", "/status", *[httpx.Response(503, json={}) for _ in range(4)])
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.queue.acks == []
    assert w.queue.retries == [("lease-1", 300)]


async def test_stale_dispatch_for_terminal_job_is_acked_without_work(tmp_path: Any) -> None:
    w = World(tmp_path, status="completed")
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.queue.acks == ["lease-1"]
    assert w.api.status_updates == []
    assert w.router.log == []


async def test_full_message_superseded_by_delta_is_acked(tmp_path: Any) -> None:
    w = World(tmp_path, status="delta_pending")
    try:
        await w.tick(pass_="full")
    finally:
        await w.close()
    assert w.queue.acks == ["lease-1"] and w.api.status_updates == []


async def test_redelivered_message_older_than_dispatch_seq_is_acked_without_work(
    tmp_path: Any,
) -> None:
    # The job was retried (dispatchSeq 2) after this seq-1 message was sent.
    w = World(tmp_path, status="queued", dispatchSeq=2)
    try:
        await w.tick(seq=1)
    finally:
        await w.close()
    assert w.queue.acks == ["lease-1"]
    assert w.api.status_updates == [] and w.api.progress == []
    assert w.router.log == []


async def test_message_matching_dispatch_seq_runs(tmp_path: Any) -> None:
    w = World(tmp_path, status="queued", dispatchSeq=2)
    try:
        await w.tick(seq=2)
    finally:
        await w.close()
    assert w.api.statuses()[-1] == "completed"
    assert w.queue.acks == ["lease-1"]


async def test_run_superseded_by_a_newer_dispatch_stops_and_leaves_the_job(
    tmp_path: Any,
) -> None:
    # Cancel + retry landed before this run noticed the cancel: the job is
    # queued again under dispatchSeq 2. The seq-1 run must stop, must not
    # overwrite the status, and must ack its own message.
    w = World(tmp_path)
    for i in range(10):
        w.drive.add_file(f"x{i}", f"x{i}.txt", b"x")

    def redispatch_on_first_check(method: str, path: str) -> None:
        if method == "GET" and path == "/api/vm/jobs/job-1" and w.router.count("PUT", ":/content"):
            w.api.jobs["job-1"].update(status="queued", dispatchSeq=2)

    w.api.on_request = redispatch_on_first_check
    try:
        await w.tick(seq=1)
    finally:
        await w.close()
    assert w.api.jobs["job-1"]["status"] == "queued"
    assert "completed" not in w.api.statuses()
    assert w.queue.acks == ["lease-1"] and w.queue.retries == []


async def test_deleted_job_message_is_acked(tmp_path: Any) -> None:
    w = World(tmp_path)
    del w.api.jobs["job-1"]
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.queue.acks == ["lease-1"]


async def test_throttled_job_backs_off_and_requeues(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.router.fault("GET", r"/root/delta", httpx.Response(429, headers={"Retry-After": "3600"}))
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["running", "backing_off"]
    assert w.queue.acks == []
    assert w.queue.retries == [("lease-1", 3601)]  # honours the long Retry-After


async def test_permission_revoked_is_terminal_with_distinct_status(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.router.fault(
        "GET",
        r"/root/delta",
        httpx.Response(403, json={"error": {"code": "accessDenied", "message": "no"}}),
    )
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["running", "permission_revoked"]
    assert w.api.status_updates[-1][1]["errorClass"] == "accessDenied"
    assert w.queue.acks == ["lease-1"]


async def test_rejected_credentials_fail_as_auth_expired_without_retry(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.api.token_error = {
        "code": "token_invalid_client",
        "message": "Entra ID rejected the tenant app credentials",
    }
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["auth_expired"]
    update = w.api.status_updates[-1][1]
    assert update["errorClass"] == "TenantCredentialsRejected"
    assert "Rotate the client secret" in update["errorDetail"]
    assert w.queue.acks == ["lease-1"]
    assert w.queue.retries == []
    # 424 is not retried by the control-plane client: one token call only.
    assert sum(1 for _, p in w.api.requests if p == "/api/vm/token") == 1


async def test_transient_token_error_backs_off_and_requeues(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.api.token_error = {"code": "token_error", "message": "identity provider unreachable"}
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.statuses() == ["backing_off"]
    assert w.api.status_updates[-1][1]["errorClass"] == "ControlPlane:token_error"
    assert w.queue.acks == []
    assert w.queue.retries == [("lease-1", 300)]


async def test_transient_graph_error_requeues_then_fails_after_attempts(tmp_path: Any) -> None:
    w = World(tmp_path)
    for _ in range(8):
        w.router.fault("GET", r"/root/delta", httpx.Response(500, json={}))
    try:
        await w.tick(attempts=1)
        assert w.queue.retries == [("lease-1", 300)]
        assert w.api.statuses()[-1] == "backing_off"
        await w.tick(attempts=5)
    finally:
        await w.close()
    assert w.api.statuses()[-1] == "failed"
    assert w.queue.acks == ["lease-2"]


async def test_graceful_shutdown_mid_job_releases_lease_and_flushes(tmp_path: Any) -> None:
    w = World(tmp_path)
    for i in range(10):
        w.drive.add_file(f"x{i}", f"x{i}.txt", b"x")
    # A bad item is logged, then SIGTERM arrives during the next request.
    w.router.fault(
        "GET",
        r"/items/f2/content",
        httpx.Response(400, json={"error": {"code": "invalidRequest", "message": "x"}}),
    )
    original = w.router.__call__

    def stop_after_some(req: httpx.Request) -> httpx.Response:
        if w.router.count("PUT", r":/content") >= 3:
            w.worker.request_stop()
        return original(req)

    w.worker._graph_transport = httpx.MockTransport(stop_after_some)
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.queue.retries == [("lease-1", 0)]  # back on the queue right away
    assert w.queue.acks == []
    assert "completed" not in w.api.statuses()
    assert [it["errorClass"] for _j, it in w.api.items] == ["invalidRequest"]
    assert w.api.jobs["job-1"]["checkpoint"]["cursor"].get("page_url")


async def test_cancellation_mid_job_is_respected(tmp_path: Any) -> None:
    w = World(tmp_path)
    for i in range(10):
        w.drive.add_file(f"x{i}", f"x{i}.txt", b"x")

    def cancel_on_first_progress(method: str, path: str) -> None:
        if method == "GET" and path == "/api/vm/jobs/job-1" and w.router.count("PUT", ":/content"):
            w.api.jobs["job-1"]["status"] = "cancelled"

    w.api.on_request = cancel_on_first_progress
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.api.jobs["job-1"]["status"] == "cancelled"
    assert "completed" not in w.api.statuses()
    assert w.queue.acks == ["lease-1"]


async def test_retried_cancelled_job_resumes_from_checkpoint(tmp_path: Any) -> None:
    # Cancel mid-job, then the engineer retries it: the control plane keeps the
    # checkpoint and re-dispatches under dispatchSeq 2. The new run must resume
    # (same run id / ledger scope) and not upload any file a second time.
    w = World(tmp_path)
    for i in range(10):
        w.drive.add_file(f"x{i}", f"x{i}.txt", b"x")
    total_files = 12

    def cancel_after_some_uploads(method: str, path: str) -> None:
        job = w.api.jobs["job-1"]
        if (
            method == "GET"
            and path == "/api/vm/jobs/job-1"
            and w.router.count("PUT", ":/content") >= 3
            and job["status"] not in ("cancelled", "queued", "completed")
        ):
            job["status"] = "cancelled"

    w.api.on_request = cancel_after_some_uploads
    # Read the job back on every heartbeat (not only every 30 s) so the
    # cancellation is seen mid-pass.
    w.worker._control.progress_due = lambda _job_id: True  # type: ignore[method-assign]
    try:
        await w.tick(seq=1)
        uploaded_first = w.router.count("PUT", ":/content")
        assert w.api.jobs["job-1"]["status"] == "cancelled"
        assert 0 < uploaded_first < total_files
        run_id = w.api.jobs["job-1"]["checkpoint"]["cursor"]["run_id"]

        # POST /api/jobs/:id/retry: queued again, seq bumped, checkpoint kept.
        w.api.on_request = None
        w.api.jobs["job-1"].update(status="queued", dispatchSeq=2)
        await w.tick(seq=2)
    finally:
        await w.close()
    assert w.api.statuses()[-1] == "completed"
    assert w.api.jobs["job-1"]["checkpoint"]["cursor"]["run_id"] == run_id
    assert w.router.count("PUT", ":/content") == total_files  # nothing uploaded twice
    assert w.queue.acks == ["lease-1", "lease-2"]


async def test_paused_engine_does_not_pull(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.api.config["paused"] = True
    w.worker._stop.set()  # make _idle return immediately
    try:
        await w.tick()
    finally:
        await w.close()
    assert w.queue.acks == [] and w.queue.retries == []
    assert len(w.queue.messages) == 1  # still queued


async def test_run_loop_survives_errors_and_stops_on_request(tmp_path: Any) -> None:
    w = World(tmp_path)
    w.queue.enqueue(_message(w.job))
    calls = {"n": 0}
    original = w.queue.handler

    def handler(req: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(500, json={})  # first pull blows up
        if calls["n"] >= 3:
            w.worker.request_stop()
        return original(req)

    w.worker._queue = QueueConsumer(
        make_settings(tmp_path), FakeSecrets(), transport=httpx.MockTransport(handler)
    )

    async def fast_idle() -> None:
        await asyncio.sleep(0)

    w.worker._idle = fast_idle  # type: ignore[method-assign]
    await asyncio.wait_for(w.worker.run(), 10)
    assert "completed" in w.api.statuses()
