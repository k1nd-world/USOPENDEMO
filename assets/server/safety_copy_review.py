"""Staff-only review of possible copies of a confirmed intimate image."""
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import hmac
import json
import logging
import re
from threading import Event, Lock, Thread
from time import monotonic
from urllib.parse import urlencode
import uuid

from member_notifications import record_decision_notification
from profile_avatar import avatar_url
from safety_image_fingerprint import ALGORITHM, fingerprint, possibly_same


CASE_ID = re.compile(r"safety_[0-9a-f]{32}")
CANDIDATE_ID = re.compile(r"copy_[0-9a-f]{64}")
SURFACE_LIMIT = 25
QUEUE_LIMIT = 50
UPLOAD_BATCH = 4
UPLOAD_CASE_BATCH = 25
POLL_SECONDS = 2
SCAN_SECONDS = 3
LOG = logging.getLogger(__name__)
POST_SCOPE = """FROM platform_posts p JOIN platform_users u ON u.user_id=p.author_id
    WHERE u.active=1 AND p.publication_id IS NOT NULL AND p.photo_key IS NULL
    AND p.moderation_status<>'removed' AND p.image_url LIKE 'data:image/%'
    AND NOT EXISTS (SELECT 1 FROM safety_intake_holds h WHERE h.target_type='post' AND h.target_id=p.content_id)
    AND NOT EXISTS (SELECT 1 FROM platform_author_post_removals r WHERE r.content_id=p.content_id)"""
AVATAR_SCOPE = """FROM profile_avatars a JOIN platform_users u ON u.user_id=a.user_id
    WHERE u.active=1 AND json_extract(u.profile_json,'$.avatarUrl')='/api/profile/avatars/'||a.version||'.jpg'"""
SURFACES = (("post", "p.content_id", POST_SCOPE), ("avatar", "a.version", AVATAR_SCOPE))
ACTIVE_CANDIDATE = f"""c.decision IS NULL AND (
    (c.media_type='post' AND EXISTS(SELECT 1 {POST_SCOPE} AND p.content_id=c.item_id AND p.revision=c.revision))
    OR (c.media_type='avatar' AND EXISTS(SELECT 1 {AVATAR_SCOPE} AND a.version=c.item_id)))"""


