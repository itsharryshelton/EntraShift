"""JobContext write discipline: item logs flushed before checkpoints and never
dropped, cancellation never overwritten by a progress write, pause / budget
exhaustion stop the job, and control-plane hiccups never fail it."""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from entrashift_engine.checkpoint import Checkpoint, ensure_run_id
from entrashift_engine.contracts import ItemStatus, JobStatus, Workload
from entrashift_engine.job_context import StopReason

from .fakes import FakeControlPlaneAPI, Router, build_harness, job_wire

pytestmark = pytest.mark.usefixtures("fast_waits")


def _log(ctx: Any, n: int) -> None:
    for i in range(n):
        ctx.log_item(f"i{i}", status=ItemStatus.FAILED, error_class="E", error_detail="d")


async def test_items_are_flushed_before_the_checkpoint(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        _log(h.ctx, 3)
        h.ctx.progress_current = 7
        await h.ctx.heartbeat(JobStatus.RUNNING)
    finally:
        await h.aclose()
    order = [p.rsplit("/", 1)[1] for m, p in api.requests if m == "POST"]
    assert order.index("items") < order.index("checkpoint")
    assert len(api.items) == 3
    assert api.checkpoints[-1][1]["progressCurrent"] == 7


async def test_failed_item_flush_keeps_batch_and_holds_back_checkpoint(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail("POST", "/items", *[httpx.Response(500, json={}) for _ in range(4)])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        _log(h.ctx, 2)
        assert await h.ctx.save_checkpoint() is False
        assert h.ctx.pending_item_logs == 2
        assert api.checkpoints == []  # never ahead of the item log
        _log(h.ctx, 1)
        assert await h.ctx.save_checkpoint() is True
    finally:
        await h.aclose()
    assert [it["itemId"] for _j, it in api.items] == ["i0", "i1", "i0"]
    assert len(api.checkpoints) == 1


async def test_progress_write_never_overwrites_a_cancellation(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire(status="running")])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        api.jobs["job-1"]["status"] = "cancelled"  # engineer pressed Cancel
        sent = await h.ctx.report_progress(JobStatus.RUNNING, phase_text="x")
        assert sent is False
        assert h.ctx.should_stop() and h.ctx.stop_reason == StopReason.CANCELLED
    finally:
        await h.aclose()
    assert api.progress == []
    assert api.jobs["job-1"]["status"] == "cancelled"


async def test_deleted_job_counts_as_cancelled(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        del api.jobs["job-1"]
        await h.ctx.report_progress(JobStatus.RUNNING)
        assert h.ctx.stop_reason == StopReason.CANCELLED
    finally:
        await h.aclose()


async def test_config_pause_stops_the_job(tmp_path: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        api.config["paused"] = True
        h.ctx._last_config_check = -1e9  # refresh due
        await h.ctx.heartbeat(JobStatus.RUNNING)
        assert h.ctx.stop_reason == StopReason.PAUSED
    finally:
        await h.aclose()


async def test_budget_exhausted_on_write_pauses_instead_of_failing(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    budget = httpx.Response(429, json={"error": {"code": "budget_exhausted", "message": "cap"}})
    api.fail("POST", "/checkpoint", budget)
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        await h.ctx.heartbeat(JobStatus.RUNNING)  # must not raise
        assert h.ctx.stop_reason == StopReason.PAUSED
    finally:
        await h.aclose()


async def test_transient_control_plane_errors_do_not_raise(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail("POST", "/checkpoint", *[httpx.Response(503, json={}) for _ in range(4)])
    api.fail("POST", "/progress", *[httpx.Response(502, json={}) for _ in range(4)])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        await h.ctx.heartbeat(JobStatus.RUNNING)
        assert not h.ctx.should_stop()
    finally:
        await h.aclose()


async def test_backing_off_status_reported_while_governor_throttles(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        h.ctx.tenant_ids = ["tid-x"]
        for _ in range(20):
            await h.ctx.governor.record("tid-x", throttled=True)
        await h.ctx.heartbeat(JobStatus.RUNNING)
    finally:
        await h.aclose()
    assert api.progress[-1][1]["status"] == "backing_off"


async def test_items_flushed_on_size_without_waiting_for_checkpoint(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        await h.ctx.save_checkpoint()  # checkpoint timer now running
        _log(h.ctx, h.ctx.settings.item_log_flush_size)
        await h.ctx.heartbeat(JobStatus.RUNNING)
    finally:
        await h.aclose()
    assert len(api.items) == h.ctx.settings.item_log_flush_size


async def test_unchanged_checkpoint_is_not_rewritten(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, Router(), api=api)
    try:
        assert await h.ctx.store.flush() is True
        assert await h.ctx.store.flush() is False
        h.ctx.store.checkpoint.cursor["x"] = 1
        assert await h.ctx.store.flush() is True
    finally:
        await h.aclose()
    assert len(api.checkpoints) == 2


def test_run_id_is_minted_once_and_kept() -> None:
    cp = Checkpoint.empty(Workload.EXCHANGE, "full")
    run_id, created = ensure_run_id(cp)
    assert created and run_id
    again, created_again = ensure_run_id(cp)
    assert again == run_id and not created_again
