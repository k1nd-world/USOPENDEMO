"""Exercise reciprocal visibility and private, independently owned blocks."""
import unittest

import member_notifications_http_test as fixtures
from server_contract_test import Client, enforcement


class ProfileBlocksHTTPTest(unittest.TestCase):
    # Reuse the disposable HTTP server, invitation and signed-publication fixtures.
    setUp = fixtures.MemberNotificationsHTTPTest.setUp
    create_account = fixtures.MemberNotificationsHTTPTest.create_account
    checked_content = fixtures.MemberNotificationsHTTPTest.checked_content
    publish = fixtures.MemberNotificationsHTTPTest.publish
    inbox = fixtures.MemberNotificationsHTTPTest.inbox

    def snapshot(self, client):
        status, payload = client.call("/api/platform/bootstrap")
        self.assertEqual(status, 200, payload)
        return payload

    def change(self, client, kind, target, active=True, *, expected=200, csrf=True):
        status, payload = client.call("/api/social/preferences", {
            "kind": kind, "targetId": target, "active": active,
        }, csrf=csrf)
        self.assertEqual(status, expected, payload)
        return payload.get("social")

    def test_signed_in_blocks_hide_both_ways_preserve_safety_and_require_explicit_refollow(self):
        ally = self.create_account("fixtureally", "publisher")
        blair = self.create_account("fixtureblair", "publisher")
        casey = self.create_account("fixturecasey")
        guest = Client(self.base)
        ally_id = self.snapshot(ally)["session"]["user"]["id"]
        blair_id = self.snapshot(blair)["session"]["user"]["id"]
        ally_post = self.publish(ally, self.checked_content(ally, "Nice tennis, @fixtureblair.", "post"))
        blair_post = self.publish(blair, self.checked_content(blair, "Excellent footwork, @fixtureally.", "post"))
        root = self.publish(blair, self.checked_content(blair, "Great pace in that rally, @fixtureally.", "comment", post_id="p1"))
        nested = self.publish(casey, self.checked_content(casey, "They moved well.", "comment", post_id="p1", parent_id=root["id"]))
        prepared_reply = self.checked_content(ally, "That was an excellent point.", "comment", post_id="p1", parent_id=nested["id"])
        self.assertEqual(self.inbox(ally)["unread"], 2)

        self.change(ally, "follow", blair_id)
        self.change(blair, "follow", ally_id)
        self.assertIn({"followerId": blair_id, "targetId": ally_id}, self.snapshot(ally)["social"]["follows"])
        self.assertEqual(guest.call("/api/profile/blocks")[0], 401)
        self.assertEqual(self.staff.call("/api/profile/blocks")[0], 403)
        self.change(guest, "block", blair_id, expected=401)
        self.change(ally, "block", blair_id, expected=403, csrf=False)
        self.change(ally, "block", ally_id, expected=400)
        self.change(self.staff, "block", blair_id, expected=403)
        self.assertNotIn("blockedProfileIds", self.snapshot(guest)["social"])

        first = self.change(ally, "block", blair_id)
        self.assertEqual(self.change(ally, "block", blair_id)["revision"], first["revision"])
        for viewer, hidden_id, hidden_post in ((ally, blair_id, blair_post["id"]), (blair, ally_id, ally_post["id"])):
            current = self.snapshot(viewer)
            self.assertNotIn(hidden_id, {row["id"] for row in current["profiles"]})
            self.assertNotIn(hidden_post, {row["id"] for row in current["posts"]})
            self.assertNotIn(hidden_post, viewer.call("/api/feed/updates")[1]["postIds"])
            self.assertNotIn(hidden_post, viewer.call("/api/feed/updates?view=following")[1]["postIds"])
            self.assertFalse(any(hidden_id in pair.values() for pair in current["social"]["follows"]))
            self.change(viewer, "follow", hidden_id, expected=400)
            self.change(viewer, "like", hidden_post, expected=400)
            notices = self.inbox(viewer)["notifications"]
            self.assertEqual([row["postId"] for row in notices], [] if viewer is ally else ["p1"])

        self.assertFalse({root["id"], nested["id"]} & {row["id"] for row in self.snapshot(ally)["comments"]})
        self.assertTrue({root["id"], nested["id"]} <= {row["id"] for row in self.snapshot(guest)["comments"]})
        self.assertIn(blair_post["id"], {row["id"] for row in self.snapshot(casey)["posts"]})
        self.assertEqual(blair.call("/api/profile/blocks")[1]["accounts"], [])
        self.assertEqual(ally.call("/api/profile/blocks")[1]["accounts"], [
            {"id": blair_id, "handle": "fixtureblair", "displayName": "Fixtureblair"},
        ])

        blocked_comment = enforcement("A new reply.", "comment", context={"postId": "p1", "parentId": nested["id"]})
        result = ally.call("/api/moderation/enforce", blocked_comment)
        self.assertEqual(result[0], 403, result)
        self.assertEqual(ally.call("/api/publications/commit", prepared_reply)[0], 403)
        later = self.publish(blair, self.checked_content(blair, "Good hustle, @fixtureally.", "post"))
        from member_notifications import record_decision_notification
        with self.app["PLATFORM"].connect() as db:
            record_decision_notification(db, ally_id, blair_id, "safety", "block_fixture", "held", content_kind="post")
        self.assertEqual([row["kind"] for row in self.inbox(ally)["notifications"]], ["safety_held"])

        self.change(blair, "block", ally_id)
        self.change(ally, "block", blair_id, False)
        self.assertEqual(self.snapshot(blair)["social"]["blockedProfileIds"], [ally_id])
        self.assertNotIn(blair_id, {row["id"] for row in self.snapshot(ally)["profiles"]})
        self.change(blair, "block", ally_id, False)
        restored = self.snapshot(ally)
        self.assertIn(blair_post["id"], {row["id"] for row in restored["posts"]})
        self.assertNotIn(later["id"], {row.get("postId") for row in self.inbox(ally)["notifications"]})
        imported = ally.call("/api/social/import", {"likedPostIds": [], "followedProfileIds": [blair_id]})[1]["social"]
        self.assertNotIn({"followerId": ally_id, "targetId": blair_id}, imported["follows"])
        self.assertNotIn({"followerId": blair_id, "targetId": ally_id}, imported["follows"])
        self.assertIn({"followerId": ally_id, "targetId": blair_id}, self.change(ally, "follow", blair_id)["follows"])


if __name__ == "__main__":
    unittest.main()
