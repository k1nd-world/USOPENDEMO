"""Authenticated member appeals and reports; no browser fixtures enter staff queues."""
import uuid

from evidence_store import now_iso
from member_notifications import record_decision_notification


REPORT_REASONS = {"Personal abuse", "Hate or discrimination", "Threat or safety concern", "Spam or off-topic"}
APPEAL_OUTCOMES = {"warning": "warning", "block": "block", "review": "review_required"}
CORRECTED_CATEGORIES = {"context_error", "quotation_or_report", "language_ambiguity", "target_resolution", "policy_gap"}


class MemberSafetyStore:
    def __init__(self, platform, evidence):
        self.platform, self.evidence, self.lock = platform, evidence, evidence.lock
        self.safety_intake = None
        with self.lock, platform.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS appeal_author_reasons (
                    appeal_id TEXT PRIMARY KEY REFERENCES appeals(appeal_id),
                    reason TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS member_reports (
                    report_id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    target_type TEXT NOT NULL CHECK(target_type IN ('post','comment')), target_id TEXT NOT NULL,
                    reason TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','reviewed','dismissed')),
                    created_at TEXT NOT NULL, resolved_at TEXT, resolved_by TEXT, resolution_reason TEXT,
                    UNIQUE(reporter_id,target_type,target_id)
                );
                CREATE INDEX IF NOT EXISTS idx_member_reports_queue ON member_reports(status,created_at);
                CREATE INDEX IF NOT EXISTS idx_member_reports_owner ON member_reports(reporter_id,created_at DESC);
            """)

    @staticmethod
    def _owner(user):
        if not isinstance(user, dict) or not user.get("id") or user.get("id") == "u_guest":
            raise PermissionError("Sign in to use your safety history.")
        return user["id"]

    def _admin(self, user):
        self._owner(user)
        if user.get("role") != "admin":
            raise PermissionError("Moderator permission is required.")

    @staticmethod
    def _appeal(row):
        value = dict(row)
        return {"id": value["appeal_id"], "appealId": value["appeal_id"], "userId": value["user_id"],
                "receiptId": value["receipt_id"], "moderationEventId": value["local_event_id"],
                "statement": value["statement"], "status": value["status"], "createdAt": value["created_at"],
                "resolvedAt": value["resolved_at"], "durableStatus": "stored",
                "reason": value.get("author_reason") or ("A moderator recorded this outcome before author-facing reasons were available." if value["status"] != "pending" else None),
                "contentType": value.get("content_type"), "originalCategory": value.get("category")}

    @staticmethod
    def _appeal_query():
        return """SELECT a.*,r.reason AS author_reason,d.content_type,d.category,d.final_outcome
            FROM appeals a LEFT JOIN appeal_author_reasons r ON r.appeal_id=a.appeal_id
            LEFT JOIN decisions d ON d.receipt_id=a.receipt_id"""

    def appeal_history(self, user):
        owner = self._owner(user)
        with self.lock, self.platform.connect() as db:
            appeals = [self._appeal(row) for row in db.execute(self._appeal_query() +
                " WHERE a.user_id=? AND a.appeal_id!='ap1' ORDER BY a.created_at DESC", (owner,))]
            decisions = [{"id": "server_" + row["receipt_id"], "receiptId": row["receipt_id"], "userId": owner,
                          "contentType": row["content_type"], "eventType": APPEAL_OUTCOMES[row["final_outcome"]],
                          "category": row["category"], "createdAt": row["created_at"],
                          "context": {"category": row["category"], "serverReceipt": {"id": row["receipt_id"]}}}
                for row in db.execute("""SELECT receipt_id,content_type,final_outcome,category,created_at
                    FROM decisions WHERE user_id=? AND final_outcome IN ('warning','block','review')
                    AND content_type IN ('post','comment') ORDER BY created_at DESC""", (owner,))]
        return {"appeals": appeals, "decisions": decisions}

    def appeal_queue(self, admin):
        self._admin(admin)
        with self.lock, self.platform.connect() as db:
            return [dict(self._appeal(row), diagnosticReason=row["reason"])
                for row in db.execute(self._appeal_query().replace("d.final_outcome", "d.final_outcome,d.reason") +
                    " WHERE a.status='pending' AND a.appeal_id!='ap1' ORDER BY a.created_at")]

    def submit_appeal(self, user, payload):
        owner = self._owner(user)
        if not isinstance(payload, dict):
            raise ValueError("Provide an appeal decision and statement.")
        appeal_id = str(payload.get("appealId") or "").strip()
        statement = payload.get("statement")
        if not appeal_id.startswith("ap_") or len(appeal_id) > 120:
            raise ValueError("A valid appeal identity is required.")
        if not isinstance(statement, str) or not 12 <= len(statement.strip()) <= 600:
            raise ValueError("Use 12–600 characters to explain the context.")
        bound = {"appealId": appeal_id, "receiptId": payload.get("receiptId") or None,
                 "localEventId": payload.get("localEventId") or None, "userId": owner, "statement": statement.strip()}
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT * FROM appeals WHERE appeal_id=?", (appeal_id,)).fetchone()
            if existing:
                if existing["user_id"] != owner:
                    raise PermissionError("This appeal belongs to another account.")
                if any(existing[key] != bound[name] for key, name in (("receipt_id", "receiptId"), ("local_event_id", "localEventId"), ("statement", "statement"))):
                    raise ValueError("A saved appeal cannot be changed during delivery retry.")
                # Existing genuine server history is retained, including legacy receipt-less rows.
                return self._receipt(existing, True)
            receipt = db.execute("SELECT * FROM decisions WHERE receipt_id=?", (bound["receiptId"],)).fetchone()
            if not receipt or receipt["user_id"] != owner:
                raise PermissionError("Choose one of your server-recorded moderation decisions.")
            if receipt["content_type"] not in {"post", "comment"} or receipt["final_outcome"] not in APPEAL_OUTCOMES:
                raise ValueError("This decision is not available for appeal.")
            if db.execute("SELECT 1 FROM appeals WHERE user_id=? AND receipt_id=? AND appeal_id!='ap1'", (owner, bound["receiptId"])).fetchone():
                raise ValueError("This decision already has an appeal. Refresh your appeal history.")
            created = now_iso()
            db.execute("""INSERT INTO appeals(appeal_id,receipt_id,local_event_id,user_id,statement,status,created_at)
                VALUES (?,?,?,?,?,'pending',?)""", (appeal_id, bound["receiptId"], bound["localEventId"], owner, bound["statement"], created))
            row = db.execute("SELECT * FROM appeals WHERE appeal_id=?", (appeal_id,)).fetchone()
            return self._receipt(row, False)

    @staticmethod
    def _receipt(row, replay):
        return {"appealId": row["appeal_id"], "status": row["status"], "createdAt": row["created_at"],
                "resolvedAt": row["resolved_at"], "resolvedBy": row["resolved_by"], "idempotent": replay}

    @staticmethod
    def _safe_reason(value, classify):
        if not isinstance(value, str) or not 12 <= len(value.strip()) <= 600:
            raise ValueError("Write an author-facing reason of 12–600 characters.")
        reason = value.strip()
        if classify(reason).get("outcome") != "clean":
            raise ValueError("Use a safe reason without restricted wording or private evidence.")
        return reason

    def adjudicate(self, admin, payload, classify):
        self._admin(admin)
        if not isinstance(payload, dict):
            raise ValueError("Provide an appeal outcome and reason.")
        decision = payload.get("decision")
        if not isinstance(decision, str) or decision not in {"upheld", "overturned", "corrected"}:
            raise ValueError("Choose an appeal outcome.")
        reason = self._safe_reason(payload.get("notes"), classify)
        category = payload.get("correctedCategory") if decision == "corrected" else None
        if category is not None and (not isinstance(category, str) or category not in CORRECTED_CATEGORIES):
            raise ValueError("Choose a supported corrected category.")
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            appeal = db.execute("SELECT * FROM appeals WHERE appeal_id=? AND appeal_id!='ap1'", (payload.get("appealId"),)).fetchone()
            if not appeal:
                raise ValueError("Appeal not found.")
            previous = db.execute("SELECT * FROM adjudications WHERE appeal_id=? ORDER BY created_at DESC LIMIT 1", (appeal["appeal_id"],)).fetchone()
            if appeal["status"] != "pending":
                if previous and (previous["decision"], previous["notes"], previous["corrected_category"]) == (decision, reason, category):
                    return {"adjudicationId": previous["adjudication_id"], "createdAt": previous["created_at"], "idempotent": True}
                raise ValueError("This appeal already has a final decision. Refresh the queue.")
            created, identifier = now_iso(), "adj_" + uuid.uuid4().hex
            db.execute("""INSERT INTO adjudications(adjudication_id,appeal_id,moderator_id,decision,corrected_category,notes,created_at)
                VALUES (?,?,?,?,?,?,?)""", (identifier, appeal["appeal_id"], admin["id"], decision, category, reason, created))
            db.execute("UPDATE appeals SET status=?,resolved_at=?,resolved_by=? WHERE appeal_id=?", (decision, created, admin["id"], appeal["appeal_id"]))
            db.execute("INSERT INTO appeal_author_reasons(appeal_id,reason,created_at) VALUES (?,?,?)", (appeal["appeal_id"], reason, created))
            record_decision_notification(db, appeal["user_id"], admin["id"], "appeal", appeal["appeal_id"], decision, created_at=created)
        return {"adjudicationId": identifier, "createdAt": created, "idempotent": False}

    @staticmethod
    def _report(row):
        return {"id": row["report_id"], "reporterId": row["reporter_id"], "targetType": row["target_type"],
                "targetId": row["target_id"], "reason": row["reason"], "status": row["status"],
                "createdAt": row["created_at"], "resolvedAt": row["resolved_at"],
                "resolutionReason": row["resolution_reason"], "source": "server"}

    def reports_for(self, user):
        owner = self._owner(user)
        with self.lock, self.platform.connect() as db:
            return [self._report(row) for row in db.execute("SELECT * FROM member_reports WHERE reporter_id=? ORDER BY created_at DESC", (owner,))]

    def submit_report(self, user, payload):
        owner = self._owner(user)
        if not isinstance(payload, dict):
            raise ValueError("Choose a feed post or comment and a report reason.")
        kind, target, reason = payload.get("targetType"), payload.get("targetId"), payload.get("reason")
        if not isinstance(kind, str) or kind not in {"post", "comment"} or not isinstance(target, str) or not 1 <= len(target) <= 120 or not isinstance(reason, str) or reason not in REPORT_REASONS:
            raise ValueError("Choose a feed post or comment and a supported report reason.")
        table = "platform_posts" if kind == "post" else "platform_comments"
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT * FROM member_reports WHERE reporter_id=? AND target_type=? AND target_id=?", (owner, kind, target)).fetchone()
            if existing:
                return {"report": self._report(existing), "alreadyReported": True}
            row = db.execute("SELECT * FROM " + table + " WHERE content_id=?", (target,)).fetchone()
            if not row or row["moderation_status"] == "removed":
                raise ValueError("This contribution is no longer available to report.")
            if kind == "comment":
                hidden = db.execute("""WITH RECURSIVE ancestors(content_id,parent_id,moderation_status) AS (
                    SELECT content_id,parent_id,moderation_status FROM platform_comments WHERE content_id=?
                    UNION ALL SELECT c.content_id,c.parent_id,c.moderation_status FROM platform_comments c
                    JOIN ancestors a ON c.content_id=a.parent_id)
                    SELECT 1 FROM ancestors WHERE moderation_status='removed' LIMIT 1""", (target,)).fetchone()
                post = db.execute("SELECT moderation_status FROM platform_posts WHERE content_id=?", (row["post_id"],)).fetchone()
                if hidden or not post or post["moderation_status"] == "removed":
                    raise ValueError("This contribution is no longer available to report.")
            identifier, created = "report_" + uuid.uuid4().hex, now_iso()
            db.execute("""INSERT INTO member_reports(report_id,reporter_id,target_type,target_id,reason,status,created_at)
                VALUES (?,?,?,?,?,'open',?)""", (identifier, owner, kind, target, reason, created))
            if self.safety_intake:
                self.safety_intake.record_member_report(db, identifier, owner, reason, row["post_id"] if kind == "comment" else target,
                                                      target if kind == "comment" else None)
            report = db.execute("SELECT * FROM member_reports WHERE report_id=?", (identifier,)).fetchone()
            return {"report": self._report(report), "alreadyReported": False}

    def report_queue(self, admin):
        self._admin(admin)
        with self.lock, self.platform.connect() as db:
            result = []
            for row in db.execute("SELECT * FROM member_reports WHERE status='open' ORDER BY created_at"):
                table = "platform_posts" if row["target_type"] == "post" else "platform_comments"
                content = db.execute("SELECT * FROM " + table + " WHERE content_id=?", (row["target_id"],)).fetchone()
                item = self._report(row)
                item["content"] = dict(content) if content else None
                if self.safety_intake:
                    item["linkedSafetyCase"] = bool(db.execute("SELECT 1 FROM safety_intake_member_reports WHERE report_id=?",
                                                              (row["report_id"],)).fetchone())
                item["url"] = ("/feed?post=" + (content["content_id"] if row["target_type"] == "post" else content["post_id"]) +
                    ("&reply=" + content["content_id"] if row["target_type"] == "comment" else "")) if content else None
                result.append(item)
            return result

    def resolve_report(self, admin, payload, classify):
        self._admin(admin)
        if not isinstance(payload, dict):
            raise ValueError("Provide a report outcome and reason.")
        status = payload.get("status")
        if not isinstance(status, str) or status not in {"reviewed", "dismissed"}:
            raise ValueError("Choose Reviewed or Dismissed.")
        reason = self._safe_reason(payload.get("reason"), classify)
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM member_reports WHERE report_id=?", (payload.get("reportId"),)).fetchone()
            if not row:
                raise ValueError("Report not found.")
            if row["status"] != "open":
                if (row["status"], row["resolution_reason"]) == (status, reason):
                    return {"report": self._report(row), "idempotent": True}
                raise ValueError("This report already has a decision. Refresh the inbox.")
            now = now_iso()
            if self.safety_intake:
                self.safety_intake.finish_member_report(db, row["report_id"], admin["id"], reason, now)
            db.execute("UPDATE member_reports SET status=?,resolved_at=?,resolved_by=?,resolution_reason=? WHERE report_id=?", (status, now, admin["id"], reason, row["report_id"]))
            row = db.execute("SELECT * FROM member_reports WHERE report_id=?", (row["report_id"],)).fetchone()
            return {"report": self._report(row), "idempotent": False}
