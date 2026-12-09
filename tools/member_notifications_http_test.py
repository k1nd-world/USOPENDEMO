"""Exercise private notifications through the same HTTP paths as the app."""

import os
from pathlib import Path
import runpy
import tempfile
from threading import Thread
import unittest
import json
import sqlite3
import uuid
from unittest.mock import patch

from personal_profile_test import InviteForm, signup_photo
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
            "profile": {"displayName": handle.title()}, "avatar": signup_photo(),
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

    def test_personal_mutes_keep_feed_replies_and_interaction_alerts_private(self):
        publisher = self.create_account("muteauthor", "publisher")
        member = self.create_account("mutereader")
        other = self.create_account("muteother", "publisher")
        guest = Client(self.base)
        target = "member_muteauthor"
        action = {"kind": "mute", "targetId": target, "active": True}
        post = self.publish(publisher, self.checked_content(
            publisher, "Good to see you at practice, @mutereader.", "post"))
        comment = self.publish(publisher, self.checked_content(
            publisher, "That rally was impressive.", "comment", post_id="p1"))
        reply = self.publish(other, self.checked_content(
            other, "The footwork stood out to me, @mutereader.", "comment", post_id="p1", parent_id=comment["id"]))
        unrelated = self.publish(other, self.checked_content(
            other, "Some excellent serves in that set.", "comment", post_id="p1"))
        self.assertEqual(self.inbox(member)["unread"], 2)
        self.assertEqual(member.call("/api/social/preferences", {"kind": "follow", "targetId": target, "active": True})[0], 200)
        self.assertIn(post["id"], member.call("/api/feed/updates?view=following")[1]["postIds"])
        self.assertEqual(guest.call("/api/social/preferences", action, csrf=False)[0], 401)
        self.assertEqual(member.call("/api/social/preferences", action, csrf=False)[0], 403)
        self.assertEqual(self.staff.call("/api/social/preferences", action)[0], 403)
        self.assertEqual(member.call("/api/social/preferences", dict(action, targetId="member_mutereader"))[0], 400)

        guest_graph = guest.call("/api/platform/bootstrap")[1]["social"]
        status, muted = member.call("/api/social/preferences", action)
        self.assertEqual(status, 200, muted)
        self.assertEqual(muted["social"]["mutedProfileIds"], [target])
        self.assertEqual(member.call("/api/social/preferences", action)[1]["social"], muted["social"])
        self.assertEqual(guest.call("/api/platform/bootstrap")[1]["social"], guest_graph)
        self.assertNotIn("mutedProfileIds", guest_graph)
        self.assertEqual(publisher.call("/api/platform/bootstrap")[1]["social"]["mutedProfileIds"], [])

        reopened = Client(self.base)
        self.assertEqual(reopened.login("member_mutereader", PASSWORD)[0], 200)
        personal_feed = reopened.call("/api/platform/bootstrap")[1]
        self.assertEqual(personal_feed["social"]["mutedProfileIds"], [target])
        self.assertNotIn(post["id"], [item["id"] for item in personal_feed["posts"]])
        comment_ids = {item["id"] for item in personal_feed["comments"]}
        self.assertIn(unrelated["id"], comment_ids)
        self.assertFalse({comment["id"], reply["id"]} & comment_ids)
        for view in ("community", "following"):
            self.assertNotIn(post["id"], reopened.call(f"/api/feed/updates?view={view}")[1]["postIds"])
        for client in (guest, other, self.staff):
            public_feed = client.call("/api/platform/bootstrap")[1]
            self.assertIn(post["id"], [item["id"] for item in public_feed["posts"]])
            self.assertTrue({comment["id"], reply["id"]} <= {item["id"] for item in public_feed["comments"]})

        self.assertEqual(self.inbox(reopened)["notifications"], [])
        self.assertEqual(reopened.call("/api/notifications/unread")[1]["unread"], 0)
        fresh_mention = self.publish(publisher, self.checked_content(
            publisher, "Great match today, @mutereader.", "post"))
        self.assertEqual(self.inbox(reopened)["notifications"], [])
        with self.app["PLATFORM"].connect() as db:
            from member_notifications import record_decision_notification
            record_decision_notification(db, "member_mutereader", "u_admin", "appeal", "ap_mute_fixture", "upheld")
        self.assertEqual([item["caseId"] for item in self.inbox(reopened)["notifications"]], ["ap_mute_fixture"])

        status, unmuted = reopened.call("/api/social/preferences", dict(action, active=False))
        self.assertEqual(status, 200, unmuted)
        self.assertEqual(unmuted["social"]["mutedProfileIds"], [])
        self.assertEqual(unmuted["social"]["muteRevision"], muted["social"]["muteRevision"] + 1)
        feed = member.call("/api/platform/bootstrap")[1]
        self.assertEqual(feed["social"]["mutedProfileIds"], [])
        self.assertIn(post["id"], [item["id"] for item in feed["posts"]])
        self.assertIn(post["id"], member.call("/api/feed/updates?view=following")[1]["postIds"])
        inbox_sources = {item.get("postId") for item in self.inbox(reopened)["notifications"]}
        self.assertIn(post["id"], inbox_sources)
        self.assertNotIn(fresh_mention["id"], inbox_sources)

    def held(self, author, kind="post", post_id=None, parent_id=None):
        request = self.checked_content(author, "A private fictional tennis observation for owner review.", kind,
                                       post_id=post_id, parent_id=parent_id, outcome="review")
        status, result = author.call("/api/submissions", request)
        self.assertEqual(status, 201, result)
        return result["submission"]

    def decide(self, submission, decision="approved"):
        request = {"submissionId": submission["id"], "decision": decision,
                   "reason": "The fictional contribution was reviewed with its sporting context."}
        status, result = self.staff.call("/api/submissions/resolve", request)
        self.assertEqual(status, 200, result)
        return request, result

    def test_post_decisions_are_private_case_alerts_with_durable_read_and_exact_dedupe(self):
        author = self.create_account("decisionwriter", "publisher")
        other = self.create_account("decisionother")
        approved = self.held(author)
        self.assertEqual(self.inbox(author)["unread"], 0)
        request, _ = self.decide(approved)
        self.assertFalse(self.staff.call("/api/submissions/resolve", request)[1]["changed"])
        first = self.inbox(author)["notifications"][0]
        self.assertEqual((first["kind"], first["caseType"], first["caseId"], first["contentKind"]),
                         ("submission_approved", "submission", approved["id"], "post"))
        self.assertEqual(first["url"], "/submissions?case=" + approved["id"])
        self.assertEqual(first["actorName"], "Moderation team")
        self.assertNotIn("private fictional", json.dumps(first))
        self.assertNotIn("Jordan", json.dumps(first))
        self.assertNotIn("receiptId", first)
        self.assertNotIn(approved["id"], json.dumps(self.inbox(other)))
        other.call("/api/notifications/read", {"id": first["id"]})
        self.assertIsNone(self.inbox(author)["notifications"][0]["readAt"])
        author.call("/api/notifications/read", {"id": first["id"]})
        reopened = Client(self.base)
        self.assertEqual(reopened.login("member_decisionwriter", PASSWORD)[0], 200)
        self.assertTrue(self.inbox(reopened)["notifications"][0]["readAt"])
        declined = self.held(author)
        self.decide(declined, "declined")
        result = self.inbox(author)
        self.assertEqual(len(result["notifications"]), 2)
        self.assertEqual(result["unread"], 1)
        self.assertEqual(result["notifications"][0]["kind"], "submission_declined")

    def test_comment_and_reply_decisions_have_own_case_links_without_originals(self):
        author = self.create_account("decisioncommenter")
        comment = self.held(author, "comment", "p1")
        self.decide(comment)
        parent = self.publish(author, self.checked_content(author, "A composed thought about this rally.", "comment", post_id="p1"))
        reply = self.held(author, "comment", "p1", parent["id"])
        self.decide(reply, "declined")
        rows = self.inbox(author)["notifications"]
        self.assertEqual([(row["kind"], row["contentKind"]) for row in rows],
                         [("submission_declined", "reply"), ("submission_approved", "comment")])
        self.assertEqual(rows[0]["url"], "/submissions?case=" + reply["id"])
        self.assertEqual(rows[1]["url"], "/submissions?case=" + comment["id"])
        self.assertNotIn("private fictional", json.dumps(rows))

    def appeal_case(self, author):
        checked = self.checked_content(author, "A private fictional appeal decision fixture.", "comment", post_id="p1", outcome="review")
        identifier = "ap_" + uuid.uuid4().hex
        status, result = author.call("/api/appeals", {"appealId": identifier, "receiptId": checked["receiptId"],
            "statement": "Please reconsider the context of this private fictional appeal."})
        self.assertEqual(status, 201, result)
        return identifier

    def test_each_appeal_outcome_alerts_only_its_personal_author_once(self):
        author = self.create_account("decisionappellant")
        other = self.create_account("otherappellant")
        for decision in ("upheld", "overturned", "corrected"):
            identifier = self.appeal_case(author)
            request = {"appealId": identifier, "decision": decision,
                       "notes": "The moderation decision was reviewed in its complete sporting context."}
            if decision == "corrected":
                request["correctedCategory"] = "context_error"
            self.assertEqual(self.staff.call("/api/appeals/adjudicate", request)[0], 200)
            self.assertTrue(self.staff.call("/api/appeals/adjudicate", request)[1]["idempotent"])
            newest = self.inbox(author)["notifications"][0]
            self.assertEqual((newest["kind"], newest["caseId"], newest["url"]),
                             ("appeal_" + decision, identifier, "/appeals?case=" + identifier))
            self.assertNotIn(identifier, json.dumps(self.inbox(other)))
        rows = self.inbox(author)["notifications"]
        self.assertEqual(len(rows), 3)
        self.assertNotIn("private fictional appeal", json.dumps(rows))
        self.assertNotIn("moderation decision was reviewed", json.dumps(rows))

    def test_notification_failure_rolls_back_submission_publication_and_appeal_decision(self):
        author = self.create_account("decisionatomic", "publisher")
        held = self.held(author)
        appeal = self.appeal_case(author)
        platform, submissions, safety = self.app["PLATFORM"], self.app["SUBMISSIONS"], self.app["MEMBER_SAFETY"]
        admin = platform.get_user("u_admin")
        with platform.connect() as db:
            baseline = db.execute("SELECT COUNT(*) FROM platform_posts").fetchone()[0]
            db.execute("""CREATE TRIGGER fixture_fail_decision_notification BEFORE INSERT ON member_notifications
                WHEN NEW.case_type IS NOT NULL BEGIN SELECT RAISE(ABORT,'fictional decision interruption'); END""")
        clean = lambda _: {"outcome": "clean"}
        with self.assertRaises(sqlite3.IntegrityError):
            submissions.resolve(admin, {"submissionId": held["id"], "decision": "approved",
                "reason": "A safe fictional reason for the contribution author."}, clean, lambda _: False)
        with self.assertRaises(sqlite3.IntegrityError):
            safety.adjudicate(admin, {"appealId": appeal, "decision": "upheld",
                "notes": "A safe fictional reason for the appealing member."}, clean)
        with platform.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM platform_posts").fetchone()[0], baseline)
            self.assertEqual(db.execute("SELECT status FROM post_submissions WHERE submission_id=?", (held["id"],)).fetchone()[0], "pending")
            self.assertEqual(db.execute("SELECT status FROM appeals WHERE appeal_id=?", (appeal,)).fetchone()[0], "pending")
            self.assertEqual(db.execute("SELECT COUNT(*) FROM adjudications WHERE appeal_id=?", (appeal,)).fetchone()[0], 0)
            db.execute("DROP TRIGGER fixture_fail_decision_notification")
        self.assertEqual(self.inbox(author)["notifications"], [])
        self.decide(held)
        self.assertEqual(len(self.inbox(author)["notifications"]), 1)


if __name__ == "__main__":
    unittest.main()
