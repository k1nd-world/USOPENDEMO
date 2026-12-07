"""Own-post link revisions on a disposable SQLite fixture, never a live service."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from post_link_removal import PostLinkRemoval


class FixturePlatform:
    def __init__(self, path):
        self.db_path = path
        self.lock = threading.RLock()

    def connect(self):
        db = sqlite3.connect(self.db_path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        return db


class PostLinkRemovalTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.platform = FixturePlatform(Path(self.temp.name) / "fixture.sqlite3")
        self.user = {"id": "member_hq"}
        self.before = "A patient rally made the difference.\nhttps://www.instagram.com/fictional-hq/"
        self.evidence = {"serverReceipt": {"id": "receipt-original", "signature": "fictional-signature", "publicationId": "publication-original", "durable": True}, "mediaEvidence": {"sha256": "original-media-hash"}}
        with self.platform.connect() as db:
            db.executescript("""
                CREATE TABLE platform_users(user_id TEXT PRIMARY KEY,active INTEGER NOT NULL);
                CREATE TABLE platform_posts(content_id TEXT PRIMARY KEY,publication_id TEXT,author_id TEXT,
                    content TEXT,sport TEXT,image_url TEXT,image_alt TEXT,photo_key TEXT,
                    moderation_status TEXT,moderation_json TEXT,created_at TEXT);
                CREATE TABLE decisions(receipt_id TEXT PRIMARY KEY,content_hash TEXT,signature TEXT);
                CREATE TABLE publications(publication_id TEXT PRIMARY KEY,receipt_id TEXT,content_hash TEXT);
                CREATE TABLE media_evidence(sha256 TEXT PRIMARY KEY,metadata TEXT);
            """)
            db.executemany("INSERT INTO platform_users VALUES (?,1)", [("member_hq",), ("member_n1m",), ("admin",)])
            digest = hashlib.sha256(self.before.encode()).hexdigest()
            db.execute("INSERT INTO decisions VALUES ('receipt-original',?,'fictional-signature')", (digest,))
            db.execute("INSERT INTO publications VALUES ('publication-original','receipt-original',?)", (digest,))
            db.execute("INSERT INTO media_evidence VALUES ('original-media-hash','unchanged media evidence')")
            db.execute("INSERT INTO platform_posts VALUES (?,?,?,?,?,?,?,?,?,?,?)", (
                "p_hq", "publication-original", self.user["id"], self.before, "tennis", "/assets/fictional.png",
                "Fictional HQ tennis image", "action", "clean", json.dumps(self.evidence), "2026-12-07T10:00:00Z",
            ))
        self.removal = PostLinkRemoval(self.platform)

    def post(self):
        with self.platform.connect() as db:
            return dict(db.execute("SELECT * FROM platform_posts WHERE content_id='p_hq'").fetchone())

    def audit(self):
        with self.platform.connect() as db:
            return [dict(row) for row in db.execute("SELECT * FROM post_link_revisions")]

    def set_text(self, text):
        with self.platform.connect() as db:
            db.execute("UPDATE platform_posts SET content=? WHERE content_id='p_hq'", (text,))

    def remove(self, domain="instagram.com", acceptance=lambda text: True, user=None):
        return self.removal.remove_for_author(user or self.user, "p_hq", domain, acceptance)

    def test_link_only_update_preserves_identity_media_time_and_original_receipt(self):
        before = self.post()
        with self.platform.connect() as db:
            original = {name: [tuple(row) for row in db.execute("SELECT * FROM " + name)] for name in ("decisions", "publications", "media_evidence")}
        result = self.remove()
        after = self.post()
        self.assertEqual(after["content"], "A patient rally made the difference.")
        self.assertTrue(result["changed"])
        self.assertEqual(set(result), {"postId", "changed", "editId"})
        for key in before:
            if key not in ("content", "moderation_json"):
                self.assertEqual(after[key], before[key], key)
        evidence = json.loads(after["moderation_json"])
        self.assertEqual(evidence["serverReceipt"], self.evidence["serverReceipt"])
        self.assertEqual(evidence["mediaEvidence"], self.evidence["mediaEvidence"])
        self.assertEqual(evidence["linkOnlyRevisions"][0]["id"], result["editId"])
        self.assertEqual(len(self.audit()), 1)
        self.assertNotIn(self.before, json.dumps(self.audit()))
        with self.platform.connect() as db:
            for name, rows in original.items():
                self.assertEqual([tuple(row) for row in db.execute("SELECT * FROM " + name)], rows)

    def test_normalized_retry_is_durable_idempotent_and_does_not_duplicate_notes(self):
        first = self.remove("WWW.INSTAGRAM.COM.")
        retry = PostLinkRemoval(FixturePlatform(self.platform.db_path)).remove_for_author(self.user, "p_hq", "instagram.com", lambda text: True)
        self.assertFalse(retry["changed"])
        self.assertEqual(retry["editId"], first["editId"])
        self.assertEqual(len(self.audit()), 1)
        self.assertEqual(len(json.loads(self.post()["moderation_json"])["linkOnlyRevisions"]), 1)

    def test_active_ownership_visibility_and_domain_are_checked_without_a_revision(self):
        for user in ({"id": "member_n1m"}, {"id": "admin", "role": "admin"}, {}):
            with self.assertRaises(PermissionError):
                self.removal.remove_for_author(user, "p_hq", "instagram.com", lambda text: True)
        with self.platform.connect() as db:
            db.execute("UPDATE platform_posts SET moderation_status='removed'")
        with self.assertRaises(PermissionError):
            self.remove()
        with self.platform.connect() as db:
            db.execute("UPDATE platform_posts SET moderation_status='clean'")
            db.execute("UPDATE platform_users SET active=0 WHERE user_id='member_hq'")
        with self.assertRaises(PermissionError):
            self.remove()
        self.assertEqual(self.audit(), [])
        self.assertEqual(self.post()["content"], self.before)

    def test_invalid_domain_arguments_never_change_the_post(self):
        for domain in ("", None, "https://instagram.com", "instagram.com/path", "instagram.com@evil.invalid", "*.instagram.com", "instagram..com", "localhost"):
            with self.assertRaises(ValueError):
                self.remove(domain)
        self.assertEqual(self.audit(), [])
        self.assertEqual(self.post()["content"], self.before)

    def test_exact_hosts_only_preserve_unrelated_urls_email_and_plain_labels(self):
        text = ("One https://instagram.com/a two https://www.INSTAGRAM.com/b.\n"
                "Keep https://example.invalid/?next=https://instagram.com/c and https://instagram.com.evil.invalid/d and hq@instagram.com.\n"
                "Plain Instagram wording stays.")
        self.set_text(text)
        self.remove()
        after = self.post()["content"]
        self.assertNotIn("https://instagram.com/a", after)
        self.assertNotIn("https://www.INSTAGRAM.com/b", after)
        self.assertIn("https://example.invalid/?next=https://instagram.com/c", after)
        self.assertIn("https://instagram.com.evil.invalid/d", after)
        self.assertIn("hq@instagram.com", after)
        self.assertIn("Plain Instagram wording stays.", after)
        self.assertEqual(self.audit()[0]["removed_count"], 2)

    def test_bare_urls_final_url_punctuation_and_empty_separators(self):
        for text, expected in (("A solid rally | instagram.com/hq", "A solid rally"),
                               ("A solid rally.\nhttps://www.instagram.com/hq/.", "A solid rally."),
                               ("  Original leading space.\n//instagram.com/hq", "  Original leading space.")):
            with self.subTest(text=text):
                self.set_text(text)
                self.remove()
                self.assertEqual(self.post()["content"], expected)

    def test_policy_false_or_exception_rolls_back_without_audit(self):
        for answer in (False, {}, "clean"):
            with self.assertRaises(ValueError):
                self.remove(acceptance=lambda text: answer)
        def reject(text):
            raise PermissionError("Fictional policy rejection")
        with self.assertRaises(PermissionError):
            self.remove(acceptance=reject)
        self.assertEqual(self.post()["content"], self.before)
        self.assertEqual(self.audit(), [])

    def test_no_link_is_a_noop_and_exception_validators_may_return_none(self):
        self.set_text("  Keep this whitespace.   ")
        called = []
        result = self.remove(acceptance=lambda text: called.append(text))
        self.assertFalse(result["changed"])
        self.assertEqual(called, [])
        self.assertEqual(self.post()["content"], "  Keep this whitespace.   ")
        self.set_text(self.before)
        self.assertTrue(self.remove(acceptance=lambda text: None)["changed"])

    def test_sql_failure_rolls_back_content_evidence_and_audit_together(self):
        before = self.post()
        with self.platform.connect() as db:
            db.execute("""CREATE TRIGGER fail_revision BEFORE INSERT ON post_link_revisions
                BEGIN SELECT RAISE(ABORT,'Fictional storage failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.remove()
        self.assertEqual(self.post(), before)
        self.assertEqual(self.audit(), [])

    def test_independent_connections_change_once_under_concurrent_retries(self):
        workers = [PostLinkRemoval(FixturePlatform(self.platform.db_path)) for _ in range(6)]
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda worker: worker.remove_for_author(self.user, "p_hq", "instagram.com", lambda text: True), workers))
        self.assertEqual(sum(result["changed"] for result in results), 1)
        self.assertEqual(len({result["editId"] for result in results}), 1)
        self.assertEqual(len(self.audit()), 1)


if __name__ == "__main__":
    unittest.main()
