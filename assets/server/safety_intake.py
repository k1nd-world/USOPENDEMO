"""Private intake for public content reports and safety complaints."""
import hashlib
import hmac
import re
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit


KINDS = {"community-standards", "illegal", "child-safety", "intimate-image", "complaint", "intimate-complaint"}
URGENT = {"intimate-image", "intimate-complaint"}
REFERENCE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
CONTENT_ID = re.compile(r"[A-Za-z0-9_.-]{1,160}")
EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")


class SafetyIntakeLimited(ValueError):
    pass


class DuplicateSafetyIntake(ValueError):
    pass


class SafetyIntake:
    def __init__(self, platform, evidence):
        self.platform, self.secret, self.lock = platform, evidence.secret, evidence.lock
        with self.lock, platform.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS safety_intake (
                    id TEXT PRIMARY KEY, reference_hash TEXT NOT NULL UNIQUE,
                    kind TEXT NOT NULL, link TEXT NOT NULL, details TEXT NOT NULL, contact TEXT NOT NULL,
                    standing TEXT NOT NULL, good_faith INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'received', reply TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, due_at TEXT
                );
                CREATE INDEX IF NOT EXISTS safety_intake_queue ON safety_intake(status, due_at, created_at);
                CREATE TABLE IF NOT EXISTS safety_intake_events (
                    case_id TEXT NOT NULL REFERENCES safety_intake(id), actor TEXT NOT NULL,
                    status TEXT NOT NULL, reply TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS safety_intake_limits (
                    bucket TEXT PRIMARY KEY, expires_at TEXT NOT NULL, count INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS safety_intake_duplicates (
                    fingerprint TEXT PRIMARY KEY, expires_at TEXT NOT NULL
                );
            """)

    def digest(self, namespace, value):
        return hmac.new(self.secret, f"safety-intake:{namespace}:{value}".encode(), hashlib.sha256).hexdigest()

    def reference_hash(self, value):
        if not isinstance(value, str) or not REFERENCE.fullmatch(value):
            raise ValueError("Enter your full private reference.")
        return self.digest("reference", value)

    @staticmethod
    def public_status(row):
        return {"kind":row["kind"], "status":row["status"], "createdAt":row["created_at"],
                "updatedAt":row["updated_at"], "reply":row["reply"]}

    @staticmethod
    def content_link(value):
        if not value:
            return ""
        if not isinstance(value, str) or len(value) > 500 or re.search(r"[\\\x00-\x20\x7f]", value):
            raise ValueError("Enter a link to the content on K1ND.WORLD.")
        parsed = urlsplit(value)
        if parsed.netloc or parsed.scheme or not re.fullmatch(r"/[A-Za-z0-9_./-]*", parsed.path):
            raise ValueError("Enter a link to the content on K1ND.WORLD.")
        return value

    def submit(self, payload, requester):
        if not isinstance(payload, dict):
            raise ValueError("Fill in the safety form.")
        ref = payload.get("reference")
        key = self.reference_hash(ref)
        kind = payload.get("kind")
        if not isinstance(kind, str) or kind not in KINDS:
            raise ValueError("Choose what you want to report or complain about.")
        link = self.content_link(payload.get("link", ""))
        details, contact = payload.get("details", ""), payload.get("contact", "")
        if not isinstance(details, str) or not 12 <= len(details.strip()) <= 1600:
            raise ValueError("Describe what happened in 12–1,600 characters.")
        if not isinstance(contact, str) or len(contact.strip()) > 160 or (contact.strip() and not EMAIL.fullmatch(contact.strip())):
            raise ValueError("Enter a valid email address for private follow-up.")
        standing, good_faith = "", False
        if kind == "intimate-image":
            standing = payload.get("standing")
            good_faith = payload.get("goodFaith") is True
            if standing not in ("depicted", "representative") or not good_faith or not contact.strip():
                raise ValueError("Confirm who you are reporting for, confirm your declaration and add a contact email.")
        now = datetime.now(timezone.utc)
        created = now.isoformat()
        details, contact = details.strip(), contact.strip()
        values = (kind, link, details, contact, standing, int(good_faith))
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            saved = db.execute("SELECT * FROM safety_intake WHERE reference_hash=?", (key,)).fetchone()
            if saved:
                if tuple(saved[field] for field in ("kind", "link", "details", "contact", "standing", "good_faith")) != values:
                    raise ValueError("This reference has already been used. Check its status before sending a new report.")
                return self.public_status(saved), False
            self.check_abuse_controls(db, requester, now, kind, link, details, contact)
            db.execute("""INSERT INTO safety_intake
                (id,reference_hash,kind,link,details,contact,standing,good_faith,created_at,updated_at,due_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                ("safety_" + uuid.uuid4().hex, key, *values, created, created,
                 (now + timedelta(hours=48)).isoformat() if kind == "intimate-image" else None))
            return {"kind":kind, "status":"received", "createdAt":created, "updatedAt":created, "reply":""}, True

    def check_abuse_controls(self, db, requester, now, kind, link, details, contact):
        hour = now.replace(minute=0, second=0, microsecond=0)
        scope = requester + "|" + hour.isoformat()
        expiry = (hour + timedelta(hours=1)).isoformat()
        target = self._target(link)
        address = "|".join(part or "" for part in target) if target else link
        # Short-lived keyed fingerprints avoid collecting a guest's identity or
        # suppressing distinct reports submitted from a shared connection.
        fingerprint = self.digest("duplicate", "\n".join((scope, kind, address, " ".join(details.casefold().split()), contact.lower())))
        db.execute("DELETE FROM safety_intake_duplicates WHERE expires_at<=?", (now.isoformat(),))
        if db.execute("SELECT 1 FROM safety_intake_duplicates WHERE fingerprint=?", (fingerprint,)).fetchone():
            raise DuplicateSafetyIntake("A matching request was recently received from this connection. Use your private reference to check its status.")
        db.execute("DELETE FROM safety_intake_limits WHERE expires_at<=?", (now.isoformat(),))
        urgent = kind in URGENT
        buckets = [(self.digest("rate", scope + ("|urgent" if urgent else "|standard")), 15)]
        if target and not urgent:
            buckets.append((self.digest("target-rate", scope + "|" + address), 3))
        for bucket, limit in buckets:
            current = db.execute("SELECT count FROM safety_intake_limits WHERE bucket=?", (bucket,)).fetchone()
            if current and current["count"] >= limit:
                raise SafetyIntakeLimited("Too many requests were sent from this connection. Try again later.")
            db.execute("""INSERT INTO safety_intake_limits(bucket,expires_at,count) VALUES(?,?,1)
                ON CONFLICT(bucket) DO UPDATE SET count=count+1""", (bucket, expiry))
        db.execute("INSERT INTO safety_intake_duplicates(fingerprint,expires_at) VALUES(?,?)", (fingerprint, expiry))

    def status(self, reference):
        key = self.reference_hash(reference)
        with self.lock, self.platform.connect() as db:
            row = db.execute("SELECT * FROM safety_intake WHERE reference_hash=?", (key,)).fetchone()
            return self.public_status(row) if row else None

    @staticmethod
    def _staff(actor):
        if actor.get("role") != "admin":
            raise PermissionError("Moderator permission is required.")

    def inbox(self, actor):
        self._staff(actor)
        with self.lock, self.platform.connect() as db:
            rows = db.execute("""SELECT id,kind,link,details,contact,standing,status,reply,created_at,updated_at,due_at
                FROM safety_intake WHERE status<>'closed'
                ORDER BY CASE WHEN kind IN ('intimate-image','intimate-complaint') THEN 0 ELSE 1 END, created_at LIMIT 100""")
            return [{**dict(row), "canRemove": bool(self._target(row["link"]))} for row in rows]

    @staticmethod
    def _target(link):
        parsed = urlsplit(link)
        if parsed.path not in ("/", "/feed"):
            return None
        query = parse_qs(parsed.query, keep_blank_values=True)
        posts, replies = query.get("post", []), query.get("reply", [])
        if len(posts) != 1 or not CONTENT_ID.fullmatch(posts[0]):
            return None
        if "reply" in query and (len(replies) != 1 or not CONTENT_ID.fullmatch(replies[0])):
            return None
        return posts[0], replies[0] if replies else None

    def _remove_content(self, db, row):
        target = self._target(row["link"])
        if not target:
            raise ValueError("A direct post or reply link is required for a takedown here.")
        post_id, reply_id = target
        if reply_id:
            found = db.execute("SELECT 1 FROM platform_comments WHERE content_id=? AND post_id=?",
                               (reply_id, post_id)).fetchone()
            if not found:
                raise ValueError("The reported reply could not be found on that post.")
            db.execute("UPDATE platform_comments SET moderation_status='removed' WHERE content_id=?", (reply_id,))
        else:
            found = db.execute("SELECT image_url FROM platform_posts WHERE content_id=?", (post_id,)).fetchone()
            if not found:
                raise ValueError("The reported post could not be found.")
            if row["kind"] == "intimate-image" and (found["image_url"] or "").startswith("data:image/"):
                db.execute("""UPDATE platform_posts SET moderation_status='removed',revision=revision+1
                    WHERE image_url=? AND moderation_status<>'removed'""", (found["image_url"],))
            else:
                db.execute("""UPDATE platform_posts SET moderation_status='removed',revision=revision+1
                    WHERE content_id=? AND moderation_status<>'removed'""", (post_id,))
            db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")

    def resolve(self, actor, payload, classify):
        self._staff(actor)
        if not isinstance(payload, dict):
            raise ValueError("Choose a safety case and outcome.")
        case_id, action, reply = payload.get("id"), payload.get("status"), payload.get("reply")
        if not isinstance(case_id, str) or action not in ("reviewing", "closed", "remove") or not isinstance(reply, str) or not 12 <= len(reply.strip()) <= 600:
            raise ValueError("Choose an outcome and write a reply of 12–600 characters.")
        status = "closed" if action == "remove" else action
        reply = reply.strip()
        if classify(reply).get("outcome") != "clean":
            raise ValueError("Use a reply without private evidence or restricted wording.")
        now = datetime.now(timezone.utc).isoformat()
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM safety_intake WHERE id=?", (case_id,)).fetchone()
            if not row:
                raise ValueError("Safety case not found.")
            if row["status"] == "closed":
                previous = db.execute("SELECT status,reply FROM safety_intake_events WHERE case_id=? ORDER BY rowid DESC LIMIT 1",
                                      (case_id,)).fetchone()
                if previous and (previous["status"], previous["reply"]) == (action, reply):
                    return self.public_status(row)
                raise ValueError("This safety case already has a final response.")
            if row["status"] == status and row["reply"] == reply:
                return self.public_status(row)
            if action == "remove":
                self._remove_content(db, row)
            db.execute("UPDATE safety_intake SET status=?,reply=?,updated_at=? WHERE id=?", (status, reply, now, case_id))
            db.execute("INSERT INTO safety_intake_events(case_id,actor,status,reply,created_at) VALUES(?,?,?,?,?)",
                       (case_id, actor["id"], action, reply, now))
            return self.public_status(db.execute("SELECT * FROM safety_intake WHERE id=?", (case_id,)).fetchone())
