"""Pure policy tests; no service, account or database changes."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from pilot_participation import PILOT_POST_IDS, pilot_participation_config, validate_personal_participation


class PersonalPilotPolicyTest(unittest.TestCase):
    def setUp(self):
        self.user = {"id": "fictional-member", "personalProfile": True, "role": "observer", "canPost": False}
        self.posts = {key: {"id": key, "sport": "tennis", "moderationStatus": "clean"} for key in ("p1", "p2", "p3")}
        self.comments = {
            "c1": {"id": "c1", "postId": "p1", "parentId": None},
            "c2": {"id": "c2", "postId": "p1", "parentId": "c1"},
            "c3": {"id": "c3", "postId": "p2", "parentId": None},
        }

    def validate(self, content_type="comment", post_id="p1", parent_id=None):
        return validate_personal_participation(self.user, content_type, post_id, parent_id, self.posts.get, self.comments.get)

    def test_server_owned_roots_and_returned_config_are_independent(self):
        self.assertEqual(PILOT_POST_IDS, ("p1", "p2"))
        config = pilot_participation_config()
        self.assertEqual(config["personalCommentPostIds"], ["p1", "p2"])
        self.assertTrue(config["personalPosts"])
        self.assertTrue(config["personalCommentPublications"])
        config["personalCommentPostIds"].append("p3")
        self.assertEqual(pilot_participation_config()["personalCommentPostIds"], ["p1", "p2"])

    def test_personal_comments_and_nested_replies_use_available_pilot_roots(self):
        self.validate()
        self.validate(post_id="p1", parent_id="c2")
        self.validate(post_id="p2", parent_id="c3")

    def test_posting_obeys_account_access_and_unpublished_examples_remain_scoped(self):
        with self.assertRaises(PermissionError):
            self.validate(content_type="post")
        self.user["canPost"] = True
        self.validate(content_type="post")
        for post_id in (None, "", "p3", "p999"):
            with self.assertRaises(PermissionError):
                self.validate(post_id=post_id)

    def test_removed_or_non_tennis_roots_do_not_become_entry_points(self):
        self.posts["p1"]["moderationStatus"] = "removed"
        with self.assertRaises(PermissionError):
            self.validate()
        self.posts["p2"]["sport"] = "football"
        with self.assertRaises(PermissionError):
            self.validate(post_id="p2")

    def test_normal_publications_allow_members_to_join_outside_sample_threads(self):
        self.posts["live"] = {"id":"live", "publicationId":"publication", "sport":"football", "moderationStatus":"clean"}
        self.comments["live-reply"] = {"id":"live-reply", "postId":"live", "parentId":None}
        self.validate(post_id="live")
        self.validate(post_id="live", parent_id="live-reply")
        self.posts["live"]["moderationStatus"] = "removed"
        with self.assertRaises(PermissionError):
            self.validate(post_id="live")

    def test_reply_ancestors_must_be_present_public_acyclic_and_in_the_same_root(self):
        for parent_id in ("missing", "c3"):
            with self.assertRaises(PermissionError):
                self.validate(parent_id=parent_id)
        self.comments["c1"]["moderationStatus"] = "removed"
        with self.assertRaises(PermissionError):
            self.validate(parent_id="c2")
        self.comments["c1"].pop("moderationStatus")
        self.comments["c1"]["parentId"] = "c2"
        with self.assertRaises(PermissionError):
            self.validate(parent_id="c2")

    def test_ordinary_preview_roles_remain_the_existing_callers_responsibility(self):
        self.user = {"id": "fictional-preview", "role": "verified_adult", "canPost": False}
        self.validate(post_id="p3")
        self.validate(content_type="post", post_id=None)


if __name__ == "__main__":
    unittest.main()
