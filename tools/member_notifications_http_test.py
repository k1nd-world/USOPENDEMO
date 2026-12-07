"""Exercise private notifications through the same HTTP paths as the app."""

import os
from pathlib import Path
import runpy
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

from personal_profile_test import InviteForm
from server_contract_test import Client, enforcement


ROOT = Path(__file__).resolve().parents[1]
PASSWORD = "fictional notification test password"
MODERATOR = "fictional notification moderator password"


class MemberNotificationsHTTPTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="k1nd-notifications-test-")
        self.addCleanup(directory.cleanup)
        environment = patch.dict(os.environ, {
            "K1ND_DATA_DIR": directory.name, "K1ND_SECURE_COOKIES": "0",
            "K1ND_DEMO_PIN": "6253", "K1ND_MODERATOR_PASSWORD": MODERATOR,
        })
        environment.start()
        self.addCleanup(environment.stop)
        app = runpy.run_path(str(ROOT / "serve.py"), run_name="member_notifications_http_test")
        self.app = app

        class QuietHandler(app["SPAHandler"]):
            def log_message(self, *_):
                pass

        server = app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler)
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(server.server_close)
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        self.staff = Client(self.base)
        self.assertEqual(self.staff.login("u_admin", MODERATOR)[0], 200)

    def create_account(self, handle, account_type="member"):
        status, invite = self.staff.call("/api/profile/invitations", {"accountType": account_type})
        self.assertEqual(status, 201, invite)
        client = InviteForm(self.base)
        status, session = client.call("/api/profile/create", {
            "invitation": invite["code"], "handle": handle, "password": PASSWORD,
            "profile": {"displayName": handle.title()},
        })
        self.assertEqual(status, 201, session)
        client.csrf = session["csrfToken"]
        return client

    def checked_content(self, client, text, kind, *, post_id=None, parent_id=None, outcome="clean"):
        target = {"postId": post_id, "parentId": parent_id} if kind == "comment" else {}
        status, receipt = client.call("/api/moderation/enforce", enforcement(text, kind, client=outcome, context=target))
        self.assertEqual((status, receipt.get("outcome")), (200, outcome), receipt)
        return {"contentType": kind, "text": text, "signature": receipt["signature"],
                "receiptId": receipt["receiptId"], "metadata": target or {"sport": "tennis"}}

    def publish(self, client, request):
        status, payload = client.call("/api/publications/commit", request)
        self.assertEqual(status, 201, payload)
        return payload["content"]

    def inbox(self, client):
        status, result = client.call("/api/notifications")
        self.assertEqual(status, 200, result)
        return result

    def test_mentions_are_private_idempotent_and_read_state_stays_on_account(self):
        publisher = self.create_account("fixtureauthor", "publisher")
        recipient = self.create_account("fixturereader")
        guest = Client(self.base)
        self.assertEqual(guest.call("/api/notifications")[0], 401)
        self.assertEqual(self.inbox(recipient)["unread"], 0)
        request = self.checked_content(publisher, "Great tennis, @FixtureReader! Good to see you, @fixturereader.", "post")
        post = self.publish(publisher, request)
        self.assertEqual(self.publish(publisher, request)["id"], post["id"])
        result = self.inbox(recipient)
        self.assertEqual(result["unread"], 1)
        first = result["notifications"][0]
        self.assertEqual((first["kind"], first["postId"], first["replyId"]), ("mention", post["id"], None))
        self.assertFalse(self.inbox(publisher)["notifications"])
        self.assertNotIn("notifications", guest.call("/api/platform/bootstrap")[1])
        self.assertEqual(recipient.call("/api/notifications/read", {"id": first["id"]}, csrf=False)[0], 403)
        self.assertEqual(publisher.call("/api/notifications/read", {"id": first["id"]})[0], 200)
        self.assertIsNone(self.inbox(recipient)["notifications"][0]["readAt"])

        second_post = self.publish(publisher, self.checked_content(publisher, "Another good match, @fixturereader.", "post"))
        status, marked = recipient.call("/api/notifications/read", {"through": first["id"]})
        self.assertEqual((status, marked["unread"]), (200, 1))
        another_session = Client(self.base)
        self.assertEqual(another_session.login("member_fixturereader", PASSWORD)[0], 200)
        notifications = self.inbox(another_session)["notifications"]
        self.assertEqual(notifications[0]["postId"], second_post["id"])
        self.assertIsNone(notifications[0]["readAt"])
        self.assertTrue(notifications[1]["readAt"])

    def test_comment_and_reviewed_reply_alerts_open_the_exact_public_item(self):
        publisher = self.create_account("fixturepublisher", "publisher")
        receiver = self.create_account("fixturesportfan")
        preview = Client(self.base)
        self.assertEqual(preview.login("u_adult", "6253")[0], 200)
        post = self.publish(publisher, self.checked_content(publisher, "The practice court was busy today.", "post"))
        comment = self.publish(preview, self.checked_content(preview, "Great footwork, @fixturepublisher.", "comment",
                                                            post_id=post["id"]))
        first = self.inbox(publisher)["notifications"][0]
        self.assertEqual((first["kind"], first["postId"], first["replyId"]), ("comment", post["id"], comment["id"]))
        self.assertEqual(self.inbox(publisher)["unread"], 1)
        root = self.publish(receiver, self.checked_content(receiver, "That final set was excellent.", "comment", post_id="p1"))
        reply = self.checked_content(publisher, "Good point about the last rally, @fixturesportfan.", "comment",
                                     post_id="p1", parent_id=root["id"], outcome="review")
        status, submission = publisher.call("/api/submissions", reply)
        self.assertEqual(status, 201, submission)
        self.assertEqual(self.inbox(receiver)["unread"], 0)
        resolution = {"submissionId": submission["submission"]["id"], "decision": "approved",
                      "reason": "Reviewed the contribution and approved it for publication."}
        status, approved = self.staff.call("/api/submissions/resolve", resolution)
        self.assertEqual(status, 200, approved)
        self.assertEqual(self.staff.call("/api/submissions/resolve", resolution)[0], 200)
        result = self.inbox(receiver)
        self.assertEqual(result["unread"], 1)
        newest = result["notifications"][0]
        self.assertEqual((newest["kind"], newest["postId"], newest["replyId"]),
                         ("reply", "p1", approved["submission"]["commentId"]))

        with self.app["PLATFORM"].connect() as database:
            database.execute("UPDATE platform_comments SET moderation_status='removed' WHERE content_id=?", (root["id"],))
        self.assertEqual(self.inbox(receiver)["notifications"], [])
        self.assertEqual(receiver.call("/api/notifications/unread")[1]["unread"], 0)

    def test_mentions_use_public_handle_boundaries_and_empty_inbox_validates_cursor(self):
        from member_notifications import mentioned_handles
        samples = "Hi (@FixtureFan), @second12. user@skipme.net /@notatag @alpha-beta @a1 @Kind @éfan"
        self.assertEqual(mentioned_handles(samples), {"fixturefan", "second12"})
        client = self.create_account("fixtureempty")
        self.assertEqual(self.inbox(client)["notifications"], [])
        self.assertEqual(client.call("/api/notifications?before=invalid")[0], 400)
        self.assertEqual(client.call("/api/notifications/read", {"id": True})[0], 400)


if __name__ == "__main__":
    unittest.main()
