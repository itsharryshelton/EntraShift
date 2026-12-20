"""ControlPlaneClient: the 30 s progress floor (client and server side),
retries on network errors / 5xx, Cloudflare Access token reload, and error
classification."""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from entrashift_engine.contracts import JobStatus, ProgressUpdate, StatusUpdate, TenantRole
from entrashift_engine.control_plane import ControlPlaneClient, ControlPlaneError

from .fakes import FakeControlPlaneAPI, FakeSecrets, job_wire, make_settings

pytestmark = pytest.mark.usefixtures("fast_waits")


def _client(tmp_path: Any, api: FakeControlPlaneAPI, secrets: FakeSecrets | None = None) -> Any:
    return ControlPlaneClient(
        make_settings(tmp_path),
        secrets or FakeSecrets(),
        transport=httpx.MockTransport(api.handler),
    )


def _progress() -> ProgressUpdate:
    return ProgressUpdate(status=JobStatus.RUNNING, progress_current=1)


async def test_progress_floor_suppresses_second_write(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    client = _client(tmp_path, api)
    try:
        assert await client.update_progress("job-1", _progress()) is True
        assert await client.update_progress("job-1", _progress()) is False
        assert len(api.progress) == 1
        assert client.progress_due("job-1") is False
        # Another job has its own floor.
        api.jobs["job-2"] = job_wire("job-2")
        assert await client.update_progress("job-2", _progress()) is True
    finally:
        await client.aclose()


async def test_forced_progress_waits_for_the_floor_instead_of_bypassing(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    waits: list[float] = []

    async def record(delay: float) -> None:
        waits.append(delay)

    monkeypatch.setattr("entrashift_engine.control_plane._sleep", record)
    api = FakeControlPlaneAPI([job_wire()])
    client = _client(tmp_path, api)
    try:
        await client.update_progress("job-1", _progress())
        assert await client.update_progress("job-1", _progress(), force=True) is True
        assert len(api.progress) == 2
        assert waits and 0 < waits[0] <= 30
    finally:
        await client.aclose()


async def test_server_429_on_progress_is_absorbed_not_raised(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail(
        "POST",
        "/progress",
        httpx.Response(
            429,
            headers={"Retry-After": "17"},
            json={"error": {"code": "rate_limited", "message": "floor"}},
        ),
    )
    client = _client(tmp_path, api)
    try:
        assert await client.update_progress("job-1", _progress()) is False
        assert client.progress_due("job-1") is False  # honours Retry-After
    finally:
        await client.aclose()


async def test_budget_exhausted_is_raised_and_classified(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail(
        "POST",
        "/checkpoint",
        httpx.Response(429, json={"error": {"code": "budget_exhausted", "message": "cap"}}),
    )
    client = _client(tmp_path, api)
    try:
        from entrashift_engine.contracts import CheckpointUpdate

        with pytest.raises(ControlPlaneError) as info:
            await client.checkpoint(
                "job-1", CheckpointUpdate(checkpoint={}, progress_current=0, bytes_done=0)
            )
        assert info.value.budget_exhausted
        assert not info.value.rate_limited
    finally:
        await client.aclose()


async def test_5xx_and_network_errors_are_retried(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail("POST", "/status", httpx.Response(502, json={}), httpx.Response(503, json={}))
    client = _client(tmp_path, api)
    try:
        await client.update_status("job-1", StatusUpdate(status=JobStatus.RUNNING))
        assert api.statuses() == ["running"]
    finally:
        await client.aclose()

    calls = {"n": 0}

    def flaky(req: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] == 1:
            raise httpx.ConnectError("down", request=req)
        return api.handler(req)

    client2 = ControlPlaneClient(
        make_settings(tmp_path), FakeSecrets(), transport=httpx.MockTransport(flaky)
    )
    try:
        cfg = await client2.get_config()
        assert cfg.min_poll_interval_sec == 30
    finally:
        await client2.aclose()


async def test_persistent_5xx_surfaces_as_transient(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail("GET", "/config", *[httpx.Response(500, json={}) for _ in range(10)])
    client = _client(tmp_path, api)
    try:
        with pytest.raises(ControlPlaneError) as info:
            await client.get_config()
        assert info.value.transient
        assert sum(1 for m, p in api.requests if p == "/api/vm/config") == 4
    finally:
        await client.aclose()


async def test_access_redirect_reloads_service_token_once(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail(
        "GET",
        "/config",
        httpx.Response(302, headers={"Location": "https://team.cloudflareaccess.com/login"}),
    )
    secrets = FakeSecrets()
    client = _client(tmp_path, api, secrets)
    try:
        await client.get_config()
        # id + secret read twice: initial load and the reload after the redirect.
        assert len(secrets.reads) == 4
    finally:
        await client.aclose()


async def test_access_rejection_after_reload_raises(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.fail("GET", "/config", httpx.Response(403), httpx.Response(403))
    client = _client(tmp_path, api)
    try:
        with pytest.raises(ControlPlaneError) as info:
            await client.get_config()
        assert info.value.status_code == 403
    finally:
        await client.aclose()


async def test_server_min_poll_interval_raises_floor_never_lowers(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    api.config["minPollIntervalSec"] = 45
    client = _client(tmp_path, api)
    try:
        await client.get_config()
        assert client.min_poll_interval == 45
        client.set_min_poll_interval(5)
        assert client.min_poll_interval == 30
    finally:
        await client.aclose()


async def test_token_and_not_found(tmp_path: Any) -> None:
    api = FakeControlPlaneAPI([job_wire()])
    client = _client(tmp_path, api)
    try:
        tok = await client.get_token(TenantRole.SOURCE)
        assert tok.tenant_id == "tid-source"
        with pytest.raises(ControlPlaneError) as info:
            await client.get_job("missing")
        assert info.value.not_found
    finally:
        await client.aclose()
