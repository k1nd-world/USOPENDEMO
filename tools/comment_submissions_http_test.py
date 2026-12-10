"""Verify the exact review scope and private lifecycle of held comments."""

import json
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client, enforcement


ACCOUNT_PASSWORD = "fixture personal commenter password"
MODERATOR_PASSWORD = "fixture review moderator password"
SUBMISSIONS = "/api/submissions"
QUEUE = SUBMISSIONS + "/review"
RESOLVE = SUBMISSIONS + "/resolve"
REASON = "Reviewed within the original conversation."


class CommentSubmissionsHTTPTest(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-comment-submissions-"))
        self.enterContext(patch.dict(os.environ, {"K1ND_DATA_DIR": temp, "K1ND_DEMO_PIN": "6253",
            "K1ND_SECURE_COOKIES": "0", "K1ND_TRUST_PROXY_HEADERS": "0",
            "K1ND_MODERATOR_PASSWORD": MODERATOR_PASSWORD, "K1ND_OWNER_PROFILE_ID": "member_fixtureowner"}))
        root = Path(__file__).resolve().parents[1]
        self.app = runpy.run_path(str(root / "serve.py"), run_name="comment_submissions_http_test")

        class QuietHandler(self.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        server = self.enterContext(self.app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler))
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        self.guest, self.staff = Client(self.base), Client(self.base)
        self.assertEqual(self.staff.login("u_admin", MODERATOR_PASSWORD)[0], 200)

    def member(self, handle):
        status, invitation = self.staff.call("/api/profile/invitations", {"accountType": "member"})
        self.assertEqual(status, 201)
        client = InviteForm(self.base)
        status, created = client.call("/api/profile/create", {"invitation": invitation["code"], "handle": handle,
            "password": ACCOUNT_PASSWORD, "profile": {"displayName": "Review Fixture"}, "avatar": signup_photo()})
        self.assertEqual(status, 201)
        self.assertTrue(created["user"]["canPost"])
        client.csrf = created["csrfToken"]
        return client

    def receipt_payload(self, author, text, post="p1", parent=None, *, include_scope=True):
        scope = {"postId": post, "parentId": parent}
        status, receipt = author.call("/api/moderation/enforce", enforcement(text, content_type="comment", client="review",
            context=scope if include_scope else None))
        self.assertEqual((status, receipt["outcome"]), (200, "review"))
        return {"contentType": "comment", "text": text, "receiptId": receipt["receiptId"],
                "signature": receipt["signature"], "metadata": scope}

    def feed(self):
        status, data = self.guest.call("/api/platform/bootstrap")
        self.assertEqual(status, 200)
        return data["comments"]

    def totals(self):
        with self.app["PLATFORM"].connect() as db:
            return tuple(db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                         for table in ("publications", "platform_comments", "member_notifications"))

    def test_personal_pending_reply_approves_once_and_survives_new_session(self):
        author = self.member("fixturemember")
        recipient = self.member("fixturerecipient")
        owner = self.member("fixtureowner")
        parent = next(item["id"] for item in self.feed() if item["postId"] == "p1" and not item["parentId"])
        text = "Good rally, @fixturerecipient. The placement worked well."
        payload = self.receipt_payload(author, text, parent=parent)
        self.assertEqual(author.call(SUBMISSIONS, {**payload, "metadata": {"postId": "p2", "parentId": None}})[0], 403)
        self.assertEqual(author.call(SUBMISSIONS, {**payload, "metadata": {"postId": "p1", "parentId": None}})[0], 403)
        self.assertEqual(author.call(SUBMISSIONS, payload, csrf=False)[0], 403)
        self.assertEqual(recipient.call(SUBMISSIONS, payload)[0], 403)
        self.assertEqual(self.guest.call(SUBMISSIONS)[0], 401)
        before = self.totals()
        status, result = author.call(SUBMISSIONS, payload)
        self.assertEqual(status, 201)
        self.assertTrue(result["durable"])
        pending = result["submission"]
        self.assertEqual((pending["kind"], pending["status"], pending["postId"], pending["parentId"]), ("reply", "pending", "p1", parent))
        self.assertIsNone(pending["commentId"])
        self.assertIsNone(pending["url"])
        self.assertEqual(author.call(SUBMISSIONS, payload)[0], 200)
        self.assertEqual(self.totals(), before)
        self.assertEqual(recipient.call(SUBMISSIONS)[1]["submissions"], [])
        self.assertNotIn(text, json.dumps(author.call(SUBMISSIONS)[1]))
        self.assertNotIn(text, json.dumps(self.feed()))
        self.assertEqual(owner.call(QUEUE)[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": MODERATOR_PASSWORD})[0], 200)
        self.assertEqual(owner.call(QUEUE)[1]["submissions"][0]["text"], text)

        request = {"submissionId": pending["id"], "decision": "approved", "reason": REASON}
        status, resolved = owner.call(RESOLVE, request)
        self.assertEqual(status, 200)
        self.assertTrue(resolved["changed"])
        item = resolved["submission"]
        self.assertEqual(item["url"], "/feed?post=p1&reply=" + item["commentId"])
        self.assertEqual(item["contentId"], item["commentId"])
        self.assertEqual(owner.call(RESOLVE, request)[1]["changed"], False)
        self.assertEqual(self.totals(), (before[0] + 1, before[1] + 1, before[2] + 2))
        self.assertEqual([(entry["kind"], entry["caseId"]) for entry in author.call("/api/notifications")[1]["notifications"]],
                         [("submission_approved", pending["id"])])
        self.assertEqual([(entry["kind"], entry["replyId"]) for entry in recipient.call("/api/notifications")[1]["notifications"]],
                         [("mention", item["commentId"])])
        row = next(item_row for item_row in self.feed() if item_row["id"] == item["commentId"])
        self.assertEqual((row["postId"], row["parentId"], row["authorId"], row["content"]), ("p1", parent, "member_fixturemember", text))
        self.assertEqual(row["moderationStatus"], "approved_after_review")
        fresh = Client(self.base)
        self.assertEqual(fresh.login("member_fixturemember", ACCOUNT_PASSWORD)[0], 200)
        self.assertEqual(fresh.call(SUBMISSIONS)[1]["submissions"], [item])

    def test_preview_roles_need_bound_scope_and_removal_prevents_review_publication(self):
        author = Client(self.base)
        self.assertEqual(author.login("u_adult", "6253")[0], 200)
        text = "There was a calm exchange from the baseline."
        unbound = self.receipt_payload(author, text, include_scope=False)
        self.assertEqual(author.call(SUBMISSIONS, unbound)[0], 403)
        parent = next(item["id"] for item in self.feed() if item["postId"] == "p1" and not item["parentId"])
        payload = self.receipt_payload(author, text, parent=parent)
        code, queued = author.call(SUBMISSIONS, payload)
        self.assertEqual(code, 201)
        submission_id = queued["submission"]["id"]
        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE platform_comments SET moderation_status='removed' WHERE content_id=?", (parent,))
        self.assertEqual(author.call(SUBMISSIONS, payload)[0], 200)
        before = self.totals()
        status, _ = self.staff.call(RESOLVE, {"submissionId": submission_id, "decision": "approved", "reason": REASON})
        self.assertEqual(status, 403)
        self.assertEqual(self.totals(), before)
        status, declined = self.staff.call(RESOLVE, {"submissionId": submission_id, "decision": "declined", "reason": REASON})
        self.assertEqual((status, declined["submission"]["status"], declined["submission"]["commentId"]), (200, "declined", None))
        self.assertEqual(self.totals(), before)

    def test_held_personal_comment_on_a_live_post_can_only_publish_in_that_conversation(self):
        author, poster = self.member("fixturereplier"), self.member("fixturewriter")
        caption = "A good day for a practice set."
        code, receipt = poster.call("/api/moderation/enforce", enforcement(caption))
        self.assertEqual((code, receipt.get("outcome")), (200, "clean"), receipt)
        code, published = poster.call("/api/publications/commit", {"contentType":"post", "text":caption,
            "receiptId":receipt["receiptId"], "signature":receipt["signature"], "metadata":{"sport":"tennis"}})
        self.assertEqual(code, 201, published)
        post_id = published["content"]["id"]
        text = "Fictional review of the placement near the baseline."
        held = self.receipt_payload(author, text, post=post_id)
        self.assertEqual(author.call("/api/publications/commit", held)[0], 400)
        self.assertEqual(author.call(SUBMISSIONS, {**held, "metadata":{"postId":"p1", "parentId":None}})[0], 403)
        code, queued = author.call(SUBMISSIONS, held)
        self.assertEqual(code, 201, queued)
        self.assertFalse(any(item["content"] == text for item in self.feed()))
        code, resolved = self.staff.call(RESOLVE, {"submissionId":queued["submission"]["id"], "decision":"approved", "reason":REASON})
        self.assertEqual(code, 200, resolved)
        item = resolved["submission"]
        self.assertEqual(item["url"], f"/feed?post={post_id}&reply={item['commentId']}")

    def test_comment_review_rolls_back_ledger_content_and_alert_when_update_fails(self):
        author = self.member("fixturemember")
        self.member("fixturerecipient")
        payload = self.receipt_payload(author, "Good placement, @fixturerecipient.")
        _, queued = author.call(SUBMISSIONS, payload)
        request = {"submissionId": queued["submission"]["id"], "decision": "approved", "reason": REASON}
        self.assertEqual(queued["submission"]["kind"], "comment")
        before = self.totals()
        with self.app["PLATFORM"].connect() as db:
            db.executescript("""CREATE TRIGGER fixture_abort_comment_review BEFORE UPDATE ON comment_submissions
                BEGIN SELECT RAISE(ABORT, 'fixture interrupted comment resolution'); END;""")
        self.assertEqual(self.staff.call(RESOLVE, request)[0], 500)
        self.assertEqual(self.totals(), before)
        self.assertEqual(author.call(SUBMISSIONS)[1]["submissions"][0]["status"], "pending")
        with self.app["PLATFORM"].connect() as db:
            db.execute("DROP TRIGGER fixture_abort_comment_review")
        self.assertEqual(self.staff.call(RESOLVE, request)[1]["submission"]["status"], "approved")
        self.assertEqual(self.totals(), (before[0] + 1, before[1] + 1, before[2] + 2))


if __name__ == "__main__":
    unittest.main(verbosity=2)
