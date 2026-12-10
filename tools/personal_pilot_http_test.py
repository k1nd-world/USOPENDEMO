"""Personal pilot participation over HTTP using a fresh disposable local DB."""
from datetime import datetime, timezone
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
POST_TEXT = "A patient rally made the difference."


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
            POST_TEXT, content_type,
            context={"postId":post_id, "parentId":parent_id},
        ))

    def publish(self, client, receipt, post_id, parent_id=None):
        return client.call("/api/publications/commit", {
            "userId":"u_admin", "contentType":"comment", "text":POST_TEXT,
            "receiptId":receipt["receiptId"], "signature":receipt["signature"],
            "metadata":{"postId":post_id, "parentId":parent_id},
        })

    def publish_post(self, client):
        metadata = {"sport":"football"}
        status, receipt = client.call("/api/moderation/enforce", enforcement(POST_TEXT, content_type="post", context=metadata))
        self.assertEqual((status, receipt.get("outcome")), (200, "clean"), receipt)
        status, post = client.call("/api/publications/commit", {"contentType":"post", "text":POST_TEXT,
            "receiptId":receipt["receiptId"], "signature":receipt["signature"], "metadata":metadata})
        self.assertEqual(status, 201, post)
        return post["content"]

    def test_invited_member_can_post_and_reply_in_publications_and_designated_samples(self):
        client, user = self.member()
        self.assertEqual((user["role"], user["verificationStatus"], user["canPost"]), ("observer", "unverified", True))
        config = Client(self.base).call("/api/platform/bootstrap")[1]["participation"]
        self.assertEqual(config["personalCommentPostIds"], ["p1", "p2"])
        self.assertTrue(config["personalPosts"])
        self.assertTrue(config["personalCommentPublications"])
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
        post = self.publish_post(client)
        second, second_user = self.member()
        status, receipt = self.check(second, post["id"])
        self.assertEqual((status, receipt.get("outcome")), (200, "clean"), receipt)
        self.assertEqual(self.publish(second, receipt, "p1")[0], 403)
        status, response = self.publish(second, receipt, post["id"])
        self.assertEqual(status, 201, response)
        comment = response["content"]
        self.assertEqual((comment["authorId"], comment["postId"]), (second_user["id"], post["id"]))
        status, receipt = self.check(client, post["id"], comment["id"])
        self.assertEqual(status, 200, receipt)
        self.assertEqual(self.publish(client, receipt, post["id"], comment["id"])[0], 201)
        self.assertEqual(self.check(Client(self.base), "p1")[0], 401)
        self.assertEqual(self.check(Client(self.base), None, content_type="post")[0], 401)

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

    def test_existing_member_default_and_publishers_migrate_without_overwriting_revocations(self):
        old_member, old = self.member()
        publisher, previous_publisher = self.member()
        restricted, revoked = self.member()
        restored, previously_restored = self.member()
        now = datetime.now(timezone.utc).isoformat()
        changed = [(revoked["id"], "u_admin", 1, now), (revoked["id"], "u_admin", 0, now),
                   (previously_restored["id"], "u_admin", 0, now), (previously_restored["id"], "u_admin", 1, now)]
        with self.server.PLATFORM.connect() as db:
            db.executemany("UPDATE platform_users SET can_post=0 WHERE user_id=?",
                           [(old["id"],), (revoked["id"],), (previously_restored["id"],)])
            db.executemany("INSERT INTO publishing_access_changes(user_id,owner_id,can_post,created_at) VALUES (?,?,?,?)", changed)
        self.assertFalse(old_member.call("/api/auth/session")[1]["user"]["canPost"])
        self.assertTrue(publisher.call("/api/auth/session")[1]["user"]["canPost"])
        for _ in range(2):
            self.server.PlatformStore(ROOT, self.server.EVIDENCE)
        for account in (old_member, publisher, restored):
            profile = account.call("/api/auth/session")[1]["user"]
            self.assertTrue(profile["canPost"])
            self.assertEqual((profile["role"], profile["verificationStatus"]), ("observer", "unverified"))
            self.assertEqual(self.check(account, None, content_type="post")[0], 200)
        self.assertFalse(restricted.call("/api/auth/session")[1]["user"]["canPost"])
        self.assertEqual(self.check(restricted, None, content_type="post")[0], 403)
        self.assertEqual(self.check(restricted, "p1")[0], 200)
        self.assertEqual(publisher.call("/api/auth/session")[1]["user"]["id"], previous_publisher["id"])
        with self.server.PLATFORM.connect() as db:
            self.assertEqual([tuple(row) for row in db.execute(
                "SELECT user_id,owner_id,can_post,created_at FROM publishing_access_changes ORDER BY change_id")], changed)

    def test_hidden_public_post_and_ancestors_do_not_accept_comments(self):
        author, _ = self.member()
        viewer, viewer_user = self.member()
        post = self.publish_post(author)
        status, receipt = self.check(author, post["id"])
        self.assertEqual(status, 200, receipt)
        status, result = self.publish(author, receipt, post["id"])
        self.assertEqual(status, 201, result)
        parent = result["content"]["id"]
        status, pending = self.check(viewer, post["id"], parent)
        self.assertEqual(status, 200, pending)
        report = {"targetType":"comment", "targetId":parent, "reason":"Personal abuse"}
        status, result = viewer.call("/api/reports", report)
        self.assertEqual(status, 201, result)
        self.assertEqual(self.check(viewer, post["id"], parent)[0], 403)
        self.assertEqual(self.publish(viewer, pending, post["id"], parent)[0], 403)
        status, pending = self.check(viewer, post["id"])
        self.assertEqual(status, 200, pending)
        with self.server.PLATFORM.connect() as db:
            db.execute("INSERT INTO safety_intake_hidden VALUES (?,?)",
                       (viewer_user["id"], "/feed?post=" + post["id"]))
        self.assertEqual(self.check(viewer, post["id"])[0], 403)
        self.assertEqual(self.publish(viewer, pending, post["id"])[0], 403)


if __name__ == "__main__":
    unittest.main()
