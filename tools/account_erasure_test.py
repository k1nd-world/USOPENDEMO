import hashlib
from io import BytesIO
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
NOW = "2026-12-10T17:00:00+00:00"
JOINED = "2026-12-10T12:00:00+00:00"
MEMBER = "member_erasurefixture"
PERSON = "member_survivorfixture"
OUTSIDER = "member_outsiderfixture"
CHAT = "dm_" + "1" * 32
BLOCKED_CHAT = "dm_" + "2" * 32
POST = "post_" + "1" * 32
POST_LEAF = "post_" + "2" * 32
POST_HIDDEN = "post_" + "3" * 32
REPLY = "comment_" + "1" * 32
REPLY_MINE = "comment_" + "2" * 32
REPLY_PEER = "comment_" + "3" * 32
PROFILE_IMAGE = "avatar_" + "1" * 32
PENDING_IMAGE = "avatar_" + "2" * 32
SECRET_TEXT = "fictional source text to be erased"
SURVIVING_TEXT = "this is the other member's independent contribution"


class AccountErasureTests(unittest.TestCase):
    def setUp(self):
        self.data = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-erasure-test-"))
        self.enterContext(patch.dict("os.environ", {
            "K1ND_DATA_DIR": self.data,
            "K1ND_DEMO_PIN": "6253",
            "K1ND_OWNER_PROFILE_ID": "",
        }))
        app = runpy.run_path(str(ROOT / "serve.py"), run_name="account_erasure_unit_test")
        from account_erasure import ERASED_AUTHOR, AccountErasureReviewRequired, erase_account
        from direct_messages import MessageUnavailable
        self.app, self.platform, self.evidence, self.messages = app, app["PLATFORM"], app["EVIDENCE"], app["MESSAGES"]
        self.erase, self.review_required = erase_account, AccountErasureReviewRequired
        self.erased_author, self.message_unavailable = ERASED_AUTHOR, MessageUnavailable
        with closing(self.platform.connect()) as db, db:
            for user in (MEMBER, PERSON, OUTSIDER):
                db.execute("""INSERT INTO platform_users VALUES (?,'observer','unverified',1,?,?,?,1)""", (
                    user, b"fictional salt", b"fictional hash", json.dumps({
                        "personalProfile":True, "id":user, "handle":user.removeprefix("member_"),
                        "displayName":"Fictional " + user,
                        "bio":SECRET_TEXT if user == MEMBER else "",
                        "avatarUrl":f"/api/profile/avatars/{PROFILE_IMAGE}.jpg" if user == MEMBER else "",
                    }),
                ))

    def erase_member(self, user=MEMBER):
        with closing(self.platform.connect()) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("BEGIN IMMEDIATE")
            result = self.erase(db, user, now=NOW)
            self.assertEqual([], db.execute("PRAGMA foreign_key_check").fetchall())
            return result

    def decision(self, db, text=SECRET_TEXT, *, media=None):
        return self.evidence.record_decision({
            "userId":MEMBER, "contentType":"post", "contentHash":hashlib.sha256(text.encode()).hexdigest(),
            "textPreview":text, "clientOutcome":"clean", "serverOutcome":"clean", "finalOutcome":"clean",
            "category":"allowed", "reason":"Allowed", "policyVersion":"fixture", "matchedRuleIds":[],
            "mediaSha256":media,
        }, db=db)

    @staticmethod
    def post(db, content_id, *, publication_id=None, status="clean"):
        db.execute("""INSERT INTO platform_posts
            (content_id,publication_id,author_id,content,sport,image_url,image_alt,photo_key,moderation_status,moderation_json,created_at)
            VALUES (?,?,?,?,'tennis','data:image/jpeg;base64,fixture','secret alt',NULL,?,'{}',?)""",
                   (content_id, publication_id, MEMBER, SECRET_TEXT, status, JOINED))

    @staticmethod
    def reply(db, content_id, post_id, parent_id, author, *, status="clean"):
        db.execute("INSERT INTO platform_comments VALUES (?,NULL,?,?,?,?,?,'{}',?)",
                   (content_id, post_id, parent_id, author, SECRET_TEXT if author == MEMBER else SURVIVING_TEXT,
                    status, JOINED))

    @staticmethod
    def chat(db, chat, peer):
        db.execute("""INSERT INTO dm_conversations
            (id,member_low,member_high,requester,recipient,status,created_at,updated_at,accepted_at)
            VALUES (?,?,?,?,?,'open',?,?,?)""", (chat, *sorted((MEMBER, peer)), MEMBER, peer, JOINED, JOINED, JOINED))
        for i, sender, text in ((3, MEMBER, SECRET_TEXT), (4, peer, SURVIVING_TEXT)):
            suffix = chat[-1] + str(i) * 31
            db.execute("""INSERT INTO dm_messages (id,conversation_id,sender,request_id,text,created_at)
                VALUES (?,?,?,?,?,?)""", ("dm_msg_" + suffix, chat, sender, "fixture_" + suffix, text, JOINED))

    def test_credentials_avatars_contacts_and_scoped_invitations_are_deleted(self):
        with closing(self.platform.connect()) as db, db:
            db.execute("INSERT INTO personal_profile_contacts VALUES (?,?)", (MEMBER, "fixture@example.invalid"))
            db.execute("INSERT INTO profile_avatars VALUES (?,?,?)", (MEMBER, PROFILE_IMAGE, b"fixture public bytes"))
            db.execute("""INSERT INTO profile_avatar_reviews (user_id,version,jpeg,status,created_at)
                 VALUES (?,?,?,'pending',?)""", (MEMBER, PENDING_IMAGE, b"fixture pending bytes", JOINED))
            db.execute("""INSERT INTO safety_image_copy_uploads (media_type,item_id)
                VALUES ('avatar',?) ON CONFLICT DO NOTHING""", (PROFILE_IMAGE,))
            db.execute("""INSERT INTO profile_invitations
                (token_hash,expires_at,recipient_email,reserved_handle) VALUES ('test-revoke',?,?,?)""",
                       ("2027-01-01T00:00:00+00:00", "fixture@example.invalid", "erasurefixture"))
            db.execute("INSERT INTO auth_sessions VALUES ('fixture-session',?,'csrf',?,?,NULL)", (MEMBER, JOINED, NOW))
            db.execute("INSERT INTO phone_authentication VALUES (?,?,1)", (MEMBER, b"nonce"))
            db.execute("INSERT INTO phone_session_grants VALUES ('fixture-session',?)", (MEMBER,))
            db.execute("INSERT INTO passkey_users VALUES (?,?)", (MEMBER, b"user handle"))
            db.execute("""INSERT INTO passkeys VALUES ('fixture-key',?,'public-key',0,'name',?,NULL)""", (MEMBER, NOW))
            db.execute("""INSERT INTO passkey_challenges VALUES
                ('reference','register','challenge','fixture-session','https://example.invalid','example.invalid',?)""", (NOW,))
            db.execute("INSERT INTO auth_failures (user_id,remote_address,created_at) VALUES (?,?,?)",
                       ("phone-login:" + MEMBER, "fictional", NOW))
        self.assertEqual({"erased":True}, self.erase_member())
        self.assertEqual({"erased":False}, self.erase_member())
        self.assertIsNone(self.platform.get_user(MEMBER))
        self.assertTrue(self.platform.get_user(PERSON)["personalProfile"])
        with closing(self.platform.connect()) as db:
            fields = db.execute("SELECT active,can_post,pin_salt,pin_hash,profile_json FROM platform_users WHERE user_id=?",
                                (MEMBER,)).fetchone()
            self.assertEqual((0, 0, None, None, {"erasedAt":NOW}), (*fields[:4], json.loads(fields[4])))
            for table in ("personal_profile_contacts", "profile_avatars", "profile_avatar_reviews", "auth_sessions",
                          "phone_authentication", "phone_session_grants", "passkey_users", "passkeys"):
                self.assertIsNone(db.execute(f"SELECT 1 FROM {table} WHERE user_id=?", (MEMBER,)).fetchone(), table)
            self.assertIsNone(db.execute("SELECT 1 FROM passkey_challenges WHERE reference='reference'").fetchone())
            self.assertIsNone(db.execute("SELECT 1 FROM auth_failures WHERE user_id=?", ("phone-login:" + MEMBER,)).fetchone())
            self.assertIsNone(db.execute("SELECT 1 FROM safety_image_copy_uploads WHERE item_id=?", (PROFILE_IMAGE,)).fetchone())
            invitation = db.execute("""SELECT recipient_email,reserved_handle,revoked_at FROM profile_invitations
                WHERE token_hash='test-revoke'""").fetchone()
            self.assertEqual((None, None, NOW), tuple(invitation))

    def test_public_shared_ancestry_survives_without_original_author_or_attachment(self):
        with closing(self.platform.connect()) as db, db:
            receipt = self.decision(db)
            publication = self.evidence.record_publication({
                "receiptId":receipt["receiptId"], "signature":receipt["signature"],
                "userId":MEMBER, "contentType":"post", "text":SECRET_TEXT,
            }, db=db)
            self.post(db, POST, publication_id=publication["publicationId"])
            self.post(db, POST_LEAF)
            self.post(db, POST_HIDDEN, status="removed")
            self.reply(db, REPLY, POST, None, MEMBER)
            self.reply(db, REPLY_MINE, POST, REPLY, MEMBER)
            self.reply(db, REPLY_PEER, POST, REPLY_MINE, PERSON)
            self.reply(db, "reply_hidden_peer", POST_HIDDEN, None, PERSON)
            db.execute("INSERT INTO social_follows VALUES (?,?,1)", (PERSON, MEMBER))
            db.execute("INSERT INTO social_likes VALUES (?,?,1)", (PERSON, POST))
        self.erase_member()
        feed = self.platform.feed()
        posts = {post["id"]:post for post in feed["posts"]}
        comments = {reply["id"]:reply for reply in feed["comments"]}
        self.assertNotIn(POST_LEAF, posts)
        self.assertNotIn(POST_HIDDEN, posts)
        self.assertNotIn("reply_hidden_peer", comments)
        self.assertEqual("Post deleted", posts[POST]["content"])
        self.assertEqual(self.erased_author, posts[POST]["authorId"])
        for field in ("publicationId", "imageUrl", "imageAlt", "photoKey", "moderationEvidence"):
            self.assertIsNone(posts[POST][field], field)
        self.assertEqual("Comment deleted", comments[REPLY]["content"])
        self.assertEqual(REPLY, comments[REPLY_MINE]["parentId"])
        self.assertEqual(REPLY_MINE, comments[REPLY_PEER]["parentId"])
        self.assertEqual(SURVIVING_TEXT, comments[REPLY_PEER]["content"])
        self.assertNotIn(SECRET_TEXT, json.dumps(feed))
        self.assertNotIn(MEMBER, json.dumps(feed))
        self.assertIsNone(self.evidence.get_decision(receipt["receiptId"]))
        with closing(self.platform.connect()) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM social_follows WHERE target=?", (MEMBER,)).fetchone())
            self.assertIsNone(db.execute("SELECT 1 FROM social_likes WHERE target=?", (POST,)).fetchone())
        self.erase_member(PERSON)
        self.assertNotIn(POST, {post["id"] for post in self.platform.feed()["posts"]})

    def test_private_survivor_sees_own_read_only_history_and_block_stays_hidden(self):
        with closing(self.platform.connect()) as db, db:
            self.chat(db, CHAT, PERSON)
            self.chat(db, BLOCKED_CHAT, OUTSIDER)
            db.execute("INSERT INTO profile_blocks VALUES (?,?,?)", (MEMBER, OUTSIDER, JOINED))
        self.erase_member()
        survivor = self.platform.get_user(PERSON)
        view = self.messages.view(survivor, chat=CHAT)
        self.assertEqual([CHAT], [item["id"] for item in view["conversations"]])
        thread = view["thread"]
        self.assertEqual("closed", thread["status"])
        self.assertEqual("Deleted member", thread["peer"]["displayName"])
        self.assertEqual("", thread["peer"]["id"])
        self.assertFalse(thread["canMessage"])
        self.assertEqual([SURVIVING_TEXT], [item["text"] for item in thread["messages"]])
        self.assertNotIn(MEMBER, json.dumps(view))
        self.assertNotIn(SECRET_TEXT, json.dumps(view))
        for viewer, chat in ((survivor, BLOCKED_CHAT), (self.platform.get_user(OUTSIDER), BLOCKED_CHAT)):
            with self.assertRaises(self.message_unavailable):
                self.messages.view(viewer, chat=chat)
        with self.assertRaises(self.message_unavailable):
            self.messages.act(survivor, {"action":"send", "chat":CHAT, "text":"delivery forbidden"})
        with closing(self.platform.connect()) as db:
            self.assertEqual(0, db.execute("SELECT COUNT(*) FROM dm_messages WHERE sender=?", (MEMBER,)).fetchone()[0])
            self.assertEqual(1, db.execute("SELECT COUNT(*) FROM dm_messages WHERE sender=?", (OUTSIDER,)).fetchone()[0])

    def test_protected_case_and_schedule_are_distinct(self):
        with closing(self.platform.connect()) as db, db:
            protected = self.decision(db, "fictional closed case preview")
            schedule = self.decision(db, "fictional scheduled preview")
            db.execute("""INSERT INTO appeals(appeal_id,receipt_id,user_id,statement,status,created_at)
                VALUES ('test-case',?,?,'restricted appeal details','upheld',?)""",
                       (protected["receiptId"], MEMBER, JOINED))
            db.execute("""INSERT INTO scheduled_posts
                (schedule_id,request_id,user_id,receipt_id,status,content_hash,preview,payload_json,due_at,updated_at)
                VALUES ('fixture-schedule','fixture-request',?,?,'scheduled',?,'private',?,?,?)""",
                       (MEMBER, schedule["receiptId"], schedule["contentHash"], json.dumps({"imageUrl":"private"}),
                        NOW, NOW))
        self.erase_member()
        preserved = self.evidence.get_decision(protected["receiptId"])
        self.assertEqual(protected["signature"], preserved["signature"])
        self.assertEqual("fictional closed case preview", preserved["text_preview"])
        self.assertIsNone(self.evidence.get_decision(schedule["receiptId"]))
        with closing(self.platform.connect()) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM scheduled_posts WHERE user_id=?", (MEMBER,)).fetchone())
            self.assertEqual("restricted appeal details", db.execute(
                "SELECT statement FROM appeals WHERE appeal_id='test-case'").fetchone()[0])

    def test_open_report_defers_full_erasure_until_closed(self):
        with closing(self.platform.connect()) as db, db:
            self.post(db, POST)
            db.execute("""INSERT INTO safety_intake
                (id,reference_hash,kind,link,details,contact,standing,good_faith,created_at,updated_at)
                VALUES ('fixture-report','fixture-reference','harassment',?,'private case','','',1,?,?)""",
                       ("/feed?post=" + POST, JOINED, JOINED))
        with self.assertRaises(self.review_required):
            self.erase_member()
        self.assertIsNotNone(self.platform.get_user(MEMBER))
        self.assertEqual(SECRET_TEXT, next(post["content"] for post in self.platform.feed()["posts"] if post["id"] == POST))
        with closing(self.platform.connect()) as db, db:
            db.execute("UPDATE safety_intake SET status='closed' WHERE id='fixture-report'")
        self.erase_member()
        self.assertNotIn(POST, {post["id"] for post in self.platform.feed()["posts"]})
        with closing(self.platform.connect()) as db:
            self.assertEqual("private case", db.execute("SELECT details FROM safety_intake WHERE id='fixture-report'").fetchone()[0])

    def test_linked_matchday_pass_and_reactions_do_not_survive_erasure(self):
        arena = self.app["AUDIENCE_ARENA"]
        epoch = datetime.fromisoformat(JOINED).timestamp()
        with closing(self.platform.connect()) as db, db:
            arena_id = db.execute("SELECT arena_id FROM arena_state ORDER BY arena_id").fetchone()[0]
            for participant, member, label in (("pass-fixture", MEMBER, "Private label"),
                                               ("pass-other", PERSON, "Peer label")):
                db.execute("""INSERT INTO arena_participants
                    (participant_id,arena_id,token_hash,csrf_token,display_name,badge,status,joined_at,last_seen,expires_at,member_id)
                    VALUES (?,?,?,'csrf',?,'fan','active',?,?,?,?)""",
                           (participant, arena_id, arena._token_hash(participant), label, JOINED, epoch,
                            datetime.fromisoformat("2028-01-01T00:00:00+00:00").timestamp(), member))
                state = dict(db.execute("SELECT * FROM arena_state WHERE arena_id=?", (arena_id,)).fetchone())
                arena._record(db, arena_id, participant, label,
                              SECRET_TEXT if member == MEMBER else SURVIVING_TEXT, "live", state)
            db.execute("""INSERT INTO arena_events
                (event_id,arena_id,revision,event_type,actor_label,detail,created_at)
                VALUES ('fixture-arena-event',?,123,'participant_joined','Private label','Temporary pass',?)""",
                       (arena_id, JOINED))
        self.assertIsNotNone(arena.session("pass-fixture"))
        self.erase_member()
        self.assertIsNone(arena.session("pass-fixture"))
        self.assertIsNotNone(arena.session("pass-other"))
        with closing(self.platform.connect()) as db:
            self.assertEqual([("Peer label", SURVIVING_TEXT)], [tuple(row) for row in db.execute(
                "SELECT display_name,safe_preview FROM arena_messages WHERE participant_id IN ('pass-fixture','pass-other')")])
            self.assertEqual("Deleted member", db.execute(
                "SELECT actor_label FROM arena_events WHERE event_id='fixture-arena-event'").fetchone()[0])

    def test_transaction_replay_and_owner_guards(self):
        with closing(self.platform.connect()) as db:
            with self.assertRaises(RuntimeError):
                self.erase(db, MEMBER, now=NOW)
            db.execute("BEGIN IMMEDIATE")
            self.erase(db, MEMBER, now=NOW)
            db.rollback()
        self.assertIsNotNone(self.platform.get_user(MEMBER))
        with patch.dict("os.environ", {"K1ND_OWNER_PROFILE_ID":MEMBER}):
            with self.assertRaisesRegex(PermissionError, "active personal"):
                self.erase_member()
        self.assertIsNotNone(self.platform.get_user(MEMBER))

    def test_erasure_archive_migration_accepts_a_pre_feature_snapshot(self):
        from account_erasure import initialize_erasure_schema
        with closing(sqlite3.connect(":memory:")) as old_db:
            old_db.execute("CREATE TABLE dm_conversations (id REAL PRIMARY KEY)")
            old_db.execute("INSERT INTO dm_conversations VALUES (1)")
            initialize_erasure_schema(old_db)
            initialize_erasure_schema(old_db)
            self.assertEqual(0, old_db.execute("SELECT erasure_archive FROM dm_conversations").fetchone()[0])

    def test_retired_handle_returns_friendly_conflict_without_consuming_new_invite(self):
        from PIL import Image
        self.erase_member()
        invite = "A" * 32
        with closing(self.platform.connect()) as db, db:
            db.execute("INSERT INTO profile_invitations (token_hash,expires_at) VALUES (?,?)",
                       (hashlib.sha256(invite.encode()).hexdigest(), "2099-01-01T00:00:00+00:00"))
        photo = BytesIO()
        Image.new("RGB", (100, 100), "blue").save(photo, format="JPEG")
        with self.assertRaisesRegex(ValueError, "handle is already in use"):
            self.platform.create_personal_profile(invite, "erasurefixture", "fictional fixture password",
                {"displayName":"A Fictional Member"}, lambda text: {"outcome":"clean"}, avatar_jpeg=photo.getvalue())
        self.platform.check_profile_invitation(invite)


if __name__ == "__main__":
    unittest.main()
