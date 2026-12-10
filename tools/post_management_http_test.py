"""Exercise post edits/removal with a disposable server, accounts, and posts."""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from server_contract_test import Client, enforcement


ROOT = Path(__file__).resolve().parents[1]
CAPTION = "A well-placed serve settled the first set."


class PostManagementHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="k1nd-managed-posts-")
        cls.addClassCleanup(temp.cleanup)
        env = patch.dict(os.environ, {"K1ND_DATA_DIR": temp.name, "K1ND_SECURE_COOKIES": "0",
                                     "K1ND_OWNER_PROFILE_ID": "member_n1m"})
        env.start()
        cls.addClassCleanup(env.stop)
        cls.app = runpy.run_path(str(ROOT / "serve.py"), run_name="post_management_http")
        from platform_store import DEMO_PINS

        cls.demo_pins = DEMO_PINS

        class Handler(cls.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        http = cls.app["ThreadingHTTPServer"](("127.0.0.1", 0), Handler)
        cls.base = f"http://127.0.0.1:{http.server_port}"
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(http.shutdown)

    def client(self, handle="u_trusted"):
        client = Client(self.base)
        status, result = client.login(handle, self.demo_pins[handle])
        self.assertEqual(status, 200, result)
        return client

    def publish(self, client, text, *, kind="post", metadata=None, **evidence):
        metadata = metadata or {}
        status, receipt = client.call("/api/moderation/enforce", enforcement(text, content_type=kind, context=metadata, **evidence))
        self.assertEqual((status, receipt["outcome"]), (200, "clean"), receipt)
        status, result = client.call("/api/publications/commit", {"text": text, "contentType": kind, "metadata": metadata,
            "receiptId": receipt["receiptId"], "signature": receipt["signature"]})
        self.assertEqual(status, 201, result)
        return result["content"]

    def feed(self):
        status, body = Client(self.base).call("/api/platform/bootstrap")
        self.assertEqual(status, 200, body)
        return body

    @staticmethod
    def action(post, **fields):
        return {"postId": post["id"], "expectedRevision": post["revision"], **fields}

    def test_author_edit_moderates_and_preserves_the_thread_image_and_publication(self):
        author, reader = self.client(), self.client("u_fan")
        post = self.publish(author, CAPTION, metadata={
            "photoKey": "ball", "imageUrl": "/assets/images/tennis-ball.jpg", "imageAlt": "Ball on the court.",
        }, photoKey="ball")
        reply = self.publish(reader, "The rallies were great to watch.", kind="comment", metadata={"postId": post["id"]})
        self.assertEqual(reader.call("/api/social/preferences", {"kind": "like", "targetId": post["id"], "active": True})[0], 200)
        update = self.action(post, text="The serve helped settle the first set.", imageAlt="A yellow tennis ball by the line.")

        for value, field, category in (
                ("I lost my bet", "text", "gambling_disclosure"),
                ("I think she looks like a man", "text", "gendered_appearance_abuse"),
                ("The umpire took a bribe.", "text", "bribery_allegation"),
                ("Write to me at player@example.invalid.", "imageAlt", "personal_contact")):
            status, rejected = author.call("/api/posts/edit", {**update, field: value})
            self.assertEqual((status, rejected.get("code")), (422, "post_revision_requires_edit"), rejected)
            self.assertEqual(rejected["category"], category)
            self.assertNotIn(value, rejected["error"])
            self.assertEqual(next(row for row in self.feed()["posts"] if row["id"] == post["id"]), post)
        self.assertEqual(Client(self.base).call("/api/posts/edit", update)[0], 401)
        self.assertEqual(author.call("/api/posts/edit", update, csrf=False)[0], 403)
        self.assertEqual(reader.call("/api/posts/edit", update)[0], 403)
        self.assertEqual(author.call("/api/posts/edit", {**update, "imageUrl": "/other.jpg"})[0], 400)

        status, response = author.call("/api/posts/edit", update)
        self.assertEqual(status, 200, response)
        edited = response["content"]
        for key in ("id", "publicationId", "authorId", "createdAt", "imageUrl", "photoKey", "moderationEvidence"):
            self.assertEqual(edited[key], post[key], key)
        self.assertEqual((edited["content"], edited["imageAlt"], edited["revision"]), (update["text"], update["imageAlt"], 1))
        self.assertTrue(edited["editedAt"])
        self.assertEqual(author.call("/api/posts/edit", update), (status, response))
        self.assertEqual(author.call("/api/posts/edit", {**update, "text": "Another caption."})[0], 409)
        public = self.feed()
        self.assertEqual([p for p in public["posts"] if p["id"] == post["id"]], [edited])
        self.assertIn(reply, public["comments"])
        self.assertEqual(public["social"]["likeCounts"][post["id"]], 1)
        with self.app["EVIDENCE"].connect() as db:
            rows = db.execute("""SELECT d.* FROM post_edit_receipts r JOIN decisions d ON d.receipt_id=r.receipt_id
                WHERE r.post_id=?""", (post["id"],)).fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["content_type"], rows[0]["final_outcome"], rows[0]["status"]),
                         ("post_edit", "clean", "post_revision_applied"))
        self.assertRegex(rows[0]["signature"], r"^[a-f0-9]{64}$")

    def test_removal_is_author_only_retryable_and_hides_replies_and_social_counts(self):
        author, reader = self.client(), self.client("u_fan")
        post = self.publish(author, CAPTION)
        reply = self.publish(reader, "A lovely point.", kind="comment", metadata={"postId": post["id"]})
        reader.call("/api/social/preferences", {"kind": "like", "targetId": post["id"], "active": True})
        before = self.feed()["social"]["revision"]
        request = self.action(post)
        self.assertEqual(reader.call("/api/posts/remove", request)[0], 403)
        self.assertEqual(author.call("/api/posts/remove", request, csrf=False)[0], 403)
        self.assertEqual(author.call("/api/posts/remove", {**request, "expectedRevision": 3})[0], 409)
        status, removed = author.call("/api/posts/remove", request)
        self.assertEqual((status, removed["removedId"], removed["revision"]), (200, post["id"], 1))
        self.assertEqual(removed["social"]["revision"], before + 1)
        self.assertNotIn(post["id"], removed["social"]["likeCounts"])
        self.assertEqual(author.call("/api/posts/remove", request), (200, removed))
        self.assertEqual(author.call("/api/posts/edit", {**request, "text": "A new caption.", "imageAlt": ""})[0], 409)
        self.assertEqual(reader.call("/api/social/preferences", {"kind": "like", "targetId": post["id"], "active": True})[0], 400)
        public = self.feed()
        self.assertFalse(any(item["id"] == post["id"] for item in public["posts"]))
        self.assertFalse(any(item["id"] == reply["id"] for item in public["comments"]))
        with self.app["PLATFORM"].connect() as db:
            stored = db.execute("SELECT content,moderation_status FROM platform_posts WHERE content_id=?", (post["id"],)).fetchone()
            self.assertEqual(tuple(stored), (CAPTION, "removed"))
            self.assertIsNotNone(db.execute("SELECT 1 FROM platform_comments WHERE content_id=?", (reply["id"],)).fetchone())

    def test_simultaneous_edit_and_remove_cannot_both_commit_with_one_revision(self):
        author, second_session = self.client(), self.client()
        post = self.publish(author, CAPTION)
        with ThreadPoolExecutor(max_workers=2) as pool:
            edit = pool.submit(author.call, "/api/posts/edit", self.action(post, text="A patient serve found the line.", imageAlt=""))
            remove = pool.submit(second_session.call, "/api/posts/remove", self.action(post))
            results = edit.result(), remove.result()
        self.assertEqual(sorted(status for status, _ in results), [200, 409])
        with self.app["PLATFORM"].connect() as db:
            self.assertEqual(db.execute("SELECT revision FROM platform_posts WHERE content_id=?", (post["id"],)).fetchone()[0], 1)

    def test_edit_does_not_keep_a_photo_known_to_have_failed_a_new_safety_check(self):
        author = self.client()
        raw = (ROOT / "assets/images/tennis-ball.jpg").read_bytes()
        raw, _ = self.app["prepare_post_photo"](raw, "image/jpeg")
        digest = hashlib.sha256(raw).hexdigest()
        evidence = {"sha256": digest, "bytes": len(raw), "ocrTextHash": hashlib.sha256(b"").hexdigest(),
                    "ocrStatus": "active", "visualProvider": "Isolated fixture", "visualStatus": "active",
                    "serverOutcome": "clean", "serverReason": "Isolated fixture"}
        self.app["EVIDENCE"].record_media(evidence, metadata_prepared=True)
        post = self.publish(author, CAPTION, metadata={
            "imageUrl": "data:image/jpeg;base64," + base64.b64encode(raw).decode(),
        }, mediaSha256=digest)
        self.app["EVIDENCE"].record_media({**evidence, "serverOutcome": "block"})
        status, result = author.call("/api/posts/edit", self.action(post, text="Clear words.", imageAlt=""))
        self.assertEqual((status, result.get("category")), (422, "media_safety"), result)
        self.assertEqual(next(row for row in self.feed()["posts"] if row["id"] == post["id"]), post)


if __name__ == "__main__":
    unittest.main()
