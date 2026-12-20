"""Local item ledger: which source item became which destination item.

A small SQLite database on the VM's disk (``<state_dir>/ledger.sqlite3``)
recording, per job run, ``source id -> (destination id, version)`` for every
item and folder the engine has written to the destination. It is the engine's
memory of its own writes and makes three things possible that the D1
checkpoint alone cannot do (a checkpoint holding every item id would blow the
D1 row size and be re-sent every 30 s):

* **Exact resume.** After a crash mid-folder (Exchange) or mid-drive
  (OneDrive) the engine re-reads the folder / delta page it was on and skips
  every item the ledger already has, instead of importing it a second time.
  Exchange imports are not idempotent, so this is what prevents duplicates.
* **Delta updates.** An item changed at the source is written over the copy
  the engine made (Exchange ``Mode=update`` needs the *destination* item id;
  OneDrive updates the destination item in place). An unchanged item
  (same changeKey / cTag) is skipped.
* **Deletion replay.** A source deletion seen on a delta pass can be mapped
  to the destination copy (OneDrive, opt-in).

The ledger is a cache of facts, not the source of truth. If it is lost (VM
rebuilt) the engine degrades gracefully: OneDrive writes are idempotent by
path, and Exchange falls back to the checkpoint's page cursor, accepting at
most one checkpoint interval of duplicates on resume.

The ledger holds item ids and version tags only: no content, no credentials.

Scope: one scope per job run (``<job id>:<run id>``). A re-issued full job
starts with an empty checkpoint, gets a new run id and so a fresh scope.
Delta passes keep the run id (the checkpoint is preserved) and therefore see
the mappings made by the full pass. Old scopes are pruned after
``ledger_retention_days``.
"""

from __future__ import annotations

import os
import sqlite3
import time
from dataclasses import dataclass

from .logging_setup import get_logger

log = get_logger("ledger")

# Kinds of mapping kept in the ledger.
EXCHANGE_ITEM = "exchange_item"
ONEDRIVE_ITEM = "onedrive_item"
ONEDRIVE_FOLDER = "onedrive_folder"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
    scope      TEXT NOT NULL,
    kind       TEXT NOT NULL,
    src_id     TEXT NOT NULL,
    dest_id    TEXT NOT NULL,
    version    TEXT,
    path       TEXT,
    updated_at REAL NOT NULL,
    PRIMARY KEY (scope, kind, src_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS items_scope_updated ON items (scope, updated_at);
"""


@dataclass(frozen=True, slots=True)
class LedgerEntry:
    """A recorded source -> destination mapping."""

    dest_id: str
    version: str | None
    # Free-form location hint owned by the migrator (e.g. OneDrive keeps the
    # destination folder path here for path-length remediation).
    path: str | None = None


class ItemLedger:
    """SQLite-backed source -> destination item map.

    Calls are synchronous: each is a local indexed lookup or single-row write
    (well under a millisecond with WAL), far cheaper than the Graph call it
    accompanies, so running them on the event loop is fine.
    """

    def __init__(self, path: str) -> None:
        self._path = path
        # autocommit: every put is durable on its own, so a crash right after
        # an import still remembers it (the whole point of the ledger).
        self._db = sqlite3.connect(path, isolation_level=None)
        if path != ":memory:":
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=NORMAL")
        self._db.executescript(_SCHEMA)

    @classmethod
    def open_in(cls, state_dir: str) -> ItemLedger:
        os.makedirs(state_dir, exist_ok=True)
        return cls(os.path.join(state_dir, "ledger.sqlite3"))

    def close(self) -> None:
        self._db.close()

    def get(self, scope: str, kind: str, src_id: str) -> LedgerEntry | None:
        row = self._db.execute(
            "SELECT dest_id, version, path FROM items WHERE scope = ? AND kind = ? AND src_id = ?",
            (scope, kind, src_id),
        ).fetchone()
        return LedgerEntry(dest_id=row[0], version=row[1], path=row[2]) if row else None

    def put(
        self,
        scope: str,
        kind: str,
        src_id: str,
        dest_id: str,
        version: str | None = None,
        path: str | None = None,
    ) -> None:
        self._db.execute(
            "INSERT INTO items (scope, kind, src_id, dest_id, version, path, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT (scope, kind, src_id) DO UPDATE SET "
            "dest_id = excluded.dest_id, version = excluded.version, "
            "path = excluded.path, updated_at = excluded.updated_at",
            (scope, kind, src_id, dest_id, version, path, time.time()),
        )

    def delete(self, scope: str, kind: str, src_id: str) -> LedgerEntry | None:
        """Remove a mapping, returning what it pointed at (if anything)."""
        entry = self.get(scope, kind, src_id)
        if entry is not None:
            self._db.execute(
                "DELETE FROM items WHERE scope = ? AND kind = ? AND src_id = ?",
                (scope, kind, src_id),
            )
        return entry

    def count(self, scope: str, kind: str | None = None) -> int:
        if kind is None:
            row = self._db.execute("SELECT COUNT(*) FROM items WHERE scope = ?", (scope,))
        else:
            row = self._db.execute(
                "SELECT COUNT(*) FROM items WHERE scope = ? AND kind = ?", (scope, kind)
            )
        return int(row.fetchone()[0])

    def prune(self, older_than_sec: float) -> int:
        """Delete every scope whose newest write is older than the cutoff."""
        cutoff = time.time() - older_than_sec
        cur = self._db.execute(
            "DELETE FROM items WHERE scope IN "
            "(SELECT scope FROM items GROUP BY scope HAVING MAX(updated_at) < ?)",
            (cutoff,),
        )
        removed = cur.rowcount if cur.rowcount is not None else 0
        if removed:
            log.info("ledger_pruned", extra={"rows": removed})
        return removed
