"""Author-only changes to an existing public post."""
import hashlib
import json

from evidence_store import now_iso
from policy_engine import RANK
from post_attachment import SAMPLE_PHOTOS
from public_emoji import validate_public_emoji


class PostConflict(ValueError):
    pass


class PostManagement:
    def __init__(self, platform):
        self.platform = platform
        self.evidence = platform.evidence
        with platform.lock, platform.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS post_edit_receipts (
                post_id TEXT NOT NULL REFERENCES platform_posts(content_id),
                revision INTEGER NOT NULL,
                receipt_id TEXT NOT NULL UNIQUE REFERENCES decisions(receipt_id),
                PRIMARY KEY(post_id, revision)
            )""")

    @staticmethod
    def _request(payload, fields):
        if not isinstance(payload, dict) or payload.keys() != {"postId", "expectedRevision", *fields}:
            raise ValueError("Provide the post and its current revision.")
        post_id, revision = payload["postId"], payload["expectedRevision"]
        if not isinstance(post_id, str) or not 0 < len(post_id) <= 160 or type(revision) is not int or revision < 0:
            raise ValueError("Provide the post and its current revision.")
        return post_id, revision

    @staticmethod
    def _owned_post(db, actor_id, post_id):
        row = db.execute("""SELECT p.*,u.can_post AS author_can_post FROM platform_posts p
            JOIN platform_users u ON u.user_id=p.author_id AND u.active=1
            WHERE p.content_id=? AND p.author_id=? AND p.publication_id IS NOT NULL""", (post_id, actor_id)).fetchone()
        if not row or not row["publication_id"]:
            raise PermissionError("You can only manage your own published posts.")
        return row

    def edit(self, actor_id, payload, classify, preview):
        post_id, expected = self._request(payload, ("text", "imageAlt"))
        text, description = payload["text"], payload["imageAlt"]
        if not isinstance(text, str) or not isinstance(description, str):
            raise ValueError("Enter valid post text and a photo description.")
        text, description = text.strip(), description.strip()
        if len(text) > 5000 or len(description) > 300:
            raise ValueError("Use up to 5,000 characters for the post and 300 for the photo description.")
        validate_public_emoji(text)
        validate_public_emoji(description)

        with self.platform.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = self._owned_post(db, actor_id, post_id)
            original_image = row["image_url"]
            if row["moderation_status"] == "removed":
                raise PostConflict("This post was removed and can no longer be edited.")
            if not row["author_can_post"]:
                raise PermissionError("Posting access is required to edit a published post.")
            if not text:
                if not original_image:
                    raise ValueError("Write something to keep this post.")
                text = "📷"
            if description and not original_image:
                raise ValueError("You can describe a photo only when the post has one.")
            same = (text, description) == (row["content"], row["image_alt"] or "")
            if row["revision"] != expected and not (same and row["revision"] == expected + 1):
                raise PostConflict("This post changed. Reload it before editing again.")
            if same:
                return {"content": self.platform._post_payload(row)}, None

            # The attachment is immutable here. Retain its original approval
            # and check for any subsequent explicit image block.
            original_media = db.execute("""SELECT d.media_sha256, m.server_outcome FROM publications p
                JOIN decisions d ON d.receipt_id=p.receipt_id
                LEFT JOIN media_evidence m ON m.sha256=d.media_sha256 WHERE p.publication_id=?""",
                (row["publication_id"],)).fetchone()
            if original_media and original_media["server_outcome"] == "block":
                return None, {"category": "media_safety", "error": "The photo attached to this post did not pass the safety check."}
            if original_image and row["photo_key"] and SAMPLE_PHOTOS.get(row["photo_key"]) != original_image:
                return None, {"category": "media_safety", "error": "The original photo could not be verified."}
            checks = [("post", classify(text))]
            if description:
                checks.extend((("photo description", classify(description)), ("post", classify(f"{text}\n{description}"))))
            field, decision = max(checks, key=lambda item: RANK[item[1]["outcome"]])
            allowed = decision["outcome"] == "clean"
            revision = row["revision"] + 1
            binding = json.dumps([post_id, revision, text, description, hashlib.sha256((original_image or "").encode()).hexdigest()],
                                 ensure_ascii=False, separators=(",", ":"))
            receipt = self.evidence.record_decision({
                "userId": actor_id, "contentType": "post_edit",
                "contentHash": hashlib.sha256(binding.encode()).hexdigest(), "textPreview": preview(text, decision["outcome"]),
                "clientOutcome": "not_applicable", "serverOutcome": decision["outcome"], "finalOutcome": decision["outcome"],
                "category": decision["category"], "reason": decision["reason"], "policyVersion": decision["policyVersion"],
                "matchedRuleIds": decision.get("matchedRuleIds", []),
                "mediaSha256": original_media["media_sha256"] if original_media else None,
            }, db=db)
            if not allowed:
                return None, {"category": decision["category"], "error": f"The automated check flagged this {field}. Edit it and try saving again."}
            edited_at = receipt["createdAt"]
            db.execute("""UPDATE platform_posts SET content=?,image_alt=?,revision=?,edited_at=?
                WHERE content_id=?""", (text, description or None, revision, edited_at, post_id))
            db.execute("INSERT INTO post_edit_receipts VALUES (?,?,?)", (post_id, revision, receipt["receiptId"]))
            db.execute("UPDATE decisions SET status='post_revision_applied' WHERE receipt_id=?", (receipt["receiptId"],))
            return {"content": self.platform._post(db, post_id)}, None

    def remove(self, actor_id, payload):
        post_id, expected = self._request(payload, ())
        with self.platform.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = self._owned_post(db, actor_id, post_id)
            revision = row["revision"]
            if row["moderation_status"] != "removed":
                if revision != expected:
                    raise PostConflict("This post changed. Reload it before removing it.")
                revision += 1
                db.execute("UPDATE platform_posts SET moderation_status='removed',revision=? WHERE content_id=?", (revision, post_id))
                db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
            # An owner's removal request still counts when moderation already hid the post.
            db.execute("INSERT OR IGNORE INTO platform_author_post_removals VALUES (?,?)", (post_id, now_iso()))
            return {"removedId": post_id, "revision": revision}
