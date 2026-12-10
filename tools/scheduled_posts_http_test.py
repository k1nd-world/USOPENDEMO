"""Schedule, revise and publish through real local HTTP with fictional members."""
from datetime import datetime, timedelta, timezone
import secrets
import unittest

from passkeys_push_http_test import PasskeysPushHTTPTest as Fixture


class ScheduledPostsHTTPTest(unittest.TestCase):
    setUp = Fixture.setUp
    personal = Fixture.personal

    def publication(self, client, text, metadata=None):
        status, receipt = client.call("/api/moderation/enforce", {
            "contentType": "post", "text": text, "clientDecision": {"outcome": "clean"},
        })
        self.assertEqual(status, 200, receipt)
        self.assertEqual(receipt["outcome"], "clean", receipt)
        return {"text": text, "contentType": "post", "metadata": metadata or {"sport": "tennis"},
                "receiptId": receipt["receiptId"], "signature": receipt["signature"]}

    def feed(self):
        status, feed = self.guest.call("/api/platform/bootstrap")
        self.assertEqual(status, 200)
        return feed["posts"]

    def new_schedule(self, payload, minutes=30, request_id=None, client=None):
        scheduled = (self.now + timedelta(minutes=minutes)).isoformat()
        status, result = (client or self.member).call("/api/publications/commit", {
            **payload, "schedule":{"at":scheduled, "requestId":request_id or secrets.token_hex(16)},
        })
        self.assertEqual(status, 201, result)
        return result["scheduled"]

    def set_clock(self):
        self.now = datetime.now(timezone.utc)
        store = self.app["SCHEDULED_POSTS"]
        store.clock = lambda: self.now
        return store

    def test_schedule_is_private_until_due_then_publishes_once_and_retains_photo(self):
        store = self.set_clock()
        text = "Fictional Thursday discussion. Which return position would you choose?"
        metadata = {"sport":"tennis", "photoKey":"clay", "imageUrl":"/assets/images/clay-lines.jpg",
                    "imageAlt":"White lines on a clay tennis court."}
        original = self.publication(self.member, text, metadata)
        request_id = secrets.token_hex(16)
        receipt = self.new_schedule(original, request_id=request_id)
        retried = self.new_schedule(self.publication(self.member, text, metadata), request_id=request_id)
        self.assertEqual(retried["id"], receipt["id"])
        self.assertEqual(self.guest.call("/api/posts/scheduled")[0], 401)
        self.assertEqual(self.owner.call("/api/posts/scheduled")[1]["posts"], [])
        self.assertEqual(self.owner.call("/api/posts/scheduled", {"id":receipt["id"], "action":"cancel"})[0], 400)
        self.assertEqual(self.member.call("/api/posts/scheduled", {"id":receipt["id"], "action":"cancel"}, csrf=False)[0], 403)
        self.assertEqual(self.member.call("/api/publications/commit", original)[0], 400)
        store.publish_due()
        self.assertFalse(any(row["content"] == text for row in self.feed()))
        self.now += timedelta(minutes=31)
        store.publish_due()
        store.publish_due()
        matches = [row for row in self.feed() if row["content"] == text]
        self.assertEqual(len(matches), 1)
        self.assertEqual(matches[0]["imageAlt"], metadata["imageAlt"])
        ending = self.member.call("/api/posts/scheduled")[1]["posts"][0]
        self.assertEqual((ending["status"], ending["postId"]), ("published", matches[0]["id"]))
        self.assertEqual(self.member.call("/api/posts/scheduled", {"id":receipt["id"], "action":"cancel"})[0], 400)

    def test_reschedule_cancel_and_lost_publishing_access_leave_private_items(self):
        store = self.set_clock()
        cancelled = self.new_schedule(self.publication(self.member, "Fictional cancelled schedule from the practice court."))
        changed = (self.now + timedelta(hours=2)).isoformat()
        status, updated = self.member.call("/api/posts/scheduled", {"id":cancelled["id"],"action":"reschedule","at":changed})
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["scheduled"]["publishAt"], changed)
        status, ending = self.member.call("/api/posts/scheduled", {"id":cancelled["id"], "action":"cancel"})
        self.assertEqual(status, 200)
        self.assertEqual(ending["scheduled"]["status"], "cancelled")
        revoked = self.new_schedule(self.publication(self.member, "Fictional schedule with revoked publishing access."))
        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE platform_users SET can_post=0 WHERE user_id='member_fictionalmember'")
        self.now += timedelta(hours=3)
        store.publish_due()
        self.assertFalse(any("Fictional cancelled schedule" in post["content"] or
                             "Fictional schedule with revoked" in post["content"] for post in self.feed()))
        account = self.member.call("/api/posts/scheduled")[1]["posts"]
        self.assertEqual({row["id"]:row["status"] for row in account}, {cancelled["id"]:"cancelled",revoked["id"]:"failed"})
        with self.app["PLATFORM"].connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM scheduled_posts WHERE payload_json IS NOT NULL").fetchone()[0], 0)

    def test_time_validation_and_receipt_integrity(self):
        self.set_clock()
        text = "Fictional post that can only use its own moderation receipt."
        original = self.publication(self.member, text)
        changed_text = {**original, "text":"A different fictional draft."}
        future = (self.now + timedelta(minutes=20)).isoformat()
        for payload, date in ((original, "2020-01-01T12:00:00"), (changed_text, future),
                              (original, (self.now + timedelta(days=91)).isoformat())):
            status, result = self.member.call("/api/publications/commit", {
                **payload, "schedule":{"at":date,"requestId":secrets.token_hex(16)},
            })
            self.assertEqual(status, 400, result)


if __name__ == "__main__":
    unittest.main()
