"""GraphClient — the single choke point for all Microsoft Graph HTTP calls.

Responsibilities (SoW Phase 4):
    * Inject a bearer token fetched from the control plane (``/api/vm/token``)
      and cache it per tenant role until shortly before expiry. The engine never
      holds a long-lived tenant secret — only these short-lived Graph tokens,
      and only in memory. A 401 drops the cached token and retries once with a
      fresh one before surfacing ``AuthExpired``.
    * A central request loop that HONOURS ``Retry-After`` on **every** 429/503
      without exception (never shortened), with exponential backoff + full
      jitter otherwise. Transient 500/502/504 and network failures are retried
      too. A ``Retry-After`` longer than ``max_retry_after_sec`` is not slept
      in-process: it raises ``ThrottledError`` so the worker re-queues the job.
    * Feed every outcome to the ``ThrottleGovernor`` so it can self-reduce
      concurrency (and pace calls) before sustained throttling.
    * Raise typed errors (``AuthExpired`` / ``PermissionRevoked`` /
      ``QuotaExceeded`` / ``ThrottledError`` / ``GraphError``) mapped to the
      distinct job failure statuses.
    * Every wait is interruptible by the engine's stop event (``StopRequested``)
      so a long backoff never blocks a graceful shutdown.

Preauthenticated URLs (Exchange ``importUrl``, OneDrive upload-session
``uploadUrl``) MUST be called *without* an ``Authorization`` header — use
``request(..., authenticated=False)`` for those. A 401/403 from such a URL means
the URL itself has expired, not that the tenant revoked consent, so it is
raised as a plain, non-fatal ``GraphError`` (``PreauthenticatedUrlRejected``).
"""

from __future__ import annotations

import asyncio
import email.utils
import random
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any

import httpx

from ..contracts import TenantRole, VmTokenResponse
from ..logging_setup import get_logger
from .errors import GraphError, StopRequested, ThrottledError, classify_graph_error
from .throttle import ThrottleGovernor

log = get_logger("graph")

GRAPH_BASE = "https://graph.microsoft.com/v1.0"

# Refresh a token this many seconds before its stated expiry.
_TOKEN_SKEW_SEC = 120

# Throttling statuses: Retry-After is mandatory to honour.
_THROTTLE_STATUSES = frozenset({429, 503})
# Other transient server statuses worth a (shorter) retry.
_TRANSIENT_STATUSES = frozenset({500, 502, 504})
# Cap on retries for _TRANSIENT_STATUSES. A deterministic 500 (e.g. a corrupt
# item) must not burn the full throttle retry budget before skip-and-log.
_MAX_TRANSIENT_RETRIES = 3

# Token provider: given a tenant role, return a fresh VmTokenResponse.
TokenProvider = Callable[[TenantRole], Awaitable[VmTokenResponse]]


class _CachedToken:
    __slots__ = ("access_token", "expires_epoch", "tenant_id")

    def __init__(self, access_token: str, tenant_id: str, expires_epoch: float) -> None:
        self.access_token = access_token
        self.tenant_id = tenant_id
        self.expires_epoch = expires_epoch

    def valid(self) -> bool:
        return time.time() < (self.expires_epoch - _TOKEN_SKEW_SEC)


def _parse_iso8601(value: str) -> float:
    """Parse an ISO-8601 timestamp to an epoch float.

    The contract says UTC; a timestamp without an offset is therefore read as
    UTC rather than local time (``datetime.timestamp()`` on a naive value
    would use the VM's local zone and skew the expiry by hours).
    """
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


def _parse_retry_after(header: str | None) -> float | None:
    """Interpret a ``Retry-After`` header (delta-seconds or HTTP-date)."""
    if not header:
        return None
    header = header.strip()
    try:
        return max(0.0, float(header))
    except ValueError:
        pass
    # Fall back to HTTP-date. On Python 3.10+ parsedate_to_datetime RAISES
    # ValueError/TypeError on unparseable input (older versions returned None);
    # either way an undecodable header must degrade to None (→ use backoff),
    # never crash the request loop.
    try:
        parsed = email.utils.parsedate_to_datetime(header)
    except (ValueError, TypeError):
        return None
    if parsed is None:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return max(0.0, (parsed - datetime.now(UTC)).total_seconds())


