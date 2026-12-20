"""Cloudflare Queues HTTP **pull** consumer (SoW §1.1 / api-spec.md).

The VM pulls job-dispatch messages **directly** from the Cloudflare Queues HTTP
pull API — not through the Worker — using a Cloudflare API token scoped to
*queue consume only* (from the secrets provider). This keeps job dispatch off
the Worker request budget entirely.

Queues carries dispatch **only**: one tiny ``JobDispatchMessage`` per
user+workload. All progress/state flows back through D1 via the control plane,
never through Queues (10k ops/day free-tier cap).

Pull/ack semantics:
    * ``pull`` leases up to ``batch_size`` messages for ``visibility_timeout``.
    * A successfully-processed message is ``ack``-ed (deleted).
    * A message whose job should be retried later is released with a delay via
      the same ack endpoint's ``retries`` array (re-appears after the delay).
    * If neither ack nor retry is sent, the lease simply expires and the message
      is redelivered — the safe default on a hard crash.
    * A message that cannot be decoded (poison) is released with a long delay,
      so a newer engine build may still handle it, and acked (dropped, with an
      error log) once it has been delivered ``queue_poison_max_attempts`` times.
      Letting its lease expire instead would hand it back on every poll.
    * ``ack`` / ``retry`` never raise: an expired lease (a job that outlived its
      visibility timeout) must not turn a successful job into a failed one. They
      return False and log instead.
"""

from __future__ import annotations

import base64
import binascii
import json
from dataclasses import dataclass
from typing import Any

import httpx

from .config import Settings
from .contracts import JobDispatchMessage
from .logging_setup import get_logger
from .secrets import SECRET_QUEUE_API_TOKEN, SecretsProvider

log = get_logger("queue")

_CF_API = "https://api.cloudflare.com/client/v4"


@dataclass(slots=True)
class PulledMessage:
    """A leased queue message plus the job payload it carries."""

    lease_id: str
    attempts: int
    message: JobDispatchMessage


