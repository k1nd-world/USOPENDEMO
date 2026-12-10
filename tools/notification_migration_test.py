"""Previous inbox schema migration, cursors, rollback and old writer compatibility."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from threading import RLock
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets/server"))
from member_notifications import init_notifications, MemberNotifications, record_decision_notification
from profile_blocks import initialize_profile_blocks

OLD_SCHEMA = """CREATE TABLE member_notifications (
 notification_id INTEGER PRIMARY KEY AUTOINCREMENT,
 recipient_id TEXT NOT NULL REFERENCES platform_users(user_id),
 actor_id TEXT NOT NULL REFERENCES platform_users(user_id),
 post_id TEXT NOT NULL REFERENCES platform_posts(content_id),
 comment_id TEXT REFERENCES platform_comments(content_id),
 kind TEXT NOT NULL CHECK(kind IN ('mention','comment','reply')),
 created_at TEXT NOT NULL,read_at TEXT);
 CREATE UNIQUE INDEX idx_member_notifications_source ON member_notifications(recipient_id,post_id,COALESCE(comment_id,''));
 CREATE INDEX idx_member_notifications_recipient ON member_notifications(recipient_id,notification_id DESC);
 CREATE INDEX idx_member_notifications_unread ON member_notifications(recipient_id,notification_id) WHERE read_at IS NULL;"""


class NotificationMigrationTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="k1nd-inbox-migration-fixture-")
        self.addCleanup(self.directory.cleanup)
        self.path = str(Path(self.directory.name) / "fictional.sqlite")
        with closing(self.connect()) as db, db:
            db.executescript("""CREATE TABLE platform_users(user_id TEXT PRIMARY KEY,profile_json TEXT,active INTEGER);
                CREATE TABLE profile_mutes(actor TEXT,target TEXT);
                CREATE TABLE platform_posts(content_id TEXT PRIMARY KEY,author_id TEXT,moderation_status TEXT);
                CREATE TABLE platform_comments(content_id TEXT PRIMARY KEY,post_id TEXT,parent_id TEXT,author_id TEXT,moderation_status TEXT);
                CREATE TABLE profile_avatar_reviews(user_id TEXT PRIMARY KEY,version TEXT UNIQUE,status TEXT,created_at TEXT);""")
            initialize_profile_blocks(db)
            for identifier, personal in (("member", True), ("other", True), ("staff", False)):
                db.execute("INSERT INTO platform_users VALUES (?,?,1)", (identifier, json.dumps({"displayName": identifier, "personalProfile": personal})))
            db.executemany("INSERT INTO platform_posts VALUES (?,'staff','clean')", (("p1",), ("p2",), ("p3",)))
            db.executescript(OLD_SCHEMA)
            db.executemany("""INSERT INTO member_notifications
                (notification_id,recipient_id,actor_id,post_id,kind,created_at,read_at) VALUES (?,'member','staff',?,'mention','2026-12-08T12:00:00Z',?)""",
                ((17, "p1", "2026-12-08T12:01:00Z"), (20, "p2", None), (99, "p3", None)))
            db.execute("DELETE FROM member_notifications WHERE notification_id=99")
        self.platform = SimpleNamespace(lock=RLock(), connect=self.connect)

    def connect(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def migrate(self):
        with closing(self.connect()) as db:
            init_notifications(db)

    def test_preserves_previous_ids_read_state_deleted_high_water_and_older_writer(self):
        self.migrate()
        with closing(self.connect()) as db, db:
            self.assertEqual([tuple(row) for row in db.execute("SELECT notification_id,read_at FROM member_notifications ORDER BY notification_id")],
                             [(17, "2026-12-08T12:01:00Z"), (20, None)])
            # The old release's column subset and ON CONFLICT write remain valid.
            db.execute("""INSERT INTO member_notifications(recipient_id,actor_id,post_id,kind,created_at)
                VALUES ('member','staff','p3','mention','2026-12-08T13:00:00Z') ON CONFLICT DO NOTHING""")
            self.assertEqual(db.execute("SELECT MAX(notification_id) FROM member_notifications").fetchone()[0], 100)
            record_decision_notification(db, "member", "staff", "submission", "sub_fixture", "approved", content_kind="reply")
        result = MemberNotifications(self.platform).list_for_member("member")
        self.assertEqual([row["id"] for row in result["notifications"]], [101, 100, 20, 17])
        self.assertEqual(result["unread"], 3)
        self.assertEqual([row["id"] for row in MemberNotifications(self.platform).list_for_member("member", before=20)["notifications"]], [17])
        self.migrate()
        self.assertEqual([row["id"] for row in MemberNotifications(self.platform).list_for_member("member")["notifications"]], [101, 100, 20, 17])

    def test_failed_migration_restores_original_table_indexes_rows_and_sequence(self):
        with closing(self.connect()) as db:
            db.set_authorizer(lambda action, *_: sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_ALTER_TABLE else sqlite3.SQLITE_OK)
            with self.assertRaises(sqlite3.DatabaseError):
                init_notifications(db)
            db.set_authorizer(None)
            self.assertNotIn("case_type", [row[1] for row in db.execute("PRAGMA table_info(member_notifications)")])
            self.assertEqual([row[0] for row in db.execute("SELECT notification_id FROM member_notifications ORDER BY notification_id")], [17, 20])
            self.assertEqual(db.execute("SELECT seq FROM sqlite_sequence WHERE name='member_notifications'").fetchone()[0], 99)
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='member_notifications_upgrade'").fetchone())
            self.assertIsNotNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='idx_member_notifications_source'").fetchone())
        self.migrate()

    def test_photo_notice_upgrade_preserves_existing_safety_notices(self):
        self.migrate()
        with closing(self.connect()) as db, db:
            record_decision_notification(db, "member", "staff", "safety", "prior_safety", "held", content_kind="reaction")
            db.execute("UPDATE member_notifications SET read_at='2026-12-08T13:00:00Z' WHERE case_id='prior_safety'")
            schema = db.execute("SELECT sql FROM sqlite_master WHERE name='member_notifications'").fetchone()[0]
            self.assertIn(",'avatar'", schema)
            db.execute("ALTER TABLE member_notifications RENAME TO newer_fixture")
            earlier = schema[:schema.index("\n                OR (case_type IS NOT NULL AND case_type='avatar'")] + ")\n        )"
            earlier = earlier.replace(",'avatar_pending'", "").replace(",'avatar'", "")
            db.execute(earlier)
            db.execute("INSERT INTO member_notifications SELECT * FROM newer_fixture")
            db.execute("DROP TABLE newer_fixture")
            db.execute("UPDATE sqlite_sequence SET seq=132 WHERE name='member_notifications'")
        self.migrate()
        with closing(self.connect()) as db, db:
            self.assertTrue(record_decision_notification(db, "member", "staff", "safety", "photo_safety", "removed",
                                                         content_kind="avatar"))
        rows = MemberNotifications(self.platform).list_for_member("member")["notifications"]
        self.assertEqual([(row["id"], row["kind"], row.get("contentKind"), row["readAt"]) for row in rows[:2]],
                         [(133, "safety_removed", "avatar", None), (100, "safety_held", "reaction", "2026-12-08T13:00:00Z")])

    def test_case_read_dedupe_personal_gate_and_visibility_are_independent_of_public_content(self):
        self.migrate()
        with closing(self.connect()) as db, db:
            self.assertTrue(record_decision_notification(db, "member", "staff", "appeal", "ap_fixture", "upheld"))
            self.assertFalse(record_decision_notification(db, "member", "staff", "appeal", "ap_fixture", "upheld"))
            self.assertFalse(record_decision_notification(db, "staff", "staff", "appeal", "ap_preview", "upheld"))
            db.execute("UPDATE platform_posts SET moderation_status='removed'")
            db.execute("UPDATE platform_users SET active=0 WHERE user_id='staff'")
        inbox = MemberNotifications(self.platform)
        result = inbox.list_for_member("member")
        self.assertEqual(len(result["notifications"]), 1)
        decision = result["notifications"][0]
        self.assertEqual(decision["url"], "/appeals?case=ap_fixture")
        self.assertNotIn("actor_id", decision)
        self.assertEqual(inbox.list_for_member("other")["notifications"], [])
        inbox.mark_read("other", {"id": decision["id"]})
        self.assertEqual(inbox.unread("member"), 1)
        inbox.mark_read("member", {"id": decision["id"]})
        with closing(self.connect()) as db, db:
            self.assertFalse(record_decision_notification(db, "member", "staff", "appeal", "ap_fixture", "upheld"))
        self.assertEqual(inbox.unread("member"), 0)
        self.assertTrue(inbox.list_for_member("member")["notifications"][0]["readAt"])

    def test_mixed_old_and_decision_rows_share_stable_cursors_and_read_through_boundary(self):
        self.migrate()
        with closing(self.connect()) as db, db:
            for number in range(25):
                record_decision_notification(db, "member", "staff", "appeal", "ap_page_" + str(number), "corrected")
        inbox = MemberNotifications(self.platform)
        first = inbox.list_for_member("member")
        self.assertEqual(len(first["notifications"]), 20)
        self.assertEqual(first["nextCursor"], first["notifications"][-1]["id"])
        second = inbox.list_for_member("member", first["nextCursor"])
        identifiers = [row["id"] for row in first["notifications"] + second["notifications"]]
        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertEqual(identifiers[-2:], [20, 17])
        self.assertIsNone(second["nextCursor"])
        self.assertEqual(inbox.mark_read("member", {"through": first["nextCursor"]})["unread"], 19)
        self.assertEqual(inbox.mark_read("member", {"through": first["notifications"][0]["id"]})["unread"], 0)


if __name__ == "__main__":
    unittest.main()
