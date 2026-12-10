"""Aggregate figures for an unlocked Owner, from one read-only SQLite snapshot."""

from contextlib import closing
from datetime import date, datetime, time, timedelta, timezone
import json
import re
import sqlite3
from statistics import median
from urllib.parse import parse_qs
from zoneinfo import ZoneInfo

from safety_intake import MEMBER_REPORT_KIND, URGENT


UK = ZoneInfo("Europe/London")
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-5][0-9])"
)


def _micros(moment):
    delta = moment - EPOCH
    return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds


def _record_time(value):
    # Keep the exact instant across timezone offsets and sub-second boundaries.
    # Incomplete and invalid historical timestamps are not inferred.
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        return None
    try:
        return _micros(datetime.fromisoformat(value))
    except (ValueError, OverflowError):
        return None


def _range(query, today):
    try:
        selection = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=2, errors="strict")
        if not selection:
            return today - timedelta(days=7), today - timedelta(days=1)
        if set(selection) != {"from", "to"} or any(len(values) != 1 or not DATE.fullmatch(values[0])
                                                   for values in selection.values()):
            raise ValueError
        first, last = (date.fromisoformat(selection[key][0]) for key in ("from", "to"))
    except ValueError:
        raise ValueError("Choose a start and end date in YYYY-MM-DD format.") from None
    if not first <= last <= today or (last - first).days >= 90:
        raise ValueError("Choose up to 90 days ending on or before today in the UK.")
    return first, last


class _MedianMinutes:
    def __init__(self):
        self.durations = []

    def step(self, micros):
        if micros is not None:
            self.durations.append(micros)

    def finalize(self):
        return round(median(self.durations) / 60_000_000, 2) if self.durations else None


def _safety(db, bounds):
    return db.execute("""
        WITH intake AS MATERIALIZED (
            SELECT id,report_time(created_at) AS created,report_time(due_at) AS due,
                   status IN ('received','reviewing') AS is_open,
                   kind IN (SELECT value FROM json_each(:urgencies)) AS is_urgent
            FROM safety_intake WHERE id NOT GLOB 'drill_*' AND kind<>'rota-drill'
        ),
        events AS (
            SELECT e.case_id,
                   MIN(report_time(e.created_at)) FILTER (
                       WHERE e.status='acknowledged' AND i.is_urgent) AS ack_time,
                   MIN(report_time(e.created_at)) FILTER (
                       WHERE e.status IN ('closed','remove')) AS closed_time
            FROM safety_intake_events e JOIN intake i ON i.id=e.case_id
            WHERE e.status IN ('acknowledged','closed','remove') AND e.actor<>''
              AND report_time(e.created_at) BETWEEN i.created AND :as_of
            GROUP BY e.case_id
        ),
        cases AS MATERIALIZED (
            SELECT i.created,i.due,i.is_open,i.is_urgent,e.ack_time,e.closed_time
            FROM intake i LEFT JOIN events e ON e.case_id=i.id
            UNION ALL
            SELECT report_time(r.created_at),NULL,r.status='open',
                   r.reason IN (SELECT value FROM json_each(:legacy_urgencies)),NULL,
                   CASE WHEN r.status IN ('reviewed','dismissed') THEN report_time(r.resolved_at) END
            FROM member_reports r WHERE NOT EXISTS (
                SELECT 1 FROM safety_intake_member_reports m WHERE m.report_id=r.report_id
            )
        )
        SELECT
            COUNT(*) FILTER (WHERE created>=:start AND created<:end) AS received,
            COUNT(*) FILTER (WHERE closed_time>=:start AND closed_time<:end
                              AND closed_time BETWEEN created AND :as_of) AS closed,
            COUNT(*) FILTER (WHERE created>=:start AND created<:end AND is_urgent) AS urgent,
            COUNT(*) FILTER (WHERE created>=:start AND created<:end AND ack_time IS NOT NULL) AS acknowledged,
            median_minutes(ack_time-created) FILTER (
                WHERE created>=:start AND created<:end AND ack_time IS NOT NULL) AS acknowledgement_minutes,
            COUNT(*) FILTER (WHERE is_open) AS open,
            COUNT(*) FILTER (WHERE is_open AND is_urgent AND ack_time IS NULL) AS unacknowledged,
            COUNT(*) FILTER (WHERE is_open AND due>=created AND due<:as_of) AS past_deadline
        FROM cases WHERE created<=:as_of
    """, {
        **bounds,
        "urgencies": json.dumps(sorted(URGENT)),
        "legacy_urgencies": json.dumps(sorted(reason for reason, kind in MEMBER_REPORT_KIND.items() if kind in URGENT)),
    }).fetchone()


