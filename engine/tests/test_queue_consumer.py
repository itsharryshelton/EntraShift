"""QueueConsumer: body decoding, poison messages, and ack/retry that never
raise (an expired lease must not turn a finished job into a failed one)."""

from __future__ import annotations

import base64
import json
from typing import Any

import httpx

from entrashift_engine.queue_consumer import QueueConsumer

from .fakes import FakeQueueAPI, FakeSecrets, make_settings

WIRE = {
    "jobId": "job-1",
    "migrationUserId": "mu-1",
    "workload": "onedrive",
    "sourceEmail": "a@s",
    "targetUpn": "a@d",
    "includeArchive": False,
    "pass": "full",
    "dispatchSeq": 3,
}


def _consumer(tmp_path: Any, api: FakeQueueAPI, **settings: Any) -> QueueConsumer:
    return QueueConsumer(
        make_settings(tmp_path, queue_pull_batch_size=10, **settings),
        FakeSecrets(),
        transport=httpx.MockTransport(api.handler),
    )


async def test_pull_decodes_object_json_string_and_base64(tmp_path: Any) -> None:
    api = FakeQueueAPI()
    api.enqueue(WIRE)
    api.enqueue(json.dumps(WIRE))
    api.enqueue(base64.b64encode(json.dumps(WIRE).encode()).decode())
    consumer = _consumer(tmp_path, api)
    try:
        pulled = await consumer.pull()
    finally:
        await consumer.aclose()
    assert len(pulled) == 3
    assert {p.message.job_id for p in pulled} == {"job-1"}
    assert pulled[0].message.dispatch_seq == 3
    assert api.acks == [] and api.retries == []


async def test_poison_message_is_delayed_then_dropped(tmp_path: Any) -> None:
    api = FakeQueueAPI()
    api.enqueue("not json, not base64 !!", attempts=1)
    api.enqueue({"jobId": "x", "workload": "teams"}, attempts=3)  # unknown workload
    api.enqueue(WIRE)
    consumer = _consumer(tmp_path, api, queue_poison_max_attempts=3)
    try:
        pulled = await consumer.pull()
    finally:
        await consumer.aclose()
    assert [p.message.job_id for p in pulled] == ["job-1"]
    # First delivery: released with the long poison delay; third: dropped.
    assert api.retries == [("lease-1", 3600)]
    assert api.acks == ["lease-2"]


async def test_ack_and_retry_report_failure_instead_of_raising(tmp_path: Any) -> None:
    api = FakeQueueAPI()
    api.ack_status = 400  # e.g. lease expired
    consumer = _consumer(tmp_path, api)
    try:
        assert await consumer.ack(["lease-1"]) is False
        assert await consumer.retry("lease-1", 10) is False
    finally:
        await consumer.aclose()


async def test_retry_delay_is_clamped_to_cloudflare_max(tmp_path: Any) -> None:
    api = FakeQueueAPI()
    consumer = _consumer(tmp_path, api)
    try:
        assert await consumer.retry("lease-9", 10**6) is True
    finally:
        await consumer.aclose()
    assert api.retries == [("lease-9", 43_200)]


async def test_token_is_reloaded_once_on_401(tmp_path: Any) -> None:
    api = FakeQueueAPI()
    api.enqueue(WIRE)
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req.headers["Authorization"])
        if len(seen) == 1:
            return httpx.Response(401, json={"success": False})
        return api.handler(req)

    secrets = FakeSecrets()
    consumer = QueueConsumer(
        make_settings(tmp_path), secrets, transport=httpx.MockTransport(handler)
    )
    try:
        pulled = await consumer.pull()
    finally:
        await consumer.aclose()
    assert len(pulled) == 1
    assert seen[0] != seen[1]  # a freshly read token was used on the retry
