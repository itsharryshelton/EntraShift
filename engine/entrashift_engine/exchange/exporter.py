"""Mailbox export — ``POST /admin/exchange/mailboxes/{id}/exportItems``.

Exports mailbox items as full-fidelity opaque streams, **max 20 items per
call** (Graph hard limit — SoW §1.2). Each item comes back as base64 ``data``
plus its ``itemId`` / ``changeKey``. Per-item errors are returned inline in the
200 response (not as a request-level failure), so a bad item never aborts the
batch — the caller records it via skip-and-log.
"""

from __future__ import annotations

from dataclasses import dataclass

from ..contracts import TenantRole
from ..graph.client import GraphClient
from ..logging_setup import get_logger

log = get_logger("exchange.exporter")

# Graph hard cap on items per exportItems call.
MAX_EXPORT_BATCH = 20


@dataclass(slots=True)
class ExportedItem:
    """A successfully exported item's opaque stream."""

    item_id: str
    change_key: str | None
    data: str  # base64 opaque stream — treated as message content, never logged


@dataclass(slots=True)
class ExportItemError:
    """A per-item export failure returned inline in the 200 response."""

    item_id: str
    code: str
    message: str


@dataclass(slots=True)
class ExportResult:
    exported: list[ExportedItem]
    errors: list[ExportItemError]


class MailboxExporter:
    """Exports batches of items from a source mailbox."""

    def __init__(self, graph: GraphClient, source_tenant_id: str) -> None:
        self._graph = graph
        self._tenant_id = source_tenant_id

    async def export_items(
        self, mailbox_id: str, item_ids: list[str]
    ) -> ExportResult:
        """Export up to 20 items. Caller must pre-chunk to ``MAX_EXPORT_BATCH``."""
        if not item_ids:
            return ExportResult(exported=[], errors=[])
        if len(item_ids) > MAX_EXPORT_BATCH:
            raise ValueError(
                f"exportItems accepts at most {MAX_EXPORT_BATCH} items "
                f"(got {len(item_ids)}) — chunk before calling"
            )

        resp = await self._graph.request(
            "POST",
            f"/admin/exchange/mailboxes/{mailbox_id}/exportItems",
            role=TenantRole.SOURCE,
            tenant_id=self._tenant_id,
            json_body={"itemIds": item_ids},
        )
        body = resp.json()

        exported: list[ExportedItem] = []
        errors: list[ExportItemError] = []
        seen: set[str] = set()
        for entry in body.get("value", []):
            item_id = entry.get("itemId") or entry.get("ItemId") or "<unknown>"
            seen.add(item_id)
            err = entry.get("error") or entry.get("Error")
            if err:
                if not isinstance(err, dict):
                    err = {"message": str(err)}
                errors.append(
                    ExportItemError(
                        item_id=item_id,
                        code=str(err.get("code") or "ExportItemError"),
                        message=str(err.get("message") or ""),
                    )
                )
                continue
            data = entry.get("data") or entry.get("Data")
            if not data or item_id == "<unknown>":
                errors.append(
                    ExportItemError(
                        item_id=item_id,
                        code="EmptyExportStream",
                        message="export returned no data stream",
                    )
                )
                continue
            exported.append(
                ExportedItem(
                    item_id=item_id,
                    change_key=entry.get("changeKey") or entry.get("ChangeKey"),
                    data=data,
                )
            )
        # An item the response silently left out must not be counted as done.
        for missing in [i for i in item_ids if i not in seen]:
            errors.append(
                ExportItemError(
                    item_id=missing,
                    code="ExportItemMissing",
                    message="exportItems response did not include this item",
                )
            )

        log.debug(
            "exchange_export_batch",
            extra={
                "mailbox_id": mailbox_id,
                "requested": len(item_ids),
                "exported": len(exported),
                "errors": len(errors),
            },
        )
        return ExportResult(exported=exported, errors=errors)


def chunk_item_ids(item_ids: list[str], size: int = MAX_EXPORT_BATCH) -> list[list[str]]:
    """Split item ids into export-sized chunks (never larger than the Graph cap,
    never smaller than 1 whatever the configured batch size says)."""
    size = max(1, min(size, MAX_EXPORT_BATCH))
    return [item_ids[i : i + size] for i in range(0, len(item_ids), size)]
