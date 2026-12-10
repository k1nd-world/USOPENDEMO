"""Private intake for public content reports and safety complaints."""
import hashlib
import hmac
import json
import re
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlencode, urlsplit

from member_notifications import record_decision_notification
from safety_copy_review import SafetyCopyReview

KINDS = {"community-standards", "illegal", "child-safety", "immediate-safety", "intimate-image", "complaint", "intimate-complaint"}
URGENT = {"child-safety", "immediate-safety", "intimate-image", "intimate-complaint"}
MEMBER_REPORT_KIND = {"Threat or safety concern": "immediate-safety"}
REFERENCE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
CONTENT_ID = re.compile(r"[A-Za-z0-9_.-]{1,160}")
REACTION_ID = re.compile(r"arena_msg_[0-9a-f]{32}")
PUBLIC_AVATAR_LINK = re.compile(r"/api/profile/avatars/([0-9a-f]{32})\.jpg")
CORRECTION_REPLY = "The safety team reviewed this removal and restored the contribution."
ORIGINAL_REPORT_ERROR = "We couldn’t link that complaint to the original report. Check the private reference or leave it blank to continue."
EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")


class SafetyIntakeLimited(ValueError):
    pass


class DuplicateSafetyIntake(ValueError):
    pass


class InvalidOriginalSafetyReference(ValueError):
    pass


