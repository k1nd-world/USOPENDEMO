"""Private, receipt-bound content review with atomic moderator publication."""
import base64
import hashlib
import hmac
import json
import re
from urllib.parse import urlencode
import uuid

from evidence_store import now_iso
from member_notifications import record_publication_notifications, record_decision_notification
from post_attachment import PhotoDescriptionError
from public_emoji import validate_public_emoji


PHOTOS = {
    "action": "/assets/images/player-action.jpg",
    "stadium": "/assets/images/stadium.jpg",
    "clay": "/assets/images/clay-lines.jpg",
    "ball": "/assets/images/tennis-ball.jpg",
}
SPORTS = {"tennis", "football", "rugby", "cricket", "motorsport", "athletics", "basketball"}
CONVERSATION_ID = re.compile(r"[A-Za-z0-9_.-]{1,160}")
TABLES = {"post": ("post_submissions", "platform_posts"), "comment": ("comment_submissions", "platform_comments")}
# Keep the legacy post table intact. An earlier release can still read the
# existing post queue without misidentifying held comments as posts.
SUBMISSIONS = """SELECT *, 'post' AS content_type FROM post_submissions
                 UNION ALL SELECT *, 'comment' AS content_type FROM comment_submissions"""


class OwnerPostRevisionRequired(PermissionError):
    """This owner's new posts use automated checks without a review queue."""