def _appeals(db, bounds):
    return db.execute("""
        WITH recorded AS MATERIALIZED (
            SELECT status,report_time(created_at) AS created,report_time(resolved_at) AS resolved
            FROM appeals WHERE appeal_id<>'ap1'
        ),
        valid AS (
            SELECT *,resolved>=:start AND resolved<:end
                AND resolved BETWEEN created AND :as_of AS resolved_in_range
            FROM recorded WHERE created<=:as_of
        )
        SELECT
            COUNT(*) FILTER (WHERE created>=:start AND created<:end) AS received,
            COUNT(*) FILTER (WHERE status='upheld' AND resolved_in_range) AS upheld,
            COUNT(*) FILTER (WHERE status='overturned' AND resolved_in_range) AS overturned,
            COUNT(*) FILTER (WHERE status='corrected' AND resolved_in_range) AS corrected,
            COUNT(*) FILTER (WHERE status='pending') AS pending
        FROM valid
    """, bounds).fetchone()


def _deletions(db, bounds):
    return db.execute("""
        WITH recorded AS MATERIALIZED (
            SELECT state,report_time(requested_at) AS created,report_time(due_at) AS due,
                report_time(resolved_at) AS resolved
            FROM account_deletion_requests
        ),
        valid AS (
            SELECT *,resolved>=:start AND resolved<:end
                AND resolved BETWEEN created AND :as_of AS resolved_in_range
            FROM recorded WHERE created<=:as_of
        )
        SELECT
            COUNT(*) FILTER (WHERE created>=:start AND created<:end) AS received,
            COUNT(*) FILTER (WHERE state='completed' AND resolved_in_range) AS completed,
            COUNT(*) FILTER (WHERE state='cancelled' AND resolved_in_range) AS cancelled,
            COUNT(*) FILTER (WHERE state='pending') AS pending,
            COUNT(*) FILTER (WHERE state='pending' AND due>=created AND due<:as_of) AS overdue
        FROM valid
    """, bounds).fetchone()


def _metric(label, value, unit="count"):
    return {"label": label, "value": value, "unit": unit}


class OwnerWeeklyReport:
    def __init__(self, platform, owner_access, *, clock=None):
        self.database = platform.db_path
        self.owner_access = owner_access
        self.clock = clock if clock is not None else lambda: datetime.now(timezone.utc)

    def view(self, session, query):
        with closing(sqlite3.connect(self.database.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            if not self.owner_access.status_in_transaction(db, session, invalidate=False)["unlocked"]:
                raise PermissionError("Unlock Owner controls to view the weekly report.")
            as_of = self.clock().astimezone(timezone.utc)
            first, last = _range(query, as_of.astimezone(UK).date())
            bounds = {
                "start": _micros(datetime.combine(first, time.min, UK)),
                "end": _micros(datetime.combine(last + timedelta(days=1), time.min, UK)),
                "as_of": _micros(as_of),
            }
            db.create_function("report_time", 1, _record_time, deterministic=True)
            db.create_aggregate("median_minutes", 1, _MedianMinutes)
            safety, appeals, deletion = _safety(db, bounds), _appeals(db, bounds), _deletions(db, bounds)

        return {
            "from": first.isoformat(), "to": last.isoformat(), "timeZone": UK.key, "asOf": as_of.isoformat(),
            "groups": [
                {"id": "safety", "label": "Safety", "metrics": [
                    _metric("Safety cases received", safety["received"]),
                    _metric("Safety cases closed", safety["closed"]),
                    _metric("Urgent safety cases received", safety["urgent"]),
                    _metric("Urgent cases acknowledged", safety["acknowledged"]),
                    _metric("Median time to acknowledge urgent cases received", safety["acknowledgement_minutes"], "minutes"),
                ]},
                {"id": "appeals", "label": "Appeals", "metrics": [
                    _metric("Appeals received", appeals["received"]),
                    _metric("Appeals upheld", appeals["upheld"]),
                    _metric("Appeals overturned", appeals["overturned"]),
                    _metric("Appeals corrected", appeals["corrected"]),
                ]},
                {"id": "deletion", "label": "Account deletion", "metrics": [
                    _metric("Deletion requests received", deletion["received"]),
                    _metric("Deletion requests completed", deletion["completed"]),
                    _metric("Deletion requests cancelled", deletion["cancelled"]),
                ]},
                {"id": "workload", "label": "Workload now", "metrics": [
                    _metric("Open safety cases", safety["open"]),
                    _metric("Open urgent cases awaiting acknowledgement", safety["unacknowledged"]),
                    _metric("Safety cases past a recorded deadline", safety["past_deadline"]),
                    _metric("Pending appeals", appeals["pending"]),
                    _metric("Pending deletion requests", deletion["pending"]),
                    _metric("Overdue deletion requests", deletion["overdue"]),
                ]},
            ],
        }
