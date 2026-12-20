"""ExchangeMigrator against an in-memory admin/exchange API.

Covers: hierarchy + well-known folder mapping, the 20-item export cap,
skip-and-log, crash/resume without duplicates, delta passes (updates use the
destination item id, every folder is visited, removals are not replayed),
expired delta tokens, export batch splitting, and job-level error propagation.
"""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from entrashift_engine.contracts import JobStatus
from entrashift_engine.exchange.migrator import ExchangeMigrator, _order_folders
from entrashift_engine.graph.errors import GraphError, PermissionRevoked, ThrottledError
from entrashift_engine.ledger import ItemLedger

from .fakes import (
    Crash,
    FakeControlPlaneAPI,
    FakeExchange,
    Router,
    build_harness,
    job_wire,
)

pytestmark = pytest.mark.usefixtures("fast_waits")


def _mailbox(router: Router) -> FakeExchange:
    ex = FakeExchange(router)
    # Destination already has its well-known folders.
    ex.add_folder(ex.dst, "dst-inbox", "Inbox")
    ex.add_folder(ex.dst, "dst-sent", "Sent Items")
    # Source: Inbox (45 items) > Projects (3) > Alpha (2); Sent Items (1); Archive2024 (0)
    ex.add_folder(ex.src, "inbox", "Inbox")
    ex.add_folder(ex.src, "projects", "Projects", parent="inbox")
    ex.add_folder(ex.src, "alpha", "Alpha", parent="projects")
    ex.add_folder(ex.src, "sent", "Sent Items")
    ex.add_folder(ex.src, "arch", "Archive2024")
    for i in range(45):
        ex.add_item("inbox", f"in{i}")
    for i in range(3):
        ex.add_item("projects", f"pr{i}")
    for i in range(2):
        ex.add_item("alpha", f"al{i}")
    ex.add_item("sent", "se0")
    return ex


def _dest_folder(ex: FakeExchange, name: str, parent: str = "root") -> str:
    matches = [
        f["id"]
        for f in ex.dst.folders.values()
        if f["displayName"] == name and f["parentFolderId"] == parent
    ]
    assert len(matches) == 1, f"{name} under {parent}: {matches}"
    return matches[0]


async def _run(h: Any) -> JobStatus:
    status = await ExchangeMigrator(h.ctx, "tid-source", "tid-destination").run()
    await h.ctx.save_checkpoint()
    return status


