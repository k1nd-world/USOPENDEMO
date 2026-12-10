"""Private scheduled publishing with the same signed moderation gate as Publish."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
import re
from threading import Event, Thread
import uuid

from platform_store import _public_profile


REQUEST = re.compile(r"[a-z0-9-]{16,60}")
IDENTITY = re.compile(r"sch_[a-f0-9]{32}")
LOG = logging.getLogger(__name__)


class ScheduledPosts:
    def __init__(self, platform, evidence, check_current_rules, *, clock=None):
        self.platform = platform
        self.evidence = evidence
        self.check_current_rules = check_current_rules
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.stop_event = Event()
        self.worker = None
        with closing(platform.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS scheduled_posts (
                    schedule_id TEXT PRIMARY KEY, request_id TEXT NOT NULL,
                    user_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    receipt_id TEXT NOT NULL UNIQUE REFERENCES decisions(receipt_id),
                    status TEXT NOT NULL, content_hash TEXT NOT NULL,
                    preview TEXT NOT NULL, payload_json TEXT, due_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL, post_id TEXT, failure TEXT,
                    UNIQUE(user_id, request_id)
                );
                CREATE INDEX IF NOT EXISTS scheduled_posts_due ON scheduled_posts(status,due_at);
                CREATE INDEX IF NOT EXISTS scheduled_posts_user ON scheduled_posts(user_id,due_at);
            """)

    @staticmethod
    def _actor(db, user_id, *, personal=False):
        row = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (user_id,)).fetchone()
        user = _public_profile(row) if row else {}
        if not user.get("canPost") or (personal and user.get("personalProfile") is not True):
            raise PermissionError("This account does not have publishing access.")
        return user

    def _time(self, value, now):
        if not isinstance(value, str) or not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})", value
        ):
            raise ValueError("Choose a date and time for your post.")
        due = datetime.fromisoformat(value).astimezone(timezone.utc)
        if not now < due <= now + timedelta(days=90):
            raise ValueError("Choose a future time within the next 90 days.")
        return due.isoformat()

    @staticmethod
    def _item(row):
        return {"id": row["schedule_id"], "status": row["status"], "preview": row["preview"],
                "publishAt": row["due_at"], "updatedAt": row["updated_at"], "postId": row["post_id"],
                "failure": row["failure"]}

    def _publish(self, db, user, payload, *, allow_legacy_media=False):
        ledger = self.evidence.record_publication(payload, db=db)
        post = self.platform.create_publication(ledger["publicationId"], payload["receiptId"], user, "post",
                                                payload["text"], payload["metadata"], db=db, allow_legacy_media=allow_legacy_media)
        return ledger, post

    def commit_now(self, user, payload):
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM scheduled_posts WHERE receipt_id=?", (payload.get("receiptId"),)).fetchone():
                raise ValueError("This post has a separate scheduled entry. Manage it under Scheduled posts.")
            actor = self._actor(db, user["id"])
            return self._publish(db, actor, payload)

    def schedule(self, user, payload):
        now = self.clock()
        options = payload.get("schedule")
        if not isinstance(options, dict) or set(options) != {"at", "requestId"}:
            raise ValueError("Choose a date and time for your post.")
        request = options["requestId"]
        if not isinstance(request, str) or not REQUEST.fullmatch(request):
            raise ValueError("Start scheduling again from your draft.")
        metadata = payload["metadata"]
        immutable = {field: metadata.get(field) for field in ("sport", "imageUrl", "imageAlt", "photoKey")}
        digest = hashlib.sha256(json.dumps([payload["text"], immutable], sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        saved_payload = {field: payload[field] for field in ("userId", "contentType", "receiptId", "signature", "text")}
        saved_payload["metadata"] = {**immutable, "moderationStatus": "rewritten" if metadata.get("moderationStatus") == "rewritten" else "clean"}
        saved_payload["preparedMediaRequired"] = True
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            actor = self._actor(db, user["id"], personal=True)
            self.evidence.validate_publication(db, saved_payload)
            already = db.execute("SELECT * FROM scheduled_posts WHERE user_id=? AND request_id=?",
                                 (actor["id"], request)).fetchone()
            if already:
                if not already["content_hash"] == digest:
                    raise ValueError("That scheduling request already saved a different post. Check Scheduled posts.")
                return self._item(already)
            due = self._time(options["at"], now)
            receipt_id = payload["receiptId"]
            if (db.execute("SELECT 1 FROM publications WHERE receipt_id=?", (receipt_id,)).fetchone()
                    or db.execute("SELECT 1 FROM scheduled_posts WHERE receipt_id=?", (receipt_id,)).fetchone()):
                raise ValueError("This moderation check is already linked to a post.")
            if db.execute("SELECT COUNT(*) FROM scheduled_posts WHERE user_id=? AND status='scheduled'", (actor["id"],)).fetchone()[0] >= 20:
                raise ValueError("You can keep up to 20 scheduled posts. Cancel an existing one before adding another.")
            schedule_id = "sch_" + uuid.uuid4().hex
            db.execute("""INSERT INTO scheduled_posts
                (schedule_id,request_id,user_id,receipt_id,status,content_hash,preview,payload_json,due_at,updated_at)
                VALUES (?,?,?,?,'scheduled',?,?,?,?,?)""",
                (schedule_id, request, actor["id"], receipt_id, digest, payload["text"][:200],
                 json.dumps(saved_payload, ensure_ascii=False), due, now.isoformat()))
            return self._item(db.execute("SELECT * FROM scheduled_posts WHERE schedule_id=?", (schedule_id,)).fetchone())

    def mine(self, user):
        if user.get("personalProfile") is not True:
            raise PermissionError("Sign in with a personal profile to view scheduled posts.")
        with closing(self.platform.connect()) as db:
            return [self._item(row) for row in db.execute("""SELECT schedule_id,status,preview,due_at,updated_at,post_id,failure
                FROM scheduled_posts WHERE user_id=? ORDER BY (status='scheduled') DESC,
                CASE WHEN status='scheduled' THEN due_at END, updated_at DESC LIMIT 50""", (user["id"],))]

    def update(self, user, payload):
        if not isinstance(payload, dict):
            raise ValueError("Choose a scheduled post.")
        identity, action = payload.get("id"), payload.get("action")
        if (not isinstance(identity, str) or not IDENTITY.fullmatch(identity)
                or action not in ("cancel", "reschedule")):
            raise ValueError("Choose a scheduled post and action.")
        now = self.clock()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM scheduled_posts WHERE schedule_id=? AND user_id=?",
                             (identity, user["id"])).fetchone()
            if not row:
                raise ValueError("This scheduled post is unavailable.")
            if action == "cancel" and row["status"] == "cancelled":
                return self._item(row)
            if row["status"] != "scheduled":
                raise ValueError("This post is no longer scheduled. Refresh to see its status.")
            if action == "cancel":
                db.execute("""UPDATE scheduled_posts SET status='cancelled', payload_json=NULL, updated_at=?
                    WHERE schedule_id=?""", (now.isoformat(), identity))
            else:
                self._actor(db, user["id"], personal=True)
                due = self._time(payload.get("at"), now)
                db.execute("UPDATE scheduled_posts SET due_at=?,updated_at=? WHERE schedule_id=?",
                           (due, now.isoformat(), identity))
            return self._item(db.execute("SELECT * FROM scheduled_posts WHERE schedule_id=?", (identity,)).fetchone())

    def start(self):
        if not self.worker:
            self.stop_event.clear()
            self.worker = Thread(target=self._run, name="scheduled-posts", daemon=True)
            self.worker.start()

    def stop(self):
        if self.worker:
            self.stop_event.set()
            self.worker.join(timeout=5)
            self.worker = None

    def _run(self):
        while not self.stop_event.wait(5):
            try:
                self.publish_due()
            except Exception as error:
                LOG.error("Scheduled publishing worker could not finish its check (%s)", type(error).__name__)

    def publish_due(self):
        now = self.clock().isoformat()
        with closing(self.platform.connect()) as db:
            pending = db.execute("""SELECT schedule_id FROM scheduled_posts WHERE status='scheduled' AND due_at<=?
                ORDER BY due_at,schedule_id LIMIT 8""", (now,)).fetchall()
        for row in pending:
            self._release(row["schedule_id"], now)

    def _release(self, identity, now):
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM scheduled_posts WHERE schedule_id=? AND status='scheduled' AND due_at<=?",
                             (identity, now)).fetchone()
            if not row:
                return
            db.execute("SAVEPOINT scheduled_publish")
            try:
                payload = json.loads(row["payload_json"])
                user = self._actor(db, row["user_id"], personal=True)
                self.check_current_rules(payload["text"], payload["metadata"].get("imageAlt") or "")
                # Older rows have already accepted their original signed attachment.
                _, post = self._publish(db, user, payload, allow_legacy_media=payload.get("preparedMediaRequired") is not True)
            except (ValueError, PermissionError):
                db.execute("ROLLBACK TO scheduled_publish")
                db.execute("""UPDATE scheduled_posts SET status='failed',payload_json=NULL,updated_at=?,
                    failure='The account or content needs a fresh publishing check. Review it before trying again.'
                    WHERE schedule_id=?""", (now, identity))
            else:
                db.execute("""UPDATE scheduled_posts SET status='published',payload_json=NULL,updated_at=?,post_id=?
                    WHERE schedule_id=?""", (now, post["id"], identity))
            db.execute("RELEASE scheduled_publish")
