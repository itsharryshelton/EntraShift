"""GraphClient edge cases: Retry-After is never shortened, transient 5xx and
401s are retried, preauthenticated URLs never get a bearer token and their
401/403s are not mistaken for revoked consent, waits stop on shutdown, and
downloads can be streamed."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from entrashift_engine.contracts import TenantRole, VmTokenResponse
from entrashift_engine.graph.client import GraphClient, _parse_iso8601
from entrashift_engine.graph.errors import (
    AuthExpired,
    GraphError,
    PermissionRevoked,
    QuotaExceeded,
    StopRequested,
    ThrottledError,
)
from entrashift_engine.graph.throttle import ThrottleGovernor


class _Tokens:
    def __init__(self) -> None:
        self.calls = 0

    async def __call__(self, _role: TenantRole) -> VmTokenResponse:
        self.calls += 1
        return VmTokenResponse(
            access_token=f"tok-{self.calls}",
            expires_at="2999-01-01T00:00:00Z",
            tenant_id="tenant-xyz",
        )


@pytest.fixture
def slept(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    record: list[float] = []

    async def fake_sleep(delay: float) -> None:
        record.append(delay)

    monkeypatch.setattr("entrashift_engine.graph.client.asyncio.sleep", fake_sleep)
    return record


def _client(handler: object, **kw: object) -> GraphClient:
    return GraphClient(
        _Tokens(),
        ThrottleGovernor(4, 2),
        transport=httpx.MockTransport(handler),  # type: ignore[arg-type]
        **kw,  # type: ignore[arg-type]
    )


async def test_retry_after_longer_than_backoff_cap_is_not_shortened(slept: list[float]) -> None:
    seq = iter([429, 200])

    def handler(_req: httpx.Request) -> httpx.Response:
        code = next(seq)
        return httpx.Response(code, headers={"Retry-After": "60"} if code == 429 else {})

    client = _client(handler, backoff_max_sec=10.0)
    try:
        resp = await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert resp.status_code == 200
        assert slept and slept[0] >= 60.0
    finally:
        await client.aclose()


async def test_retry_after_beyond_in_process_limit_requeues(slept: list[float]) -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers={"Retry-After": "3600"})

    client = _client(handler, max_retry_after_sec=900.0)
    try:
        with pytest.raises(ThrottledError) as info:
            await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert info.value.retry_after == 3600.0
        assert slept == []  # did not sit on the request for an hour
    finally:
        await client.aclose()


async def test_transient_5xx_is_retried(slept: list[float]) -> None:
    seq = iter([502, 504, 200])

    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(next(seq), json={})

    client = _client(handler)
    try:
        resp = await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert resp.status_code == 200
        assert len(slept) == 2
    finally:
        await client.aclose()


async def test_persistent_500_surfaces_as_transient_graph_error(slept: list[float]) -> None:
    calls = {"n": 0}

    def handler(_req: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(500, json={"error": {"code": "InternalError", "message": "boom"}})

    client = _client(handler)
    try:
        with pytest.raises(GraphError) as info:
            await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert info.value.status_code == 500
        assert info.value.transient is True
        assert calls["n"] == 4  # 1 + 3 bounded transient retries
    finally:
        await client.aclose()


async def test_401_refreshes_token_once_then_succeeds() -> None:
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.headers["Authorization"])
        return httpx.Response(401 if len(seen) == 1 else 200, json={})

    tokens = _Tokens()
    client = GraphClient(tokens, ThrottleGovernor(4, 2), transport=httpx.MockTransport(handler))
    try:
        resp = await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert resp.status_code == 200
        assert seen == ["Bearer tok-1", "Bearer tok-2"]
        assert tokens.calls == 2
    finally:
        await client.aclose()


async def test_401_after_refresh_is_auth_expired() -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": {"code": "InvalidAuthenticationToken"}})

    client = _client(handler)
    try:
        with pytest.raises(AuthExpired):
            await client.request("GET", "/x", role=TenantRole.SOURCE)
    finally:
        await client.aclose()


async def test_preauthenticated_url_gets_no_bearer_and_403_is_not_fatal() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        assert "Authorization" not in req.headers
        return httpx.Response(403, json={"error": {"code": "accessDenied"}})

    client = _client(handler)
    try:
        with pytest.raises(GraphError) as info:
            await client.request(
                "PUT", "https://upload.example/session", authenticated=False, content=b"x"
            )
        assert not isinstance(info.value, PermissionRevoked)
        assert info.value.graph_code == "PreauthenticatedUrlRejected"
        assert info.value.job_fatal is False
    finally:
        await client.aclose()


async def test_quota_on_preauthenticated_url_is_still_quota() -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(507, json={"error": {"code": "quotaLimitReached"}})

    client = _client(handler)
    try:
        with pytest.raises(QuotaExceeded):
            await client.request("PUT", "https://upload.example/s", authenticated=False)
    finally:
        await client.aclose()


async def test_403_on_bearer_call_is_permission_revoked() -> None:
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(403, json={"error": {"code": "Authorization_RequestDenied"}})

    client = _client(handler)
    try:
        with pytest.raises(PermissionRevoked):
            await client.request("GET", "/x", role=TenantRole.SOURCE)
    finally:
        await client.aclose()


async def test_transport_error_is_retried(slept: list[float]) -> None:
    calls = {"n": 0}

    def handler(req: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            raise httpx.ConnectError("reset", request=req)
        return httpx.Response(200, json={})

    client = _client(handler)
    try:
        resp = await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert resp.status_code == 200
        assert calls["n"] == 2
    finally:
        await client.aclose()


async def test_backoff_wait_is_interrupted_by_stop_event() -> None:
    stop = asyncio.Event()

    def handler(_req: httpx.Request) -> httpx.Response:
        stop.set()  # shutdown arrives while we are being throttled
        return httpx.Response(429, headers={"Retry-After": "120"})

    client = _client(handler, stop_event=stop)
    try:
        with pytest.raises(StopRequested):
            await asyncio.wait_for(client.request("GET", "/x", role=TenantRole.SOURCE), 5)
    finally:
        await client.aclose()


async def test_stream_yields_body_in_chunks_and_retries_first() -> None:
    payload = b"a" * 100_000
    calls = {"n": 0}

    def handler(req: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(503, headers={"Retry-After": "0"})
        assert req.headers.get("Range") == "bytes=10-"
        return httpx.Response(206, content=payload[10:])

    client = _client(handler)
    try:
        got = bytearray()
        async with client.stream(
            "GET", "/f/content", role=TenantRole.SOURCE, headers={"Range": "bytes=10-"}
        ) as resp:
            assert resp.status_code == 206
            async for chunk in resp.aiter_bytes():
                got.extend(chunk)
        assert bytes(got) == payload[10:]
    finally:
        await client.aclose()


async def test_pacing_delay_applies_when_governor_backs_off(slept: list[float]) -> None:
    gov = ThrottleGovernor(per_tenant=4, per_mailbox=2)
    for _ in range(20):
        await gov.record("tenant-xyz", throttled=True)
    assert gov.pacing_delay("tenant-xyz") > 0

    client = GraphClient(
        _Tokens(), gov, transport=httpx.MockTransport(lambda _r: httpx.Response(200, json={}))
    )
    try:
        await client.request("GET", "/x", role=TenantRole.SOURCE)
        assert slept and slept[0] == gov.pacing_delay("tenant-xyz")
    finally:
        await client.aclose()


def test_naive_expiry_is_read_as_utc() -> None:
    assert _parse_iso8601("2030-01-01T00:00:00") == _parse_iso8601("2030-01-01T00:00:00Z")


async def test_governor_shrink_never_blocks_when_all_permits_are_held() -> None:
    """Regression: shrinking used to await acquire() on a full semaphore, which
    deadlocked when the caller itself held the permits."""
    gov = ThrottleGovernor(per_tenant=2, per_mailbox=2)
    tenant = "t"
    async with gov.slot(tenant), gov.slot(tenant):
        # Both permits are held; a burst of throttles must still return.
        for _ in range(20):
            await asyncio.wait_for(gov.record(tenant, throttled=True), 1)
        assert gov.effective_concurrency(tenant) == 1
    # After both releases only one permit is usable: a second slot waits.
    async with gov.slot(tenant):
        second = asyncio.ensure_future(gov.slot(tenant).__aenter__())
        await asyncio.sleep(0)
        assert not second.done()
        second.cancel()
