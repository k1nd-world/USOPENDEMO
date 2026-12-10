"""Preview or expire one bounded batch of de-linked deletion status receipts."""

from datetime import datetime, timedelta, timezone
import json
import re


COMPLETED_DAYS = 120
CANCELLED_DAYS = 30
MAX_BATCH = 100
MAX_PROTECTED_REQUESTS = 1000
_REQUEST_ID = re.compile(r"acd_[0-9a-f]{32}")


def _timestamp(value):
    try:
        timestamp = datetime.fromisoformat(value)
        return timestamp if timestamp.utcoffset() is not None else None
    except (OverflowError, TypeError, ValueError):
        return None


def receipt_expired(state, resolved_at, now):
    days = {"completed": COMPLETED_DAYS, "cancelled": CANCELLED_DAYS}.get(state)
    resolved = _timestamp(resolved_at)
    return bool(days and resolved and resolved <= now - timedelta(days=days))


def expire_resolved_deletion_receipts(db, *, now, protected_request_ids, apply=False, limit=MAX_BATCH):
    """Return aggregate results for a single batch.

    The caller supplies the current privacy/legal holds. An apply call requires
    an already locked write transaction with SQLite secure deletion enabled.
    This function does not commit and does not use the independent restore journal.
    """
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise ValueError("Use a timezone-aware retention review time.")
    if type(limit) is not int or not 1 <= limit <= MAX_BATCH or type(apply) is not bool:
        raise ValueError("Choose a valid receipt retention batch.")
    if not isinstance(protected_request_ids, (list, tuple, set, frozenset)) or len(protected_request_ids) > MAX_PROTECTED_REQUESTS:
        raise ValueError("Supply a bounded list of protected deletion requests.")
    if any(not isinstance(identifier, str) or not _REQUEST_ID.fullmatch(identifier) for identifier in protected_request_ids):
        raise ValueError("Use valid protected deletion request identifiers.")
    if apply and (not db.in_transaction or db.execute("PRAGMA secure_delete").fetchone()[0] != 1):
        raise RuntimeError("Receipt expiry requires a locked write transaction with secure deletion enabled.")

    now = now.astimezone(timezone.utc)
    cutoff = {"completed": now - timedelta(days=COMPLETED_DAYS), "cancelled": now - timedelta(days=CANCELLED_DAYS)}
    candidates = db.execute("""SELECT id,state,requested_at,resolved_at FROM account_deletion_requests
        WHERE user_id IS NULL
          AND (substr(resolved_at,-1)='Z' OR (substr(resolved_at,-6,1) IN ('+','-') AND substr(resolved_at,-3,1)=':'))
          AND julianday(requested_at) <= julianday(resolved_at)
          AND ((state='completed' AND julianday(resolved_at) <= julianday(?))
            OR (state='cancelled' AND julianday(resolved_at) <= julianday(?)))
          AND id NOT IN (SELECT value FROM json_each(?))
        ORDER BY julianday(resolved_at),id LIMIT ?""",
        (cutoff["completed"].isoformat(), cutoff["cancelled"].isoformat(),
         json.dumps(sorted(set(protected_request_ids))), limit + 1)).fetchall()

    counts = {"completed": 0, "cancelled": 0, "applied": apply, "batchLimited": len(candidates) > limit}
    for identifier, state, requested_at, resolved_at in candidates[:limit]:
        requested, resolved = _timestamp(requested_at), _timestamp(resolved_at)
        # The SQLite coarse filter bounds the result. Exact timestamps prevent
        # rounding at the expiry boundary from shortening the agreed window.
        if (not isinstance(identifier, str) or not _REQUEST_ID.fullmatch(identifier)
                or not requested or not resolved or not requested <= resolved <= cutoff[state]):
            continue
        if apply:
            counts[state] += db.execute("""DELETE FROM account_deletion_requests
                WHERE id=? AND user_id IS NULL AND state=? AND resolved_at=?""", (identifier, state, resolved_at)).rowcount
        else:
            counts[state] += 1
    return counts
