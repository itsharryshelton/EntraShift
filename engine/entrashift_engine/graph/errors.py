"""Typed Graph errors mapped to the distinct job failure statuses.

SoW Phase 4 requires that ``auth_expired``, ``permission_revoked`` and
``quota_exceeded`` surface as *distinct* job statuses with remediation hints.
Each error class below carries the ``JobStatus`` it maps to so the worker can
set the right terminal status without re-inspecting HTTP codes.

Two properties drive the retry policy elsewhere in the engine:

* ``job_fatal``: auth / permission / quota problems. Retrying the item will
  not help and the whole job must stop with the distinct status.
* ``transient``: server-side or network failures (5xx, 408, no status). Worth
  retrying the item, and worth re-queueing the job rather than failing it.
"""

from __future__ import annotations

from ..contracts import JobStatus

# Graph / Exchange / OneDrive codes meaning "your delta / sync token is no
# longer valid: start the enumeration again from scratch". Compared lower-case.
_SYNC_STATE_CODES = frozenset(
    {
        "syncstatenotfound",
        "syncstateinvalid",
        "resyncrequired",
        "resyncchangesapplydifferenceswithlocal",
        "resyncchangesuploaddifferenceswithlocal",
        "errorinvalidsyncstatedata",
        "invaliddeltatoken",
        "invalidsynctoken",
    }
)


class StopRequested(Exception):
    """Raised from a wait (backoff, Retry-After) when the engine is shutting
    down, so long sleeps never hold up a graceful SIGTERM stop."""


class GraphError(Exception):
    """Base for all Graph failures. Maps to the generic ``failed`` status."""

    job_status: JobStatus = JobStatus.FAILED
    job_fatal: bool = False

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        graph_code: str | None = None,
        detail: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.graph_code = graph_code
        self.detail = detail or message

    @property
    def error_class(self) -> str:
        """Short, log-safe classifier (e.g. for ``job.error_class``)."""
        return self.graph_code or type(self).__name__

    @property
    def transient(self) -> bool:
        """True for failures that may succeed on a later attempt."""
        if self.job_fatal:
            return False
        return self.status_code is None or self.status_code >= 500 or self.status_code == 408

    @property
    def is_not_found(self) -> bool:
        return self.status_code == 404

    @property
    def is_sync_state_invalid(self) -> bool:
        """True when a delta link / skip token has expired (410 Gone or one of
        the documented ``syncStateNotFound``-style codes)."""
        code = (self.graph_code or "").lower()
        return self.status_code == 410 or code in _SYNC_STATE_CODES


class AuthExpired(GraphError):
    """401 / invalid or expired token. The client re-fetches a token once; if
    it still fails this is surfaced so the engineer can re-consent / re-connect."""

    job_status = JobStatus.AUTH_EXPIRED
    job_fatal = True


class PermissionRevoked(GraphError):
    """403 / insufficient privileges: admin consent revoked or scope missing."""

    job_status = JobStatus.PERMISSION_REVOKED
    job_fatal = True


class QuotaExceeded(GraphError):
    """Mailbox/drive quota or storage limit hit (e.g. 507, quota Graph codes)."""

    job_status = JobStatus.QUOTA_EXCEEDED
    job_fatal = True


class ThrottledError(GraphError):
    """429 / 503 (or a network failure) that outlasted the client's retry
    budget, or a ``Retry-After`` too long to wait in-process. The worker
    re-queues the job with a delay instead of failing it or its items."""

    def __init__(
        self,
        message: str,
        *,
        retry_after: float | None = None,
        status_code: int | None = None,
        graph_code: str | None = None,
        detail: str | None = None,
    ) -> None:
        super().__init__(message, status_code=status_code, graph_code=graph_code, detail=detail)
        self.retry_after = retry_after

    @property
    def transient(self) -> bool:
        return True


class ItemFailedError(GraphError):
    """A single item failed in a way the migrator detected itself (source
    changed mid-copy, path too long, ...). Recorded via skip-and-log, never
    job-fatal, and not retried."""

    def __init__(self, message: str, *, graph_code: str, detail: str | None = None) -> None:
        super().__init__(message, graph_code=graph_code, detail=detail)

    @property
    def transient(self) -> bool:
        return False


def classify_graph_error(
    status_code: int, graph_code: str | None, message: str, detail: str | None
) -> GraphError:
    """Map an HTTP status + Graph error code onto a typed error.

    Ordering matters: check specific Graph codes before broad HTTP families.
    """
    code = (graph_code or "").lower()

    # Quota / storage: can appear as 403, 413, or 507 depending on API.
    if status_code == 507 or "quota" in code or "storageexceeded" in code:
        return QuotaExceeded(message, status_code=status_code, graph_code=graph_code, detail=detail)

    if status_code == 401 or code in {
        "invalidauthenticationtoken",
        "unauthenticated",
        "tokenexpired",
    }:
        return AuthExpired(message, status_code=status_code, graph_code=graph_code, detail=detail)

    if status_code == 403 or code in {
        "accessdenied",
        "authorizationrequestdenied",
        "insufficientprivileges",
        "erroraccessdenied",
    }:
        return PermissionRevoked(
            message, status_code=status_code, graph_code=graph_code, detail=detail
        )

    return GraphError(message, status_code=status_code, graph_code=graph_code, detail=detail)
