"""Staff-only review of possible copies of a confirmed intimate image."""
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import hmac
import json
import re
from threading import Lock
from time import monotonic
from urllib.parse import urlencode
import uuid

from member_notifications import record_decision_notification
from profile_avatar import avatar_url
from safety_image_fingerprint import ALGORITHM, fingerprint, possibly_same


CASE_ID = re.compile(r"safety_[0-9a-f]{32}")
CANDIDATE_ID = re.compile(r"copy_[0-9a-f]{64}")
SURFACE_LIMIT = 25
SCAN_SECONDS = 3
POST_SCOPE = """FROM platform_posts p JOIN platform_users u ON u.user_id=p.author_id
    WHERE u.active=1 AND p.publication_id IS NOT NULL AND p.photo_key IS NULL
    AND p.moderation_status<>'removed' AND p.image_url LIKE 'data:image/%'
    AND NOT EXISTS (SELECT 1 FROM safety_intake_holds h WHERE h.target_type='post' AND h.target_id=p.content_id)
    AND NOT EXISTS (SELECT 1 FROM platform_author_post_removals r WHERE r.content_id=p.content_id)"""
AVATAR_SCOPE = """FROM profile_avatars a JOIN platform_users u ON u.user_id=a.user_id
    WHERE u.active=1 AND json_extract(u.profile_json,'$.avatarUrl')='/api/profile/avatars/'||a.version||'.jpg'"""


