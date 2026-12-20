"""Shared fixtures."""

from __future__ import annotations

from typing import Any

import pytest

from entrashift_engine.graph.client import GraphClient
from entrashift_engine.graph.throttle import ThrottleGovernor


@pytest.fixture
def fast_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    """Make control-plane backoffs/floor waits, Graph backoffs and governor
    pacing instant (their own unit tests cover the timing)."""

    async def no_sleep(_delay: float) -> None:
        return None

    def no_backoff(_self: Any, _attempt: int, _retry_after: float | None) -> float:
        return 0.0

    monkeypatch.setattr("entrashift_engine.control_plane._sleep", no_sleep)
    monkeypatch.setattr(GraphClient, "_backoff_delay", no_backoff)
    monkeypatch.setattr(ThrottleGovernor, "pacing_delay", lambda _self, _tenant: 0.0)
