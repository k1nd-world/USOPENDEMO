from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "assets" / "server"))
sys.path.insert(0, str(ROOT / "tools"))
from account_deletion import AccountDeletion
from account_erasure_checkpoint import encode_checkpoint
from deletion_receipt_retention import (
    CANCELLED_DAYS, COMPLETED_DAYS, MAX_BATCH, expire_resolved_deletion_receipts,
)
from expire_deletion_receipts import expire


NOW = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)
PRIVATE_BODY = "fictional restricted evidence retained for a case"


class DeletionReceiptRetentionTests(unittest.TestCase):
    def setUp(self):
        self.db = self.enterContext(closing(sqlite3.connect(":memory:")))
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.execute("PRAGMA secure_delete=ON")
        self.db.executescript("""
            CREATE TABLE platform_users (user_id TEXT PRIMARY KEY);
            INSERT INTO platform_users VALUES ('fictional_member');
            CREATE TABLE decisions (receipt_id TEXT PRIMARY KEY, preview TEXT);
            INSERT INTO decisions VALUES ('fictional_decision','fictional restricted evidence retained for a case');
            CREATE TABLE safety_intake (id TEXT PRIMARY KEY, status TEXT);
            INSERT INTO safety_intake VALUES ('fictional_case','open');
        """)
        AccountDeletion.initialize(self.db)

    def receipt(self, suffix, state, resolved, *, linked=False, requested=None):
        reference_id = f"acd_{suffix:032x}"
        requested = requested or (resolved - timedelta(days=4) if isinstance(resolved, datetime)
                                  else NOW - timedelta(days=300))
        self.db.execute("""INSERT INTO account_deletion_requests
            (id,user_id,reference_hash,state,requested_at,due_at,resolved_at) VALUES (?,?,?,?,?,?,?)""",
            (reference_id, "fictional_member" if linked else None, hashlib.sha256(reference_id.encode()).hexdigest(),
             state, requested.isoformat(), (requested + timedelta(days=30)).isoformat(),
             resolved.isoformat() if isinstance(resolved, datetime) else resolved))
        self.db.commit()
        return reference_id

    def ids(self):
        return {row[0] for row in self.db.execute("SELECT id FROM account_deletion_requests")}

    def test_preview_and_apply_consider_only_de_linked_resolved_receipts(self):
        completed = self.receipt(1, "completed", NOW - timedelta(days=COMPLETED_DAYS))
        cancelled = self.receipt(2, "cancelled", NOW - timedelta(days=CANCELLED_DAYS))
        linked = self.receipt(3, "completed", NOW - timedelta(days=200), linked=True)
        pending = self.receipt(4, "pending", None, linked=True)
        younger = self.receipt(5, "completed", NOW - timedelta(days=119))
        inconsistent = self.receipt(6, "cancelled", NOW - timedelta(days=40), requested=NOW)
        response = {"completed":1, "cancelled":1, "applied":False, "batchLimited":False}
        self.assertEqual(expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[]), response)
        self.assertEqual({completed, cancelled, linked, pending, younger, inconsistent}, self.ids())
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            applied = expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[], apply=True)
            self.assertEqual(applied, {**response, "applied":True})
        self.assertEqual({linked, pending, younger, inconsistent}, self.ids())
        self.assertEqual(self.db.execute("SELECT preview FROM decisions").fetchone()[0], PRIVATE_BODY)
        self.assertEqual(self.db.execute("SELECT status FROM safety_intake").fetchone()[0], "open")

    def test_protected_and_malformed_receipts_are_preserved(self):
        protected = self.receipt(1, "completed", NOW - timedelta(days=200))
        no_final_timestamp = self.receipt(2, "completed", None)
        invalid_timestamp = self.receipt(3, "cancelled", "fictional malformed time")
        missing_timezone = self.receipt(4, "completed", "2026-01-01T00:00:00")
        ordinary = self.receipt(5, "cancelled", NOW - timedelta(days=100))
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            result = expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids={protected}, apply=True)
        self.assertEqual(result, {"completed":0, "cancelled":1, "applied":True, "batchLimited":False})
        self.assertEqual(self.ids(), {protected, no_final_timestamp, invalid_timestamp, missing_timezone})
        self.assertNotIn(ordinary, self.ids())
        self.assertNotIn(protected, str(result))

    def test_cutoffs_honor_exact_instants_and_offset_timestamps(self):
        boundary = NOW - timedelta(days=COMPLETED_DAYS)
        just_newer = self.receipt(1, "completed", boundary + timedelta(microseconds=1))
        shifted = self.receipt(2, "completed", boundary.astimezone(timezone(timedelta(hours=-7))))
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            result = expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[], apply=True)
        self.assertEqual(result["completed"], 1)
        self.assertEqual(self.ids(), {just_newer})
        self.assertNotIn(shifted, self.ids())

    def test_batches_are_bounded_ordered_and_transactional(self):
        latest = self.receipt(1, "completed", NOW - timedelta(days=121))
        oldest = self.receipt(2, "cancelled", NOW - timedelta(days=150))
        self.db.execute("BEGIN IMMEDIATE")
        result = expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[], apply=True, limit=1)
        self.assertEqual(result, {"completed":0, "cancelled":1, "applied":True, "batchLimited":True})
        self.assertEqual(self.ids(), {latest})
        self.db.rollback()
        self.assertEqual(self.ids(), {oldest, latest})

    def test_expiry_requires_explicit_hold_scope_and_secure_write_transaction(self):
        with self.assertRaises(RuntimeError):
            expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[], apply=True)
        with self.assertRaises(ValueError):
            expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[], limit=MAX_BATCH + 1)
        with self.assertRaises(ValueError):
            expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=["fictional invalid id"])
        self.db.execute("PRAGMA secure_delete=OFF")
        self.db.execute("BEGIN IMMEDIATE")
        with self.assertRaises(RuntimeError):
            expire_resolved_deletion_receipts(self.db, now=NOW, protected_request_ids=[], apply=True)
        self.db.rollback()


class ReceiptExpiryOperatorTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.database = self.directory / "fictional-private-database.sqlite3"
        self.archive = self.directory / "fictional-private-archive"
        self.archive.mkdir(mode=0o700)
        self.key = bytes(range(32))
        self.signing_key = self.private_file("fictional-private-key", self.key)
        self.holds = self.private_file("fictional-holds.json", b"[]")
        self.requested = (NOW - timedelta(days=201)).isoformat()
        self.due = (NOW - timedelta(days=171)).isoformat()
        self.prepared = (NOW - timedelta(days=200)).isoformat()
        self.resolved = (NOW - timedelta(days=199)).isoformat()
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("CREATE TABLE platform_users (user_id TEXT PRIMARY KEY)")
            AccountDeletion.initialize(db)

    def private_file(self, name, data):
        path = self.directory / name
        path.write_bytes(data)
        path.chmod(0o600)
        return path

    def receipt(self, suffix, state="completed", *, bound=False):
        identifier = f"acd_{suffix:032x}"
        checkpoint = {"id":identifier, "subject":hashlib.sha256(f"fixture-{suffix}".encode()).hexdigest(),
                      "requestedAt":self.requested, "dueAt":self.due, "preparedAt":self.prepared,
                      "resolvedAt":self.resolved}
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("INSERT INTO account_deletion_requests VALUES (?,NULL,?,?,?,?,?)",
                       (identifier, hashlib.sha256(identifier.encode()).hexdigest(),
                        state, self.requested, self.due, self.resolved))
            if bound:
                db.execute("INSERT INTO account_erasure_checkpoints VALUES (?,?,?)",
                           (identifier, checkpoint["subject"], self.prepared))
        return checkpoint

    def archive_document(self, checkpoint, phase, *, filename_phase=None):
        path = self.archive / f"k1nd-erasure-{checkpoint['id']}-{filename_phase or phase}.json"
        path.write_text(encode_checkpoint(self.key, checkpoint, phase), encoding="utf-8")
        path.chmod(0o600)
        return path

    def current_ids(self, checkpoint=False):
        with closing(sqlite3.connect(self.database)) as db:
            query = ("SELECT request_id FROM account_erasure_checkpoints" if checkpoint else
                     "SELECT id FROM account_deletion_requests")
            return {row[0] for row in db.execute(query)}

    def command(self, *arguments):
        return subprocess.run([sys.executable, str(ROOT / "tools" / "expire_deletion_receipts.py"),
                               "--database", str(self.database), *arguments], capture_output=True, check=False)

    def test_cli_defaults_to_preview_and_requires_explicit_private_preservation_list(self):
        ordinary = self.receipt(1)["id"]
        bound = self.receipt(2, bound=True)["id"]
        preserved = self.receipt(3, "cancelled")["id"]
        self.holds.write_text(json.dumps([preserved]), encoding="utf-8")
        preview = self.command("--preserve-from", str(self.holds))
        self.assertEqual(preview.returncode, 0, preview.stderr)
        self.assertEqual(json.loads(preview.stdout), {
            "completed":1, "cancelled":0, "batchLimited":False, "applied":False,
            "checkpointProtected":1, "archiveVerified":0,
        })
        self.assertEqual(self.current_ids(), {ordinary, bound, preserved})
        self.assertEqual(self.command("--apply").returncode, 2)
        self.holds.chmod(0o640)
        invalid_mode = self.command("--preserve-from", str(self.holds), "--apply")
        self.assertEqual(invalid_mode.returncode, 2)
        self.assertNotIn(self.holds.name.encode(), invalid_mode.stderr)
        self.assertFalse(invalid_mode.stdout)
        self.assertEqual(self.current_ids(), {ordinary, bound, preserved})
        for private in (ordinary, bound, preserved, self.database.name, self.holds.name):
            self.assertNotIn(private.encode(), preview.stdout + preview.stderr)

    def test_apply_keeps_bindings_without_a_verified_archive(self):
        ordinary = self.receipt(1)["id"]
        bound = self.receipt(2, bound=True)["id"]
        result = expire(self.database, self.holds, apply=True, now=NOW)
        self.assertEqual(result["completed"], 1)
        self.assertEqual(result["checkpointProtected"], 1)
        self.assertEqual(self.current_ids(), {bound})
        self.assertEqual(self.current_ids(checkpoint=True), {bound})
        self.assertNotIn(ordinary, self.current_ids())

    def test_terminal_files_release_matching_bindings_but_never_release_a_manual_hold(self):
        completed = self.receipt(1, bound=True)
        cancelled = self.receipt(2, "cancelled", bound=True)
        protected = self.receipt(3, bound=True)
        ordinary = self.receipt(4)
        originals = (
            self.archive_document(completed, "completed"),
            self.archive_document({**completed, "resolvedAt":None}, "prepared"),
            self.archive_document(cancelled, "cancelled"),
            self.archive_document(protected, "completed"),
        )
        before = {entry.name:entry.read_bytes() for entry in originals}
        self.holds.write_text(json.dumps([protected["id"]]), encoding="utf-8")
        result = expire(self.database, self.holds, checkpoint_dir=self.archive, signing_key=self.signing_key,
                        apply=True, now=NOW)
        self.assertEqual(result, {"completed":2, "cancelled":1, "applied":True, "batchLimited":False,
                                  "checkpointProtected":1, "archiveVerified":2})
        self.assertEqual(self.current_ids(), {protected["id"]})
        self.assertEqual(self.current_ids(checkpoint=True), {protected["id"]})
        self.assertNotIn(ordinary["id"], self.current_ids())
        self.assertEqual(before, {entry.name:entry.read_bytes() for entry in originals})

    def test_unsafe_or_conflicting_archived_files_preserve_bound_rows(self):
        tampered = self.receipt(1, bound=True)
        path = self.archive_document(tampered, "completed")
        path.write_text(path.read_text().replace(tampered["subject"], "f" * 64), encoding="utf-8")
        wrong_binding = self.receipt(2, bound=True)
        self.archive_document({**wrong_binding, "preparedAt":wrong_binding["requestedAt"]}, "completed")
        wrong_phase = self.receipt(3, "cancelled", bound=True)
        self.archive_document(wrong_phase, "completed", filename_phase="cancelled")
        conflicting = self.receipt(4, bound=True)
        self.archive_document(conflicting, "completed")
        self.archive_document(conflicting, "cancelled")
        wrong_prepared = self.receipt(5, bound=True)
        self.archive_document(wrong_prepared, "completed")
        self.archive_document({**wrong_prepared, "subject":"a" * 64, "resolvedAt":None}, "prepared")
        linked = self.receipt(6, bound=True)
        unsafe_name = self.archive_document(linked, "completed")
        moved = self.archive / "fictional-other-name.json"
        unsafe_name.rename(moved)
        unsafe_name.symlink_to(moved)
        response = expire(self.database, self.holds, checkpoint_dir=self.archive, signing_key=self.signing_key,
                          apply=True, now=NOW)
        expected = {row["id"] for row in (tampered, wrong_binding, wrong_phase, conflicting, wrong_prepared, linked)}
        self.assertEqual(response["checkpointProtected"], len(expected))
        self.assertEqual(response["archiveVerified"], 0)
        self.assertEqual(self.current_ids(), expected)
        self.assertEqual(self.current_ids(checkpoint=True), expected)

    def test_missing_invalid_and_symlinked_preservation_inputs_keep_database_intact(self):
        prior = self.receipt(1)["id"]
        self.holds.write_text(json.dumps(["fictional malformed identifier"]), encoding="utf-8")
        invalid_json = self.command("--preserve-from", str(self.holds), "--apply")
        self.assertEqual(invalid_json.returncode, 2)
        self.assertNotIn(b"fictional malformed identifier", invalid_json.stderr)
        link = self.directory / "fictional-hold-link"
        link.symlink_to(self.holds)
        self.assertEqual(self.command("--preserve-from", str(link), "--apply").returncode, 2)
        self.assertEqual(self.command("--preserve-from", str(self.holds) + ".missing", "--apply").returncode, 2)
        self.assertEqual(self.current_ids(), {prior})

    def test_archive_and_signing_key_must_be_supplied_together(self):
        prior = self.receipt(1, bound=True)["id"]
        with self.assertRaises(ValueError):
            expire(self.database, self.holds, checkpoint_dir=self.archive, apply=True, now=NOW)
        with self.assertRaises(ValueError):
            expire(self.database, self.holds, signing_key=self.signing_key, apply=True, now=NOW)
        self.archive.chmod(0o755)
        with self.assertRaises(ValueError):
            expire(self.database, self.holds, checkpoint_dir=self.archive, signing_key=self.signing_key,
                   apply=True, now=NOW)
        self.assertEqual(self.current_ids(), {prior})


if __name__ == "__main__":
    unittest.main()
