"""Private, receipt-bound post review with atomic moderator publication."""
import base64
import hashlib
import hmac
import json
import re
import uuid

from evidence_store import now_iso
from public_emoji import validate_public_emoji


PHOTOS = {
    "action": "/assets/images/player-action.jpg",
    "stadium": "/assets/images/stadium.jpg",
    "clay": "/assets/images/clay-lines.jpg",
    "ball": "/assets/images/tennis-ball.jpg",
}
SPORTS = {"tennis", "football", "rugby", "cricket", "motorsport", "athletics", "basketball"}


class SubmissionStore:
    def __init__(self, platform, evidence):
        self.platform = platform
        self.evidence = evidence
        self.lock = evidence.lock
        with self.lock, platform.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS post_submissions (
                    submission_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE,
                    user_id TEXT NOT NULL, original_text TEXT NOT NULL, metadata_json TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('pending','approved','declined')),
                    reason TEXT NOT NULL, created_at TEXT NOT NULL, resolved_at TEXT,
                    resolved_by TEXT, content_id TEXT,
                    FOREIGN KEY(receipt_id) REFERENCES decisions(receipt_id),
                    FOREIGN KEY(user_id) REFERENCES platform_users(user_id),
                    FOREIGN KEY(content_id) REFERENCES platform_posts(content_id)
                );
                CREATE INDEX IF NOT EXISTS idx_post_submissions_author
                    ON post_submissions(user_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_post_submissions_queue
                    ON post_submissions(status, created_at);
            """)

    @staticmethod
    def _safe(row):
        metadata = json.loads(row["metadata_json"])
        return {
            "id": row["submission_id"], "receiptId": row["receipt_id"], "contentType": "post",
            "status": row["status"], "createdAt": row["created_at"], "resolvedAt": row["resolved_at"],
            "reason": row["reason"], "sport": metadata["sport"],
            "contentId": row["content_id"], "postId": row["content_id"],
            "url": "/feed?post=" + row["content_id"] if row["content_id"] else None,
        }

    def mine(self, user):
        with self.lock, self.platform.connect() as db:
            return [self._safe(row) for row in db.execute(
                "SELECT * FROM post_submissions WHERE user_id=? ORDER BY created_at DESC", (user["id"],))]

    def review_queue(self, admin):
        if admin.get("role") != "admin":
            raise PermissionError("Moderator permission is required.")
        with self.lock, self.platform.connect() as db:
            return [dict(self._safe(row), userId=row["user_id"], text=row["original_text"],
                         metadata=json.loads(row["metadata_json"])) for row in db.execute(
                "SELECT * FROM post_submissions WHERE status='pending' ORDER BY created_at")]

    def _metadata(self, value, receipt, db, classify):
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
            raise ValueError("Please revise the image description.")
        return {"sport": sport, "photoKey": photo, "imageUrl": image,
                "imageAlt": alt or ("Uploaded image" if image else None)}

    def submit(self, user, payload, classify):
        if not user.get("canPost"):
            raise PermissionError("This account does not have posting permission.")
        if payload.get("contentType", "post") != "post":
            raise ValueError("Only posts can be submitted through this review queue.")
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
            if (receipt["content_type"] != "post" or receipt["final_outcome"] not in {"warning", "review"}
                    or not hmac.compare_digest(receipt["signature"], str(payload.get("signature") or ""))
                    or not hmac.compare_digest(receipt["content_hash"], hashlib.sha256(text.encode("utf-8")).hexdigest())):
                raise ValueError("The submission does not match a reviewable moderation receipt.")
            metadata = self._metadata(payload.get("metadata") or {}, receipt, db, classify)
            encoded = json.dumps(metadata, sort_keys=True)
            existing = db.execute("SELECT * FROM post_submissions WHERE receipt_id=?", (receipt["receipt_id"],)).fetchone()
            if existing:
                if existing["original_text"] != text or existing["metadata_json"] != encoded:
                    raise ValueError("This receipt has already been submitted with different details.")
                return self._safe(existing), False
            if db.execute("SELECT 1 FROM publications WHERE receipt_id=?", (receipt["receipt_id"],)).fetchone():
                raise ValueError("This receipt has already been published.")
            submission_id = "sub_" + uuid.uuid4().hex
            db.execute("""INSERT INTO post_submissions
                (submission_id,receipt_id,user_id,original_text,metadata_json,status,reason,created_at)
                VALUES (?,?,?,?,?,'pending',?,?)""", (submission_id, receipt["receipt_id"], user["id"], text,
                encoded, "Your post is private while a moderator reviews it.", now_iso()))
            db.execute("UPDATE decisions SET status='review_submitted' WHERE receipt_id=?", (receipt["receipt_id"],))
            return self._safe(db.execute("SELECT * FROM post_submissions WHERE submission_id=?", (submission_id,)).fetchone()), True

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
            row = db.execute("SELECT * FROM post_submissions WHERE submission_id=?", (payload.get("submissionId"),)).fetchone()
            if not row:
                raise ValueError("The submission could not be found.")
            if row["status"] != "pending":
                if row["status"] == decision:
                    return self._safe(row), False
                raise ValueError("This submission has already received a different decision.")
            content_id = None
            if decision == "approved":
                rejected = publication_guard(row["original_text"])
                if rejected:
                    raise ValueError("This original cannot be approved under the current publication safeguards. Decline it with a safe explanation.")
                author = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (row["user_id"],)).fetchone()
                if not author or not author["can_post"]:
                    raise ValueError("The author no longer has posting permission.")
                receipt = db.execute("SELECT * FROM decisions WHERE receipt_id=?", (row["receipt_id"],)).fetchone()
                if (not receipt or receipt["user_id"] != row["user_id"] or receipt["final_outcome"] not in {"warning", "review"}
                        or receipt["content_hash"] != hashlib.sha256(row["original_text"].encode("utf-8")).hexdigest()):
                    raise ValueError("The stored moderation receipt no longer matches this post.")
                metadata = self._metadata(json.loads(row["metadata_json"]), receipt, db, classify)
                publication_id, content_id, created = "pub_" + uuid.uuid4().hex, "p_" + uuid.uuid4().hex, now_iso()
                db.execute("""INSERT INTO publications
                    (publication_id,receipt_id,user_id,content_type,content_hash,created_at) VALUES (?,?,?,'post',?,?)""",
                    (publication_id, row["receipt_id"], row["user_id"], receipt["content_hash"], created))
                evidence = {"serverReceipt": {"id": row["receipt_id"], "publicationId": publication_id,
                    "publicationAuthorized": True, "durable": True, "signature": receipt["signature"],
                    "policyVersion": receipt["policy_version"], "createdAt": receipt["created_at"]},
                    "review": {"submissionId": row["submission_id"], "status": "approved", "resolvedAt": created}}
                db.execute("""INSERT INTO platform_posts
                    (content_id,publication_id,author_id,content,sport,image_url,image_alt,photo_key,moderation_status,moderation_json,created_at)
                    VALUES (?,?,?,?,?,?,?,?,'approved_after_review',?,?)""", (content_id, publication_id, row["user_id"],
                    row["original_text"], metadata["sport"], metadata["imageUrl"], metadata["imageAlt"], metadata["photoKey"], json.dumps(evidence), created))
            db.execute("""UPDATE post_submissions SET status=?,reason=?,resolved_at=?,resolved_by=?,content_id=?
                WHERE submission_id=? AND status='pending'""", (decision, reason, now_iso(), admin["id"], content_id, row["submission_id"]))
            db.execute("UPDATE decisions SET status=? WHERE receipt_id=?", ("review_" + decision, row["receipt_id"]))
            db.execute("UPDATE moderation_cases SET status='resolved',updated_at=? WHERE receipt_id=?", (now_iso(), row["receipt_id"]))
            return self._safe(db.execute("SELECT * FROM post_submissions WHERE submission_id=?", (row["submission_id"],)).fetchone()), True