class SafetyCopyReview:
    def __init__(self, platform, digest, set_visibility):
        self.platform = platform
        self.digest = digest
        self.set_visibility = set_visibility
        self.scan_lock = Lock()
        self.stop_event = Event()
        self.thread = None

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
            CREATE TABLE IF NOT EXISTS safety_image_copy_progress (
                case_id TEXT PRIMARY KEY REFERENCES safety_image_copy_sources(case_id) ON DELETE CASCADE,
                post_after TEXT NOT NULL DEFAULT '', avatar_after TEXT NOT NULL DEFAULT '',
                posts_done INTEGER NOT NULL DEFAULT 0, avatars_done INTEGER NOT NULL DEFAULT 0,
                examined INTEGER NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS safety_image_copy_uploads (
                media_type TEXT NOT NULL CHECK(media_type IN ('post','avatar')),
                item_id TEXT NOT NULL,
                generation TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
                case_after TEXT NOT NULL DEFAULT '',
                PRIMARY KEY(media_type,item_id)
            );
            CREATE TRIGGER IF NOT EXISTS queue_safety_copy_published_photo
            AFTER INSERT ON platform_posts WHEN NEW.publication_id IS NOT NULL
              AND NEW.photo_key IS NULL AND NEW.image_url LIKE 'data:image/%'
              AND EXISTS(SELECT 1 FROM safety_image_copy_sources WHERE signature IS NOT NULL)
            BEGIN
                INSERT INTO safety_image_copy_uploads(media_type,item_id) VALUES('post',NEW.content_id)
                ON CONFLICT(media_type,item_id) DO UPDATE SET generation=lower(hex(randomblob(16))),case_after='';
            END;
            CREATE TRIGGER IF NOT EXISTS queue_safety_copy_revised_photo
            AFTER UPDATE OF image_url,photo_key,revision,publication_id ON platform_posts
            WHEN NEW.publication_id IS NOT NULL AND NEW.moderation_status<>'removed'
              AND NEW.photo_key IS NULL AND NEW.image_url LIKE 'data:image/%'
              AND (NEW.image_url IS NOT OLD.image_url OR NEW.photo_key IS NOT OLD.photo_key
                   OR NEW.revision<>OLD.revision OR NEW.publication_id IS NOT OLD.publication_id)
              AND EXISTS(SELECT 1 FROM safety_image_copy_sources WHERE signature IS NOT NULL)
            BEGIN
                INSERT INTO safety_image_copy_uploads(media_type,item_id) VALUES('post',NEW.content_id)
                ON CONFLICT(media_type,item_id) DO UPDATE SET generation=lower(hex(randomblob(16))),case_after='';
            END;
            CREATE TRIGGER IF NOT EXISTS queue_safety_copy_approved_avatar
            AFTER UPDATE OF profile_json ON platform_users
            WHEN NEW.active=1 AND json_extract(NEW.profile_json,'$.avatarUrl') IS NOT json_extract(OLD.profile_json,'$.avatarUrl')
              AND EXISTS(SELECT 1 FROM safety_image_copy_sources WHERE signature IS NOT NULL)
            BEGIN
                INSERT INTO safety_image_copy_uploads(media_type,item_id)
                    SELECT 'avatar',version FROM profile_avatars
                    WHERE user_id=NEW.user_id AND json_extract(NEW.profile_json,'$.avatarUrl')='/api/profile/avatars/'||version||'.jpg'
                ON CONFLICT(media_type,item_id) DO UPDATE SET generation=lower(hex(randomblob(16))),case_after='';
            END;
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
            rows = db.execute(f"""SELECT s.*,i.created_at,i.due_at,p.posts_done,p.avatars_done,p.examined,p.skipped,
                       (SELECT COUNT(*) FROM safety_image_copy_candidates c WHERE c.case_id=s.case_id
                        AND {ACTIVE_CANDIDATE}) AS pending_count
                FROM safety_image_copy_sources s JOIN safety_intake i ON i.id=s.case_id
                LEFT JOIN safety_image_copy_progress p ON p.case_id=s.case_id
                ORDER BY (pending_count>0) DESC,s.removed_at DESC,s.case_id LIMIT 50""").fetchall()
        return [
            {"caseId": row["case_id"], "receivedAt": row["created_at"], "dueAt": row["due_at"],
             "removedAt": row["removed_at"],
             "availability": "ready" if row["algorithm"] == ALGORITHM and row["signature"] else "unavailable",
             "pendingCount": row["pending_count"], "progress": self._progress(row)}
            for row in rows
        ]

    @staticmethod
    def _progress(row):
        return {"complete": bool(row["posts_done"] and row["avatars_done"]),
                "examined": row["examined"] or 0, "skipped": row["skipped"] or 0}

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

    def _find(self, db, source, progress):
        found = []
        original = json.loads(source["signature"])
        deadline = monotonic() + SCAN_SECONDS
        for kind, column, scope in SURFACES:
            cursor, finished = f"{kind}_after", f"{kind}s_done"
            if progress[finished]:
                continue
            excluded = source["source_id"] if source["source_type"] == kind else ""
            items = [row[0] for row in db.execute(f"""SELECT {column} {scope}
                AND {column}>? AND {column}<>? ORDER BY {column} LIMIT ?""",
                                                 (progress[cursor], excluded, SURFACE_LIMIT + 1))]
            for item_id in items[:SURFACE_LIMIT]:
                if monotonic() >= deadline:
                    return found
                item = self._current_item(db, kind, item_id)
                progress[cursor] = item_id
                if item is None:
                    continue
                progress["examined"] += 1
                signature = self._fingerprint(item["media"])
                if signature is None:
                    progress["skipped"] += 1
                elif possibly_same(original, signature):
                    found.append(self._candidate(source["case_id"], kind, item_id, item))
            progress[finished] = int(len(items) <= SURFACE_LIMIT)
        return found

    def _candidate(self, case_id, kind, item_id, item):
        binding = self._binding(case_id, kind, item_id, item)
        return ("copy_" + binding, case_id, kind, item_id, item["revision"], binding)

    @staticmethod
    def _record_candidates(db, found):
        db.executemany("""INSERT INTO safety_image_copy_candidates
            (candidate_id,case_id,media_type,item_id,revision,binding) VALUES (?,?,?,?,?,?)
            ON CONFLICT(candidate_id) DO NOTHING""", found)

    def _pending_candidates(self, db, case_id):
        rows = db.execute(f"""SELECT c.candidate_id,c.media_type,c.item_id
            FROM safety_image_copy_candidates c WHERE c.case_id=? AND {ACTIVE_CANDIDATE}
            ORDER BY c.candidate_id LIMIT ?""", (case_id, QUEUE_LIMIT + 1)).fetchall()
        candidates = [{"candidate": row["candidate_id"], "type": row["media_type"],
                       "link": self._public_link(row["media_type"], row["item_id"])} for row in rows[:QUEUE_LIMIT]]
        return candidates, len(rows) > QUEUE_LIMIT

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
                row = db.execute("SELECT * FROM safety_image_copy_progress WHERE case_id=?", (case_id,)).fetchone()
                progress = dict(row) if row else {"case_id": case_id, "post_after": "", "avatar_after": "",
                                                  "posts_done": 0, "avatars_done": 0, "examined": 0, "skipped": 0}
                found = self._find(db, source, progress)
                with db:
                    db.execute("""INSERT INTO safety_image_copy_progress
                        (case_id,post_after,avatar_after,posts_done,avatars_done,examined,skipped)
                        VALUES (:case_id,:post_after,:avatar_after,:posts_done,:avatars_done,:examined,:skipped)
                        ON CONFLICT(case_id) DO UPDATE SET post_after=excluded.post_after,avatar_after=excluded.avatar_after,
                        posts_done=excluded.posts_done,avatars_done=excluded.avatars_done,examined=excluded.examined,skipped=excluded.skipped""",
                               progress)
                    self._record_candidates(db, found)
                candidates, queue_limited = self._pending_candidates(db, case_id)
                report = self._progress(progress)
                return {"candidates": candidates, "progress": report, "additionalCandidates": queue_limited,
                        "limited": not report["complete"] or bool(report["skipped"]) or queue_limited}
        finally:
            self.scan_lock.release()

    def start(self):
        if self.thread and self.thread.is_alive():
            return
        self.stop_event.clear()
        self.thread = Thread(target=self._work, name="safety-copy-review", daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()

    def _work(self):
        while not self.stop_event.is_set():
            try:
                self.run_pending()
            except Exception as error:
                # Leave the queued versions available for the next attempt.
                LOG.error("Safety copy review worker failed (%s)", type(error).__name__)
            self.stop_event.wait(POLL_SECONDS)

    def run_pending(self):
        """Check a bounded batch of new public versions without holding a write lock while decoding."""
        if not self.scan_lock.acquire(blocking=False):
            return
        try:
            deadline = monotonic() + SCAN_SECONDS
            with closing(self.platform.connect()) as db:
                uploads = db.execute("""SELECT * FROM safety_image_copy_uploads
                    ORDER BY rowid LIMIT ?""", (UPLOAD_BATCH,)).fetchall()
                for upload in uploads:
                    if self.stop_event.is_set() or monotonic() >= deadline:
                        break
                    self._check_upload(db, upload)
        finally:
            self.scan_lock.release()

    def _check_upload(self, db, upload):
        kind, item_id = upload["media_type"], upload["item_id"]
        item = self._current_item(db, kind, item_id)
        found, next_case = [], None
        signature = self._fingerprint(item["media"]) if item else None
        if signature:
            sources = db.execute("""SELECT case_id,source_type,source_id,signature FROM safety_image_copy_sources
                WHERE case_id>? AND algorithm=? AND signature IS NOT NULL ORDER BY case_id LIMIT ?""",
                                 (upload["case_after"], ALGORITHM, UPLOAD_CASE_BATCH + 1)).fetchall()
            for source in sources[:UPLOAD_CASE_BATCH]:
                if ((source["source_type"], source["source_id"]) != (kind, item_id)
                        and possibly_same(json.loads(source["signature"]), signature)):
                    found.append(self._candidate(source["case_id"], kind, item_id, item))
            if len(sources) > UPLOAD_CASE_BATCH:
                next_case = sources[UPLOAD_CASE_BATCH - 1]["case_id"]
        version = (kind, item_id, upload["generation"], upload["case_after"])
        where_upload = "WHERE media_type=? AND item_id=? AND generation=? AND case_after=?"
        with db:
            advance = (db.execute("UPDATE safety_image_copy_uploads SET case_after=? " + where_upload, (next_case, *version))
                       if next_case else db.execute("DELETE FROM safety_image_copy_uploads " + where_upload, version))
            if advance.rowcount:
                self._record_candidates(db, found)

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
