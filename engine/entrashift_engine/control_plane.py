"""Async client for the control-plane ``/api/vm/*`` API (see ``api-spec.md``).

Every request is authenticated with the Cloudflare Access **service token**
(``CF-Access-Client-Id`` / ``CF-Access-Client-Secret`` headers). The Worker
validates the resulting ``Cf-Access-Jwt-Assertion`` on each call.

Free-tier discipline (SoW §1.1) is enforced here as well as server-side:
    * ``update_progress`` keeps a per-job client-side floor so the engine never
      exceeds one progress write per job per ``minPollIntervalSec`` (default
      30 s). ``force=True`` *waits* for the floor rather than bypassing it, and
      a server-side 429 (``rate_limited``) is absorbed, never raised: a
      progress write can never fail a job.
    * Item logs are batched by the caller and flushed via ``log_items``.
    * Nothing here ever touches Queues; job dispatch is the only Queue traffic.

Resilience: network errors and 5xx responses are retried a few times with
jittered backoff before surfacing as :class:`ControlPlaneError` (``transient``
is True for those). A Cloudflare Access redirect or 401/403 drops the cached
service-token headers and retries once, so a rotated Key Vault secret is
picked up without a restart.
"""

from __future__ import annotations

import asyncio
import random
import time
from typing import Any

import httpx

from .config import Settings
from .contracts import (
    CheckpointUpdate,
    EngineConfig,
    ItemLogBatch,
    ItemLogEntry,
    Job,
    ProgressUpdate,
    StatusUpdate,
    TenantRole,
    VmTokenRequest,
    VmTokenResponse,
)
from .logging_setup import get_logger
from .secrets import (
    SECRET_ACCESS_CLIENT_ID,
    SECRET_ACCESS_CLIENT_SECRET,
    SecretsProvider,
)

log = get_logger("control_plane")

# Status code used for network-level failures (no HTTP response at all).
NETWORK_ERROR = 0

# Indirection so tests can make waits instant without patching asyncio itself.
_sleep = asyncio.sleep


class ControlPlaneError(Exception):
    """Raised when the control plane returns an unexpected status."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        *,
        retry_after: float | None = None,
    ) -> None:
        super().__init__(f"[{status_code}] {code}: {message}")
        self.status_code = status_code
        self.code = code
        self.message = message
        self.retry_after = retry_after

    @property
    def transient(self) -> bool:
        """Network failure or 5xx: worth retrying the whole job later."""
        return self.status_code == NETWORK_ERROR or self.status_code >= 500

    @property
    def rate_limited(self) -> bool:
        """The per-job progress floor (or another short-lived limiter) was hit."""
        return self.status_code == 429 and self.code != "budget_exhausted"

    @property
    def budget_exhausted(self) -> bool:
        """The Worker's free-tier budget governor refuses writes for now."""
        return self.status_code == 429 and self.code == "budget_exhausted"

    @property
    def not_found(self) -> bool:
        return self.status_code == 404