class SafetyCopyReview:
    def __init__(self, platform, digest, set_visibility):
        self.platform = platform
        self.digest = digest
        self.set_visibility = set_visibility
        self.scan_lock = Lock()

    @staticmethod
    def initialize(db):
        db.executescript("""
            CREATE TABLE IF NOT EXISTS safety_image_copy_sources (
                case_id TEXT PRIMARY KEY REFERENCES safety_intake(id),
                source_type TEXT NOT NULL CHECK(source_type IN ('post','avatar')),
                source_id TEXT NOT NULL,
                algorithm TEXT NOT NULL,
                signature TEXT,
                removed_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS safety_image_copy_candidates (
                candidate_id TEXT PRIMARY KEY,
                case_id TEXT NOT NULL REFERENCES safety_image_copy_sources(case_id),
                media_type TEXT NOT NULL CHECK(media_type IN ('post','avatar')),
                item_id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                binding TEXT NOT NULL,
                decision TEXT CHECK(decision IN ('remove','dismiss')),
                decided_by TEXT,
                decided_at TEXT,
                reason TEXT
            );
            CREATE INDEX IF NOT EXISTS safety_image_copy_candidate_cases ON safety_image_copy_candidates(case_id);
        """)

    @staticmethod
    def _fingerprint(media):
        try:
            return fingerprint(media)
        except (OSError, RuntimeError, TypeError, ValueError, ImportError):
            # Failure to analyse an original must not delay its takedown.
            return None

    def capture(self, db, case_id, target, item, hold, removed_at):
        kind, item_id, _ = target
        if kind == "post":
            media = item["image_url"]
            if (not isinstance(media, str) or not media.startswith("data:image/") or item["photo_key"]
                    or (item["visibility"] == "removed" and not hold)):
                return
        elif kind == "avatar":
            row = self._current_item(db, kind, item_id)
            if not row:
                return
            media = row["media"]
        else:
            return
        signature = self._fingerprint(media)
        db.execute("""INSERT INTO safety_image_copy_sources
            (case_id,source_type,source_id,algorithm,signature,removed_at)
            VALUES (?,?,?,?,?,?) ON CONFLICT(case_id) DO NOTHING""",
                   (case_id, kind, item_id, ALGORITHM, json.dumps(signature) if signature else None, removed_at))

    def cases(self):
        with closing(self.platform.connect()) as db:
            rows = db.execute("""SELECT s.*,i.created_at,i.due_at
                FROM safety_image_copy_sources s JOIN safety_intake i ON i.id=s.case_id
                ORDER BY s.removed_at DESC,s.case_id LIMIT 50""").fetchall()
        return [
            {"caseId": row["case_id"], "receivedAt": row["created_at"], "dueAt": row["due_at"],
             "removedAt": row["removed_at"],
             "availability": "ready" if row["algorithm"] == ALGORITHM and row["signature"] else "unavailable"}
            for row in rows
        ]

    @staticmethod
    def _current_item(db, kind, item_id):
        if kind == "post":
            return db.execute("SELECT p.author_id AS member,p.revision,p.image_url AS media "
                              + POST_SCOPE + " AND p.content_id=?", (item_id,)).fetchone()
        return db.execute("SELECT a.user_id AS member,0 AS revision,a.jpeg AS media "
                          + AVATAR_SCOPE + " AND a.version=?", (item_id,)).fetchone()

    def _binding(self, case_id, kind, item_id, item):
        media = item["media"]
        content_hash = hashlib.sha256(media.encode("utf-8") if isinstance(media, str) else media).hexdigest()
        return self.digest("image-copy-candidate", json.dumps([case_id, kind, item_id, item["revision"], content_hash]))

    @staticmethod
    def _public_link(kind, item_id):
        return ("/feed?" + urlencode({"post": item_id})) if kind == "post" else avatar_url(item_id)

    def _find(self, db, source):
        identities = {}
        for kind, column, scope in (("post", "p.content_id", POST_SCOPE), ("avatar", "a.version", AVATAR_SCOPE)):
            excluded = source["source_id"] if source["source_type"] == kind else ""
            identities[kind] = [row[0] for row in db.execute(
                f"SELECT {column} {scope} AND {column}<>? ORDER BY {column} LIMIT ?", (excluded, SURFACE_LIMIT + 1))]

        limited = any(len(items) > SURFACE_LIMIT for items in identities.values())
        found = []
        original = json.loads(source["signature"])
        deadline = monotonic() + SCAN_SECONDS
        for kind, items in identities.items():
            for item_id in items[:SURFACE_LIMIT]:
                if monotonic() >= deadline:
                    return found, True
                item = self._current_item(db, kind, item_id)
                if item is None:
                    continue
                signature = self._fingerprint(item["media"])
                if signature is None:
                    limited = True
                elif possibly_same(original, signature):
                    binding = self._binding(source["case_id"], kind, item_id, item)
                    found.append(("copy_" + binding, kind, item_id, item["revision"], binding))
        return found, limited

    def scan(self, case_id):
        if not isinstance(case_id, str) or not CASE_ID.fullmatch(case_id):
            raise ValueError("Choose an intimate image case to check for copies.")
        if not self.scan_lock.acquire(blocking=False):
            raise ValueError("Another copy check is running. Try again in a moment.")
        try:
            with closing(self.platform.connect()) as db:
                source = db.execute("SELECT * FROM safety_image_copy_sources WHERE case_id=?", (case_id,)).fetchone()
                if not source or source["algorithm"] != ALGORITHM or not source["signature"]:
                    raise ValueError("A copy check is unavailable for this image.")
                found, limited = self._find(db, source)
                candidates = []
                with db:
                    for candidate, kind, item_id, revision, binding in found:
                        db.execute("""INSERT INTO safety_image_copy_candidates
                            (candidate_id,case_id,media_type,item_id,revision,binding)
                            VALUES (?,?,?,?,?,?) ON CONFLICT(candidate_id) DO NOTHING""",
                                   (candidate, case_id, kind, item_id, revision, binding))
                        row = db.execute("SELECT decision FROM safety_image_copy_candidates WHERE candidate_id=?",
                                         (candidate,)).fetchone()
                        if not row["decision"]:
                            candidates.append({"candidate": candidate, "type": kind, "link": self._public_link(kind, item_id)})
                return {"candidates": candidates, "limited": limited}
        finally:
            self.scan_lock.release()

    def decide(self, actor, payload):
        case_id, candidate, decision, reason = (payload.get(field) for field in ("caseId", "candidate", "decision", "reason"))
        if (not isinstance(case_id, str) or not CASE_ID.fullmatch(case_id)
                or not isinstance(candidate, str) or not CANDIDATE_ID.fullmatch(candidate)
                or decision not in ("remove", "dismiss") or not isinstance(reason, str) or not 12 <= len(reason.strip()) <= 600):
            raise ValueError("Choose a candidate and write a private reason of 12–600 characters.")
        reason = reason.strip()
        with closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("""SELECT * FROM safety_image_copy_candidates WHERE case_id=? AND candidate_id=?""",
                             (case_id, candidate)).fetchone()
            if not row:
                raise ValueError("Check for copies again before making a decision.")
            if row["decision"]:
                if (row["decision"], row["reason"]) == (decision, reason):
                    return {"decision": decision}
                raise ValueError("A decision has already been recorded for this version.")
            now = datetime.now(timezone.utc).isoformat()
            if decision == "remove":
                kind, item_id = row["media_type"], row["item_id"]
                item = self._current_item(db, kind, item_id)
                if (not item or item["revision"] != row["revision"]
                        or not hmac.compare_digest(row["binding"], self._binding(case_id, kind, item_id, item))):
                    raise ValueError("This image is no longer available in the reviewed version. Check for copies again.")
                self.set_visibility(db, (kind, item_id, None), item, "removed")
                record_decision_notification(db, item["member"], actor["id"], "safety",
                                             "safety_" + uuid.uuid4().hex, "removed",
                                             content_kind=kind, created_at=now)
            db.execute("""UPDATE safety_image_copy_candidates
                SET decision=?,reason=?,decided_by=?,decided_at=? WHERE candidate_id=?""",
                       (decision, reason, actor["id"], now, candidate))
            return {"decision": decision}