class SubmissionStore:
    def __init__(self, platform, evidence):
        self.platform = platform
        self.evidence = evidence
        self.lock = evidence.lock
        with self.lock, platform.connect() as db:
            for table, content_table in TABLES.values():
                db.executescript(f"""
                    CREATE TABLE IF NOT EXISTS {table} (
                        submission_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE,
                        user_id TEXT NOT NULL, original_text TEXT NOT NULL, metadata_json TEXT NOT NULL,
                        status TEXT NOT NULL CHECK(status IN ('pending','approved','declined')),
                        reason TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT,
                        resolved_by TEXT, content_id TEXT,
                        FOREIGN KEY(receipt_id) REFERENCES decisions(receipt_id),
                        FOREIGN KEY(user_id) REFERENCES platform_users(user_id),
                        FOREIGN KEY(content_id) REFERENCES {content_table}(content_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_{table}_author ON {table}(user_id, created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_{table}_queue ON {table}(status, created_at);
                """)

    @staticmethod
    def _safe(row, content_type):
        metadata = json.loads(row["metadata_json"])
        content_id = row["content_id"]
        post_id = metadata["postId"] if content_type == "comment" else content_id
        comment_id = content_id if content_type == "comment" else None
        parent_id = metadata.get("parentId")
        kind = "reply" if parent_id else content_type
        params = {"post": post_id, **({"reply": comment_id} if comment_id else {})}
        return {
            "id": row["submission_id"], "receiptId": row["receipt_id"], "contentType": content_type, "kind": kind,
            "status": row["status"], "createdAt": row["created_at"], "resolvedAt": row["resolved_at"],
            "reason": row["reason"], "sport": metadata["sport"],
            "contentId": content_id, "postId": post_id, "commentId": comment_id, "parentId": parent_id,
            "url": "/feed?" + urlencode(params) if content_id else None,
        }

    def mine(self, user):
        with self.lock, self.platform.connect() as db:
            return [self._safe(row, row["content_type"]) for row in db.execute(
                f"SELECT * FROM ({SUBMISSIONS}) WHERE user_id=? ORDER BY created_at DESC,submission_id", (user["id"],))]

    def review_queue(self, admin):
        if admin.get("role") != "admin":
            raise PermissionError("Moderator permission is required.")
        with self.lock, self.platform.connect() as db:
            return [dict(self._safe(row, row["content_type"]), userId=row["user_id"], text=row["original_text"],
                         metadata=json.loads(row["metadata_json"])) for row in db.execute(
                f"SELECT * FROM ({SUBMISSIONS}) WHERE status='pending' ORDER BY created_at,submission_id")]

    def _post_metadata(self, value, receipt, db, classify):
        if not isinstance(value, dict) or set(value) - {"sport", "imageUrl", "imageAlt", "photoKey"}:
            raise ValueError("Only post attachment and sport details can accompany a submission.")
        sport = value.get("sport") or "tennis"
        if not isinstance(sport, str) or sport not in SPORTS:
            raise ValueError("Choose a supported sport.")
        photo = value.get("photoKey") or None
        image = value.get("imageUrl") or None
        if (photo is not None and not isinstance(photo, str)) or (image is not None and not isinstance(image, str)):
            raise ValueError("The image attachment must be a supported image address.")
        alt = str(value.get("imageAlt") or "")[:300]
        if photo:
            if photo not in PHOTOS or receipt["media_sha256"] or image != PHOTOS[photo]:
                raise ValueError("The sample photo does not match the submitted attachment.")
        elif image:
            match = re.fullmatch(r"data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)", image)
            if not match or not receipt["media_sha256"]:
                raise ValueError("The uploaded attachment needs its own server safety receipt.")
            try:
                raw = base64.b64decode(match.group(2), validate=True)
            except ValueError:
                raise ValueError("The uploaded attachment could not be read.") from None
            if len(raw) > 1.5 * 1024 * 1024 or not hmac.compare_digest(hashlib.sha256(raw).hexdigest(), receipt["media_sha256"]):
                raise ValueError("The uploaded attachment does not match the moderated image.")
            media = db.execute("SELECT server_outcome FROM media_evidence WHERE sha256=?", (receipt["media_sha256"],)).fetchone()
            if not media or media["server_outcome"] == "block":
                raise ValueError("This attachment cannot be sent for review.")
        elif receipt["media_sha256"]:
            raise ValueError("Keep the moderated attachment with this submission.")
        if alt and classify(alt)["outcome"] != "clean":
            raise PhotoDescriptionError("Review the wording in the photo description and try again.")
        return {"sport": sport, "photoKey": photo, "imageUrl": image,
                "imageAlt": alt or ("Uploaded image" if image else None)}

    @staticmethod
    def _comment_metadata(value):
        if not isinstance(value, dict) or set(value) - {"postId", "parentId"}:
            raise ValueError("Only the conversation and parent comment can accompany a comment submission.")
        post_id, parent_id = value.get("postId"), value.get("parentId")
        if not isinstance(post_id, str) or not CONVERSATION_ID.fullmatch(post_id):
            raise ValueError("Choose a valid conversation for this comment.")
        if parent_id is not None and (not isinstance(parent_id, str) or not CONVERSATION_ID.fullmatch(parent_id)):
            raise ValueError("Choose a valid parent comment for this reply.")
        return {"postId": post_id, "parentId": parent_id}

    def submit(self, user, payload, classify, *, allow_post_review=True):
        content_type = payload.get("contentType", "post")
        if content_type not in ("post", "comment"):
            raise ValueError("Only posts and comments can be sent for review.")
        if content_type == "post" and not user.get("canPost"):
            raise PermissionError("This account does not have posting permission.")
        table, _ = TABLES[content_type]
        if not isinstance(payload.get("receiptId"), str) or not isinstance(payload.get("signature"), str):
            raise ValueError("Provide a valid moderation receipt and signature.")
        text = payload.get("text")
        if not isinstance(text, str) or not text.strip() or len(text) > 5000:
            raise ValueError("A submission must contain between 1 and 5000 characters.")
        validate_public_emoji(text)
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            receipt = db.execute("SELECT * FROM decisions WHERE receipt_id=?", (payload.get("receiptId"),)).fetchone()
            if not receipt or receipt["user_id"] != user["id"]:
                raise PermissionError("A submission requires your own moderation receipt.")
            if (receipt["content_type"] != content_type or receipt["final_outcome"] not in {"warning", "review"}
                    or not hmac.compare_digest(receipt["signature"], str(payload.get("signature") or ""))
                    or not hmac.compare_digest(receipt["content_hash"], hashlib.sha256(text.encode("utf-8")).hexdigest())):
                raise ValueError("The submission does not match a reviewable moderation receipt.")
            existing = db.execute(f"SELECT * FROM {table} WHERE receipt_id=?", (receipt["receipt_id"],)).fetchone()
            if content_type == "post" and existing is None and not allow_post_review:
                raise OwnerPostRevisionRequired("Your posts go live when they pass the automated checks. Edit the post or try the check again.")
            if content_type == "post":
                metadata = self._post_metadata(payload.get("metadata") or {}, receipt, db, classify)
            else:
                if receipt["media_sha256"]:
                    raise ValueError("Only text can be sent for comment review.")
                metadata = self._comment_metadata(payload.get("metadata"))
                if existing:
                    # A retry can retrieve a saved submission after its parent
                    # becomes unavailable. It still has to match the same scope.
                    saved_metadata = json.loads(existing["metadata_json"])
                    metadata["sport"] = saved_metadata["sport"]
                else:
                    metadata["sport"] = self.platform.validate_held_comment(db, user, metadata, receipt["receipt_id"])
            encoded = json.dumps(metadata, sort_keys=True)
            if existing:
                if existing["original_text"] != text or existing["metadata_json"] != encoded:
                    raise ValueError("This receipt has already been submitted with different details.")
                return self._safe(existing, content_type), False
            if db.execute("SELECT 1 FROM publications WHERE receipt_id=?", (receipt["receipt_id"],)).fetchone():
                raise ValueError("This receipt has already been published.")
            submission_id = "sub_" + uuid.uuid4().hex
            kind = "reply" if metadata.get("parentId") else content_type
            db.execute(f"""INSERT INTO {table}
                (submission_id,receipt_id,user_id,original_text,metadata_json,status,reason,created_at)
                VALUES (?,?,?,?,?,'pending',?,?)""", (submission_id, receipt["receipt_id"], user["id"], text,
                encoded, f"Your {kind} is private while a moderator reviews it.", now_iso()))
            db.execute("UPDATE decisions SET status='review_submitted' WHERE receipt_id=?", (receipt["receipt_id"],))
            row = db.execute(f"SELECT * FROM {table} WHERE submission_id=?", (submission_id,)).fetchone()
            return self._safe(row, content_type), True

    def resolve(self, admin, payload, classify, publication_guard):
        if admin.get("role") != "admin":
            raise PermissionError("Moderator permission is required.")
        if not isinstance(payload.get("submissionId"), str):
            raise ValueError("Provide a valid submission identifier.")
        decision = payload.get("decision")
        if decision not in {"approved", "declined"}:
            raise ValueError("Choose approved or declined.")
        reason = payload.get("reason")
        if not isinstance(reason, str) or not 12 <= len(reason.strip()) <= 600 or classify(reason.strip())["outcome"] != "clean":
            raise ValueError("Write a safe, author-facing reason of 12–600 characters.")
        reason = reason.strip()
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(f"SELECT * FROM ({SUBMISSIONS}) WHERE submission_id=?", (payload["submissionId"],)).fetchone()
            if not row:
                raise ValueError("The submission could not be found.")
            content_type = row["content_type"]
            table, _ = TABLES[content_type]
            if row["status"] != "pending":
                if row["status"] == decision:
                    return self._safe(row, content_type), False
                raise ValueError("This submission has already received a different decision.")
            content_id = None
            if decision == "approved":
                rejected = publication_guard(row["original_text"])
                if rejected:
                    raise ValueError("This original cannot be approved under the current publication safeguards. Decline it with a safe explanation.")
                author = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (row["user_id"],)).fetchone()
                if not author:
                    raise ValueError("The author’s account is no longer available.")
                if content_type == "post" and not author["can_post"]:
                    raise ValueError("The author no longer has posting permission.")
                receipt = db.execute("SELECT * FROM decisions WHERE receipt_id=?", (row["receipt_id"],)).fetchone()
                if (not receipt or receipt["user_id"] != row["user_id"] or receipt["content_type"] != content_type
                        or receipt["final_outcome"] not in {"warning", "review"}
                        or receipt["content_hash"] != hashlib.sha256(row["original_text"].encode("utf-8")).hexdigest()):
                    raise ValueError("The stored moderation receipt no longer matches this submission.")
                metadata = json.loads(row["metadata_json"])
                publication_id, created = "pub_" + uuid.uuid4().hex, now_iso()
                db.execute("""INSERT INTO publications
                    (publication_id,receipt_id,user_id,content_type,content_hash,created_at) VALUES (?,?,?,?,?,?)""",
                    (publication_id, row["receipt_id"], row["user_id"], content_type, receipt["content_hash"], created))
                evidence = {"serverReceipt": {"id": row["receipt_id"], "publicationId": publication_id,
                    "publicationAuthorized": True, "durable": True, "signature": receipt["signature"],
                    "policyVersion": receipt["policy_version"], "createdAt": receipt["created_at"]},
                    "review": {"submissionId": row["submission_id"], "status": "approved", "resolvedAt": created}}
                if content_type == "comment":
                    content = self.platform.publish_reviewed_comment(db, publication_id, author, row["original_text"], metadata, evidence, created)
                    content_id = content["id"]
                else:
                    metadata = self._post_metadata(metadata, receipt, db, classify)
                    content_id = "p_" + uuid.uuid4().hex
                    db.execute("""INSERT INTO platform_posts
                        (content_id,publication_id,author_id,content,sport,image_url,image_alt,photo_key,moderation_status,moderation_json,created_at)
                        VALUES (?,?,?,?,?,?,?,?,'approved_after_review',?,?)""", (content_id, publication_id, row["user_id"],
                        row["original_text"], metadata["sport"], metadata["imageUrl"], metadata["imageAlt"], metadata["photoKey"], json.dumps(evidence), created))
                    record_publication_notifications(db, row["user_id"], row["original_text"], content_id)
            db.execute(f"""UPDATE {table} SET status=?,reason=?,resolved_at=?,resolved_by=?,content_id=?
                WHERE submission_id=? AND status='pending'""", (decision, reason, now_iso(), admin["id"], content_id, row["submission_id"]))
            db.execute("UPDATE decisions SET status=? WHERE receipt_id=?", ("review_" + decision, row["receipt_id"]))
            db.execute("UPDATE moderation_cases SET status='resolved',updated_at=? WHERE receipt_id=?", (now_iso(), row["receipt_id"]))
            updated = db.execute(f"SELECT * FROM {table} WHERE submission_id=?", (row["submission_id"],)).fetchone()
            safe = self._safe(updated, content_type)
            record_decision_notification(db, row["user_id"], admin["id"], "submission", row["submission_id"], decision,
                                         content_kind=safe["kind"], created_at=updated["resolved_at"])
            return safe, True
