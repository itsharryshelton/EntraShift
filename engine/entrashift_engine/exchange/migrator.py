"""Exchange migration orchestrator (SoW Phase 4, Exchange module).

Flow per job (one user's mailboxes):

    1. Resolve the user's mailboxes (primary + optional archive + shared) on
       both sides. A missing destination primary mailbox fails the job with a
       clear error; a missing destination archive is skip-and-logged.
    2. For each mailbox, enumerate the **whole** folder tree (``folders/delta``
       without a token, every pass: it is small, and a delta pass must visit
       every folder, not only the ones whose folder metadata changed).
    3. Recreate the hierarchy in the destination, parents first, honouring
       ``parentFolderId``. Each folder is found-or-created by display name
       under its mapped parent, so well-known folders (Inbox, Sent Items, ...)
       map onto the destination's own and a re-run never duplicates a folder.
       A folder that cannot be created is skip-and-logged with its subtree.
    4. For each folder, page ``items/delta`` (no token = full pass; stored
       token = delta pass), export in <=20-item batches, import each item.
    5. Item-level failures are retried (transient ones only) up to
       ``itemMaxRetries`` then recorded via skip-and-log; they never fail the
       mailbox job. Throttling that outlasts the Graph client's retries, and
       auth / permission / quota errors, stop the job instead.
    6. Per-folder item delta links are persisted so the next incremental pass
       resumes exactly where this one left off. An expired delta link
       (410 / ``syncStateNotFound``) restarts that folder's enumeration; the
       item ledger turns the replay into a no-op for unchanged items.

Resume after a crash. The checkpoint records the folder and delta page being
processed (``current``) plus the ids already handled on that page, and the
local item ledger (``ledger.py``) records every imported item. On restart the
page is re-fetched and every item the ledger knows (with an unchanged
changeKey) is skipped, so a crash mid-folder does not re-import the folder.

Delta passes. An item already in the ledger whose changeKey moved is
re-imported with ``Mode=update`` against the *destination* item id. An item
not in the ledger is created. Source deletions (``@removed``) are **not**
replayed to the destination: the admin mailbox API exposes no delete for
``mailboxItem`` that has been validated for this tool, so the migration stays
additive. Removals are counted and logged locally and dropped from the ledger.

Base64 item streams are treated as message content and are NEVER logged.

The exact ``mailboxFolder`` create/childFolders shapes and the per-user mailbox
resolution endpoint must be validated against live Graph during Phase 1 (they
vary slightly by tenant configuration). The structure and the throttling,
resume and skip-and-log behaviour are the load-bearing parts.

Checkpoint cursor (``Checkpoint.cursor``) keys owned by this module::

    run_id        ledger scope (see checkpoint.ensure_run_id)
    folder_map    {srcFolderId: dstFolderId}
    folders_done  [srcFolderId, ...]   folders finished on the current full pass
    item_deltas   {srcFolderId: deltaLink}
    current       {mailbox, folder, page_url, page_done: [srcItemId, ...]} | absent
"""

from __future__ import annotations

import base64
import json
from collections import defaultdict
from dataclasses import dataclass
from typing import Any

from ..contracts import ItemStatus, JobStatus, TenantRole
from ..graph.client import GraphClient
from ..graph.errors import GraphError, ThrottledError
from ..job_context import JobContext
from ..ledger import EXCHANGE_ITEM
from ..logging_setup import get_logger
from .exporter import ExportedItem, MailboxExporter, chunk_item_ids
from .importer import ImportedItem, MailboxImporter

log = get_logger("exchange.migrator")


@dataclass(slots=True)
class MailboxRef:
    """A resolved mailbox to migrate."""

    mailbox_id: str
    mailbox_type: str  # 'primary' | 'archive' | 'shared'


@dataclass(slots=True)
class _PlannedItem:
    """One source item scheduled for export + import."""

    src_id: str
    change_key: str | None
    dest_id: str | None  # set -> update the copy we made earlier


def _must_propagate(exc: GraphError) -> bool:
    """Errors that stop the job (or re-queue it) instead of skipping an item."""
    return exc.job_fatal or isinstance(exc, ThrottledError)


