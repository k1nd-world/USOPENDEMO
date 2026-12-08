"""Personal pilot participation over HTTP using a fresh disposable local DB."""
import importlib.util
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server_contract_test import Client, enforcement
from personal_profile_test import InviteForm, signup_photo
from issue_profile_invite import issue

ROOT = Path(__file__).resolve().parents[1]


class PersonalPilotHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        os.environ.update(K1ND_DATA_DIR=cls.temp.name, K1ND_DEMO_PIN="6253", K1ND_SECURE_COOKIES="0")
        spec = importlib.util.spec_from_file_location("personal_pilot_server", ROOT / "serve.py")
        cls.server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.server)

        class QuietHandler(cls.server.SPAHandler):
            def log_message(self, *args):
                pass

        http = cls.server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.base = "http://127.0.0.1:" + str(http.server_port)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(http.shutdown)

    def member(self):
        client = InviteForm(self.base)
        status, result = client.call("/api/profile/create", {
            "invitation": issue(self.server.EVIDENCE.db_path), "handle":"Pilot" + uuid.uuid4().hex[:12],
            "password":"a fictional pilot member password", "profile":{"displayName":"Fictional Pilot Member", "bio":"Tennis conversations."},
            "avatar":signup_photo(),
        })
        self.assertEqual(status, 201, result)
        client.csrf = result["csrfToken"]
        return client, result["user"]

    def check(self, client, post_id, parent_id=None, content_type="comment"):
        return client.call("/api/moderation/enforce", enforcement(
            "A patient rally made the difference.", content_type,
            context={"postId":post_id, "parentId":parent_id},
        ))

    def publish(self, client, receipt, post_id, parent_id=None):
        return client.call("/api/publications/commit", {
            "userId":"u_admin", "contentType":"comment", "text":"A patient rally made the difference.",
            "receiptId":receipt["receiptId"], "signature":receipt["signature"],
            "metadata":{"postId":post_id, "parentId":parent_id},
        })

    def test_invited_member_comments_and_replies_only_in_pilot_roots(self):
        client, user = self.member()
        self.assertEqual((user["role"], user["verificationStatus"], user["canPost"]), ("observer", "unverified", False))
        config = Client(self.base).call("/api/platform/bootstrap")[1]["participation"]
        self.assertEqual(config["personalCommentPostIds"], ["p1", "p2"])
        for post_id, parent_id in (("p1", None), ("p2", "c5")):
            status, receipt = self.check(client, post_id, parent_id)
            self.assertEqual((status, receipt.get("outcome")), (200, "clean"), receipt)
            status, result = self.publish(client, receipt, post_id, parent_id)
            self.assertEqual(status, 201, result)
            self.assertEqual((result["content"]["authorId"], result["content"]["postId"], result["content"]["parentId"]), (user["id"], post_id, parent_id))
        self.assertEqual(self.check(client, "p3")[0], 403)
        self.assertEqual(self.check(client, None)[0], 403)
        self.assertEqual(self.check(client, "p1", "c5")[0], 403)
        self.assertEqual(self.check(client, "p1", "missing")[0], 403)
        self.assertEqual(self.check(client, "p1", content_type="post")[0], 403)
        self.assertEqual(self.check(Client(self.base), "p1")[0], 401)

    def test_commit_and_store_revalidate_scope_before_publication(self):
        client, user = self.member()
        status, receipt = self.check(client, "p1")
        self.assertEqual(status, 200, receipt)
        with self.server.EVIDENCE.connect() as db:
            before = db.execute("SELECT COUNT(*) FROM publications").fetchone()[0]
        self.assertEqual(self.publish(client, receipt, "p3")[0], 403)
        self.assertEqual(self.publish(client, receipt, "p2")[0], 403)
        self.assertEqual(self.publish(client, receipt, "p1", "c5")[0], 403)
        status, reply_receipt = self.check(client, "p1", "c1")
        self.assertEqual(status, 200, reply_receipt)
        self.assertEqual(self.publish(client, reply_receipt, "p1", None)[0], 403)
        with self.server.EVIDENCE.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM publications").fetchone()[0], before)
        with self.assertRaises(PermissionError):
            self.server.PLATFORM.create_publication("fictional-bypass", receipt["receiptId"], user, "comment", "A patient rally made the difference.", {"postId":"p3"})
        with self.assertRaises(PermissionError):
            self.server.PLATFORM.create_publication("fictional-bypass-post", receipt["receiptId"], {**user, "canPost":True}, "post", "A patient rally made the difference.")
        with self.server.PLATFORM.connect() as db:
            db.execute("UPDATE platform_posts SET moderation_status='removed' WHERE content_id='p1'")
        try:
            self.assertEqual(self.check(client, "p1")[0], 403)
            self.assertEqual(self.publish(client, receipt, "p1")[0], 403)
        finally:
            with self.server.PLATFORM.connect() as db:
                db.execute("UPDATE platform_posts SET moderation_status='clean' WHERE content_id='p1'")

    def test_ordinary_verified_preview_permissions_are_unchanged(self):
        client = Client(self.base)
        self.assertEqual(client.login("u_adult", "6253")[0], 200)
        status, receipt = self.check(client, "p3")
        self.assertEqual(status, 200, receipt)
        self.assertEqual(self.publish(client, receipt, "p3")[0], 201)
        self.assertEqual(self.check(client, "p1", content_type="post")[0], 403)


if __name__ == "__main__":
    unittest.main()
