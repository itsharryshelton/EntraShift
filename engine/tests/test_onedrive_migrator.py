"""OneDriveMigrator against an in-memory drive API.

Covers: small vs. upload-session copies, 320 KiB-aligned streamed chunks,
resuming a failed chunk from ``nextExpectedRanges`` with a Range download,
URL-encoding and name remediation, out-of-order parents, crash/resume via the
ledger, delta passes (in-place update, rename, deletions), expired delta
tokens, folder conflicts, path length, and drive resolution errors.
"""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from entrashift_engine.contracts import JobStatus
from entrashift_engine.graph.errors import GraphError
from entrashift_engine.ledger import ItemLedger
from entrashift_engine.onedrive.migrator import OneDriveMigrator

from .fakes import (
    CHUNK,
    Crash,
    FakeControlPlaneAPI,
    FakeOneDrive,
    Router,
    build_harness,
    job_wire,
    make_settings,
)

pytestmark = pytest.mark.usefixtures("fast_waits")

THRESHOLD = 4_194_304
BIG = THRESHOLD + 3 * CHUNK + 1234  # > 4 MB, not chunk aligned


def _drive(router: Router) -> FakeOneDrive:
    od = FakeOneDrive(router)
    od.add_folder("docs", "Docs")
    od.add_folder("deep", "Deep", parent="docs")
    od.add_file("f-small", "notes.txt", b"hello world", parent="docs")
    od.add_file("f-hash", "Q#1 100%.txt", b"special", parent="docs")
    od.add_file("f-bad", "a:b*c?.txt", b"remediate me", parent="deep")
    od.add_file("f-big", "video.mp4", bytes(range(256)) * (BIG // 256) + b"x" * (BIG % 256))
    od.add_file("f-empty", "empty.bin", b"")
    return od


async def _harness(tmp_path: Any, router: Router, **kw: Any) -> Any:
    kw.setdefault("workload", "onedrive")
    if "api" not in kw:
        kw["api"] = FakeControlPlaneAPI([job_wire(workload="onedrive")])
    return await build_harness(tmp_path, router, **kw)


async def _run(h: Any) -> JobStatus:
    status = await OneDriveMigrator(h.ctx, "tid-source", "tid-destination").run()
    await h.ctx.save_checkpoint()
    return status


async def test_full_pass_copies_tree_small_and_large(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()

    assert od.dest_content("Docs/notes.txt") == b"hello world"
    assert od.dest_content("Docs/Q#1 100%.txt") == b"special"  # '#'/'%' survive encoding
    assert od.dest_content("Docs/Deep/a_b_c_.txt") == b"remediate me"
    assert od.dest_content("video.mp4") == od.src.content["f-big"]
    assert od.dest_content("empty.bin") == b""
    # The large file went through an upload session in aligned chunks.
    assert sum(od.chunk_sizes) == BIG
    assert all(size % CHUNK == 0 for size in od.chunk_sizes[:-1])
    assert max(od.chunk_sizes) <= h.ctx.settings.onedrive_upload_chunk_bytes
    # Timestamps preserved on simple uploads.
    assert od.dest_by_path("Docs/notes.txt")["fsi"]["lastModifiedDateTime"].startswith("2021")

    assert h.ctx.progress_current == 5
    assert h.ctx.bytes_done == sum(len(c) for c in od.src.content.values())
    assert h.ctx.bytes_total == h.ctx.bytes_done
    cursor = h.api.jobs["job-1"]["checkpoint"]["cursor"]
    assert cursor["delta_link"].endswith(f"token={od.version}")
    assert "page_url" not in cursor
    # Checkpoint stays small: no per-item lists.
    assert "items_done" not in cursor and "folder_map" not in cursor


async def test_failed_chunk_resumes_from_next_expected_range(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    # Let two chunks land, then fail the third PUT at the transport level on
    # every client attempt so the migrator must resume the session.
    original = od._upload_chunk
    puts = {"n": 0}

    def flaky(req: httpx.Request, m: Any) -> httpx.Response:
        puts["n"] += 1
        if 3 <= puts["n"] <= 5:
            raise httpx.ReadError("connection reset", request=req)
        return original(req, m)

    router.routes = [r for r in router.routes if not (r[0] == "PUT" and "upload" in r[1].pattern)]
    router.add("PUT", r"https://upload\.example/([^/?]+)", flaky)

    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert od.dest_content("video.mp4") == od.src.content["f-big"]
    # The source was re-read from the resume offset, not from zero.
    resumed = [r for r in od.download_ranges if r]
    assert resumed == [f"bytes={2 * CHUNK}-"]
    assert h.ctx.bytes_done == sum(len(c) for c in od.src.content.values())


async def test_expired_upload_session_restarts_the_file(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    # Fail a chunk, and make the session status lookup report it gone.
    for _ in range(3):
        router.fault("PUT", r"upload\.example", httpx.ReadError("reset"))
    router.fault("GET", r"upload\.example", httpx.Response(404, json={}))
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert od.dest_content("video.mp4") == od.src.content["f-big"]
    assert h.ctx.bytes_done == sum(len(c) for c in od.src.content.values())


async def test_children_before_parents_are_resolved_by_id(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    od.children_first = True
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert od.dest_content("Docs/Deep/a_b_c_.txt") == b"remediate me"
    # Exactly one "Docs" and one "Deep" folder: resolution never duplicated them.
    names = [i["name"] for i in od.dst.items.values()]
    assert names.count("Docs") == 1 and names.count("Deep") == 1


async def test_crash_mid_drive_resumes_without_recopying(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    for i in range(12):
        od.add_file(f"bulk{i}", f"bulk{i}.txt", f"b{i}".encode(), parent="docs")
    api = FakeControlPlaneAPI([job_wire(workload="onedrive")])
    ledger_path = str(tmp_path / "ledger.sqlite3")

    original = od._put_by_path
    puts = {"n": 0}

    def crashing(req: httpx.Request, m: Any) -> httpx.Response:
        puts["n"] += 1
        if puts["n"] == 9:
            raise Crash()
        return original(req, m)

    router.routes = [r for r in router.routes if r[2] != od._put_by_path]
    router.add("PUT", r"/drives/([^/]+)/items/([^/:?]+):/([^:]+):/content", crashing)

    h = await _harness(tmp_path, router, api=api, ledger=ItemLedger(ledger_path))
    with pytest.raises(Crash):
        await OneDriveMigrator(h.ctx, "tid-source", "tid-destination").run()
    await h.aclose()
    assert 0 < od.simple_puts < 16

    puts["n"] = -1000
    h2 = await _harness(tmp_path, router, api=api, ledger=ItemLedger(ledger_path))
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()
    small_files = 4 + 12  # notes, Q#1, a:b, empty + bulk
    # Every small file uploaded exactly once across both runs.
    assert od.simple_puts == small_files
    for i in range(12):
        assert od.dest_content(f"Docs/bulk{i}.txt") == f"b{i}".encode()


async def test_delta_pass_updates_in_place_renames_and_keeps_deletions(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    api = FakeControlPlaneAPI([job_wire(workload="onedrive")])
    ledger = ItemLedger(":memory:")
    h = await _harness(tmp_path, router, api=api, ledger=ledger)
    try:
        await _run(h)
    finally:
        await h.aclose()
    notes_id = od.dest_by_path("Docs/notes.txt")["id"]
    puts_before = od.simple_puts

    od.change_file("f-small", b"hello again")
    od.rename("f-hash", "renamed.txt")
    od.delete("f-empty")
    od.add_file("f-new", "new.txt", b"new", parent="docs")

    h2 = await _harness(tmp_path, router, api=api, ledger=ledger, pass_="delta")
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()

    # Updated in place (same destination item), not re-created.
    assert od.dest_by_path("Docs/notes.txt")["id"] == notes_id
    assert od.dest_content("Docs/notes.txt") == b"hello again"
    # Renamed without re-uploading content.
    assert od.dest_content("Docs/renamed.txt") == b"special"
    assert od.dest_by_path("Docs/Q#1 100%.txt") is None
    assert od.dest_content("Docs/new.txt") == b"new"
    assert od.simple_puts - puts_before == 2  # notes + new only
    # Deletion not replayed by default.
    assert od.dest_by_path("empty.bin") is not None


async def test_deletion_replay_is_opt_in(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    api = FakeControlPlaneAPI([job_wire(workload="onedrive")])
    ledger = ItemLedger(":memory:")
    settings = make_settings(tmp_path, onedrive_replay_deletions=True)
    h = await _harness(tmp_path, router, api=api, ledger=ledger, settings=settings)
    try:
        await _run(h)
    finally:
        await h.aclose()
    od.delete("f-empty")
    od.delete("deep")  # folder deletions are never replayed
    h2 = await _harness(tmp_path, router, api=api, ledger=ledger, settings=settings, pass_="delta")
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()
    assert od.dest_by_path("empty.bin") is None
    assert od.dest_by_path("Docs/Deep") is not None


async def test_expired_delta_token_resyncs_and_skips_unchanged(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    api = FakeControlPlaneAPI([job_wire(workload="onedrive")])
    ledger = ItemLedger(":memory:")
    h = await _harness(tmp_path, router, api=api, ledger=ledger)
    try:
        await _run(h)
    finally:
        await h.aclose()
    link = api.jobs["job-1"]["checkpoint"]["cursor"]["delta_link"]
    od.expired_tokens.add(link.split("token=")[1])
    od.add_file("f-late", "late.txt", b"late")
    puts_before, chunks_before = od.simple_puts, len(od.chunk_sizes)

    h2 = await _harness(tmp_path, router, api=api, ledger=ledger, pass_="delta")
    try:
        assert await _run(h2) == JobStatus.COMPLETED
    finally:
        await h2.aclose()
    assert od.simple_puts - puts_before == 1
    assert len(od.chunk_sizes) == chunks_before  # the big file was not re-sent
    assert od.dest_content("late.txt") == b"late"


async def test_existing_destination_folder_is_reused(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    od.dst.items["pre"] = {"id": "pre", "name": "Docs", "folder": {}, "parent": "dst-root"}
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert od.dest_by_path("Docs")["id"] == "pre"
    assert od.dest_content("Docs/notes.txt") == b"hello world"


async def test_remediated_name_does_not_overwrite_existing_file(tmp_path: Any) -> None:
    router = Router()
    od = FakeOneDrive(router)
    od.add_file("one", "report_v1.txt", b"original")
    od.add_file("two", "report:v1.txt", b"colon")
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    contents = sorted(od.dst.content.values())
    assert contents == [b"colon", b"original"]


async def test_path_too_long_is_skip_logged(tmp_path: Any) -> None:
    router = Router()
    od = FakeOneDrive(router)
    parent = "src-root"
    for i in range(3):
        od.add_folder(f"long{i}", ("L" * 124) + str(i), parent=parent)
        parent = f"long{i}"
    od.add_file("deepfile", "file.txt", b"x", parent=parent)
    od.add_file("ok", "ok.txt", b"ok")
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert "PathTooLong" in h.api.item_classes()
    assert od.dest_content("ok.txt") == b"ok"


async def test_unsupported_items_are_logged_once(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    original = od._json

    def with_notebook(drive: Any, item: dict[str, Any]) -> dict[str, Any]:
        out = original(drive, item)
        if item["id"] == "nb":
            out.pop("folder", None)
            out["package"] = {"type": "oneNote"}
        return out

    od._json = with_notebook  # type: ignore[method-assign]
    od.add_folder("nb", "Notebook")
    h = await _harness(tmp_path, router)
    try:
        assert await _run(h) == JobStatus.COMPLETED
    finally:
        await h.aclose()
    assert h.api.item_classes().count("UnsupportedItemType") == 1


async def test_missing_destination_drive_fails_clearly(tmp_path: Any) -> None:
    router = Router()
    od = _drive(router)
    del od.users["alice@dest.example"]
    h = await _harness(tmp_path, router)
    try:
        with pytest.raises(GraphError) as info:
            await OneDriveMigrator(h.ctx, "tid-source", "tid-destination").run()
    finally:
        await h.aclose()
    assert info.value.error_class == "DestinationDriveNotProvisioned"
    assert info.value.transient is False


async def test_stop_mid_large_file_abandons_session_cleanly(tmp_path: Any) -> None:
    router = Router()
    od = FakeOneDrive(router)
    od.add_file("f-big", "video.mp4", b"v" * BIG)
    h = await _harness(tmp_path, router)
    original = h.ctx.heartbeat

    async def heartbeat(*a: Any, **kw: Any) -> None:
        if od.chunk_sizes:
            h.stop.set()
        await original(*a, **kw)

    h.ctx.heartbeat = heartbeat  # type: ignore[method-assign]
    try:
        status = await OneDriveMigrator(h.ctx, "tid-source", "tid-destination").run()
    finally:
        await h.aclose()
    assert status == JobStatus.RUNNING
    assert od.sessions == {}  # abandoned session was deleted
    assert h.ctx.bytes_done == 0  # partial bytes were not left counted
    assert h.ctx.items_failed == 0