class ExchangeMigrator:
    """Migrates one user's Exchange mailboxes for a single job."""

    def __init__(self, ctx: JobContext, source_tenant_id: str, dest_tenant_id: str) -> None:
        self._ctx = ctx
        self._source_tenant_id = source_tenant_id
        self._dest_tenant_id = dest_tenant_id
        self._graph: GraphClient = ctx.graph
        self._exporter = MailboxExporter(ctx.graph, source_tenant_id)
        self._importer = MailboxImporter(ctx.graph, dest_tenant_id)
        # dest parent folder id ('' = mailbox root) -> {lower(displayName): id}
        self._dest_children: dict[tuple[str, str], dict[str, str]] = {}
        self.removed_seen = 0

    # ---- public entry point ----------------------------------------------

    async def run(self) -> JobStatus:
        """Execute the pass. Returns COMPLETED, or the running status if it
        stopped early (shutdown / cancel / pause) and should resume later."""
        ctx = self._ctx
        running = ctx.running_status

        await ctx.report_progress(running, phase_text="Resolving mailboxes…")

        source_mailboxes = await self._resolve_mailboxes(
            TenantRole.SOURCE,
            self._source_tenant_id,
            ctx.dispatch.source_email,
            include_archive=ctx.dispatch.include_archive,
        )
        dest_mailboxes = await self._resolve_mailboxes(
            TenantRole.DESTINATION,
            self._dest_tenant_id,
            ctx.dispatch.target_upn,
            include_archive=ctx.dispatch.include_archive,
        )
        dest_by_type = {m.mailbox_type: m for m in dest_mailboxes}
        if source_mailboxes and "primary" not in dest_by_type:
            raise GraphError(
                f"destination mailbox for {ctx.dispatch.target_upn} not found "
                "(is the user licensed and the mailbox provisioned?)",
                graph_code="DestinationMailboxNotFound",
            )

        for src_mbx in source_mailboxes:
            if ctx.should_stop():
                log.info("exchange_migrator_stopping", extra={"job_id": ctx.job_id})
                return running
            dst_mbx = dest_by_type.get(src_mbx.mailbox_type)
            if dst_mbx is None:
                log.warning(
                    "exchange_dest_mailbox_missing",
                    extra={"job_id": ctx.job_id, "type": src_mbx.mailbox_type},
                )
                ctx.log_item(
                    src_mbx.mailbox_id,
                    status=ItemStatus.SKIPPED,
                    error_class="DestinationMailboxMissing",
                    error_detail=f"no {src_mbx.mailbox_type} mailbox in the destination",
                    folder_path=f"[{src_mbx.mailbox_type}]",
                )
                continue
            if not await self._migrate_mailbox(src_mbx, dst_mbx):
                return running

        if self.removed_seen:
            log.info(
                "exchange_source_removals_not_replayed",
                extra={"job_id": ctx.job_id, "count": self.removed_seen},
            )
        # Persist the delta token so the UI shows a delta baseline exists.
        await ctx.save_checkpoint()
        await ctx.report_progress(
            running,
            phase_text="Mailbox pass complete",
            delta_token=_encode_deltas(ctx.store.checkpoint.cursor.get("item_deltas", {})),
            force=True,
        )
        return JobStatus.COMPLETED

    # ---- mailbox resolution ----------------------------------------------

    async def _resolve_mailboxes(
        self, role: TenantRole, tenant_id: str, user_ref: str, *, include_archive: bool
    ) -> list[MailboxRef]:
        """Resolve a user's mailboxes via their Exchange user settings.

        Uses ``GET /users/{id}/settings/exchange``, which lists the mailboxes
        (primary/archive/shared) with the ids used by the admin/exchange APIs.
        Falls back to ``primaryMailboxId`` when no ``mailboxes`` list is given.
        """
        try:
            data = await self._graph.get_json(
                f"/users/{user_ref}/settings/exchange", role=role, tenant_id=tenant_id
            )
        except GraphError as exc:
            log.error(
                "exchange_mailbox_resolve_failed",
                extra={"user": user_ref, "role": role.value, "error": exc.error_class},
            )
            raise

        refs: list[MailboxRef] = []
        for mbx in data.get("mailboxes") or []:
            if not isinstance(mbx, dict) or not mbx.get("id"):
                continue
            mtype = str(mbx.get("mailboxType") or "primary").lower()
            if mtype == "archive" and not include_archive:
                continue
            refs.append(MailboxRef(mailbox_id=str(mbx["id"]), mailbox_type=mtype))
        if not refs and data.get("primaryMailboxId"):
            refs.append(
                MailboxRef(mailbox_id=str(data["primaryMailboxId"]), mailbox_type="primary")
            )
        if not refs:
            log.warning(
                "exchange_no_mailboxes_resolved",
                extra={"user": user_ref, "role": role.value},
            )
        return refs

    # ---- per-mailbox migration -------------------------------------------

    async def _migrate_mailbox(self, src: MailboxRef, dst: MailboxRef) -> bool:
        """Migrate one mailbox. Returns False if it stopped early."""
        ctx = self._ctx
        cursor = ctx.store.checkpoint.cursor
        folder_map: dict[str, str] = cursor.setdefault("folder_map", {})
        folders_done: list[str] = cursor.setdefault("folders_done", [])
        done = set(folders_done)

        async with ctx.governor.slot(self._source_tenant_id, mailbox=src.mailbox_id):
            folders = await self._enumerate_folders(src.mailbox_id)
            ordered, paths = _order_folders(folders)
            if not ctx.is_delta and ctx.progress_total is None:
                ctx.progress_total = sum(_int(f.get("totalItemCount")) for f in folders)

            unavailable: set[str] = set()  # src folders without a destination
            for folder in ordered:
                if ctx.should_stop():
                    return False
                src_folder_id = str(folder["id"])
                path = paths[src_folder_id]
                parent = folder.get("parentFolderId")
                if parent in unavailable:
                    unavailable.add(src_folder_id)
                    ctx.log_item(
                        src_folder_id,
                        status=ItemStatus.SKIPPED,
                        error_class="ParentFolderUnavailable",
                        error_detail="parent folder could not be created in the destination",
                        folder_path=path,
                    )
                    continue
                if src_folder_id in done and not ctx.is_delta:
                    continue  # already fully migrated on a prior (interrupted) run

                dst_parent = folder_map.get(str(parent)) if parent in paths else None
                try:
                    dst_folder_id = await self._ensure_dest_folder(
                        dst.mailbox_id, folder, dst_parent, folder_map
                    )
                except GraphError as exc:
                    if _must_propagate(exc):
                        raise
                    unavailable.add(src_folder_id)
                    ctx.log_item(
                        src_folder_id,
                        status=ItemStatus.FAILED,
                        error_class=exc.error_class,
                        error_detail=f"destination folder could not be created: {exc.detail}",
                        folder_path=path,
                    )
                    continue

                finished = await self._migrate_folder_items(
                    src.mailbox_id, src_folder_id, dst.mailbox_id, dst_folder_id, path
                )
                if not finished:
                    return False
                if not ctx.is_delta and src_folder_id not in done:
                    done.add(src_folder_id)
                    folders_done.append(src_folder_id)
                await ctx.heartbeat(ctx.running_status, phase_text=f"Folder: {path}")
        return True

    async def _enumerate_folders(self, mailbox_id: str) -> list[dict[str, Any]]:
        """Page ``folders/delta`` from scratch: the full folder tree, flat."""
        folders: list[dict[str, Any]] = []
        next_url: str | None = f"/admin/exchange/mailboxes/{mailbox_id}/folders/delta"
        while next_url:
            resp = await self._graph.request(
                "GET", next_url, role=TenantRole.SOURCE, tenant_id=self._source_tenant_id
            )
            body = resp.json()
            for f in body.get("value", []):
                if isinstance(f, dict) and f.get("id") and "@removed" not in f:
                    folders.append(f)
            next_url = body.get("@odata.nextLink")
        return folders

    async def _dest_child_index(self, dest_mailbox_id: str, parent_id: str) -> dict[str, str]:
        """``{lower(displayName): id}`` of a destination folder's children."""
        key = (dest_mailbox_id, parent_id)
        cached = self._dest_children.get(key)
        if cached is not None:
            return cached
        base = f"/admin/exchange/mailboxes/{dest_mailbox_id}/folders"
        url: str | None = f"{base}/{parent_id}/childFolders" if parent_id else base
        index: dict[str, str] = {}
        while url:
            resp = await self._graph.request(
                "GET", url, role=TenantRole.DESTINATION, tenant_id=self._dest_tenant_id
            )
            body = resp.json()
            for f in body.get("value", []):
                name = f.get("displayName")
                if isinstance(name, str) and f.get("id"):
                    index.setdefault(name.casefold(), str(f["id"]))
            url = body.get("@odata.nextLink")
        self._dest_children[key] = index
        return index

    async def _ensure_dest_folder(
        self,
        dest_mailbox_id: str,
        src_folder: dict[str, Any],
        dest_parent_id: str | None,
        folder_map: dict[str, str],
    ) -> str:
        """Return the destination folder for a source folder: mapped, found by
        name under the mapped parent, or created there. Cached in the
        checkpoint's ``folder_map`` so re-runs are stable."""
        src_id = str(src_folder["id"])
        if src_id in folder_map:
            return folder_map[src_id]

        parent_key = dest_parent_id or ""
        display_name = str(src_folder.get("displayName") or "Migrated")
        index = await self._dest_child_index(dest_mailbox_id, parent_key)
        existing = index.get(display_name.casefold())
        if existing:
            folder_map[src_id] = existing
            return existing

        base = f"/admin/exchange/mailboxes/{dest_mailbox_id}/folders"
        url = f"{base}/{dest_parent_id}/childFolders" if dest_parent_id else base
        body: dict[str, Any] = {"displayName": display_name}
        if src_folder.get("type"):
            body["type"] = src_folder["type"]  # keep calendar/contact folder kinds
        try:
            resp = await self._graph.request(
                "POST",
                url,
                role=TenantRole.DESTINATION,
                tenant_id=self._dest_tenant_id,
                json_body=body,
                expected=(200, 201),
            )
            dest_id = str(resp.json()["id"])
        except GraphError as exc:
            if exc.status_code != 409 and "exist" not in (exc.graph_code or "").lower():
                raise
            # Created concurrently / listing was stale: re-list and match.
            self._dest_children.pop((dest_mailbox_id, parent_key), None)
            index = await self._dest_child_index(dest_mailbox_id, parent_key)
            found = index.get(display_name.casefold())
            if not found:
                raise
            dest_id = found
        index[display_name.casefold()] = dest_id
        folder_map[src_id] = dest_id
        return dest_id

    # ---- per-folder item migration ---------------------------------------

    async def _migrate_folder_items(
        self,
        src_mailbox_id: str,
        src_folder_id: str,
        dst_mailbox_id: str,
        dst_folder_id: str,
        folder_path: str,
    ) -> bool:
        """Page the folder's item delta feed and migrate every item.

        Returns False if the job was asked to stop part-way (the checkpoint's
        ``current`` entry then marks where to resume).
        """
        ctx = self._ctx
        cursor = ctx.store.checkpoint.cursor
        item_deltas: dict[str, str] = cursor.setdefault("item_deltas", {})
        initial = f"/admin/exchange/mailboxes/{src_mailbox_id}/folders/{src_folder_id}/items/delta"

        current = cursor.get("current")
        url: str | None
        if isinstance(current, dict) and current.get("folder") == src_folder_id:
            url = str(current.get("page_url") or initial)
            page_done = set(current.get("page_done") or [])
            log.info(
                "exchange_folder_resumed",
                extra={"job_id": ctx.job_id, "folder": folder_path, "skip": len(page_done)},
            )
        else:
            url = (item_deltas.get(src_folder_id) if ctx.is_delta else None) or initial
            page_done = set()
        restarted = False

        while url:
            self._set_current(cursor, src_mailbox_id, src_folder_id, url, page_done)
            try:
                resp = await self._graph.request(
                    "GET", url, role=TenantRole.SOURCE, tenant_id=self._source_tenant_id
                )
                body = resp.json()
            except GraphError as exc:
                if _must_propagate(exc):
                    raise
                if url != initial and not restarted:
                    # Expired delta link / skip token (410, syncStateNotFound,
                    # or a resume page that no longer resolves): enumerate the
                    # folder again. The ledger skips what is already there.
                    log.warning(
                        "exchange_folder_enumeration_restarted",
                        extra={
                            "job_id": ctx.job_id,
                            "folder": folder_path,
                            "error_class": exc.error_class,
                            "sync_state_invalid": exc.is_sync_state_invalid,
                        },
                    )
                    item_deltas.pop(src_folder_id, None)
                    url, page_done, restarted = initial, set(), True
                    continue
                if exc.transient:
                    raise
                # The folder itself is gone / unreadable: skip it, keep going.
                ctx.log_item(
                    src_folder_id,
                    status=ItemStatus.FAILED,
                    error_class=exc.error_class,
                    error_detail=f"folder items could not be enumerated: {exc.detail}",
                    folder_path=folder_path,
                )
                cursor.pop("current", None)
                return True

            await self._process_page(
                body.get("value", []),
                page_done,
                src_mailbox_id,
                src_folder_id,
                dst_mailbox_id,
                dst_folder_id,
                folder_path,
                url,
            )
            if ctx.should_stop():
                return False

            next_link = body.get("@odata.nextLink")
            if next_link:
                url, page_done = str(next_link), set()
                continue
            delta_link = body.get("@odata.deltaLink")
            if delta_link:
                item_deltas[src_folder_id] = str(delta_link)
            url = None

        cursor.pop("current", None)
        return True

    @staticmethod
    def _set_current(
        cursor: dict[str, Any], mailbox: str, folder: str, url: str, page_done: set[str]
    ) -> None:
        cursor["current"] = {
            "mailbox": mailbox,
            "folder": folder,
            "page_url": url,
            "page_done": sorted(page_done),
        }

    async def _process_page(
        self,
        values: list[dict[str, Any]],
        page_done: set[str],
        src_mailbox_id: str,
        src_folder_id: str,
        dst_mailbox_id: str,
        dst_folder_id: str,
        folder_path: str,
        page_url: str,
    ) -> None:
        ctx = self._ctx
        cursor = ctx.store.checkpoint.cursor
        planned: list[_PlannedItem] = []
        for item in values:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            src_id = str(item["id"])
            if src_id in page_done:
                continue
            if "@removed" in item:
                self._on_source_removed(src_id)
                page_done.add(src_id)
                continue
            change_key = item.get("changeKey")
            entry = ctx.ledger.get(ctx.ledger_scope, EXCHANGE_ITEM, src_id)
            if entry is not None and (not change_key or entry.version == change_key):
                page_done.add(src_id)  # already migrated and unchanged
                continue
            planned.append(
                _PlannedItem(
                    src_id=src_id,
                    change_key=str(change_key) if change_key else None,
                    dest_id=entry.dest_id if entry is not None and entry.dest_id else None,
                )
            )

        batch_size = ctx.config.exchange_export_batch_size
        by_id = {p.src_id: p for p in planned}
        for batch in chunk_item_ids([p.src_id for p in planned], batch_size):
            if ctx.should_stop():
                break
            await self._process_export_batch(
                src_mailbox_id,
                dst_mailbox_id,
                dst_folder_id,
                [by_id[i] for i in batch],
                folder_path,
            )
            page_done.update(batch)
            self._set_current(cursor, src_mailbox_id, src_folder_id, page_url, page_done)
            await ctx.heartbeat(
                ctx.running_status,
                phase_text=f"Migrating {folder_path} [{ctx.progress_current} items]",
            )

    def _on_source_removed(self, src_id: str) -> None:
        """A source item disappeared (deleted or moved). Not replayed to the
        destination (see module docstring); forget its mapping."""
        ctx = self._ctx
        self.removed_seen += 1
        ctx.ledger.delete(ctx.ledger_scope, EXCHANGE_ITEM, src_id)

    async def _export(
        self, src_mailbox_id: str, items: list[_PlannedItem], folder_path: str
    ) -> list[ExportedItem]:
        """Export a batch; on a batch-level failure fall back to one-by-one so
        a single bad id cannot sink its 19 neighbours."""
        ctx = self._ctx
        try:
            result = await self._exporter.export_items(src_mailbox_id, [p.src_id for p in items])
        except GraphError as exc:
            if _must_propagate(exc):
                raise
            if len(items) > 1:
                log.info(
                    "exchange_export_batch_split",
                    extra={"job_id": ctx.job_id, "size": len(items), "error": exc.error_class},
                )
                exported: list[ExportedItem] = []
                for p in items:
                    exported.extend(await self._export(src_mailbox_id, [p], folder_path))
                return exported
            ctx.log_item(
                items[0].src_id,
                status=ItemStatus.FAILED,
                error_class=exc.error_class,
                error_detail=exc.detail,
                folder_path=folder_path,
            )
            return []

        for err in result.errors:
            ctx.log_item(
                err.item_id,
                status=ItemStatus.SKIPPED,
                error_class=err.code,
                error_detail=err.message,
                folder_path=folder_path,
            )
        return result.exported

    async def _process_export_batch(
        self,
        src_mailbox_id: str,
        dst_mailbox_id: str,
        dst_folder_id: str,
        items: list[_PlannedItem],
        folder_path: str,
    ) -> None:
        """Export a <=20 batch and import each item, with per-item retry +
        skip-and-log. A single failing item never aborts the batch or the job."""
        ctx = self._ctx
        plans = {p.src_id: p for p in items}
        for exported in await self._export(src_mailbox_id, items, folder_path):
            plan = plans.get(exported.item_id)
            if plan is None:
                continue
            imported = await self._import_with_retries(
                dst_mailbox_id, dst_folder_id, exported, plan, folder_path
            )
            if imported is None:
                continue
            ctx.ledger.put(
                ctx.ledger_scope,
                EXCHANGE_ITEM,
                plan.src_id,
                imported.dest_item_id,
                # Compare like with like next time: the delta feed's changeKey.
                plan.change_key or exported.change_key,
            )
            ctx.progress_current += 1
            ctx.items_succeeded += 1
            # Approximate decoded size from the base64 stream length.
            ctx.bytes_done += (len(exported.data) * 3) // 4

    async def _import_with_retries(
        self,
        dst_mailbox_id: str,
        dst_folder_id: str,
        item: ExportedItem,
        plan: _PlannedItem,
        folder_path: str,
    ) -> ImportedItem | None:
        """Import one item. Returns None (after skip-and-log) if it failed.

        * Job-fatal (auth / permission / quota) and exhausted-throttling
          errors propagate.
        * A rejected / expired import URL gets a fresh session and another try.
        * An ``update`` the destination refuses (e.g. the user deleted our
          copy) falls back to ``create`` once.
        * Other transient errors are retried up to ``itemMaxRetries``;
          deterministic ones (400, 413, ...) are logged straight away.
        """
        ctx = self._ctx
        mode = "update" if plan.dest_id else "create"
        attempts = 0
        while True:
            try:
                return await self._importer.import_item(
                    dst_mailbox_id,
                    dst_folder_id,
                    item,
                    mode=mode,
                    dest_item_id=plan.dest_id if mode == "update" else None,
                )
            except GraphError as exc:
                if _must_propagate(exc):
                    raise
                attempts += 1
                session_problem = exc.graph_code == "PreauthenticatedUrlRejected" or (
                    exc.is_not_found and mode == "create"
                )
                log.debug(
                    "exchange_item_retry",
                    extra={
                        "job_id": ctx.job_id,
                        "item_id": item.item_id,
                        "attempt": attempts,
                        "error_class": exc.error_class,
                    },
                )
                if attempts > ctx.config.item_max_retries:
                    last = exc
                    break
                if session_problem:
                    self._importer.reset_session()
                    continue
                if mode == "update" and not exc.transient:
                    mode = "create"
                    continue
                if exc.transient:
                    continue
                last = exc
                break
        ctx.log_item(
            item.item_id,
            status=ItemStatus.FAILED,
            error_class=last.error_class,
            error_detail=last.detail,
            folder_path=folder_path,
        )
        return None