class SafetyIntake:
    def __init__(self, platform, evidence, *, arena=None, alerts=None, owner_id=None):
        self.platform, self.secret, self.lock = platform, evidence.secret, evidence.lock
        self.arena, self.alerts, self.owner_id = arena, alerts, owner_id
        self.copy_review = SafetyCopyReview(platform, self.digest, self._set_visibility)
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
                CREATE TABLE IF NOT EXISTS safety_intake_member_reports (
                    case_id TEXT PRIMARY KEY REFERENCES safety_intake(id),
                    report_id TEXT NOT NULL UNIQUE REFERENCES member_reports(report_id)
                );
                CREATE TABLE IF NOT EXISTS dm_reports (
                    message_id TEXT NOT NULL REFERENCES dm_messages(id) ON DELETE CASCADE,
                    reporter TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    case_id TEXT NOT NULL UNIQUE REFERENCES safety_intake(id),
                    PRIMARY KEY(message_id,reporter)
                );
                CREATE TABLE IF NOT EXISTS safety_intake_complaints (
                    case_id TEXT PRIMARY KEY REFERENCES safety_intake(id),
                    original_case_id TEXT NOT NULL REFERENCES safety_intake(id),
                    CHECK (case_id <> original_case_id)
                );
                CREATE TABLE IF NOT EXISTS safety_intake_hidden (
                    user_id TEXT NOT NULL REFERENCES platform_users(user_id), link TEXT NOT NULL,
                    PRIMARY KEY(user_id, link)
                );
                CREATE TABLE IF NOT EXISTS safety_intake_holds (
                    target_type TEXT NOT NULL, target_id TEXT NOT NULL, case_id TEXT NOT NULL REFERENCES safety_intake(id),
                    original_status TEXT, PRIMARY KEY(target_type, target_id), UNIQUE(case_id)
                );
                CREATE TABLE IF NOT EXISTS safety_intake_removals (
                    case_id TEXT PRIMARY KEY REFERENCES safety_intake(id), target_type TEXT NOT NULL,
                    target_id TEXT NOT NULL, original_status TEXT NOT NULL, fingerprint TEXT NOT NULL,
                    removed_at TEXT NOT NULL, superseded_at TEXT, corrected_at TEXT
                );
                CREATE INDEX IF NOT EXISTS safety_intake_removal_target ON safety_intake_removals(target_type,target_id);
            """)
            self.copy_review.initialize(db)
        self.platform.reported_conversation_targets = self.reported_conversation_targets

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

    def submit(self, payload, requester, reporter=None):
        if not isinstance(payload, dict):
            raise ValueError("Fill in the safety form.")
        ref = payload.get("reference")
        key = self.reference_hash(ref)
        kind = payload.get("kind")
        if not isinstance(kind, str) or kind not in KINDS:
            raise ValueError("Choose what you want to report or complain about.")
        if "originalReference" in payload and kind != "intimate-complaint":
            raise ValueError("An original report reference is only for intimate image complaints.")
        original_ref = payload.get("originalReference", "")
        if not isinstance(original_ref, str):
            raise InvalidOriginalSafetyReference(ORIGINAL_REPORT_ERROR)
        original_ref = original_ref.strip().lower()
        if original_ref and (not REFERENCE.fullmatch(original_ref) or original_ref == ref):
            raise InvalidOriginalSafetyReference(ORIGINAL_REPORT_ERROR)
        link = self.content_link(payload.get("link", ""))
        if link and original_ref:
            raise ValueError("Leave the content link blank when you enter the original report’s reference.")
        target = self._target(link)
        if target and target[0] == "reaction":
            link = "/arena?" + urlencode({"reaction": target[1]})
        elif urlsplit(link).path == "/arena":
            link = "/arena"
        details, contact = payload.get("details", ""), payload.get("contact", "")
        if not isinstance(details, str) or not 12 <= len(details.strip()) <= 1600:
            raise ValueError("Describe what happened in 12–1,600 characters.")
        if not isinstance(contact, str) or len(contact.strip()) > 160 or (contact.strip() and not EMAIL.fullmatch(contact.strip())):
            raise ValueError("Enter a valid email address for private follow-up.")
        if original_ref and (original_ref in details.lower() or original_ref in contact.lower()):
            raise ValueError("Keep the original private reference in its own field.")
        standing, good_faith = "", False
        if kind == "intimate-image":
            standing = payload.get("standing")
            good_faith = payload.get("goodFaith") is True
            if standing not in ("depicted", "representative") or not good_faith or not contact.strip():
                raise ValueError("Confirm who you are reporting for, confirm your declaration and add a contact email.")
        now = datetime.now(timezone.utc)
        created = now.isoformat()
        details, contact = details.strip(), contact.strip()
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            original_id = None
            if original_ref:
                original = db.execute("""SELECT id,link FROM safety_intake
                    WHERE reference_hash=? AND kind='intimate-image'""", (self.reference_hash(original_ref),)).fetchone()
                if not original:
                    raise InvalidOriginalSafetyReference(ORIGINAL_REPORT_ERROR)
                original_id, link = original["id"], original["link"]
            values = (kind, link, details, contact, standing, int(good_faith))
            saved = db.execute("SELECT * FROM safety_intake WHERE reference_hash=?", (key,)).fetchone()
            if saved:
                relationship = db.execute("SELECT original_case_id FROM safety_intake_complaints WHERE case_id=?", (saved["id"],)).fetchone()
                if ((relationship["original_case_id"] if relationship else None) != original_id
                        or tuple(saved[field] for field in ("kind", "link", "details", "contact", "standing", "good_faith")) != values):
                    raise ValueError("This reference has already been used. Check its status before sending a new report.")
                return self.public_status(saved), False
            self.check_abuse_controls(db, requester, now, kind, link, details, contact, original_id=original_id)
            case_id = self._save_case(db, key, values, now)
            if original_id:
                db.execute("INSERT INTO safety_intake_complaints VALUES (?,?)", (case_id, original_id))
            if reporter and kind not in {"complaint", "intimate-complaint"} and target:
                db.execute("INSERT OR IGNORE INTO safety_intake_hidden VALUES (?,?)", (reporter, link))
            return {"kind":kind, "status":"received", "createdAt":created, "updatedAt":created, "reply":""}, True

    def _save_case(self, db, reference_hash, values, now):
        case_id, created = "safety_" + uuid.uuid4().hex, now.isoformat()
        kind = values[0]
        due = now + timedelta(hours=48) if kind == "intimate-image" else None
        db.execute("""INSERT INTO safety_intake
            (id,reference_hash,kind,link,details,contact,standing,good_faith,created_at,updated_at,due_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (case_id, reference_hash, *values, created, created, due.isoformat() if due else None))
        if self.owner_id:
            target = self._target(values[1])
            record_decision_notification(db, self.owner_id, "u_admin", "safety", case_id, "reported",
                                         content_kind=target[0] if target else None, created_at=created)
        if self.alerts and kind in URGENT:
            self.alerts.enqueue(db, case_id, now, due)
        return case_id

    def record_member_report(self, db, report_id, reporter, reason, post_id, comment_id):
        kind = MEMBER_REPORT_KIND.get(reason, "community-standards")
        params = {"post": post_id}
        if comment_id:
            params["reply"] = comment_id
        link = "/feed?" + urlencode(params)
        details = "Report reason selected: " + reason
        values = (kind, link, details, "", "", 0)
        now = datetime.now(timezone.utc)
        self.check_abuse_controls(db, "member:" + reporter, now, kind, link, details, "")
        case = self._save_case(db, self.digest("member-reference", report_id), values, now)
        db.execute("INSERT INTO safety_intake_member_reports VALUES (?,?)", (case, report_id))

    def finish_member_report(self, db, report_id, actor, reply, now):
        row = db.execute("""SELECT i.id FROM safety_intake_member_reports m JOIN safety_intake i ON i.id=m.case_id
            WHERE m.report_id=? AND i.status<>'closed'""", (report_id,)).fetchone()
        if not row:
            return
        case = row["id"]
        if db.execute("SELECT 1 FROM safety_intake_holds WHERE case_id=?", (case,)).fetchone():
            raise ValueError("Use Safety reports and complaints to finish this held case.")
        db.execute("UPDATE safety_intake SET status='closed',reply=?,updated_at=? WHERE id=?", (reply, now, case))
        db.execute("INSERT INTO safety_intake_events VALUES (?,?,'closed',?,?)", (case, actor, reply, now))
        if self.alerts:
            self.alerts.acknowledge(db, case, now)

    def hidden_links(self, reporter):
        if not reporter:
            return []
        with self.lock, self.platform.connect() as db:
            return [row[0] for row in db.execute("SELECT link FROM safety_intake_hidden WHERE user_id=?", (reporter,))]

    def reported_conversation_targets(self, db, reporter):
        targets = {tuple(row) for row in db.execute(
            "SELECT target_type,target_id FROM member_reports WHERE reporter_id=?", (reporter,))}
        for row in db.execute("SELECT link FROM safety_intake_hidden WHERE user_id=?", (reporter,)):
            target = self._target(row["link"])
            if target and target[0] in {"post", "comment"}:
                targets.add(target[:2])
        return targets

    def check_abuse_controls(self, db, requester, now, kind, link, details, contact, *, original_id=None):
        hour = now.replace(minute=0, second=0, microsecond=0)
        scope = requester + "|" + hour.isoformat()
        expiry = (hour + timedelta(hours=1)).isoformat()
        target = self._target(link)
        address = "|".join(part or "" for part in target) if target else link
        # Short-lived keyed fingerprints avoid collecting a guest's identity or
        # suppressing distinct reports submitted from a shared connection.
        fields = (scope, kind, address, " ".join(details.casefold().split()), contact.lower())
        if original_id:
            fields += (original_id,)
        fingerprint = self.digest("duplicate", "\n".join(fields))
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

    def copy_reviews(self, actor):
        self._staff(actor)
        return self.copy_review.cases()

    def scan_copies(self, actor, case_id):
        self._staff(actor)
        return self.copy_review.scan(case_id)

    def decide_copy(self, actor, payload):
        self._staff(actor)
        if not isinstance(payload, dict) or set(payload) != {"caseId", "candidate", "decision", "reason"}:
            raise ValueError("Choose a candidate and record a private decision.")
        return self.copy_review.decide(actor, payload)

    def inbox(self, actor):
        self._staff(actor)
        with self.lock, self.platform.connect() as db:
            priority = ",".join("?" for _ in URGENT)
            rows = db.execute(f"""SELECT i.id,i.kind,i.link,i.details,i.contact,i.standing,i.status,i.reply,
                i.created_at,i.updated_at,i.due_at, o.status AS original_status,
                o.created_at AS original_created_at, o.due_at AS original_due_at, o.reply AS original_reply
                FROM safety_intake i
                LEFT JOIN safety_intake_complaints c ON c.case_id=i.id
                LEFT JOIN safety_intake o ON o.id=c.original_case_id
                WHERE i.status<>'closed' AND i.kind<>'rota-drill'
                ORDER BY CASE WHEN i.kind IN ({priority}) THEN 0 ELSE 1 END,
                    CASE WHEN o.status<>'closed' THEN o.created_at ELSE i.created_at END,
                    i.created_at, i.id LIMIT 100""", tuple(URGENT)).fetchall()
            result = []
            for row in rows:
                fields = dict(row)
                original_status = fields.pop("original_status")
                original_created = fields.pop("original_created_at")
                original_due = fields.pop("original_due_at")
                original_reply = fields.pop("original_reply")
                target = self._case_target(db, row)
                item = self._content(db, target)
                state = self._hold(db, target) if item else None
                held = bool(state and state["case_id"] == row["id"] and not self._author_removed(db, target))
                result.append({**fields, "originalReport": {"status":original_status, "createdAt":original_created,
                    "dueAt":original_due, "reply":original_reply} if original_status else None,
                    "canRemove": bool(item), "canHold": bool(item and target[0] != "avatar" and row["kind"] in URGENT
                    and not state and item["visibility"] == "visible"), "held": held,
                    "acknowledgedAt": self._ack_time(db, row["id"]) if self.alerts and row["kind"] in URGENT else None,
                    "target": item and {"type":target[0], "preview":item["preview"], "author":item["author"]}})
            return result

    @staticmethod
    def _ack_time(db, case_id):
        return db.execute("SELECT MAX(acknowledged_at) FROM safety_alert_outbox WHERE case_id=?", (case_id,)).fetchone()[0]

    def acknowledge(self, actor, payload):
        self._staff(actor)
        case_id = payload.get("id") if isinstance(payload, dict) else None
        if not self.alerts or not isinstance(case_id, str):
            raise ValueError("Choose an urgent safety case.")
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            case = db.execute("SELECT kind,status FROM safety_intake WHERE id=?", (case_id,)).fetchone()
            if not case or case["kind"] not in URGENT or case["status"] == "closed":
                raise ValueError("Choose an open urgent safety case.")
            existing = self._ack_time(db, case_id)
            if existing:
                return existing
            now = datetime.now(timezone.utc).isoformat()
            # Older open cases predate the outbox. They can be acknowledged without emailing.
            if not db.execute("SELECT 1 FROM safety_alert_outbox WHERE case_id=?", (case_id,)).fetchone():
                self.alerts.enqueue(db, case_id, now)
            self.alerts.acknowledge(db, case_id, now)
            db.execute("INSERT INTO safety_intake_events VALUES (?,?,'acknowledged','',?)", (case_id, actor["id"], now))
            return now

    @staticmethod
    def _target(link):
        avatar = PUBLIC_AVATAR_LINK.fullmatch(link)
        if avatar:
            return ("avatar", avatar[1], None)
        parsed = urlsplit(link)
        query = parse_qs(parsed.query, keep_blank_values=True)
        if parsed.path == "/arena":
            reactions = query.get("reaction", [])
            return ("reaction", reactions[0], None) if len(reactions) == 1 and REACTION_ID.fullmatch(reactions[0]) else None
        if parsed.path not in ("/", "/feed"):
            return None
        posts, replies = query.get("post", []), query.get("reply", [])
        if len(posts) != 1 or not CONTENT_ID.fullmatch(posts[0]):
            return None
        if "reply" in query and (len(replies) != 1 or not CONTENT_ID.fullmatch(replies[0])):
            return None
        return ("comment", replies[0], posts[0]) if replies else ("post", posts[0], None)

    def _case_target(self, db, row):
        case_id = row["case_id"] if "case_id" in row.keys() else row["id"]
        direct = db.execute("SELECT message_id FROM dm_reports WHERE case_id=?", (case_id,)).fetchone()
        return ("direct-message", direct["message_id"], None) if direct else self._target(row["link"])

    @staticmethod
    def _hold(db, target):
        return db.execute("SELECT * FROM safety_intake_holds WHERE target_type=? AND target_id=?", target[:2]).fetchone()

    def _content(self, db, target):
        if not target:
            return None
        kind, content_id, post_id = target
        if kind == "direct-message":
            row = db.execute("""SELECT m.text,m.sender,m.visibility,
                json_extract(u.profile_json,'$.displayName') AS author
                FROM dm_messages m JOIN platform_users u ON u.user_id=m.sender WHERE m.id=?""", (content_id,)).fetchone()
            return {**dict(row), "member":row["sender"], "preview":row["text"],
                    "moderation_status":row["visibility"]} if row else None
        if kind == "reaction":
            item = self.arena.safety_reaction(db, content_id) if self.arena else None
            return {**item, "member":item["memberId"], "author":item["displayName"]} if item else None
        if kind == "avatar":
            item = self.platform.safety_avatar(db, content_id)
            return {"member":item["user_id"], "author":item["display_name"], "preview":"", "visibility":"visible"} if item else None
        if kind == "comment":
            row = db.execute("""SELECT c.*, json_extract(u.profile_json,'$.displayName') AS author
                FROM platform_comments c JOIN platform_users u ON u.user_id=c.author_id
                WHERE c.content_id=? AND c.post_id=?""", (content_id, post_id)).fetchone()
        else:
            row = db.execute("""SELECT p.*, json_extract(u.profile_json,'$.displayName') AS author
                FROM platform_posts p JOIN platform_users u ON u.user_id=p.author_id
                WHERE p.content_id=?""", (content_id,)).fetchone()
        return {**dict(row), "member":row["author_id"], "preview":row["content"][:320],
                "visibility":"removed" if row["moderation_status"] == "removed" else "visible"} if row else None

    @staticmethod
    def _author_removed(db, target):
        return target[0] == "post" and db.execute(
            "SELECT 1 FROM platform_author_post_removals WHERE content_id=?", (target[1],)).fetchone() is not None

    def _conversation_available(self, db, target):
        post = self.platform._conversation_post(db, target[2])
        if not post or post["moderation_status"] == "removed":
            return False
        # Check all ancestors while allowing the case's own reply to be removed.
        seen, node = set(), self.platform._conversation_comment(db, target[1])
        while node and node["post_id"] == target[2]:
            seen.add(node["content_id"])
            parent_id = node["parent_id"]
            if not parent_id:
                return True
            if parent_id in seen:
                return False
            node = self.platform._conversation_comment(db, parent_id)
            if node and node["moderation_status"] == "removed":
                return False
        return False

    def _removal_fingerprint(self, target, item):
        fields = {
            "post": ("content", "member", "revision", "moderation_status", "image_url", "photo_key"),
            "comment": ("content", "member", "parent_id", "moderation_status"),
            "reaction": ("arenaId", "participantId", "member", "preview", "visibility", "visibilityAt"),
            "direct-message": ("text", "sender", "visibility"),
        }[target[0]]
        return self.digest("removal", json.dumps([target, *(item[field] for field in fields)]))

    def _record_removal(self, db, case, target, item, hold, now):
        if target[0] == "avatar":
            return
        db.execute("""UPDATE safety_intake_removals SET superseded_at=?
            WHERE target_type=? AND target_id=? AND corrected_at IS NULL""", (now, *target[:2]))
        if case["kind"] in {"intimate-image", "intimate-complaint"} or item.get("image_url") or item.get("photo_key"):
            return
        if (hold and hold["case_id"] != case["id"]) or self._author_removed(db, target):
            return
        if item["visibility"] != "visible" and not hold:
            return
        if target[0] == "comment" and not self._conversation_available(db, target):
            return
        original = item.get("moderation_status", "visible")
        if hold and target[0] != "reaction":
            original = hold["original_status"]
        if not original or original == "removed":
            return
        removed = self._content(db, target)
        db.execute("""INSERT INTO safety_intake_removals
            (case_id,target_type,target_id,original_status,fingerprint,removed_at) VALUES(?,?,?,?,?,?)""",
            (case["id"], *target[:2], original, self._removal_fingerprint(target, removed), now))

    def _correction_target(self, db, row):
        target = self._case_target(db, row)
        item = self._content(db, target)
        if (not item or item["visibility"] != "removed"
                or target[:2] != (row["target_type"], row["target_id"]) or row["original_status"] == "removed"
                or self._author_removed(db, target) or self._hold(db, target)
                or self._removal_fingerprint(target, item) != row["fingerprint"]):
            return None
        if item["member"] and not db.execute("SELECT 1 FROM platform_users WHERE user_id=? AND active=1", (item["member"],)).fetchone():
            return None
        if target[0] == "comment" and not self._conversation_available(db, target):
            return None
        return item

    def corrections(self, actor):
        self._staff(actor)
        with self.lock, self.platform.connect() as db:
            rows = db.execute("""SELECT r.*,s.link FROM safety_intake_removals r JOIN safety_intake s ON s.id=r.case_id
                WHERE superseded_at IS NULL AND s.status='closed'
                ORDER BY r.corrected_at IS NOT NULL,r.removed_at DESC LIMIT 100""").fetchall()
            result = []
            for row in rows:
                item = self._correction_target(db, row) if not row["corrected_at"] else None
                if item or row["corrected_at"]:
                    result.append({"id":row["case_id"], "type":row["target_type"], "removedAt":row["removed_at"],
                        "restoredAt":row["corrected_at"], "preview":item and item["preview"], "author":item and item["author"]})
            return result

    def correct_removal(self, actor, case_id, reason):
        self._staff(actor)
        if (not isinstance(case_id, str) or not re.fullmatch(r"safety_[0-9a-f]{32}", case_id)
                or not isinstance(reason, str) or not 12 <= len(reason.strip()) <= 600):
            raise ValueError("Choose a removal and write a private correction reason of 12–600 characters.")
        now = datetime.now(timezone.utc).isoformat()
        arena_revision = None
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("""SELECT r.*,s.link FROM safety_intake_removals r JOIN safety_intake s ON s.id=r.case_id
                WHERE r.case_id=? AND s.status='closed' AND r.superseded_at IS NULL""", (case_id,)).fetchone()
            if row and row["corrected_at"]:
                return {"id":case_id, "restoredAt":row["corrected_at"]}
            item = self._correction_target(db, row) if row else None
            if not item:
                raise ValueError("This removal cannot be safely corrected. Review the related safety decisions first.")
            kind, content_id = row["target_type"], row["target_id"]
            if kind == "reaction":
                arena_revision = self.arena.correct_safety_reaction_removal(db, item)
            elif kind == "direct-message":
                db.execute("UPDATE dm_messages SET visibility=? WHERE id=?", (row["original_status"], content_id))
            elif kind == "post":
                db.execute("UPDATE platform_posts SET moderation_status=?,revision=revision+1 WHERE content_id=?",
                           (row["original_status"], content_id))
                db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
            else:
                db.execute("UPDATE platform_comments SET moderation_status=? WHERE content_id=?",
                           (row["original_status"], content_id))
            db.execute("UPDATE safety_intake_removals SET corrected_at=? WHERE case_id=?", (now, case_id))
            db.execute("INSERT INTO safety_intake_events VALUES (?,?,'removal-corrected',?,?)",
                       (case_id, actor["id"], reason.strip(), now))
            db.execute("UPDATE safety_intake SET reply=?,updated_at=? WHERE id=?", (CORRECTION_REPLY, now, case_id))
            db.execute("""UPDATE member_reports SET resolution_reason=? WHERE report_id=(
                SELECT report_id FROM safety_intake_member_reports WHERE case_id=?)""", (CORRECTION_REPLY, case_id))
            if item["member"]:
                record_decision_notification(db, item["member"], actor["id"], "safety", case_id + "_correction",
                                             "restored", content_kind=kind if kind != "direct-message" else None, created_at=now)
        if arena_revision is not None:
            self.arena.notify_safety_revision(arena_revision)
        return {"id":case_id, "restoredAt":now}

    def _set_visibility(self, db, target, item, visibility, *, match_photo=False):
        kind, content_id, _ = target
        if kind == "direct-message":
            db.execute("UPDATE dm_messages SET visibility=? WHERE id=?", (visibility, content_id))
            return None
        if kind == "reaction":
            return self.arena.set_safety_reaction_visibility(db, content_id, visibility)
        if kind == "avatar":
            self.platform.remove_safety_avatar(db, item["member"], content_id)
            return None
        hold = self._hold(db, target)
        if kind == "post":
            if match_photo and (item["image_url"] or "").startswith("data:image/"):
                db.execute("DELETE FROM safety_intake_holds WHERE target_type='post' AND target_id IN "
                           "(SELECT content_id FROM platform_posts WHERE image_url=?)", (item["image_url"],))
                db.execute("""UPDATE platform_posts SET moderation_status='removed',revision=revision+1
                    WHERE image_url=? AND moderation_status<>'removed'""", (item["image_url"],))
            else:
                status = hold["original_status"] if visibility == "visible" else "removed"
                db.execute("""UPDATE platform_posts SET moderation_status=?,revision=revision+1
                    WHERE content_id=? AND moderation_status<>?""", (status, content_id, status))
            db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
        else:
            db.execute("UPDATE platform_comments SET moderation_status=? WHERE content_id=?",
                       (hold["original_status"] if visibility == "visible" else "removed", content_id))
        return None

    def resolve(self, actor, payload, classify):
        self._staff(actor)
        if not isinstance(payload, dict):
            raise ValueError("Choose a safety case and outcome.")
        case_id, action, reply = payload.get("id"), payload.get("status"), payload.get("reply")
        if not isinstance(case_id, str) or action not in ("reviewing", "closed", "remove", "hold", "restore") or not isinstance(reply, str) or not 12 <= len(reply.strip()) <= 600:
            raise ValueError("Choose an outcome and write a reply of 12–600 characters.")
        status = "closed" if action in ("closed", "remove") else "reviewing"
        reply = reply.strip()
        if classify(reply).get("outcome") != "clean":
            raise ValueError("Use a reply without private evidence or restricted wording.")
        now = datetime.now(timezone.utc).isoformat()
        arena_revision = None
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM safety_intake WHERE id=?", (case_id,)).fetchone()
            if not row or row["kind"] == "rota-drill":
                raise ValueError("Safety case not found.")
            if row["status"] == "closed":
                previous = db.execute("SELECT status,reply FROM safety_intake_events WHERE case_id=? ORDER BY rowid DESC LIMIT 1",
                                      (case_id,)).fetchone()
                if previous and (previous["status"], previous["reply"]) == (action, reply):
                    return self.public_status(row)
                raise ValueError("This safety case already has a final response.")
            previous = db.execute("SELECT status,reply FROM safety_intake_events WHERE case_id=? ORDER BY rowid DESC LIMIT 1",
                                  (case_id,)).fetchone()
            if previous and (previous["status"], previous["reply"]) == (action, reply):
                return self.public_status(row)
            target = self._case_target(db, row)
            if target and target[0] == "avatar" and action in ("hold", "restore"):
                raise ValueError("Review the exact profile photo and choose whether to remove it.")
            hold = self._hold(db, target) if target else None
            owned_hold = hold and hold["case_id"] == case_id
            visibility = None
            if action in ("hold", "restore", "remove") or (action == "closed" and owned_hold):
                item = self._content(db, target)
                if not item:
                    if target and target[0] == "avatar":
                        raise ValueError("The reported profile photo is no longer public.")
                    raise ValueError("The reported contribution could not be found.")
                if action == "hold":
                    if row["kind"] not in URGENT or hold or item["visibility"] != "visible":
                        raise ValueError("Only a visible contribution in an urgent case can be held.")
                    db.execute("INSERT INTO safety_intake_holds VALUES (?,?,?,?)",
                               (*target[:2], case_id, item.get("moderation_status")))
                    visibility = "held"
                elif action == "remove":
                    visibility = "removed"
                elif owned_hold and self._author_removed(db, target):
                    if action == "restore":
                        raise ValueError("The author removed this post. You can close the case without restoring it.")
                    db.execute("DELETE FROM safety_intake_holds WHERE case_id=?", (case_id,))
                elif owned_hold:
                    visibility = "visible"
                else:
                    raise ValueError("This case does not hold the reported contribution.")
                if visibility:
                    original_case_id = case_id if row["kind"] == "intimate-image" else None
                    if row["kind"] == "intimate-complaint":
                        original = db.execute("SELECT original_case_id FROM safety_intake_complaints WHERE case_id=?",
                                              (case_id,)).fetchone()
                        if original:
                            original_case_id = original["original_case_id"]
                    if original_case_id and visibility == "removed":
                        self.copy_review.capture(db, original_case_id, target, item, hold, now)
                    arena_revision = self._set_visibility(db, target, item, visibility,
                        match_photo=bool(original_case_id) and visibility == "removed")
                    if visibility == "removed":
                        self._record_removal(db, row, target, item, hold, now)
                    if visibility != "held":
                        db.execute("DELETE FROM safety_intake_holds WHERE target_type=? AND target_id=?", target[:2])
                    if item["member"] and (visibility != "removed" or item["visibility"] != "removed" or hold):
                        outcome = "restored" if visibility == "visible" else visibility
                        record_decision_notification(db, item["member"], actor["id"], "safety",
                            case_id + "_" + uuid.uuid4().hex, outcome,
                            content_kind=target[0] if target[0] != "direct-message" else None, created_at=now)
            db.execute("UPDATE safety_intake SET status=?,reply=?,updated_at=? WHERE id=?", (status, reply, now, case_id))
            db.execute("INSERT INTO safety_intake_events(case_id,actor,status,reply,created_at) VALUES(?,?,?,?,?)",
                       (case_id, actor["id"], action, reply, now))
            if self.alerts:
                self.alerts.acknowledge(db, case_id, now)
            if status == "closed":
                db.execute("""UPDATE member_reports SET status='reviewed',resolved_at=?,resolved_by=?,resolution_reason=?
                    WHERE status='open' AND report_id=(SELECT report_id FROM safety_intake_member_reports WHERE case_id=?)""",
                    (now, actor["id"], reply, case_id))
            result = self.public_status(db.execute("SELECT * FROM safety_intake WHERE id=?", (case_id,)).fetchone())
        if arena_revision is not None:
            self.arena.notify_safety_revision(arena_revision)
        return result