async def test_full_pass_recreates_hierarchy_and_maps_well_known_folders(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    h = await build_harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()

    # Inbox / Sent Items map onto the destination's own; no duplicates.
    assert _dest_folder(ex, "Inbox") == "dst-inbox"
    assert _dest_folder(ex, "Sent Items") == "dst-sent"
    projects = _dest_folder(ex, "Projects", parent="dst-inbox")
    alpha = _dest_folder(ex, "Alpha", parent=projects)
    archive = _dest_folder(ex, "Archive2024")

    assert len(ex.dest_items("dst-inbox")) == 45
    assert len(ex.dest_items(projects)) == 3
    assert len(ex.dest_items(alpha)) == 2
    assert len(ex.dest_items("dst-sent")) == 1
    assert ex.dest_items(archive) == {}
    assert all(len(call) <= 20 for call in ex.export_calls)
    assert all(b["Mode"] == "create" for b in ex.imports)

    assert h.ctx.progress_current == 51
    assert h.ctx.progress_total == 51
    cursor = h.api.jobs["job-1"]["checkpoint"]["cursor"]
    assert set(cursor["item_deltas"]) == {"inbox", "projects", "alpha", "sent", "arch"}
    assert "current" not in cursor
    # The final progress write carried the delta token.
    assert any(b.get("deltaToken") for _j, b in h.api.progress)


async def test_export_batch_size_respects_config_and_cap(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    ex.PAGE = 100  # batches never span delta pages
    h = await build_harness(tmp_path, router, config={"exchangeExportBatchSize": 50})
    try:
        await _run(h)
    finally:
        await h.aclose()
    assert max(len(c) for c in ex.export_calls) == 20

    router2 = Router()
    ex2 = _mailbox(router2)
    ex2.PAGE = 100
    h2 = await build_harness(tmp_path, router2, config={"exchangeExportBatchSize": 5})
    try:
        await _run(h2)
    finally:
        await h2.aclose()
    assert max(len(c) for c in ex2.export_calls) == 5


async def test_crash_mid_folder_resumes_without_duplicates(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    api = FakeControlPlaneAPI([job_wire()])
    ledger = ItemLedger(str(tmp_path / "ledger.sqlite3"))

    # Kill the "process" after 23 imports: partway through the Inbox, in the
    # middle of a delta page and between checkpoint flushes.
    original = ex._import
    calls = {"n": 0}

    def crashing_import(req: httpx.Request, m: Any) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 24:
            raise Crash()
        return original(req, m)

    ex._import = crashing_import  # type: ignore[method-assign]
    router.routes = [r for r in router.routes if "outlook" not in r[1].pattern]
    router.add("POST", r"https://outlook\.example/import/([^/?]+)", crashing_import)

    h = await build_harness(tmp_path, router, api=api, ledger=ledger)
    with pytest.raises(Crash):
        await ExchangeMigrator(h.ctx, "tid-source", "tid-destination").run()
    await h.aclose()
    assert len(ex.dest_items("dst-inbox")) == 23

    # Restart: a new context from whatever checkpoint reached D1 + the ledger.
    calls["n"] = -1000  # no more crashes
    h2 = await build_harness(
        tmp_path, router, api=api, ledger=ItemLedger(str(tmp_path / "ledger.sqlite3"))
    )
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()

    assert len(ex.dest_items("dst-inbox")) == 45  # not 45 + 23
    total = sum(len(ex.dest_items(f)) for f in ex.dst.folders)
    assert total == 51
    # Same ledger scope (the run id survived in the checkpoint).
    assert h2.ctx.run_id == h.ctx.run_id


async def test_delta_pass_updates_creates_and_does_not_replay_removals(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    api = FakeControlPlaneAPI([job_wire()])
    ledger = ItemLedger(":memory:")
    h = await build_harness(tmp_path, router, api=api, ledger=ledger)
    try:
        await _run(h)
    finally:
        await h.aclose()
    first_imports = len(ex.imports)
    inbox_dest = dict(ex.dest_items("dst-inbox"))

    # Changes in folders whose *folder* metadata did not change: the delta
    # pass must still visit them.
    ex.change_item("inbox", "in3")
    ex.add_item("alpha", "al-new")
    ex.remove_item("sent", "se0")

    api.jobs["job-1"]["status"] = "delta_pending"
    h2 = await build_harness(tmp_path, router, api=api, ledger=ledger, pass_="delta")
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()

    delta_imports = ex.imports[first_imports:]
    assert len(delta_imports) == 2
    update = next(b for b in delta_imports if b["Mode"] == "update")
    # Update targets the DESTINATION copy of in3, never the source id.
    assert update["ItemId"] in inbox_dest
    assert update["ItemId"] != "in3"
    assert any(b["Mode"] == "create" for b in delta_imports)
    # Removal not replayed: the destination copy of se0 is still there.
    assert len(ex.dest_items("dst-sent")) == 1
    assert len(ex.dest_items("dst-inbox")) == 45


async def test_expired_delta_token_restarts_folder_and_skips_unchanged(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    api = FakeControlPlaneAPI([job_wire()])
    ledger = ItemLedger(":memory:")
    h = await build_harness(tmp_path, router, api=api, ledger=ledger)
    try:
        await _run(h)
    finally:
        await h.aclose()
    before = len(ex.imports)

    # The Inbox's delta link has expired.
    inbox_link = api.jobs["job-1"]["checkpoint"]["cursor"]["item_deltas"]["inbox"]
    ex.expired_tokens.add(inbox_link.split("$deltatoken=")[1])
    ex.add_item("inbox", "in-new")

    h2 = await build_harness(tmp_path, router, api=api, ledger=ledger, pass_="delta")
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()
    # The full re-enumeration found 46 items; only the new one was imported.
    assert len(ex.imports) - before == 1
    assert len(ex.dest_items("dst-inbox")) == 46
    new_link = api.jobs["job-1"]["checkpoint"]["cursor"]["item_deltas"]["inbox"]
    assert new_link != inbox_link


async def test_item_errors_are_skip_logged_and_job_continues(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    ex.export_item_errors["in5"] = {"code": "ErrorCorruptData", "message": "bad"}
    # A deterministic import failure (400) is logged at once, not retried.
    router.fault(
        "POST",
        r"outlook\.example/import",
        httpx.Response(400, json={"error": {"code": "ErrorInvalidData", "message": "x"}}),
    )
    # A transient one (500 on every client-level retry) is retried per item.
    for _ in range(4):
        router.fault("POST", r"outlook\.example/import", httpx.Response(500, json={}))

    h = await build_harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()

    classes = h.api.item_classes()
    assert "ErrorCorruptData" in classes
    assert "ErrorInvalidData" in classes
    assert h.ctx.progress_current == 49  # 51 - 1 export error - 1 import 400
    items = [it for _j, it in h.api.items]
    assert all(it["folderPath"] for it in items)


async def test_export_batch_failure_falls_back_to_single_items(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    router.fault(
        "POST",
        r"/exportItems",
        httpx.Response(400, json={"error": {"code": "ErrorInvalidIdMalformed", "message": "x"}}),
    )
    h = await build_harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert any(len(c) == 1 for c in ex.export_calls)
    assert h.ctx.progress_current == 51  # nothing lost


async def test_throttling_that_outlasts_retries_propagates(tmp_path: Any) -> None:
    router = Router()
    _mailbox(router)
    for _ in range(3):  # max_retries=2 in the harness -> 3 attempts
        router.fault("POST", r"outlook\.example/import", httpx.Response(429, json={}))
    h = await build_harness(tmp_path, router)
    try:
        with pytest.raises(ThrottledError):
            await ExchangeMigrator(h.ctx, "tid-source", "tid-destination").run()
    finally:
        await h.aclose()
    # The item was not written off as failed.
    assert h.ctx.items_failed == 0


async def test_permission_revoked_is_job_fatal(tmp_path: Any) -> None:
    router = Router()
    _mailbox(router)
    router.fault(
        "POST",
        r"/exportItems",
        httpx.Response(403, json={"error": {"code": "ErrorAccessDenied", "message": "x"}}),
    )
    h = await build_harness(tmp_path, router)
    try:
        with pytest.raises(PermissionRevoked):
            await ExchangeMigrator(h.ctx, "tid-source", "tid-destination").run()
    finally:
        await h.aclose()


async def test_folder_create_failure_skips_subtree_only(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    router.fault(
        "POST",
        r"/folders/dst-inbox/childFolders",
        httpx.Response(400, json={"error": {"code": "ErrorInvalidFolderName", "message": "x"}}),
    )
    h = await build_harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    classes = h.api.item_classes()
    assert "ErrorInvalidFolderName" in classes  # Projects
    assert "ParentFolderUnavailable" in classes  # Alpha
    assert len(ex.dest_items("dst-inbox")) == 45
    assert len(ex.dest_items("dst-sent")) == 1


async def test_missing_destination_mailbox_fails_clearly(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    ex.settings["alice@dest.example"] = []
    h = await build_harness(tmp_path, router)
    try:
        with pytest.raises(GraphError) as info:
            await ExchangeMigrator(h.ctx, "tid-source", "tid-destination").run()
    finally:
        await h.aclose()
    assert info.value.error_class == "DestinationMailboxNotFound"


async def test_missing_destination_archive_is_skip_logged(tmp_path: Any) -> None:
    router = Router()
    ex = _mailbox(router)
    ex.settings["alice@source.example"].append({"id": "src-arch", "mailboxType": "archive"})
    api = FakeControlPlaneAPI([job_wire()])
    h = await build_harness(tmp_path, router, api=api)
    h.ctx.dispatch.include_archive = True
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert "DestinationMailboxMissing" in h.api.item_classes()


async def test_stop_mid_folder_returns_running_and_records_position(tmp_path: Any) -> None:
    router = Router()
    _mailbox(router)
    h = await build_harness(tmp_path, router)
    original = h.ctx.heartbeat
    beats = {"n": 0}

    async def heartbeat(*a: Any, **kw: Any) -> None:
        beats["n"] += 1
        if beats["n"] == 2:
            h.stop.set()
        await original(*a, **kw)

    h.ctx.heartbeat = heartbeat  # type: ignore[method-assign]
    try:
        status = await ExchangeMigrator(h.ctx, "tid-source", "tid-destination").run()
        await h.ctx.save_checkpoint()
    finally:
        await h.aclose()
    assert status == JobStatus.RUNNING
    current = h.api.jobs["job-1"]["checkpoint"]["cursor"]["current"]
    assert current["folder"] == "inbox"
    assert len(current["page_done"]) > 0


def test_order_folders_parents_first_with_paths() -> None:
    folders = [
        {"id": "c", "displayName": "C", "parentFolderId": "b"},
        {"id": "b", "displayName": "B", "parentFolderId": "a"},
        {"id": "a", "displayName": "A", "parentFolderId": "root"},
        {"id": "x", "displayName": "X", "parentFolderId": "y"},
        {"id": "y", "displayName": "Y", "parentFolderId": "x"},  # cycle
    ]
    ordered, paths = _order_folders(folders)
    ids = [f["id"] for f in ordered]
    assert ids.index("a") < ids.index("b") < ids.index("c")
    assert paths["c"] == "A/B/C"
    assert set(ids) == {"a", "b", "c", "x", "y"}