class QueueConsumer:
    """HTTP pull consumer for the ``entrashift-jobs`` queue."""

    def __init__(
        self,
        settings: Settings,
        secrets: SecretsProvider,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._settings = settings
        self._secrets = secrets
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(settings.http_timeout_sec), transport=transport
        )
        self._pull_url = (
            f"{_CF_API}/accounts/{settings.cf_account_id}"
            f"/queues/{settings.cf_queue_id}/messages/pull"
        )
        self._ack_url = (
            f"{_CF_API}/accounts/{settings.cf_account_id}"
            f"/queues/{settings.cf_queue_id}/messages/ack"
        )
        self._token: str | None = None

    async def aclose(self) -> None:
        await self._client.aclose()

    async def __aenter__(self) -> QueueConsumer:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    async def _auth(self) -> dict[str, str]:
        if self._token is None:
            self._token = await self._secrets.get(SECRET_QUEUE_API_TOKEN)
        return {"Authorization": f"Bearer {self._token}"}

    async def _post(self, url: str, body: dict[str, Any]) -> dict[str, Any]:
        """POST to the Queues API; reload the API token once on 401/403."""
        for attempt in range(2):
            resp = await self._client.post(url, json=body, headers=await self._auth())
            if resp.status_code in (401, 403) and attempt == 0:
                # Rotated in Key Vault? Drop the cached token and re-read it.
                self._token = None
                self._secrets.invalidate(SECRET_QUEUE_API_TOKEN)
                log.warning("queue_token_rejected_reloading", extra={"status": resp.status_code})
                continue
            resp.raise_for_status()
            payload: dict[str, Any] = resp.json()
            return payload
        raise AssertionError("unreachable")  # pragma: no cover

    async def pull(self) -> list[PulledMessage]:
        """Lease up to ``queue_pull_batch_size`` messages. Empty list if none."""
        body = {
            "visibility_timeout_ms": self._settings.queue_visibility_timeout_sec * 1000,
            "batch_size": self._settings.queue_pull_batch_size,
        }
        payload = await self._post(self._pull_url, body)
        if not payload.get("success", False):
            log.warning("queue_pull_unsuccessful", extra={"errors": payload.get("errors")})
            return []

        pulled: list[PulledMessage] = []
        poison_acks: list[dict[str, Any]] = []
        poison_retries: list[dict[str, Any]] = []
        for raw in (payload.get("result") or {}).get("messages") or []:
            lease_id = raw.get("lease_id") if isinstance(raw, dict) else None
            attempts = _attempts(raw)
            try:
                dispatch = _decode_message_body(raw.get("body"))
                if not lease_id:
                    raise ValueError("message has no lease_id")
                pulled.append(
                    PulledMessage(
                        lease_id=str(lease_id),
                        attempts=attempts,
                        message=JobDispatchMessage.model_validate(dispatch),
                    )
                )
            except Exception as exc:  # noqa: BLE001 - one bad message must not block the rest
                drop = attempts >= self._settings.queue_poison_max_attempts
                log.error(
                    "queue_message_poison",
                    extra={
                        "lease_id": lease_id,
                        "message_id": raw.get("id") if isinstance(raw, dict) else None,
                        "attempts": attempts,
                        "action": "drop" if drop else "delay",
                        "error": str(exc)[:500],
                    },
                )
                if not lease_id:
                    continue  # nothing we can ack; the lease will lapse
                if drop:
                    poison_acks.append({"lease_id": lease_id})
                else:
                    poison_retries.append(
                        {
                            "lease_id": lease_id,
                            "delay_seconds": self._settings.queue_poison_retry_delay_sec,
                        }
                    )
        if poison_acks or poison_retries:
            await self._ack_retry(acks=poison_acks, retries=poison_retries)
        return pulled

    async def ack(self, lease_ids: list[str]) -> bool:
        """Delete successfully-processed messages. Never raises."""
        if not lease_ids:
            return True
        return await self._ack_retry(acks=[{"lease_id": lid} for lid in lease_ids], retries=[])

    async def retry(self, lease_id: str, delay_seconds: int = 0) -> bool:
        """Release a message back to the queue, optionally after a delay.

        Never raises. The delay is clamped to Cloudflare's 12 h maximum.
        """
        delay = max(0, min(int(delay_seconds), 43_200))
        return await self._ack_retry(
            acks=[], retries=[{"lease_id": lease_id, "delay_seconds": delay}]
        )

    async def _ack_retry(
        self, *, acks: list[dict[str, Any]], retries: list[dict[str, Any]]
    ) -> bool:
        try:
            payload = await self._post(self._ack_url, {"acks": acks, "retries": retries})
        except (httpx.HTTPError, ValueError) as exc:
            log.error(
                "queue_ack_failed",
                extra={"acks": len(acks), "retries": len(retries), "error": str(exc)[:300]},
            )
            return False
        if not payload.get("success", True):
            log.warning(
                "queue_ack_unsuccessful",
                extra={"errors": payload.get("errors"), "acks": len(acks)},
            )
            return False
        return True


def _attempts(raw: Any) -> int:
    try:
        return max(1, int(raw.get("attempts", 1)))
    except (AttributeError, TypeError, ValueError):
        return 1


def _decode_message_body(body: Any) -> dict[str, Any]:
    """Normalise a pulled message body into a dict.

    Cloudflare may return the body as a JSON object, a JSON string, or a
    base64-encoded string depending on how the producer serialised it. Handle
    all three so we interoperate with the Worker regardless of content-type.
    """
    if isinstance(body, dict):
        return body
    if isinstance(body, str):
        # Try plain JSON first.
        try:
            parsed = json.loads(body)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, TypeError):
            pass
        # Fall back to base64-wrapped JSON.
        try:
            decoded = base64.b64decode(body, validate=True)
            parsed = json.loads(decoded)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, TypeError, binascii.Error) as exc:
            raise ValueError(f"unrecognised message body encoding: {exc}") from exc
    raise ValueError(f"unsupported message body type: {type(body).__name__}")