def _int(value: Any) -> int:
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return 0


def _order_folders(
    folders: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Order folders parents-first and build a display path for each.

    A folder whose ``parentFolderId`` is not in the enumerated set is a
    top-level folder (its parent is the mailbox root). Cycles or orphans that
    the walk cannot reach are appended at the end as top-level folders.
    """
    by_id = {str(f["id"]): f for f in folders}
    children: dict[str | None, list[dict[str, Any]]] = defaultdict(list)
    for f in folders:
        parent = f.get("parentFolderId")
        children[str(parent) if parent in by_id else None].append(f)

    ordered: list[dict[str, Any]] = []
    paths: dict[str, str] = {}
    stack: list[tuple[dict[str, Any], str]] = [
        (f, str(f.get("displayName") or f["id"])) for f in reversed(children[None])
    ]
    while stack:
        folder, path = stack.pop()
        fid = str(folder["id"])
        if fid in paths:
            continue
        paths[fid] = path
        ordered.append(folder)
        for child in reversed(children.get(fid, [])):
            stack.append((child, f"{path}/{child.get('displayName') or child['id']}"))
    for f in folders:  # unreachable (cyclic) entries: treat as top level
        fid = str(f["id"])
        if fid not in paths:
            paths[fid] = str(f.get("displayName") or fid)
            ordered.append(f)
    return ordered, paths


def _encode_deltas(item_deltas: dict[str, str]) -> str | None:
    """Pack the per-folder item delta links into a single opaque token string.

    The control plane stores this verbatim in ``jobs.delta_token``; the engine
    re-reads the full map from its checkpoint, so this is primarily a
    UI-visible marker that a delta baseline exists.
    """
    if not item_deltas:
        return None
    return base64.urlsafe_b64encode(json.dumps(item_deltas).encode()).decode()
