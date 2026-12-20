"""In-memory fakes for the control plane, Cloudflare Queues and Microsoft Graph.

Everything is wired through ``httpx.MockTransport`` so the real clients
(``ControlPlaneClient``, ``QueueConsumer``, ``GraphClient``) are exercised end
to end without any network access.
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

import httpx

from entrashift_engine.checkpoint import CheckpointStore, ensure_run_id, load_checkpoint
from entrashift_engine.config import Settings
from entrashift_engine.contracts import (
    EngineConfig,
    Job,
    JobDispatchMessage,
    TenantRole,
    VmTokenResponse,
)
from entrashift_engine.control_plane import ControlPlaneClient
from entrashift_engine.graph.client import GraphClient
from entrashift_engine.graph.throttle import ThrottleGovernor
from entrashift_engine.job_context import JobContext
from entrashift_engine.ledger import ItemLedger
from entrashift_engine.secrets import SecretsProvider

GRAPH = "https://graph.microsoft.com/v1.0"
CHUNK = 327_680  # 320 KiB


class Crash(BaseException):
    """Simulates the process dying: nothing in the engine catches it."""


def make_settings(tmp_path: Any, **overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "control_plane_base_url": "https://cp.example",
        "cf_account_id": "acct",
        "cf_queue_id": "queue",
        "state_dir": str(tmp_path / "state"),
        "log_dir": str(tmp_path / "logs"),
        "onedrive_upload_chunk_bytes": CHUNK,
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[call-arg]


class FakeSecrets(SecretsProvider):
    def __init__(self) -> None:
        self.reads: list[str] = []

    async def get(self, name: str) -> str:
        self.reads.append(name)
        return f"secret-{name}-{len(self.reads)}"


async def fake_token(_role: TenantRole) -> VmTokenResponse:
    return VmTokenResponse(
        access_token="graph-token", expires_at="2999-01-01T00:00:00Z", tenant_id="tid"
    )


def job_wire(job_id: str = "job-1", workload: str = "exchange", **extra: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "id": job_id,
        "migrationUserId": "mu-1",
        "sourceEmail": "alice@source.example",
        "targetUpn": "alice@dest.example",
        "workload": workload,
        "status": "queued",
        "progressCurrent": 0,
        "bytesDone": 0,
        "createdAt": "2026-07-09T00:00:00Z",
        "updatedAt": "2026-07-09T00:00:00Z",
        "checkpoint": None,
    }
    base.update(extra)
    return base


def dispatch_for(job: dict[str, Any], pass_: str = "full", **extra: Any) -> JobDispatchMessage:
    return JobDispatchMessage.model_validate(
        {
            "jobId": job["id"],
            "migrationUserId": job["migrationUserId"],
            "workload": job["workload"],
            "sourceEmail": job["sourceEmail"],
            "targetUpn": job["targetUpn"],
            "includeArchive": extra.pop("include_archive", False),
            "pass": pass_,
            "dispatchSeq": 1,
        }
    )


# --------------------------------------------------------------------------- #
# Control plane (/api/vm/*)
# --------------------------------------------------------------------------- #


class FakeControlPlaneAPI:
    """In-memory Worker: jobs, config, tokens, progress floor, item logs."""

    def __init__(self, jobs: list[dict[str, Any]] | None = None) -> None:
        self.jobs: dict[str, dict[str, Any]] = {j["id"]: j for j in jobs or []}
        self.config: dict[str, Any] = EngineConfig().model_dump(by_alias=True)
        self.status_updates: list[tuple[str, dict[str, Any]]] = []
        self.progress: list[tuple[str, dict[str, Any]]] = []
        self.checkpoints: list[tuple[str, dict[str, Any]]] = []
        self.items: list[tuple[str, dict[str, Any]]] = []
        self.requests: list[tuple[str, str]] = []
        # (method, path-suffix) -> queued responses served before normal handling
        self.fail_next: dict[tuple[str, str], list[httpx.Response]] = {}
        self.token_error: dict[str, Any] | None = None
        # Hook run on every request: lets a test flip state mid-job.
        self.on_request: Callable[[str, str], None] | None = None

    def fail(self, method: str, suffix: str, *responses: httpx.Response) -> None:
        self.fail_next.setdefault((method, suffix), []).extend(responses)

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        method = request.method
        self.requests.append((method, path))
        if self.on_request:
            self.on_request(method, path)
        for (m, suffix), queued in self.fail_next.items():
            if m == method and path.endswith(suffix) and queued:
                return queued.pop(0)
        body = json.loads(request.content) if request.content else {}

        if path == "/api/vm/config":
            return httpx.Response(200, json=self.config)
        if path == "/api/vm/token":
            if self.token_error:
                status = 424 if self.token_error.get("code") == "token_invalid_client" else 502
                return httpx.Response(status, json={"error": self.token_error})
            role = body["tenantRole"]
            return httpx.Response(
                200,
                json={
                    "accessToken": f"tok-{role}",
                    "expiresAt": "2999-01-01T00:00:00Z",
                    "tenantId": f"tid-{role}",
                },
            )
        m = re.fullmatch(r"/api/vm/jobs/([^/]+)(?:/(\w+))?", path)
        if not m:
            return httpx.Response(404, json={"error": {"code": "not_found", "message": path}})
        job_id, action = m.group(1), m.group(2)
        job = self.jobs.get(job_id)
        if job is None:
            return httpx.Response(404, json={"error": {"code": "not_found", "message": "Job"}})
        if action is None:
            return httpx.Response(200, json=job)
        if action == "status":
            self.status_updates.append((job_id, body))
            job["status"] = body["status"]
            return httpx.Response(200, json={"ok": True})
        if action == "progress":
            self.progress.append((job_id, body))
            job["status"] = body["status"]
            return httpx.Response(200, json={"ok": True})
        if action == "checkpoint":
            self.checkpoints.append((job_id, body))
            job["checkpoint"] = body["checkpoint"]
            job["progressCurrent"] = body["progressCurrent"]
            return httpx.Response(200, json={"ok": True})
        if action == "items":
            for it in body["items"]:
                self.items.append((job_id, it))
            return httpx.Response(200, json={"inserted": len(body["items"])})
        return httpx.Response(404, json={"error": {"code": "not_found", "message": action}})

    def statuses(self, job_id: str = "job-1") -> list[str]:
        return [b["status"] for j, b in self.status_updates if j == job_id]

    def item_classes(self) -> list[str]:
        return [it["errorClass"] for _j, it in self.items]


# --------------------------------------------------------------------------- #
# Cloudflare Queues fake (used by worker tests via a real QueueConsumer)
# --------------------------------------------------------------------------- #


class FakeQueueAPI:
    def __init__(self) -> None:
        self.messages: list[dict[str, Any]] = []
        self.acks: list[str] = []
        self.retries: list[tuple[str, int]] = []
        self.ack_status = 200
        self._lease = 0

    def enqueue(self, body: Any, attempts: int = 1) -> None:
        self.messages.append({"body": body, "attempts": attempts})

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if request.url.path.endswith("/messages/pull"):
            batch, self.messages = (
                self.messages[: body["batch_size"]],
                self.messages[body["batch_size"] :],
            )
            out = []
            for msg in batch:
                self._lease += 1
                out.append(
                    {
                        "id": f"m{self._lease}",
                        "lease_id": f"lease-{self._lease}",
                        "attempts": msg["attempts"],
                        "body": msg["body"],
                    }
                )
            return httpx.Response(200, json={"success": True, "result": {"messages": out}})
        if self.ack_status != 200:
            return httpx.Response(self.ack_status, json={"success": False})
        self.acks.extend(a["lease_id"] for a in body["acks"])
        self.retries.extend((r["lease_id"], r["delay_seconds"]) for r in body["retries"])
        return httpx.Response(200, json={"success": True, "result": {}})


# --------------------------------------------------------------------------- #
# Graph router
# --------------------------------------------------------------------------- #

Handler = Callable[[httpx.Request, re.Match[str]], httpx.Response]


class Router:
    """Dispatch MockTransport requests to handlers by method + URL regex."""

    def __init__(self) -> None:
        self.routes: list[tuple[str, re.Pattern[str], Handler]] = []
        self.log: list[tuple[str, str]] = []
        # Test-injected one-shot failures: (method, regex) -> responses/exceptions
        self.faults: list[tuple[str, re.Pattern[str], Any]] = []

    def add(self, method: str, pattern: str, handler: Handler) -> None:
        self.routes.append((method, re.compile(pattern), handler))

    def fault(self, method: str, pattern: str, outcome: Any) -> None:
        """Serve ``outcome`` (a Response, or an exception to raise) once."""
        self.faults.append((method, re.compile(pattern), outcome))

    def __call__(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.log.append((request.method, url))
        for i, (method, rx, outcome) in enumerate(self.faults):
            if method == request.method and rx.search(url):
                del self.faults[i]
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome  # type: ignore[no-any-return]
        for method, rx, handler in self.routes:
            m = rx.search(url)
            if method == request.method and m:
                return handler(request, m)
        return httpx.Response(404, json={"error": {"code": "itemNotFound", "message": url}})

    def count(self, method: str, pattern: str) -> int:
        rx = re.compile(pattern)
        return sum(1 for m, u in self.log if m == method and rx.search(u))


def make_graph(router: Router, **kw: Any) -> GraphClient:
    return GraphClient(
        fake_token,
        ThrottleGovernor(4, 2),
        transport=httpx.MockTransport(router),
        max_retries=kw.pop("max_retries", 2),
        **kw,
    )


# --------------------------------------------------------------------------- #
# Exchange fake
# --------------------------------------------------------------------------- #


@dataclass
class FakeMailItem:
    id: str
    change_key: str
    data: str
    version: int = 0


@dataclass
class FakeMailbox:
    id: str
    folders: dict[str, dict[str, Any]] = field(default_factory=dict)  # id -> folder json
    items: dict[str, dict[str, FakeMailItem]] = field(default_factory=dict)  # folder -> items
    removed: dict[str, list[tuple[str, int]]] = field(default_factory=dict)  # folder -> (id, ver)


class FakeExchange:
    """Source + destination mailboxes behind the admin/exchange API."""

    PAGE = 7

    def __init__(self, router: Router) -> None:
        self.router = router
        self.version = 1
        self.src = FakeMailbox("src-mbx")
        self.dst = FakeMailbox("dst-mbx")
        self.mailboxes = {"src-mbx": self.src, "dst-mbx": self.dst}
        self.settings = {
            "alice@source.example": [{"id": "src-mbx", "mailboxType": "primary"}],
            "alice@dest.example": [{"id": "dst-mbx", "mailboxType": "primary"}],
        }
        self.export_calls: list[list[str]] = []
        self.imports: list[dict[str, Any]] = []
        self.export_item_errors: dict[str, dict[str, str]] = {}
        self.expired_tokens: set[str] = set()
        self._seq = 0
        r = router
        mb = r"/admin/exchange/mailboxes/([^/?]+)"
        r.add("GET", r"/users/([^/]+)/settings/exchange$", self._settings)
        r.add("GET", mb + r"/folders/delta", self._folder_delta)
        r.add("GET", mb + r"/folders/([^/?]+)/items/delta", self._item_delta)
        r.add("GET", mb + r"/folders/([^/?]+)/childFolders", self._list_children)
        r.add("GET", mb + r"/folders$", self._list_children)
        r.add("POST", mb + r"/folders/([^/?]+)/childFolders", self._create_folder)
        r.add("POST", mb + r"/folders$", self._create_folder)
        r.add("POST", mb + r"/exportItems", self._export)
        r.add("POST", mb + r"/createImportSession", self._import_session)
        r.add("POST", r"https://outlook\.example/import/([^/?]+)", self._import)

    # -- setup helpers --
    def add_folder(
        self, mbx: FakeMailbox, fid: str, name: str, parent: str = "root", total: int = 0
    ) -> None:
        mbx.folders[fid] = {
            "id": fid,
            "displayName": name,
            "parentFolderId": parent,
            "totalItemCount": total,
        }
        mbx.items.setdefault(fid, {})

    def add_item(self, fid: str, iid: str) -> FakeMailItem:
        self.version += 1
        item = FakeMailItem(
            iid, f"ck-{iid}-1", base64.b64encode(iid.encode()).decode(), self.version
        )
        self.src.items[fid][iid] = item
        self.src.folders[fid]["totalItemCount"] = len(self.src.items[fid])
        return item

    def change_item(self, fid: str, iid: str) -> None:
        self.version += 1
        item = self.src.items[fid][iid]
        n = int(item.change_key.rsplit("-", 1)[1]) + 1
        item.change_key = f"ck-{iid}-{n}"
        item.version = self.version

    def remove_item(self, fid: str, iid: str) -> None:
        self.version += 1
        del self.src.items[fid][iid]
        self.src.removed.setdefault(fid, []).append((iid, self.version))

    def dest_items(self, fid: str) -> dict[str, FakeMailItem]:
        return self.dst.items.get(fid, {})

    # -- handlers --
    def _settings(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        upn = unquote(m.group(1))
        if upn not in self.settings:
            return httpx.Response(404, json={"error": {"code": "ResourceNotFound"}})
        return httpx.Response(200, json={"mailboxes": self.settings[upn]})

    def _folder_delta(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        mbx = self.mailboxes[m.group(1)]
        return httpx.Response(
            200,
            json={
                "value": list(mbx.folders.values()),
                "@odata.deltaLink": f"{GRAPH}/admin/exchange/mailboxes/{mbx.id}"
                "/folders/delta?$deltatoken=x",
            },
        )

    def _item_delta(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        mbx, fid = self.mailboxes[m.group(1)], m.group(2)
        q = parse_qs(urlparse(str(req.url)).query)
        base = f"{GRAPH}/admin/exchange/mailboxes/{mbx.id}/folders/{fid}/items/delta"
        since = 0
        skip = 0
        if "$deltatoken" in q:
            token = q["$deltatoken"][0]
            if token in self.expired_tokens:
                return httpx.Response(
                    410, json={"error": {"code": "SyncStateNotFound", "message": "expired"}}
                )
            since = int(token.split("-")[0])
        if "$skiptoken" in q:
            since, skip = (int(x) for x in q["$skiptoken"][0].split("-"))
        entries: list[dict[str, Any]] = [
            {"id": it.id, "changeKey": it.change_key}
            for it in mbx.items.get(fid, {}).values()
            if it.version > since
        ]
        if since:
            entries += [
                {"id": iid, "@removed": {"reason": "deleted"}}
                for iid, ver in mbx.removed.get(fid, [])
                if ver > since
            ]
        page = entries[skip : skip + self.PAGE]
        body: dict[str, Any] = {"value": page}
        if skip + self.PAGE < len(entries):
            body["@odata.nextLink"] = f"{base}?$skiptoken={since}-{skip + self.PAGE}"
        else:
            body["@odata.deltaLink"] = f"{base}?$deltatoken={self.version}-{fid}"
        return httpx.Response(200, json=body)

    def _list_children(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        mbx = self.mailboxes[m.group(1)]
        parent = m.group(2) if m.lastindex and m.lastindex >= 2 else "root"
        kids = [f for f in mbx.folders.values() if f["parentFolderId"] == parent]
        return httpx.Response(200, json={"value": kids})

    def _create_folder(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        mbx = self.mailboxes[m.group(1)]
        parent = m.group(2) if m.lastindex and m.lastindex >= 2 else "root"
        name = json.loads(req.content)["displayName"]
        if any(
            f["parentFolderId"] == parent and f["displayName"].lower() == name.lower()
            for f in mbx.folders.values()
        ):
            return httpx.Response(409, json={"error": {"code": "ErrorFolderExists"}})
        self._seq += 1
        fid = f"dst-f{self._seq}"
        self.add_folder(mbx, fid, name, parent)
        return httpx.Response(201, json=mbx.folders[fid])

    def _export(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        mbx = self.mailboxes[m.group(1)]
        ids = json.loads(req.content)["itemIds"]
        assert len(ids) <= 20, "exportItems called with more than 20 items"
        self.export_calls.append(ids)
        out = []
        all_items = {i.id: i for items in mbx.items.values() for i in items.values()}
        for iid in ids:
            if iid in self.export_item_errors:
                out.append({"itemId": iid, "error": self.export_item_errors[iid]})
            elif iid in all_items:
                it = all_items[iid]
                out.append({"itemId": iid, "changeKey": it.change_key, "data": it.data})
            else:
                out.append({"itemId": iid, "error": {"code": "ErrorItemNotFound", "message": "x"}})
        return httpx.Response(200, json={"value": out})

    def _import_session(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "importUrl": f"https://outlook.example/import/{m.group(1)}",
                "expirationDateTime": "2999-01-01T00:00:00Z",
            },
        )

    def _import(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        assert "Authorization" not in req.headers
        mbx = self.mailboxes[m.group(1)]
        body = json.loads(req.content)
        self.imports.append(body)
        folder = body["FolderId"]
        if folder not in mbx.folders:
            return httpx.Response(404, json={"error": {"code": "ErrorFolderNotFound"}})
        if body["Mode"] == "update":
            target = mbx.items[folder].get(body["ItemId"])
            if target is None:
                return httpx.Response(404, json={"error": {"code": "ErrorItemNotFound"}})
            target.data = body["Data"]
            target.version += 1
            return httpx.Response(200, json={"itemId": target.id, "changeKey": "d"})
        self._seq += 1
        iid = f"dst-i{self._seq}"
        mbx.items[folder][iid] = FakeMailItem(iid, "d", body["Data"])
        return httpx.Response(200, json={"itemId": iid, "changeKey": "d"})


# --------------------------------------------------------------------------- #
# OneDrive fake
# --------------------------------------------------------------------------- #


class FakeDrive:
    def __init__(self, drive_id: str, root_id: str) -> None:
        self.id = drive_id
        self.root_id = root_id
        self.items: dict[str, dict[str, Any]] = {
            root_id: {"id": root_id, "name": "root", "root": {}, "folder": {}, "parent": None}
        }
        self.content: dict[str, bytes] = {}

    def children(self, parent: str) -> list[dict[str, Any]]:
        return [i for i in self.items.values() if i.get("parent") == parent]

    def path_of(self, item_id: str) -> str:
        parts = []
        cur = self.items[item_id]
        while cur.get("parent"):
            parts.append(cur["name"])
            cur = self.items[cur["parent"]]
        return "/".join(reversed(parts))


class FakeOneDrive:
    PAGE = 5

    def __init__(self, router: Router) -> None:
        self.router = router
        self.src = FakeDrive("src-drive", "src-root")
        self.dst = FakeDrive("dst-drive", "dst-root")
        self.drives = {"src-drive": self.src, "dst-drive": self.dst}
        self.users = {"alice@source.example": "src-drive", "alice@dest.example": "dst-drive"}
        self.version = 1
        self.changes: dict[str, int] = {}  # src item id -> version of last change
        self.deleted: dict[str, int] = {}
        self.expired_tokens: set[str] = set()
        # Order delta results so children come before parents (graph does not
        # promise parent-first).
        self.children_first = False
        self.sessions: dict[str, dict[str, Any]] = {}
        self.chunk_sizes: list[int] = []
        self.download_ranges: list[str | None] = []
        self.simple_puts = 0
        self._seq = 0
        r = router
        r.add("GET", r"/users/([^/]+)/drive$", self._drive)
        r.add("GET", r"/drives/([^/]+)/root$", self._root)
        r.add("GET", r"/drives/([^/]+)/root/delta", self._delta)
        r.add("GET", r"/drives/([^/]+)/items/([^/:?]+)/content", self._content_redirect)
        r.add("GET", r"https://download\.example/([^/?]+)", self._download)
        r.add("POST", r"/drives/([^/]+)/items/([^/:?]+)/children", self._create_child)
        r.add("PUT", r"/drives/([^/]+)/items/([^/:?]+):/([^:]+):/content", self._put_by_path)
        r.add("PUT", r"/drives/([^/]+)/items/([^/:?]+)/content", self._put_by_id)
        r.add(
            "POST",
            r"/drives/([^/]+)/items/([^/:?]+):/([^:]+):/createUploadSession",
            self._session_by_path,
        )
        r.add("POST", r"/drives/([^/]+)/items/([^/:?]+)/createUploadSession", self._session_by_id)
        r.add("PUT", r"https://upload\.example/([^/?]+)", self._upload_chunk)
        r.add("GET", r"https://upload\.example/([^/?]+)", self._session_status)
        r.add("DELETE", r"https://upload\.example/([^/?]+)", self._session_delete)
        r.add("GET", r"/drives/([^/]+)/items/([^/:?]+):/([^:?]+)$", self._get_by_path)
        r.add("GET", r"/drives/([^/]+)/items/([^/:?]+)$", self._get_item)
        r.add("PATCH", r"/drives/([^/]+)/items/([^/:?]+)$", self._patch)
        r.add("DELETE", r"/drives/([^/]+)/items/([^/:?]+)$", self._delete)

    # -- setup helpers --
    def _bump(self, item_id: str) -> None:
        self.version += 1
        self.changes[item_id] = self.version

    def add_folder(self, fid: str, name: str, parent: str = "src-root") -> None:
        self.src.items[fid] = {"id": fid, "name": name, "folder": {}, "parent": parent}
        self._bump(fid)

    def add_file(self, fid: str, name: str, content: bytes, parent: str = "src-root") -> None:
        self.src.items[fid] = {"id": fid, "name": name, "file": {}, "parent": parent, "ctag": 1}
        self.src.content[fid] = content
        self._bump(fid)

    def change_file(self, fid: str, content: bytes) -> None:
        self.src.content[fid] = content
        self.src.items[fid]["ctag"] += 1
        self._bump(fid)

    def rename(self, fid: str, name: str) -> None:
        self.src.items[fid]["name"] = name
        self._bump(fid)

    def delete(self, fid: str) -> None:
        self.src.items.pop(fid)
        self.version += 1
        self.deleted[fid] = self.version

    def dest_by_path(self, path: str) -> dict[str, Any] | None:
        for iid in self.dst.items:
            if iid != self.dst.root_id and self.dst.path_of(iid) == path:
                return self.dst.items[iid]
        return None

    def dest_content(self, path: str) -> bytes | None:
        item = self.dest_by_path(path)
        return self.dst.content.get(item["id"]) if item else None

    # -- json views --
    def _json(self, drive: FakeDrive, item: dict[str, Any]) -> dict[str, Any]:
        out: dict[str, Any] = {"id": item["id"], "name": item["name"]}
        if item.get("parent"):
            out["parentReference"] = {"driveId": drive.id, "id": item["parent"]}
        if "root" in item:
            out["root"] = {}
            out["size"] = sum(len(c) for c in drive.content.values())
        if "folder" in item:
            out["folder"] = {"childCount": len(drive.children(item["id"]))}
        if "file" in item:
            out["file"] = {}
            out["size"] = len(drive.content.get(item["id"], b""))
            out["cTag"] = f"c-{item['id']}-{item.get('ctag', 1)}"
            out["fileSystemInfo"] = {
                "createdDateTime": "2020-01-01T00:00:00Z",
                "lastModifiedDateTime": "2021-01-01T00:00:00Z",
            }
        return out

    # -- handlers --
    def _drive(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.users.get(unquote(m.group(1)))
        if drive is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        return httpx.Response(200, json={"id": drive})

    def _root(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        return httpx.Response(200, json=self._json(drive, drive.items[drive.root_id]))

    def _delta(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        q = parse_qs(urlparse(str(req.url)).query)
        base = f"{GRAPH}/drives/{drive.id}/root/delta"
        since, skip = 0, 0
        if "token" in q:
            token = q["token"][0]
            if token in self.expired_tokens:
                return httpx.Response(410, json={"error": {"code": "resyncRequired"}})
            since = int(token)
        if "$skiptoken" in q:
            since, skip = (int(x) for x in q["$skiptoken"][0].split("-"))
        live = [
            self._json(drive, i)
            for i in drive.items.values()
            if "root" not in i and self.changes.get(i["id"], 0) > since
        ]
        live.sort(key=lambda j: drive.path_of(j["id"]).count("/"), reverse=self.children_first)
        entries = [self._json(drive, drive.items[drive.root_id]), *live]
        if since:
            entries += [
                {"id": fid, "deleted": {"state": "deleted"}}
                for fid, ver in self.deleted.items()
                if ver > since
            ]
        page = entries[skip : skip + self.PAGE]
        body: dict[str, Any] = {"value": page}
        if skip + self.PAGE < len(entries):
            body["@odata.nextLink"] = f"{base}?$skiptoken={since}-{skip + self.PAGE}"
        else:
            body["@odata.deltaLink"] = f"{base}?token={self.version}"
        return httpx.Response(200, json=body)

    def _content_redirect(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        assert req.headers["Authorization"].startswith("Bearer ")
        return httpx.Response(302, headers={"Location": f"https://download.example/{m.group(2)}"})

    def _download(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        assert "Authorization" not in req.headers, "bearer leaked to download host"
        data = self.src.content[m.group(1)]
        rng = req.headers.get("Range")
        self.download_ranges.append(rng)
        if rng:
            start = int(rng.split("=")[1].split("-")[0])
            return httpx.Response(206, content=data[start:])
        return httpx.Response(200, content=data)

    def _child_named(self, drive: FakeDrive, parent: str, name: str) -> dict[str, Any] | None:
        for i in drive.children(parent):
            if i["name"].lower() == name.lower():
                return i
        return None

    def _new_item(
        self, drive: FakeDrive, parent: str, name: str, conflict: str, folder: bool
    ) -> dict[str, Any] | None:
        existing = self._child_named(drive, parent, name)
        if existing is not None:
            if conflict == "fail":
                return None
            if conflict == "replace":
                return existing
            n = 1
            while self._child_named(drive, parent, f"{name} {n}"):
                n += 1
            name = f"{name} {n}"
        self._seq += 1
        iid = f"d{self._seq}"
        drive.items[iid] = {"id": iid, "name": name, "parent": parent}
        drive.items[iid]["folder" if folder else "file"] = {}
        return drive.items[iid]

    def _create_child(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        body = json.loads(req.content)
        conflict = body.get("@microsoft.graph.conflictBehavior", "fail")
        item = self._new_item(drive, m.group(2), body["name"], conflict, folder=True)
        if item is None:
            return httpx.Response(409, json={"error": {"code": "nameAlreadyExists"}})
        return httpx.Response(201, json=self._json(drive, item))

    def _put_by_path(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        name = unquote(m.group(3))
        assert "/" not in name and "#" not in m.group(3), "name not URL-encoded"
        q = parse_qs(urlparse(str(req.url)).query)
        conflict = q.get("@microsoft.graph.conflictBehavior", ["replace"])[0]
        item = self._new_item(drive, m.group(2), name, conflict, folder=False)
        assert item is not None
        drive.content[item["id"]] = req.content
        self.simple_puts += 1
        return httpx.Response(201, json=self._json(drive, item))

    def _put_by_id(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        item = drive.items.get(m.group(2))
        if item is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        drive.content[item["id"]] = req.content
        self.simple_puts += 1
        return httpx.Response(200, json=self._json(drive, item))

    def _open_session(
        self, drive: FakeDrive, target: dict[str, Any] | None, **kw: Any
    ) -> httpx.Response:
        self._seq += 1
        sid = f"s{self._seq}"
        self.sessions[sid] = {"drive": drive, "target": target, "data": bytearray(), **kw}
        return httpx.Response(200, json={"uploadUrl": f"https://upload.example/{sid}"})

    def _session_by_path(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        item = json.loads(req.content)["item"]
        return self._open_session(
            drive,
            None,
            parent=m.group(2),
            name=unquote(m.group(3)),
            conflict=item.get("@microsoft.graph.conflictBehavior", "replace"),
        )

    def _session_by_id(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        item = drive.items.get(m.group(2))
        if item is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        return self._open_session(drive, item)

    def _upload_chunk(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        assert "Authorization" not in req.headers
        sess = self.sessions.get(m.group(1))
        if sess is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        rng = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", req.headers["Content-Range"])
        assert rng, req.headers["Content-Range"]
        start, end, total = (int(x) for x in rng.groups())
        assert start == len(sess["data"]), f"non-contiguous chunk at {start}"
        assert end - start + 1 == len(req.content)
        if end + 1 < total:
            assert len(req.content) % CHUNK == 0, "chunk not a multiple of 320 KiB"
        self.chunk_sizes.append(len(req.content))
        sess["data"].extend(req.content)
        if end + 1 < total:
            return httpx.Response(202, json={"nextExpectedRanges": [f"{end + 1}-"]})
        drive: FakeDrive = sess["drive"]
        item = sess["target"] or self._new_item(
            drive, sess["parent"], sess["name"], sess["conflict"], folder=False
        )
        assert item is not None
        drive.content[item["id"]] = bytes(sess["data"])
        del self.sessions[m.group(1)]
        return httpx.Response(201, json=self._json(drive, item))

    def _session_status(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        sess = self.sessions.get(m.group(1))
        if sess is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        return httpx.Response(200, json={"nextExpectedRanges": [f"{len(sess['data'])}-"]})

    def _session_delete(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        self.sessions.pop(m.group(1), None)
        return httpx.Response(204)

    def _get_by_path(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        item = self._child_named(drive, m.group(2), unquote(m.group(3)))
        if item is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        return httpx.Response(200, json=self._json(drive, item))

    def _get_item(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        item = drive.items.get(m.group(2))
        if item is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        return httpx.Response(200, json=self._json(drive, item))

    def _patch(self, req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        item = drive.items.get(m.group(2))
        if item is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        body = json.loads(req.content)
        if "name" in body:
            item["name"] = body["name"]
        if "parentReference" in body:
            item["parent"] = body["parentReference"]["id"]
        if "fileSystemInfo" in body:
            item["fsi"] = body["fileSystemInfo"]
        return httpx.Response(200, json=self._json(drive, item))

    def _delete(self, _req: httpx.Request, m: re.Match[str]) -> httpx.Response:
        drive = self.drives[m.group(1)]
        if drive.items.pop(m.group(2), None) is None:
            return httpx.Response(404, json={"error": {"code": "itemNotFound"}})
        drive.content.pop(m.group(2), None)
        return httpx.Response(204)


# --------------------------------------------------------------------------- #
# Job context builder
# --------------------------------------------------------------------------- #


@dataclass
class Harness:
    ctx: JobContext
    api: FakeControlPlaneAPI
    control: ControlPlaneClient
    graph: GraphClient
    ledger: ItemLedger
    stop: asyncio.Event

    async def aclose(self) -> None:
        await self.graph.aclose()
        await self.control.aclose()


async def build_harness(
    tmp_path: Any,
    router: Router,
    *,
    api: FakeControlPlaneAPI | None = None,
    workload: str = "exchange",
    pass_: str = "full",
    ledger: ItemLedger | None = None,
    stop: asyncio.Event | None = None,
    settings: Settings | None = None,
    config: dict[str, Any] | None = None,
) -> Harness:
    """A JobContext wired to the fakes, loading the job's current checkpoint
    from the fake control plane (as the worker does on claim / resume)."""
    settings = settings or make_settings(tmp_path)
    if api is None:
        api = FakeControlPlaneAPI([job_wire(workload=workload)])
    if config:
        api.config.update(config)
    control = ControlPlaneClient(
        settings, FakeSecrets(), transport=httpx.MockTransport(api.handler)
    )
    stop = stop or asyncio.Event()
    graph = make_graph(router, stop_event=stop)
    job_dict = next(iter(api.jobs.values()))
    job = Job.model_validate(job_dict)
    checkpoint = load_checkpoint(job, pass_)
    run_id, _ = ensure_run_id(checkpoint)
    store = CheckpointStore(control, job.id, checkpoint, interval_sec=30)
    cfg = EngineConfig.model_validate(api.config)
    ctx = JobContext(
        settings=settings,
        config=cfg,
        dispatch=dispatch_for(job_dict, pass_),
        graph=graph,
        control_plane=control,
        governor=ThrottleGovernor(4, 2),
        store=store,
        stop_event=stop,
        ledger=ledger or ItemLedger(":memory:"),
        run_id=run_id,
    )
    return Harness(ctx, api, control, graph, ctx.ledger, stop)
