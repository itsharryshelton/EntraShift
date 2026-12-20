"""OneDrive / SharePoint name and path remediation (pure functions).

Microsoft's restrictions for OneDrive for Business / SharePoint Online:

* Characters ``" * : < > ? / \\ |`` are not allowed (control characters are
  not either).
* Names cannot start or end with a space, and cannot end with a period.
* Reserved names: ``.lock``, ``CON``, ``PRN``, ``AUX``, ``NUL``,
  ``COM0``-``COM9``, ``LPT0``-``LPT9`` (with or without an extension),
  ``desktop.ini``. ``_vti_`` cannot appear anywhere in a name, and a file
  name cannot start with ``~$``.
* The whole decoded path, including the file name, cannot exceed 400
  characters. Paths here are relative to the drive root, so a margin is
  kept for the library prefix (``Documents/``).

Remediation is deterministic, so a re-run maps a source item to the same
destination name. Every change is logged per item by the caller.
"""

from __future__ import annotations

import re

# Invalid characters, plus ASCII control characters.
_INVALID_CHARS = re.compile(r'["*:<>?/\\|\x00-\x1f\x7f]')
_RESERVED_STEMS = frozenset(
    {"CON", "PRN", "AUX", "NUL"} | {f"COM{i}" for i in range(10)} | {f"LPT{i}" for i in range(10)}
)
_RESERVED_NAMES = frozenset({".lock", "desktop.ini"})

# Per-segment cap and whole-path cap (relative to the drive root, with a
# margin under the documented 400 for the library prefix).
MAX_SEGMENT_LEN = 255
MAX_PATH_LEN = 380
# An extension longer than this is treated as part of the stem when truncating.
_MAX_EXT_LEN = 16


def _split_ext(name: str) -> tuple[str, str]:
    dot = name.rfind(".")
    if dot <= 0 or len(name) - dot > _MAX_EXT_LEN:
        return name, ""
    return name[:dot], name[dot:]


def truncate_name(name: str, max_len: int) -> str:
    """Shorten ``name`` to ``max_len`` characters, keeping the extension."""
    if len(name) <= max_len:
        return name
    stem, ext = _split_ext(name)
    if len(ext) >= max_len:
        return name[:max_len]
    return stem[: max_len - len(ext)].rstrip(" .") + ext


def remediate_name(name: str, fallback: str) -> str:
    """Return a OneDrive-legal version of ``name`` (unchanged if already legal).

    ``fallback`` is used when nothing usable is left (e.g. a name made only of
    spaces and periods).
    """
    out = _INVALID_CHARS.sub("_", name)
    out = out.replace("_vti_", "_vti-")
    if out.startswith("~$"):
        out = "_" + out[1:]
    out = out.strip(" ").rstrip(". ")
    stem, _ext = _split_ext(out)
    if stem.upper() in _RESERVED_STEMS or out.lower() in _RESERVED_NAMES:
        out = "_" + out
    if not out:
        out = fallback
    return truncate_name(out, MAX_SEGMENT_LEN)


def join_path(parent: str, name: str) -> str:
    return f"{parent}/{name}" if parent else name


def fit_to_path(parent_path: str, name: str, max_path: int = MAX_PATH_LEN) -> str | None:
    """Shorten ``name`` so ``parent_path/name`` fits ``max_path``.

    Returns None when even a minimal name would not fit (the parent path is
    itself too long); the caller then skips the item with ``PathTooLong``.
    """
    budget = max_path - (len(parent_path) + 1 if parent_path else 0)
    if len(name) <= budget:
        return name
    _stem, ext = _split_ext(name)
    # Keep at least 8 characters of stem so the result is recognisable.
    if budget < 8 + len(ext):
        return None
    return truncate_name(name, budget)
