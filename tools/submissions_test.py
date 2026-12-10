"""Receipt-bound post review regressions; all databases are disposable fixtures."""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "assets" / "server"))
from evidence_store import EvidenceStore
from platform_store import PlatformStore
from submission_store import SubmissionStore


def clean(_text):
    return {"outcome": "clean"}


class SubmissionTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="k1nd-submissions-fixture-")
        self.addCleanup(self.temp.cleanup)
        previous = os.environ.get("K1ND_DATA_DIR")
        os.environ["K1ND_DATA_DIR"] = self.temp.name
        try:
            self.evidence = EvidenceStore(ROOT)
        finally:
            if previous is None:
                os.environ.pop("K1ND_DATA_DIR", None)
            else:
                os.environ["K1ND_DATA_DIR"] = previous
        self.platform = PlatformStore(ROOT, self.evidence)
        self.store = SubmissionStore(self.platform, self.evidence)
        self.author = self.platform.get_user("u_trusted")
        self.other = self.platform.get_user("u_admin")
        self.admin = self.other
        self.original = "A fictional review fixture about the North Bay match."

    def payload(self, text=None, outcome="review", user=None, content_type="post", metadata=None, media=None):
        text = self.original if text is None else text
        user = user or self.author
        receipt = self.evidence.record_decision({
            "userId": user["id"], "contentType": content_type,
            "contentHash": hashlib.sha256(text.encode()).hexdigest(), "textPreview": "[restricted fixture withheld]",
            "clientOutcome": outcome, "serverOutcome": outcome, "finalOutcome": outcome,
            "category": "fixture_context", "reason": "Synthetic context needs review.",
            "policyVersion": "fixture-policy", "matchedRuleIds": [], "mediaSha256": media, "targetUserId": None,
        })
        return {"receiptId": receipt["receiptId"], "signature": receipt["signature"], "text": text,
                "contentType": content_type, "metadata": metadata or {"sport": "tennis"}}

    def resolve(self, submission, decision="approved", reason="Reviewed in context and approved for publication.", guard=None):
        return self.store.resolve(self.admin, {"submissionId": submission["id"], "decision": decision,
            "reason": reason}, clean, guard or (lambda _text: False))

    def totals(self):
        with self.platform.connect() as db:
            return tuple(db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0]
                         for table in ("post_submissions", "publications", "platform_posts"))

    def test_private_pending_survives_reopen_and_other_author_cannot_read_it(self):
        submission, created = self.store.submit(self.author, self.payload(), clean)
        self.assertTrue(created)
        self.assertEqual(submission["status"], "pending")
        self.assertIsNone(submission["url"])
        self.assertNotIn(self.original, json.dumps(self.store.mine(self.author)))
        self.assertNotIn(self.original, json.dumps(self.platform.feed()))
        self.assertEqual(self.store.mine(self.other), [])
        fresh = SubmissionStore(PlatformStore(ROOT, self.evidence), self.evidence)
        self.assertEqual(fresh.mine(self.author)[0]["id"], submission["id"])
        self.assertEqual(fresh.review_queue(self.admin)[0]["text"], self.original)
        with self.assertRaises(PermissionError):
            fresh.review_queue(self.author)

    def test_receipt_owner_signature_hash_type_and_outcome_are_enforced(self):
        payload = self.payload()
        for mutation in ({"signature": "forged"}, {"text": "Changed text"}, {"contentType": "comment"}):
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                self.store.submit(self.author, {**payload, **mutation}, clean)
        with self.assertRaises(PermissionError):
            self.store.submit(self.other, payload, clean)
        for outcome in ("clean", "block"):
            with self.subTest(outcome=outcome), self.assertRaises(ValueError):
                self.store.submit(self.author, self.payload(outcome=outcome), clean)
        with self.assertRaises(PermissionError):
            self.store.submit(self.platform.get_user("u_adult"), payload, clean)
        self.assertEqual(self.totals()[0], 0)

    def test_duplicate_submit_and_approve_publish_once_with_exact_link(self):
        payload = self.payload()
        submission, _ = self.store.submit(self.author, payload, clean)
        duplicate, created = self.store.submit(self.author, payload, clean)
        self.assertFalse(created)
        self.assertEqual(duplicate["id"], submission["id"])
        approved, changed = self.resolve(submission)
        self.assertTrue(changed)
        self.assertEqual(approved["url"], "/feed?post=" + approved["postId"])
        self.assertEqual(approved["status"], "approved")
        self.assertEqual([post for post in self.platform.feed()["posts"] if post["id"] == approved["postId"]][0]["content"], self.original)
        before = self.totals()
        self.assertFalse(self.resolve(submission)[1])
        replay, created = self.store.submit(self.author, payload, clean)
        self.assertFalse(created)
        self.assertEqual(replay["postId"], approved["postId"])
        self.assertEqual(self.totals(), before)
        with self.assertRaises(ValueError):
            self.resolve(submission, "declined", "This post needs more context before publication.")

    def test_decline_preserves_exact_author_safe_reason_without_publication(self):
        submission, _ = self.store.submit(self.author, self.payload(), clean)
        before = self.totals()
        reason = "The post needs clearer context before it can appear in the feed."
        declined, changed = self.resolve(submission, "declined", reason)
        self.assertTrue(changed)
        self.assertEqual(declined["reason"], reason)
        self.assertIsNone(declined["postId"])
        self.assertEqual(self.totals(), before)
        self.assertFalse(self.resolve(submission, "declined", reason)[1])
        self.assertEqual(self.store.mine(self.author)[0]["status"], "declined")
        self.assertNotIn(self.original, json.dumps(self.store.mine(self.author)))

    def test_non_admin_bad_reason_and_current_hard_block_cannot_publish(self):
        submission, _ = self.store.submit(self.author, self.payload(), clean)
        request = {"submissionId": submission["id"], "decision": "approved", "reason": "Reviewed in context and approved for publication."}
        with self.assertRaises(PermissionError):
            self.store.resolve(self.author, request, clean, lambda _: False)
        for reason in ("too short", "x" * 601):
            with self.assertRaises(ValueError):
                self.store.resolve(self.admin, {**request, "reason": reason}, clean, lambda _: False)
        with self.assertRaises(ValueError):
            self.store.resolve(self.admin, request, lambda _: {"outcome": "block"}, lambda _: False)
        with self.assertRaises(ValueError):
            self.resolve(submission, guard=lambda _: True)
        self.assertEqual(self.store.mine(self.author)[0]["status"], "pending")
        self.assertIsNone(self.store.mine(self.author)[0]["postId"])

    def test_approval_transaction_rolls_back_all_publication_writes_on_failure(self):
        submission, _ = self.store.submit(self.author, self.payload(), clean)
        before = self.totals()
        with self.platform.connect() as db:
            db.executescript("""CREATE TRIGGER fixture_abort_resolution BEFORE UPDATE ON post_submissions
                BEGIN SELECT RAISE(ABORT, 'fixture interrupted commit'); END;""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.resolve(submission)
        self.assertEqual(self.totals(), before)
        self.assertEqual(self.store.mine(self.author)[0]["status"], "pending")
        with self.platform.connect() as db:
            db.execute("DROP TRIGGER fixture_abort_resolution")
        self.assertEqual(self.resolve(submission)[0]["status"], "approved")

    def test_concurrent_retries_create_and_publish_only_once(self):
        payload = self.payload()
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda _: self.store.submit(self.author, payload, clean), range(2)))
        self.assertEqual(sorted(created for _, created in results), [False, True])
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda _: self.resolve(results[0][0]), range(2)))
        self.assertEqual(sorted(changed for _, changed in results), [False, True])
        self.assertEqual(self.totals()[:2], (1, 1))

    def test_attachment_must_match_receipt_and_is_retained_for_staff_and_publication(self):
        raw = (ROOT / "assets/images/k1nd-world-wordmark.png").read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        self.evidence.record_media({"sha256": digest, "bytes": len(raw), "ocrTextHash": "fixture",
            "ocrStatus": "fixture", "visualProvider": "fixture", "visualStatus": "fixture",
            "serverOutcome": "review", "serverReason": "Synthetic image context needs review."}, metadata_prepared=True)
        image = "data:image/png;base64," + base64.b64encode(raw).decode()
        payload = self.payload(metadata={"sport": "tennis", "imageUrl": image, "imageAlt": "Synthetic image"}, media=digest)
        for metadata in ({"sport": "tennis"}, {"sport": "tennis", "imageUrl": "https://example.invalid/image.png"},
                         {"sport": "tennis", "imageUrl": "data:image/png;base64," + base64.b64encode(b"other bytes").decode()}):
            with self.subTest(metadata=metadata), self.assertRaises(ValueError):
                self.store.submit(self.author, {**payload, "metadata": metadata}, clean)
        submission, _ = self.store.submit(self.author, payload, clean)
        self.assertEqual(self.store.review_queue(self.admin)[0]["metadata"]["imageUrl"], image)
        self.assertNotIn(image, json.dumps(self.store.mine(self.author)))
        approved, _ = self.resolve(submission)
        published = next(post for post in self.platform.feed()["posts"] if post["id"] == approved["postId"])
        self.assertEqual(published["imageUrl"], image)

    def test_privacy_update_does_not_change_a_previously_queued_reviews_exact_image(self):
        raw = (ROOT / "assets/images/tennis-ball.jpg").read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        self.evidence.record_media({"sha256":digest, "bytes":len(raw), "ocrTextHash":"fixture", "ocrStatus":"active",
            "visualProvider":"fictional scanner", "visualStatus":"active", "serverOutcome":"review", "serverReason":"fixture"},
            metadata_prepared=True)
        image = "data:image/jpeg;base64," + base64.b64encode(raw).decode()
        payload = self.payload(metadata={"sport":"tennis", "imageUrl":image}, media=digest)
        old, _ = self.store.submit(self.author, payload, clean)
        with self.evidence.connect() as db:
            db.execute("DELETE FROM post_media_privacy WHERE sha256=?", (digest,))
        self.assertEqual(self.store.submit(self.author, payload, clean), (old, False))
        approved, _ = self.resolve(old)
        published = next(row for row in self.platform.feed()["posts"] if row["id"] == approved["postId"])
        self.assertEqual(published["imageUrl"], image)


if __name__ == "__main__":
    unittest.main()