class ControlPlaneClient:
    """Authenticated client for the Worker VM API."""

    def __init__(
        self,
        settings: Settings,
        secrets: SecretsProvider,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._settings = settings
        self._secrets = secrets
        self._base = settings.control_plane_base_url.rstrip("/")
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(settings.http_timeout_sec),
            transport=transport,
        )
        self._access_headers: dict[str, str] | None = None
        self._headers_lock = asyncio.Lock()
        # Client-side progress floor: job_id -> monotonic time of next allowed write.
        self._next_progress: dict[str, float] = {}
        self._min_poll_interval = float(settings.poll_interval_floor_sec)
        self._max_attempts = settings.control_plane_max_attempts

    async def aclose(self) -> None:
        await self._client.aclose()

    async def __aenter__(self) -> ControlPlaneClient:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    @property
    def min_poll_interval(self) -> float:
        return self._min_poll_interval

    def set_min_poll_interval(self, seconds: float) -> None:
        """Adopt the server-reported floor (never below the local floor)."""
        self._min_poll_interval = max(float(self._settings.poll_interval_floor_sec), float(seconds))

    def forget_job(self, job_id: str) -> None:
        """Drop per-job bookkeeping once a job is finished."""
        self._next_progress.pop(job_id, None)

    # --- auth --------------------------------------------------------------

    async def _access(self) -> dict[str, str]:
        """Cloudflare Access service-token headers (loaded once from secrets)."""
        if self._access_headers is not None:
            return self._access_headers
        async with self._headers_lock:
            if self._access_headers is None:
                client_id = await self._secrets.get(SECRET_ACCESS_CLIENT_ID)
                client_secret = await self._secrets.get(SECRET_ACCESS_CLIENT_SECRET)
                self._access_headers = {
                    "CF-Access-Client-Id": client_id,
                    "CF-Access-Client-Secret": client_secret,
                }
            return self._access_headers

    async def _request(
        self, method: str, path: str, *, json_body: dict[str, Any] | None = None
    ) -> httpx.Response:
        url = f"{self._base}{path}"
        reauthed = False
        attempt = 0
        while True:
            headers = dict(await self._access())
            headers["Content-Type"] = "application/json"
            try:
                resp = await self._client.request(method, url, json=json_body, headers=headers)
            except httpx.TransportError as exc:
                err = ControlPlaneError(NETWORK_ERROR, "network", type(exc).__name__)
            else:
                if 300 <= resp.status_code < 400 or resp.status_code in (401, 403):
                    # Cloudflare Access answers a bad/rotated service token with a
                    # login redirect (or 401/403). Reload the secret once.
                    if not reauthed:
                        reauthed = True
                        self._access_headers = None
                        self._secrets.invalidate(SECRET_ACCESS_CLIENT_ID)
                        self._secrets.invalidate(SECRET_ACCESS_CLIENT_SECRET)
                        log.warning(
                            "control_plane_access_rejected_reloading_token",
                            extra={"status": resp.status_code, "path": path},
                        )
                        continue
                    code, message = _parse_error(resp)
                    if 300 <= resp.status_code < 400:
                        code, message = "access_redirect", "Cloudflare Access rejected the request"
                    raise ControlPlaneError(resp.status_code, code, message)
                if resp.status_code < 400:
                    return resp
                code, message = _parse_error(resp)
                err = ControlPlaneError(
                    resp.status_code,
                    code,
                    message,
                    retry_after=_retry_after(resp),
                )
                if not err.transient:
                    # 4xx (incl. 429) are the caller's to handle.
                    raise err

            attempt += 1
            if attempt >= self._max_attempts:
                raise err
            delay = random.uniform(0.5, 1.0) * min(30.0, 2.0**attempt)
            log.warning(
                "control_plane_retry",
                extra={"path": path, "status": err.status_code, "attempt": attempt},
            )
            await _sleep(delay)

    # --- endpoints ---------------------------------------------------------

    async def get_config(self) -> EngineConfig:
        """GET /api/vm/config — dynamic engine configuration."""
        resp = await self._request("GET", "/api/vm/config")
        cfg = EngineConfig.model_validate(resp.json())
        # Keep the progress floor aligned with the server's declared minimum.
        self.set_min_poll_interval(cfg.min_poll_interval_sec)
        return cfg

    async def get_token(self, role: TenantRole, scope: str | None = None) -> VmTokenResponse:
        """POST /api/vm/token — short-lived Graph access token for a tenant.

        The client secret never leaves the Worker; we only receive the token.
        """
        body = VmTokenRequest(tenant_role=role, scope=scope).model_dump(
            by_alias=True, exclude_none=True
        )
        resp = await self._request("POST", "/api/vm/token", json_body=body)
        return VmTokenResponse.model_validate(resp.json())

    async def get_job(self, job_id: str) -> Job:
        """GET /api/vm/jobs/:id — current job state (for resume after reboot)."""
        resp = await self._request("GET", f"/api/vm/jobs/{job_id}")
        return Job.model_validate(resp.json())

    async def update_status(self, job_id: str, update: StatusUpdate) -> None:
        """POST /api/vm/jobs/:id/status — explicit transition / terminal state.

        Not rate-limited client-side: status transitions are infrequent and
        important (e.g. terminal failure). The server still governs budget.
        """
        await self._request(
            "POST",
            f"/api/vm/jobs/{job_id}/status",
            json_body=update.model_dump(by_alias=True, exclude_none=True),
        )
        log.info(
            "job_status_update",
            extra={"job_id": job_id, "status": update.status.value},
        )

    def progress_due(self, job_id: str) -> bool:
        """True when a progress write for ``job_id`` would not be suppressed."""
        return time.monotonic() >= self._next_progress.get(job_id, 0.0)

    async def update_progress(
        self, job_id: str, update: ProgressUpdate, *, force: bool = False
    ) -> bool:
        """POST /api/vm/jobs/:id/progress — batched progress write.

        Enforces the client-side floor of one write per job per
        ``minPollIntervalSec``. Returns True if the write was sent, False if it
        was suppressed. ``force=True`` (pass boundaries) waits for the floor to
        open instead of skipping, so it never breaks the one-per-30 s rule.

        A 429 from the server's own floor (``rate_limited``) is absorbed: the
        next allowed time is pushed out by its ``Retry-After`` and False is
        returned. Other errors (including ``budget_exhausted``) propagate.
        """
        for attempt in range(2):
            wait = self._next_progress.get(job_id, 0.0) - time.monotonic()
            if wait > 0:
                if not force:
                    log.debug(
                        "progress_suppressed_floor",
                        extra={"job_id": job_id, "wait_sec": round(wait, 1)},
                    )
                    return False
                await _sleep(min(wait, self._min_poll_interval))
            try:
                await self._request(
                    "POST",
                    f"/api/vm/jobs/{job_id}/progress",
                    json_body=update.model_dump(by_alias=True, exclude_none=True),
                )
            except ControlPlaneError as exc:
                if not exc.rate_limited:
                    raise
                hold = exc.retry_after if exc.retry_after is not None else self._min_poll_interval
                self._next_progress[job_id] = time.monotonic() + hold
                log.info(
                    "progress_rate_limited_by_server",
                    extra={"job_id": job_id, "retry_after": exc.retry_after, "attempt": attempt},
                )
                if not force:
                    return False
                continue
            self._next_progress[job_id] = time.monotonic() + self._min_poll_interval
            return True
        return False

    async def checkpoint(self, job_id: str, update: CheckpointUpdate) -> None:
        """POST /api/vm/jobs/:id/checkpoint — durable resume point."""
        await self._request(
            "POST",
            f"/api/vm/jobs/{job_id}/checkpoint",
            json_body=update.model_dump(by_alias=True),
        )
        log.debug("checkpoint_written", extra={"job_id": job_id})

    async def log_items(self, job_id: str, items: list[ItemLogEntry]) -> int:
        """POST /api/vm/jobs/:id/items — batched item-level skip/fail records.

        Returns the number of rows the server reports inserted. No-op for an
        empty batch (avoids spending a Worker request / D1 write for nothing).
        """
        if not items:
            return 0
        batch = ItemLogBatch(items=items)
        resp = await self._request(
            "POST",
            f"/api/vm/jobs/{job_id}/items",
            json_body=batch.model_dump(by_alias=True, exclude_none=True),
        )
        try:
            return int(resp.json().get("inserted", len(items)))
        except Exception:  # noqa: BLE001 - a malformed ack must not lose the batch
            return len(items)


def _retry_after(resp: httpx.Response) -> float | None:
    raw = resp.headers.get("Retry-After")
    if not raw:
        return None
    try:
        return max(0.0, float(raw))
    except ValueError:
        return None


def _parse_error(resp: httpx.Response) -> tuple[str, str]:
    """Extract ``(code, message)`` from the standard error envelope."""
    try:
        body = resp.json()
        err = body.get("error", {})
        if isinstance(err, dict):
            return str(err.get("code", "error")), str(err.get("message", resp.reason_phrase))
    except Exception:  # noqa: BLE001 - non-JSON error bodies are common (Access, proxies)
        pass
    return "error", resp.reason_phrase or f"HTTP {resp.status_code}"
