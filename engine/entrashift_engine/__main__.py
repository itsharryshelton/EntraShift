"""Bootstrap: ``python -m entrashift_engine`` and the ``entrashift-engine``
console script both land here.

Runs the async engine loop with graceful KeyboardInterrupt handling (the SIGINT
fallback for Windows dev boxes; on Linux the signal handlers in ``worker`` take
over).
"""

from __future__ import annotations

import asyncio
import contextlib

from .worker import run_engine


def main() -> None:
    # Graceful: the signal handler already asked the loop to stop.
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(run_engine())


if __name__ == "__main__":
    main()
