"""Item ledger persistence and OneDrive name/path remediation."""

from __future__ import annotations

import os
import time
from typing import Any

import pytest

from entrashift_engine.ledger import EXCHANGE_ITEM, ONEDRIVE_ITEM, ItemLedger
from entrashift_engine.onedrive.naming import (
    MAX_PATH_LEN,
    MAX_SEGMENT_LEN,
    fit_to_path,
    remediate_name,
    truncate_name,
)


def test_ledger_round_trip_survives_reopen(tmp_path: Any) -> None:
    path = str(tmp_path / "l.sqlite3")
    ledger = ItemLedger(path)
    ledger.put("s1", EXCHANGE_ITEM, "src", "dst", "ck1")
    ledger.put("s1", EXCHANGE_ITEM, "src", "dst2", "ck2", path="p")  # upsert
    ledger.close()

    reopened = ItemLedger(path)
    entry = reopened.get("s1", EXCHANGE_ITEM, "src")
    assert entry is not None and entry.dest_id == "dst2" and entry.version == "ck2"
    assert entry.path == "p"
    assert reopened.get("s1", ONEDRIVE_ITEM, "src") is None  # kinds are separate
    assert reopened.get("s2", EXCHANGE_ITEM, "src") is None  # scopes are separate
    assert reopened.count("s1") == 1
    assert reopened.delete("s1", EXCHANGE_ITEM, "src") is not None
    assert reopened.count("s1") == 0
    reopened.close()


def test_ledger_prune_drops_only_stale_scopes(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    ledger = ItemLedger(":memory:")
    now = time.time()
    monkeypatch.setattr("entrashift_engine.ledger.time.time", lambda: now - 1000)
    ledger.put("old", EXCHANGE_ITEM, "a", "b")
    monkeypatch.setattr("entrashift_engine.ledger.time.time", lambda: now)
    ledger.put("new", EXCHANGE_ITEM, "a", "b")
    assert ledger.prune(older_than_sec=500) == 1
    assert ledger.count("old") == 0 and ledger.count("new") == 1


def test_ledger_open_in_creates_state_dir(tmp_path: Any) -> None:
    ledger = ItemLedger.open_in(str(tmp_path / "nested" / "state"))
    ledger.close()
    assert os.path.exists(tmp_path / "nested" / "state" / "ledger.sqlite3")


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("report.docx", "report.docx"),
        ('a:b*c?"d<e>f|g\\h.txt', "a_b_c__d_e_f_g_h.txt"),
        ("  spaced  ", "spaced"),
        ("ends with dot.", "ends with dot"),
        ("CON", "_CON"),
        ("con.txt", "_con.txt"),
        ("LPT9.log", "_LPT9.log"),
        ("COM10.txt", "COM10.txt"),  # only COM0-9 are reserved
        (".lock", "_.lock"),
        ("desktop.ini", "_desktop.ini"),
        ("~$budget.xlsx", "_$budget.xlsx"),
        ("my_vti_file", "my_vti-file"),
        ("tab\there", "tab_here"),
        ("100% #1 & co.txt", "100% #1 & co.txt"),  # legal in OneDrive
        ("...", "fallback"),
    ],
)
def test_remediate_name(raw: str, expected: str) -> None:
    assert remediate_name(raw, fallback="fallback") == expected


def test_remediate_truncates_long_names_keeping_extension() -> None:
    name = "x" * 300 + ".pdf"
    out = remediate_name(name, fallback="f")
    assert len(out) == MAX_SEGMENT_LEN and out.endswith(".pdf")


def test_truncate_name_without_extension() -> None:
    assert truncate_name("abcdef", 3) == "abc"
    assert truncate_name("archive.tar.gz", 10) == "archive.gz"


def test_fit_to_path() -> None:
    parent = "p" * 300
    assert fit_to_path(parent, "short.txt") == "short.txt"
    fitted = fit_to_path(parent, "n" * 200 + ".docx")
    assert fitted is not None and fitted.endswith(".docx")
    assert len(parent) + 1 + len(fitted) == MAX_PATH_LEN
    assert fit_to_path("q" * (MAX_PATH_LEN - 5), "file.txt") is None