class GraphClient:
    """Async Graph client with token caching, throttle handling, typed errors."""

    def __init__(
        self,
        token_provider: TokenProvider,
        governor: ThrottleGovernor,
        *,
        timeout_sec: float = 120.0,
        max_retries: int = 8,
        backoff_max_sec: float = 300.0,
        max_retry_after_sec: float = 900.0,
        base_url: str = GRAPH_BASE,
        transport: httpx.AsyncBaseTransport | None = None,
        stop_event: asyncio.Event | None = None,
    ) -> None:
        self._token_provider = token_provider
        self._governor = governor
        self._base_url = base_url.rstrip("/")
        self._max_retries = max_retries
        self._backoff_max = backoff_max_sec
        self._max_retry_after = max_retry_after_sec
        self._stop = stop_event
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_sec),
            # Connection pooling; concurrency is bounded by the governor, not here.
            limits=httpx.Limits(max_connections=50, max_keepalive_connections=20),
            # Graph's /drive/items/{id}/content endpoint 302-redirects to a
            # short-lived download URL; follow redirects so that (and any other
            # Graph redirect) resolves transparently through this choke point.
            # httpx drops the Authorization header on a cross-origin redirect.
            follow_redirects=True,
            # `transport` is an injection seam for tests (httpx.MockTransport).
            transport=transport,
        )
        self._tokens: dict[TenantRole, _CachedToken] = {}
        self._token_locks: dict[TenantRole, asyncio.Lock] = {
            TenantRole.SOURCE: asyncio.Lock(),
            TenantRole.DESTINATION: asyncio.Lock(),
        }

    async def aclose(self) -> None:
        await self._client.aclose()

    async def __aenter__(self) -> GraphClient:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    # --- token management --------------------------------------------------

    async def _bearer(self, role: TenantRole) -> tuple[str, str]:
        """Return ``(access_token, tenant_id)`` for a role, refreshing if stale."""
        cached = self._tokens.get(role)
        if cached and cached.valid():
            return cached.access_token, cached.tenant_id

        async with self._token_locks[role]:
            # Re-check inside the lock (another coroutine may have refreshed).
            cached = self._tokens.get(role)
            if cached and cached.valid():
                return cached.access_token, cached.tenant_id
            token = await self._token_provider(role)
            fresh = _CachedToken(
                access_token=token.access_token,
                tenant_id=token.tenant_id,
                expires_epoch=_parse_iso8601(token.expires_at),
            )
            self._tokens[role] = fresh
            log.info(
                "graph_token_acquired",
                extra={"tenant_role": role.value, "tenant_id": token.tenant_id},
            )
            return fresh.access_token, fresh.tenant_id

    def invalidate_token(self, role: TenantRole) -> None:
        """Drop a cached token (e.g. after a 401) to force a refresh."""
        self._tokens.pop(role, None)

    async def ensure_tenant_id(self, role: TenantRole) -> str:
        """Return the Entra tenant GUID for a role (fetching a token if needed).

        Used by the worker to construct migrators with the correct per-tenant
        identifiers for governor accounting.
        """
        _, tenant_id = await self._bearer(role)
        return tenant_id

    # --- waiting -----------------------------------------------------------

    async def _wait(self, delay: float) -> None:
        """Sleep ``delay`` seconds, raising ``StopRequested`` on shutdown.

        A zero wait never raises: requests made while winding down (e.g.
        cancelling an upload session) still go out.
        """
        if delay <= 0:
            return
        if self._stop is not None and self._stop.is_set():
            raise StopRequested("engine stopping")
        if self._stop is None:
            await asyncio.sleep(delay)
            return
        try:
            await asyncio.wait_for(self._stop.wait(), timeout=delay)
        except TimeoutError:
            return
        raise StopRequested("engine stopping")

    def _backoff_delay(self, attempt: int, retry_after: float | None) -> float:
        """Retry-After if present (never shortened), else full-jitter backoff."""
        if retry_after is not None:
            # Retry-After is authoritative; add a little jitter to avoid a
            # thundering herd when many jobs are throttled together. It is NOT
            # clamped to backoff_max: waiting less than asked would violate it.
            return retry_after + random.uniform(0, 1.0)
        ceiling = min(self._backoff_max, float(2**attempt))
        return random.uniform(0, ceiling)  # full jitter

    # --- core request ------------------------------------------------------

    async def _send(
        self,
        method: str,
        url: str,
        *,
        role: TenantRole | None,
        tenant_id: str | None,
        authenticated: bool,
        json_body: Any,
        content: bytes | None,
        headers: dict[str, str] | None,
        expected: tuple[int, ...],
        stream: bool,
    ) -> httpx.Response:
        full_url = url if url.startswith("http") else f"{self._base_url}{url}"
        # Tenant key for governor accounting — falls back to the role so we
        # still get *some* isolation when tenant_id is unknown.
        gov_tenant = tenant_id or (role.value if role else "unknown")
        if authenticated and role is None:
            raise ValueError("authenticated request requires a tenant role")

        attempt = 0
        transient_attempts = 0
        refreshed_after_401 = False
        while True:
            req_headers = dict(headers or {})
            if authenticated:
                assert role is not None
                token, tid = await self._bearer(role)
                req_headers["Authorization"] = f"Bearer {token}"
                gov_tenant = tenant_id or tid

            await self._wait(self._governor.pacing_delay(gov_tenant))

            try:
                request = self._client.build_request(
                    method, full_url, json=json_body, content=content, headers=req_headers
                )
                resp = await self._client.send(request, stream=stream)
            except httpx.TransportError as exc:
                # Network-level failure — retry with backoff, count as a soft
                # throttle signal so the governor eases off on flaky links.
                await self._governor.record(gov_tenant, throttled=True)
                if attempt >= self._max_retries:
                    raise ThrottledError(
                        f"transport error after {attempt} retries: {type(exc).__name__}",
                        detail=str(exc)[:500],
                    ) from exc
                log.warning(
                    "graph_transport_error",
                    extra={"error": type(exc).__name__, "attempt": attempt, "tenant": gov_tenant},
                )
                await self._wait(self._backoff_delay(attempt, None))
                attempt += 1
                continue

            # ---- success ----------------------------------------------------
            if resp.status_code in expected:
                await self._governor.record(gov_tenant, throttled=False)
                return resp

            # Anything else: read (and release) the body before deciding.
            if stream:
                await resp.aread()
                await resp.aclose()
            retry_after = _parse_retry_after(resp.headers.get("Retry-After"))

            # ---- throttling: honor Retry-After on EVERY 429/503 -------------
            if resp.status_code in _THROTTLE_STATUSES:
                await self._governor.record(gov_tenant, throttled=True)
                too_long = retry_after is not None and retry_after > self._max_retry_after
                if attempt >= self._max_retries or too_long:
                    raise ThrottledError(
                        f"throttled ({resp.status_code}) after {attempt} retries",
                        retry_after=retry_after,
                        status_code=resp.status_code,
                        detail=_safe_body(resp),
                    )
                log.warning(
                    "graph_retry_after",
                    extra={
                        "status": resp.status_code,
                        "retry_after_sec": retry_after,
                        "attempt": attempt,
                        "tenant": gov_tenant,
                    },
                )
                await self._wait(self._backoff_delay(attempt, retry_after))
                attempt += 1
                continue

            # ---- transient server errors -----------------------------------
            if resp.status_code in _TRANSIENT_STATUSES and transient_attempts < min(
                self._max_retries, _MAX_TRANSIENT_RETRIES
            ):
                await self._governor.record(gov_tenant, throttled=True)
                log.warning(
                    "graph_transient_retry",
                    extra={
                        "status": resp.status_code,
                        "attempt": transient_attempts,
                        "tenant": gov_tenant,
                    },
                )
                await self._wait(self._backoff_delay(transient_attempts, retry_after))
                transient_attempts += 1
                continue

            await self._governor.record(gov_tenant, throttled=False)

            # ---- 401 on a bearer call: refresh the token once ---------------
            if resp.status_code == 401 and authenticated and not refreshed_after_401:
                assert role is not None
                self.invalidate_token(role)
                refreshed_after_401 = True
                log.info("graph_token_refresh_after_401", extra={"tenant_role": role.value})
                continue

            # ---- other errors: map to typed error --------------------------
            code, message = _parse_graph_error(resp)
            if (
                not authenticated
                and resp.status_code in (401, 403)
                and "quota" not in (code or "").lower()
            ):
                # The preauthenticated URL itself expired or was revoked: the
                # caller recreates the session / URL. Not a tenant-consent issue.
                raise GraphError(
                    message,
                    status_code=resp.status_code,
                    graph_code="PreauthenticatedUrlRejected",
                    detail=_safe_body(resp),
                )
            if resp.status_code == 401 and role is not None:
                # Still rejected after a fresh token: drop it so the next job
                # attempt re-fetches, and surface AuthExpired.
                self.invalidate_token(role)
            raise classify_graph_error(resp.status_code, code, message, _safe_body(resp))

    async def request(
        self,
        method: str,
        url: str,
        *,
        role: TenantRole | None = None,
        tenant_id: str | None = None,
        authenticated: bool = True,
        json_body: Any = None,
        content: bytes | None = None,
        headers: dict[str, str] | None = None,
        expected: tuple[int, ...] = (200, 201, 202, 204),
    ) -> httpx.Response:
        """Perform a Graph request with retries, Retry-After, and typed errors.

        ``url`` may be an absolute URL (preauthenticated import/upload URLs,
        nextLink / deltaLink) or a path relative to the Graph base. When
        ``authenticated`` is True a role must be supplied so a bearer token can
        be attached. The response body is fully read.
        """
        return await self._send(
            method,
            url,
            role=role,
            tenant_id=tenant_id,
            authenticated=authenticated,
            json_body=json_body,
            content=content,
            headers=headers,
            expected=expected,
            stream=False,
        )

    @asynccontextmanager
    async def stream(
        self,
        method: str,
        url: str,
        *,
        role: TenantRole | None = None,
        tenant_id: str | None = None,
        authenticated: bool = True,
        headers: dict[str, str] | None = None,
        expected: tuple[int, ...] = (200, 206),
    ) -> AsyncIterator[httpx.Response]:
        """Like :meth:`request`, but the body is left unread for streaming.

        Use for file downloads so large files are never buffered whole in
        memory. Retries/throttling apply to obtaining the response; a failure
        while reading the body surfaces as ``httpx.HTTPError`` to the caller.
        """
        resp = await self._send(
            method,
            url,
            role=role,
            tenant_id=tenant_id,
            authenticated=authenticated,
            json_body=None,
            content=None,
            headers=headers,
            expected=expected,
            stream=True,
        )
        try:
            yield resp
        finally:
            await resp.aclose()

    # --- convenience helpers ----------------------------------------------

    async def get_json(
        self, path: str, *, role: TenantRole, tenant_id: str | None = None
    ) -> dict[str, Any]:
        resp = await self.request("GET", path, role=role, tenant_id=tenant_id)
        data: dict[str, Any] = resp.json()
        return data

    async def paged(
        self, path: str, *, role: TenantRole, tenant_id: str | None = None
    ) -> AsyncIterator[list[dict[str, Any]]]:
        """Async-iterate an OData collection, following ``@odata.nextLink``.

        Yields each page's ``value`` list. The caller flattens.
        """
        next_url: str | None = path
        while next_url:
            resp = await self.request("GET", next_url, role=role, tenant_id=tenant_id)
            data = resp.json()
            yield data.get("value", [])
            next_url = data.get("@odata.nextLink")


def _parse_graph_error(resp: httpx.Response) -> tuple[str | None, str]:
    """Extract ``(code, message)`` from a Graph error body, defensively."""
    try:
        body = resp.json()
        err = body.get("error", {})
        if isinstance(err, dict):
            return err.get("code"), err.get("message", resp.reason_phrase)
    except Exception:  # noqa: BLE001 - body may be empty/non-JSON
        pass
    return None, resp.reason_phrase or f"HTTP {resp.status_code}"


def _safe_body(resp: httpx.Response) -> str:
    """Short, log-safe snippet of an error body (never item content)."""
    try:
        text = resp.text
    except Exception:  # noqa: BLE001
        return ""
    return text[:500]
