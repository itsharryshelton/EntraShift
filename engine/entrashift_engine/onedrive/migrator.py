"""OneDrive migration orchestrator.

Flow per job (one user's OneDrive):

    1. Resolve source + destination drive ids and root item ids from the UPNs.
       A destination drive that does not exist yet fails the job with
       ``DestinationDriveNotProvisioned``.
    2. Page the source drive's ``root/delta`` feed (no token = full pass;
       stored delta link = delta pass) and process each page as it arrives,
       rather than enumerating the whole drive into memory first.
    3. Folders are found-or-created under their mapped destination parent
       (``conflictBehavior=fail`` + lookup on 409; never ``replace``, which
       for a folder would swap out an existing folder). A folder whose parent
       has not been seen yet (the delta feed does not promise parent-first
       order) is resolved by fetching the parent's metadata by id.
    4. Files: <= threshold are downloaded and simple-PUT; larger files are
       **streamed** from the source into an upload session in chunks that are
       a multiple of 320 KiB, so memory use is one chunk regardless of file
       size. A failed chunk is resumed from the session's
       ``nextExpectedRanges`` (re-reading the source from that offset with an
       HTTP Range request) instead of restarting the file. Created/Modified
       times are preserved via ``fileSystemInfo``.
    5. Names and paths are remediated (``naming.py``); every change is
       logged locally per item. A remediated name uploads with
       ``conflictBehavior=rename`` so it can never overwrite a different file
       that already has that name.
    6. The final delta link is persisted for the next incremental pass. An
       expired delta link (410 / ``resyncRequired``) restarts enumeration from
       scratch; the item ledger skips every file whose cTag is unchanged.

Resume after a crash. The checkpoint keeps the delta page being processed
(``page_url``) and the local item ledger records every folder and file copied
(with the file's cTag). On restart the page is re-fetched and anything the
ledger already has is skipped. If the ledger is lost, writes are still
idempotent by path (``replace``), just slower.

Delta passes. A file whose cTag changed is uploaded over the destination copy
in place (by destination item id), a moved/renamed item is moved/renamed in
the destination, and (opt-in, ``onedrive_replay_deletions``) a deleted source
*file* deletes the copy the engine made. Folder deletions are never replayed:
deleting a destination folder would also delete anything users added there.

Item-level failures are retried (transient ones) up to ``itemMaxRetries`` then
skip-and-logged; they never fail the drive job. Latest version only.

Checkpoint cursor keys owned by this module::

    run_id      ledger scope (see checkpoint.ensure_run_id)
    page_url    delta page currently being processed | absent
    delta_link  delta link for the next incremental pass | absent
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

import httpx

from ..contracts import ItemStatus, JobStatus, TenantRole
from ..graph.client import GraphClient
from ..graph.errors import GraphError, ItemFailedError, ThrottledError
from ..job_context import JobContext
from ..ledger import ONEDRIVE_FOLDER, ONEDRIVE_ITEM
from ..logging_setup import get_logger
from .naming import fit_to_path, join_path, remediate_name

log = get_logger("onedrive.migrator")

# Version marker for files recorded by checkpoints from engine <= 0.1
# (``items_done``): copied, content tag unknown.
_LEGACY_VERSION = "*legacy*"
# Guard against parent chains that never reach the root.
_MAX_FOLDER_DEPTH = 64


@dataclass(slots=True)
class _Drive:
    user_ref: str
    drive_id: str
    root_id: str
    size: int | None


class _Abandoned(Exception):
    """The job was asked to stop part-way through a large file."""


def _must_propagate(exc: GraphError) -> bool:
    return exc.job_fatal or isinstance(exc, ThrottledError)


def _resumable(exc: GraphError) -> bool:
    """Can an upload session continue after this chunk-level error?

    Network failures (a ``ThrottledError`` without an HTTP status) and
    transient / rejected-chunk errors can; job-fatal errors, real throttling
    that outlasted its retries, and our own consistency checks cannot.
    """
    if exc.job_fatal or isinstance(exc, ItemFailedError):
        return False
    if isinstance(exc, ThrottledError):
        return exc.status_code is None
    return True


class OneDriveMigrator:
    """Migrates one user's OneDrive for a single job."""

    def __init__(self, ctx: JobContext, source_tenant_id: str, dest_tenant_id: str) -> None:
        self._ctx = ctx
        self._source_tenant_id = source_tenant_id
        self._dest_tenant_id = dest_tenant_id
        self._graph: GraphClient = ctx.graph
        self._chunk = ctx.settings.onedrive_upload_chunk_bytes
        self._src: _Drive | None = None
        self._dst: _Drive | None = None
        # Source folders that could not be created in the destination.
        self._failed_folders: set[str] = set()
        self._inflight_bytes = 0

    async def aclose(self) -> None:
        # No-op retained for the worker's lifecycle contract. All HTTP flows
        # through the shared GraphClient.
        return None

    # ---- entry point ------------------------------------------------------

    async def run(self) -> JobStatus:
        ctx = self._ctx
        running = ctx.running_status
        cursor = ctx.store.checkpoint.cursor
        self._adopt_legacy_cursor(cursor)

        await ctx.report_progress(running, phase_text="Resolving drives…")
        self._src = await self._resolve_drive(
            TenantRole.SOURCE, self._source_tenant_id, ctx.dispatch.source_email
        )
        self._dst = await self._resolve_drive(
            TenantRole.DESTINATION, self._dest_tenant_id, ctx.dispatch.target_upn
        )
        if not ctx.is_delta and self._src.size is not None:
            ctx.bytes_total = self._src.size

        async with ctx.governor.slot(self._source_tenant_id, mailbox=self._src.drive_id):
            finished = await self._walk_delta(cursor)
        if not finished:
            return running

        await ctx.save_checkpoint()
        await ctx.report_progress(
            running,
            phase_text="OneDrive pass complete",
            delta_token=cursor.get("delta_link"),
            force=True,
        )
        return JobStatus.COMPLETED

    def _adopt_legacy_cursor(self, cursor: dict[str, Any]) -> None:
        """Move an engine-0.1 checkpoint's unbounded ``folder_map`` /
        ``items_done`` into the ledger so the checkpoint stays small."""
        ctx = self._ctx
        folder_map = cursor.pop("folder_map", None)
        items_done = cursor.pop("items_done", None)
        if isinstance(folder_map, dict):
            for src_id, dst_id in folder_map.items():
                if ctx.ledger.get(ctx.ledger_scope, ONEDRIVE_FOLDER, str(src_id)) is None:
                    ctx.ledger.put(ctx.ledger_scope, ONEDRIVE_FOLDER, str(src_id), str(dst_id))
        if isinstance(items_done, list):
            for src_id in items_done:
                if ctx.ledger.get(ctx.ledger_scope, ONEDRIVE_ITEM, str(src_id)) is None:
                    ctx.ledger.put(
                        ctx.ledger_scope, ONEDRIVE_ITEM, str(src_id), "", _LEGACY_VERSION
                    )

    # ---- drive resolution -------------------------------------------------

    async def _resolve_drive(self, role: TenantRole, tenant_id: str, user_ref: str) -> _Drive:
        try:
            drive = await self._graph.get_json(
                f"/users/{user_ref}/drive", role=role, tenant_id=tenant_id
            )
            root = await self._graph.get_json(
                f"/drives/{drive['id']}/root", role=role, tenant_id=tenant_id
            )
        except GraphError as exc:
            if not exc.is_not_found:
                raise
            if role == TenantRole.DESTINATION:
                message = f"destination OneDrive for {user_ref} not found (not provisioned yet?)"
                code = "DestinationDriveNotProvisioned"
            else:
                message, code = f"source OneDrive for {user_ref} not found", "SourceDriveNotFound"
            raise GraphError(message, status_code=404, graph_code=code, detail=exc.detail) from exc
        size = root.get("size")
        return _Drive(
            user_ref=user_ref,
            drive_id=str(drive["id"]),
            root_id=str(root["id"]),
            size=int(size) if isinstance(size, int) else None,
        )

    @property
    def src(self) -> _Drive:
        assert self._src is not None
        return self._src

    @property
    def dst(self) -> _Drive:
        assert self._dst is not None
        return self._dst

    # ---- enumeration ------------------------------------------------------

    async def _walk_delta(self, cursor: dict[str, Any]) -> bool:
        """Process the delta feed page by page. False if stopped early."""
        ctx = self._ctx
        initial = f"/drives/{self.src.drive_id}/root/delta"
        url: str | None
        if cursor.get("page_url"):
            url = str(cursor["page_url"])
            log.info("onedrive_enumeration_resumed", extra={"job_id": ctx.job_id})
        elif ctx.is_delta and cursor.get("delta_link"):
            url = str(cursor["delta_link"])
        else:
            url = initial
        restarted = False

        while url:
            cursor["page_url"] = url
            try:
                resp = await self._graph.request(
                    "GET", url, role=TenantRole.SOURCE, tenant_id=self._source_tenant_id
                )
                body = resp.json()
            except GraphError as exc:
                if _must_propagate(exc) or url == initial or restarted:
                    raise
                # Expired delta link (410 resyncRequired) or a stale resume
                # page: enumerate from scratch; the ledger skips what is done.
                log.warning(
                    "onedrive_enumeration_restarted",
                    extra={
                        "job_id": ctx.job_id,
                        "error_class": exc.error_class,
                        "sync_state_invalid": exc.is_sync_state_invalid,
                    },
                )
                url, restarted = initial, True
                continue

            for item in body.get("value", []):
                if ctx.should_stop():
                    return False
                if isinstance(item, dict) and item.get("id"):
                    await self._handle_item(item)
            if ctx.should_stop():
                return False

            next_link = body.get("@odata.nextLink")
            if next_link:
                url = str(next_link)
                continue
            if body.get("@odata.deltaLink"):
                cursor["delta_link"] = str(body["@odata.deltaLink"])
            url = None

        cursor.pop("page_url", None)
        return True

    async def _handle_item(self, item: dict[str, Any]) -> None:
        ctx = self._ctx
        if "root" in item or item["id"] == self.src.root_id:
            return
        if "deleted" in item:
            await self._on_source_deleted(item)
            return
        if "folder" in item:
            try:
                await self._ensure_folder(item)
            except GraphError as exc:
                if _must_propagate(exc):
                    raise
                self._failed_folders.add(str(item["id"]))
                ctx.log_item(
                    str(item["id"]),
                    status=ItemStatus.FAILED,
                    error_class=exc.error_class,
                    error_detail=f"folder {item.get('name')!r}: {exc.detail}",
                    folder_path=_source_path(item),
                )
            await ctx.heartbeat(ctx.running_status, phase_text=self._phase())
            return
        if "file" in item:
            await self._copy_file_with_retries(item)
            await ctx.heartbeat(ctx.running_status, phase_text=self._phase())
            return
        # OneNote notebooks (package), remote items, etc. cannot be copied as
        # plain files: record them so the per-user report shows the gap.
        kind = (item.get("package") or {}).get("type") or (
            "remoteItem" if "remoteItem" in item else "unknown"
        )
        if ctx.ledger.get(ctx.ledger_scope, ONEDRIVE_ITEM, str(item["id"])) is None:
            ctx.log_item(
                str(item["id"]),
                status=ItemStatus.SKIPPED,
                error_class="UnsupportedItemType",
                error_detail=f"{item.get('name')!r} is a {kind} item, not a file or folder",
                folder_path=_source_path(item),
            )
            # Remember it so a resumed page does not log it twice.
            ctx.ledger.put(ctx.ledger_scope, ONEDRIVE_ITEM, str(item["id"]), "", "*skipped*")

    def _phase(self) -> str:
        ctx = self._ctx
        mb = ctx.bytes_done / (1024 * 1024)
        return f"Copying files [{ctx.progress_current} files, {mb:,.0f} MB]"

    # ---- folders ----------------------------------------------------------

    async def _dest_parent(self, item: dict[str, Any], depth: int) -> tuple[str, str]:
        """``(destination parent id, destination parent path)`` for an item."""
        parent_ref = item.get("parentReference") or {}
        pid = parent_ref.get("id")
        if not pid or pid == self.src.root_id:
            return self.dst.root_id, ""
        pid = str(pid)
        if pid in self._failed_folders:
            raise ItemFailedError(
                "parent folder could not be created in the destination",
                graph_code="ParentFolderUnavailable",
            )
        entry = self._ctx.ledger.get(self._ctx.ledger_scope, ONEDRIVE_FOLDER, pid)
        if entry is not None:
            return entry.dest_id, entry.path or ""
        if depth >= _MAX_FOLDER_DEPTH:
            raise ItemFailedError("folder nesting too deep", graph_code="PathTooLong")
        # Parent not seen yet (delta order is not guaranteed): fetch it by id.
        parent = await self._graph.get_json(
            f"/drives/{self.src.drive_id}/items/{pid}",
            role=TenantRole.SOURCE,
            tenant_id=self._source_tenant_id,
        )
        if "root" in parent:
            return self.dst.root_id, ""
        try:
            return await self._ensure_folder(parent, depth + 1)
        except GraphError as exc:
            if not _must_propagate(exc):
                self._failed_folders.add(pid)
            raise

    async def _ensure_folder(self, item: dict[str, Any], depth: int = 0) -> tuple[str, str]:
        """Map a source folder to a destination folder, creating it if needed.
        Returns ``(destination id, destination path)``."""
        ctx = self._ctx
        src_id = str(item["id"])
        raw_name = str(item.get("name") or "")
        parent_src = str((item.get("parentReference") or {}).get("id") or "")
        version = f"{parent_src}/{raw_name}"
        entry = ctx.ledger.get(ctx.ledger_scope, ONEDRIVE_FOLDER, src_id)
        if entry is not None and (entry.version in (None, version)):
            if entry.version is None:  # legacy mapping: record the location now
                ctx.ledger.put(
                    ctx.ledger_scope, ONEDRIVE_FOLDER, src_id, entry.dest_id, version, entry.path
                )
            return entry.dest_id, entry.path or ""

        dst_parent, parent_path = await self._dest_parent(item, depth)
        name = self._dest_name(raw_name, src_id, parent_path)

        if entry is not None:
            # Renamed or moved at the source since we copied it.
            await self._move(entry.dest_id, dst_parent, name)
            path = join_path(parent_path, name)
            ctx.ledger.put(ctx.ledger_scope, ONEDRIVE_FOLDER, src_id, entry.dest_id, version, path)
            return entry.dest_id, path

        dst_id = await self._find_or_create_folder(dst_parent, name)
        path = join_path(parent_path, name)
        ctx.ledger.put(ctx.ledger_scope, ONEDRIVE_FOLDER, src_id, dst_id, version, path)
        return dst_id, path

    async def _find_or_create_folder(self, dst_parent: str, name: str) -> str:
        base = f"/drives/{self.dst.drive_id}/items/{dst_parent}"
        try:
            resp = await self._graph.request(
                "POST",
                f"{base}/children",
                role=TenantRole.DESTINATION,
                tenant_id=self._dest_tenant_id,
                json_body={
                    "name": name,
                    "folder": {},
                    "@microsoft.graph.conflictBehavior": "fail",
                },
                expected=(200, 201),
            )
            return str(resp.json()["id"])
        except GraphError as exc:
            if exc.status_code != 409:
                raise
        # Already there (a re-run, or a well-known folder): reuse it if it is
        # a folder; if a *file* has that name, create alongside it renamed.
        existing = await self._graph.get_json(
            f"{base}:/{quote(name, safe='')}",
            role=TenantRole.DESTINATION,
            tenant_id=self._dest_tenant_id,
        )
        if "folder" in existing:
            return str(existing["id"])
        resp = await self._graph.request(
            "POST",
            f"{base}/children",
            role=TenantRole.DESTINATION,
            tenant_id=self._dest_tenant_id,
            json_body={"name": name, "folder": {}, "@microsoft.graph.conflictBehavior": "rename"},
            expected=(200, 201),
        )
        return str(resp.json()["id"])

    async def _move(self, dest_id: str, dst_parent: str, name: str) -> None:
        """Rename / re-parent a destination item (best effort)."""
        try:
            await self._graph.request(
                "PATCH",
                f"/drives/{self.dst.drive_id}/items/{dest_id}",
                role=TenantRole.DESTINATION,
                tenant_id=self._dest_tenant_id,
                json_body={"name": name, "parentReference": {"id": dst_parent}},
            )
        except GraphError as exc:
            if _must_propagate(exc):
                raise
            log.info(
                "onedrive_move_failed",
                extra={"job_id": self._ctx.job_id, "item_id": dest_id, "error": exc.error_class},
            )

    def _dest_name(self, raw_name: str, src_id: str, parent_path: str) -> str:
        """Remediate a name and shorten it to fit the path limit. Logs any
        change; raises ``PathTooLong`` if it cannot fit at all."""
        name = remediate_name(raw_name, fallback=f"item_{src_id[:8]}")
        fitted = fit_to_path(parent_path, name)
        if fitted is None:
            raise ItemFailedError(
                f"destination path would exceed the OneDrive limit: {parent_path}/{name}"[:500],
                graph_code="PathTooLong",
            )
        if fitted != raw_name:
            log.info(
                "onedrive_remediation",
                extra={
                    "job_id": self._ctx.job_id,
                    "item_id": src_id,
                    "original": raw_name,
                    "remediated": fitted,
                },
            )
        return fitted

    # ---- deletions --------------------------------------------------------

    async def _on_source_deleted(self, item: dict[str, Any]) -> None:
        ctx = self._ctx
        src_id = str(item["id"])
        entry = ctx.ledger.get(ctx.ledger_scope, ONEDRIVE_ITEM, src_id)
        if entry is None or not entry.dest_id:
            return  # a folder, or something we never copied
        if not ctx.settings.onedrive_replay_deletions:
            log.info(
                "onedrive_source_deleted_not_replayed",
                extra={"job_id": ctx.job_id, "item_id": src_id},
            )
            return
        try:
            await self._graph.request(
                "DELETE",
                f"/drives/{self.dst.drive_id}/items/{entry.dest_id}",
                role=TenantRole.DESTINATION,
                tenant_id=self._dest_tenant_id,
                expected=(204, 200),
            )
        except GraphError as exc:
            if _must_propagate(exc):
                raise
            if not exc.is_not_found:
                ctx.log_item(
                    src_id,
                    status=ItemStatus.FAILED,
                    error_class=exc.error_class,
                    error_detail=f"could not replay deletion: {exc.detail}",
                )
                return
        ctx.ledger.delete(ctx.ledger_scope, ONEDRIVE_ITEM, src_id)
        log.info("onedrive_deletion_replayed", extra={"job_id": ctx.job_id, "item_id": src_id})

    # ---- file copy --------------------------------------------------------

    async def _copy_file_with_retries(self, f: dict[str, Any]) -> None:
        ctx = self._ctx
        src_id = str(f["id"])
        ctag = f.get("cTag") or f.get("eTag")
        entry = ctx.ledger.get(ctx.ledger_scope, ONEDRIVE_ITEM, src_id)
        if entry is not None and (
            (ctag and entry.version == ctag)
            or (entry.version == _LEGACY_VERSION and not ctx.is_delta)
        ):
            await self._maybe_move_file(f, entry.dest_id, entry.path)
            return

        dest_id = entry.dest_id if entry is not None and entry.dest_id else None
        location = entry.path if entry is not None else None
        attempts = 0
        while True:
            try:
                await self._copy_file(f, dest_id, location)
                return
            except _Abandoned:
                return  # stopping; the file is redone on resume
            except GraphError as exc:
                if _must_propagate(exc):
                    raise
                err: GraphError = exc
                retryable = exc.transient
            except httpx.HTTPError as exc:
                err = GraphError(
                    f"{type(exc).__name__} during transfer", graph_code="TransferFailed"
                )
                retryable = True
            attempts += 1
            log.debug(
                "onedrive_item_retry",
                extra={"job_id": ctx.job_id, "item_id": src_id, "attempt": attempts},
            )
            if not retryable or attempts > ctx.config.item_max_retries:
                ctx.log_item(
                    src_id,
                    status=ItemStatus.FAILED,
                    error_class=err.error_class,
                    error_detail=f"{f.get('name')!r}: {err.detail}",
                    folder_path=_source_path(f),
                )
                return

    async def _maybe_move_file(self, f: dict[str, Any], dest_id: str, location: str | None) -> None:
        """Follow a source rename / move of a file we already copied."""
        ctx = self._ctx
        if not dest_id:
            return
        try:
            dst_parent, parent_path = await self._dest_parent(f, 0)
            name = self._dest_name(str(f.get("name") or ""), str(f["id"]), parent_path)
        except GraphError as exc:
            if _must_propagate(exc):
                raise
            return
        here = f"{dst_parent}/{name}"
        if location == here:
            return
        await self._move(dest_id, dst_parent, name)
        ctag = f.get("cTag") or f.get("eTag")
        ctx.ledger.put(ctx.ledger_scope, ONEDRIVE_ITEM, str(f["id"]), dest_id, ctag, here)

    async def _copy_file(
        self, f: dict[str, Any], dest_id: str | None, location: str | None
    ) -> None:
        """Copy one file. ``dest_id`` set = overwrite the copy we made before
        (``location`` is where we put it: ``<dest parent id>/<name>``)."""
        ctx = self._ctx
        src_id = str(f["id"])
        size = int(f.get("size") or 0)
        raw_name = str(f.get("name") or "")
        dst_parent, parent_path = await self._dest_parent(f, 0)
        name = self._dest_name(raw_name, src_id, parent_path)
        # A remediated name must never overwrite an unrelated file.
        conflict = "replace" if name == raw_name else "rename"
        fs_info = _fs_info(f)

        threshold = ctx.config.onedrive_upload_session_threshold_bytes
        if size <= threshold:
            result = await self._simple_copy(f, dst_parent, name, conflict, dest_id)
        else:
            result = await self._session_copy(f, size, dst_parent, name, conflict, dest_id, fs_info)
        new_id = str(result.get("id") or dest_id or "")
        if size <= threshold and fs_info and new_id:
            # Upload sessions carry fileSystemInfo; a simple PUT cannot.
            await self._patch_metadata(new_id, fs_info)
        if dest_id and new_id == dest_id:
            # Updated in place: follow a rename / move as well.
            await self._maybe_move_file(f, dest_id, location)

        ctx.ledger.put(
            ctx.ledger_scope,
            ONEDRIVE_ITEM,
            src_id,
            new_id,
            f.get("cTag") or f.get("eTag"),
            f"{dst_parent}/{name}",
        )
        ctx.progress_current += 1
        ctx.items_succeeded += 1
        if size <= threshold:
            ctx.bytes_done += size

    async def _download_small(self, f: dict[str, Any]) -> bytes:
        """Download a small file (<= threshold) in one go.

        Always the authenticated ``/content`` endpoint: it 302-redirects to a
        fresh short-lived URL. The ``@microsoft.graph.downloadUrl`` captured at
        enumeration time expires after about an hour, and an earlier version
        that used it turned the resulting 401/403 into ``permission_revoked``
        for the whole job on large drives.
        """
        resp = await self._graph.request(
            "GET",
            f"/drives/{self.src.drive_id}/items/{f['id']}/content",
            role=TenantRole.SOURCE,
            tenant_id=self._source_tenant_id,
        )
        return resp.content

    async def _simple_copy(
        self,
        f: dict[str, Any],
        dst_parent: str,
        name: str,
        conflict: str,
        dest_id: str | None,
    ) -> dict[str, Any]:
        content = await self._download_small(f)
        expected_size = int(f.get("size") or 0)
        if len(content) != expected_size:
            raise ItemFailedError(
                f"source size changed during copy ({expected_size} -> {len(content)} bytes)",
                graph_code="SourceChangedDuringCopy",
            )
        base = f"/drives/{self.dst.drive_id}/items"
        target = (
            f"{base}/{dest_id}/content"
            if dest_id
            else f"{base}/{dst_parent}:/{quote(name, safe='')}:/content"
            f"?@microsoft.graph.conflictBehavior={conflict}"
        )
        try:
            resp = await self._put_content(target, content)
        except GraphError as exc:
            if not (dest_id and exc.is_not_found):
                raise
            # Our earlier copy was deleted in the destination: create anew.
            resp = await self._put_content(
                f"{base}/{dst_parent}:/{quote(name, safe='')}:/content"
                f"?@microsoft.graph.conflictBehavior={conflict}",
                content,
            )
        body: dict[str, Any] = resp.json()
        return body

    async def _put_content(self, url: str, content: bytes) -> httpx.Response:
        return await self._graph.request(
            "PUT",
            url,
            role=TenantRole.DESTINATION,
            tenant_id=self._dest_tenant_id,
            content=content,
            headers={"Content-Type": "application/octet-stream"},
            expected=(200, 201),
        )

    async def _create_session(
        self,
        dst_parent: str,
        name: str,
        conflict: str,
        dest_id: str | None,
        fs_info: dict[str, Any],
    ) -> str:
        base = f"/drives/{self.dst.drive_id}/items"
        item: dict[str, Any] = {"@microsoft.graph.conflictBehavior": conflict}
        if fs_info:
            item["fileSystemInfo"] = fs_info
        targets = [f"{base}/{dest_id}/createUploadSession"] if dest_id else []
        targets.append(f"{base}/{dst_parent}:/{quote(name, safe='')}:/createUploadSession")
        last: GraphError | None = None
        for url in targets:
            try:
                resp = await self._graph.request(
                    "POST",
                    url,
                    role=TenantRole.DESTINATION,
                    tenant_id=self._dest_tenant_id,
                    json_body={"item": item},
                    expected=(200, 201),
                )
                return str(resp.json()["uploadUrl"])
            except GraphError as exc:
                if not exc.is_not_found or url == targets[-1]:
                    raise
                last = exc  # our earlier copy is gone: create anew
        raise last or GraphError("no upload target", graph_code="UploadSessionFailed")

    async def _session_copy(
        self,
        f: dict[str, Any],
        size: int,
        dst_parent: str,
        name: str,
        conflict: str,
        dest_id: str | None,
        fs_info: dict[str, Any],
    ) -> dict[str, Any]:
        """Stream a large file into an upload session, resuming failed chunks."""
        ctx = self._ctx
        upload_url = await self._create_session(dst_parent, name, conflict, dest_id, fs_info)
        offset = 0
        resumes = 0
        self._inflight_bytes = 0  # bytes of this file already in ctx.bytes_done
        try:
            while True:
                try:
                    result = await self._stream_into_session(f, upload_url, offset, size)
                    self._inflight_bytes = 0
                    return result
                except (GraphError, httpx.HTTPError) as exc:
                    if isinstance(exc, GraphError) and not _resumable(exc):
                        raise
                    resumes += 1
                    if resumes > ctx.config.item_max_retries:
                        raise
                    next_offset = await self._session_next_offset(upload_url)
                    if next_offset is None:
                        # Session gone (expired / never existed): a transient
                        # item error, so the file-level retry starts afresh.
                        raise GraphError(
                            "upload session expired or lost", graph_code="UploadSessionLost"
                        ) from exc
                    log.info(
                        "onedrive_upload_resumed",
                        extra={
                            "job_id": ctx.job_id,
                            "item_id": f["id"],
                            "offset": next_offset,
                            "attempt": resumes,
                        },
                    )
                    ctx.bytes_done -= self._inflight_bytes - next_offset
                    self._inflight_bytes = offset = next_offset
        except BaseException:
            ctx.bytes_done -= self._inflight_bytes
            self._inflight_bytes = 0
            await self._cancel_session(upload_url)
            raise

    async def _stream_into_session(
        self,
        f: dict[str, Any],
        upload_url: str,
        offset: int,
        size: int,
    ) -> dict[str, Any]:
        """Read the source from ``offset`` and PUT it in aligned chunks.

        Returns the final driveItem JSON. Bytes are added to ``ctx.bytes_done``
        (and ``_inflight_bytes``) as each chunk is acknowledged.
        """
        ctx = self._ctx
        headers = {"Range": f"bytes={offset}-"} if offset else None
        pos = offset
        result: dict[str, Any] = {}
        async with self._graph.stream(
            "GET",
            f"/drives/{self.src.drive_id}/items/{f['id']}/content",
            role=TenantRole.SOURCE,
            tenant_id=self._source_tenant_id,
            headers=headers,
        ) as resp:
            # A server that ignores Range answers 200 with the whole body.
            skip = offset if (offset and resp.status_code == 200) else 0
            buf = bytearray()
            async for data in resp.aiter_bytes():
                if skip:
                    if len(data) <= skip:
                        skip -= len(data)
                        continue
                    data = data[skip:]
                    skip = 0
                buf.extend(data)
                while len(buf) >= self._chunk:
                    piece = bytes(buf[: self._chunk])
                    del buf[: self._chunk]
                    result = await self._put_chunk(upload_url, piece, pos, size)
                    pos += len(piece)
                    ctx.bytes_done += len(piece)
                    self._inflight_bytes += len(piece)
                    await ctx.heartbeat(ctx.running_status, phase_text=self._phase())
                    if ctx.should_stop():
                        raise _Abandoned()
            if buf or pos < size:
                if pos + len(buf) != size:
                    raise ItemFailedError(
                        f"source size changed during copy (expected {size} bytes, "
                        f"read {pos + len(buf)})",
                        graph_code="SourceChangedDuringCopy",
                    )
                result = await self._put_chunk(upload_url, bytes(buf), pos, size)
                pos += len(buf)
                ctx.bytes_done += len(buf)
                self._inflight_bytes += len(buf)
        if pos != size or not result.get("id"):
            raise ItemFailedError("upload session did not complete", graph_code="UploadIncomplete")
        return result

    async def _put_chunk(
        self, upload_url: str, piece: bytes, start: int, total: int
    ) -> dict[str, Any]:
        end = start + len(piece) - 1
        if end >= total:
            raise ItemFailedError(
                f"source grew during copy (expected {total} bytes)",
                graph_code="SourceChangedDuringCopy",
            )
        # The upload URL is preauthenticated — NO Authorization header — but
        # it still goes through the GraphClient so a 429/503 mid-upload
        # honours Retry-After (a chunk 202 is the in-progress ack; 200/201
        # completes the file).
        resp = await self._graph.request(
            "PUT",
            upload_url,
            authenticated=False,
            tenant_id=self._dest_tenant_id,
            content=piece,
            headers={"Content-Range": f"bytes {start}-{end}/{total}"},
            expected=(200, 201, 202),
        )
        if resp.status_code in (200, 201):
            body: dict[str, Any] = resp.json()
            return body
        return {}

    async def _session_next_offset(self, upload_url: str) -> int | None:
        """Ask the upload session where to continue (``nextExpectedRanges``).
        None when the session no longer exists."""
        try:
            resp = await self._graph.request(
                "GET", upload_url, authenticated=False, tenant_id=self._dest_tenant_id
            )
        except GraphError as exc:
            if _must_propagate(exc):
                raise
            return None
        ranges = resp.json().get("nextExpectedRanges") or []
        if not ranges:
            return None
        try:
            return int(str(ranges[0]).split("-", 1)[0])
        except ValueError:
            return None

    async def _cancel_session(self, upload_url: str) -> None:
        """Best-effort DELETE of an abandoned upload session."""
        try:
            await self._graph.request(
                "DELETE",
                upload_url,
                authenticated=False,
                tenant_id=self._dest_tenant_id,
                expected=(200, 204),
            )
        except Exception as exc:  # noqa: BLE001 - cleanup must never mask the real error
            log.debug("onedrive_upload_cancel_failed", extra={"error": type(exc).__name__})

    async def _patch_metadata(self, item_id: str, fs_info: dict[str, Any]) -> None:
        try:
            await self._graph.request(
                "PATCH",
                f"/drives/{self.dst.drive_id}/items/{item_id}",
                role=TenantRole.DESTINATION,
                tenant_id=self._dest_tenant_id,
                json_body={"fileSystemInfo": fs_info},
            )
        except GraphError as exc:
            if _must_propagate(exc):
                raise
            # Metadata preservation is best-effort; a failure here does not
            # fail the file copy. Recorded in the local log only.
            log.info(
                "onedrive_metadata_patch_failed",
                extra={"item_id": item_id, "error_class": exc.error_class},
            )


def _fs_info(item: dict[str, Any]) -> dict[str, Any]:
    """The writable part of ``fileSystemInfo`` (created / modified times)."""
    src = item.get("fileSystemInfo") or {}
    return {k: src[k] for k in ("createdDateTime", "lastModifiedDateTime") if src.get(k)}


def _source_path(item: dict[str, Any]) -> str | None:
    """Best-effort source location for item logs (``path`` is often absent
    from delta responses; fall back to the name)."""
    ref = item.get("parentReference") or {}
    path = ref.get("path")
    name = item.get("name")
    if isinstance(path, str) and ":" in path:
        tail = path.split(":", 1)[1].lstrip("/")
        return f"{tail}/{name}" if tail and name else (tail or name)
    return name if isinstance(name, str) else None
