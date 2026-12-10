"""Exercise signed account-erasure restore records with fictional SQLite data."""
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from reconcile_account_erasures import CHECKPOINT_MAX_BYTES, reconcile
from account_erasure_checkpoint import encode_checkpoint
from account_erasure_journal import append_record, subject_tag


ROOT = Path(__file__).resolve().parents[1]
MEMBER = "member_restorefiction"
OTHER = "member_restorepeer"
JOINED = "2026-03-01T12:00:00+00:00"
NOW = datetime(2026, 12, 10, 19, tzinfo=timezone.utc)
REQUEST = "acd_" + "a" * 32
OTHER_REQUEST = "acd_" + "b" * 32


class ReconcileAccountErasuresTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-checkpoint-restore-")))
        self.archive = root / "archive"
        self.archive.mkdir()
        self.database = root / "restore.sqlite3"
        self.register = root / "register.json"
        self.key = root / "signing-key"
        self.journal = root / "legacy-journal"
        self.enterContext(patch.dict(os.environ, {
            "K1ND_DATA_DIR": str(root / "fixture"), "K1ND_DEMO_PIN": "6253",
            "K1ND_SAFETY_SMTP_HOST": "", "K1ND_OWNER_PROFILE_ID": "",
        }))
        app = runpy.run_path(str(ROOT / "serve.py"), run_name="reconcile_account_erasures_test")
        platform = app["PLATFORM"]
        self.secret = platform.evidence.secret
        self.key.touch(mode=0o600)
        self.key.write_bytes(self.secret)
        with closing(platform.connect()) as source, source:
            for user in (MEMBER, OTHER):
                profile = {"personalProfile": True, "createdAt": JOINED, "id": user, "handle": user.removeprefix("member_")}
                source.execute("""INSERT INTO platform_users
                    (user_id,role,verification_status,can_post,profile_json,active)
                    VALUES (?,'observer','unverified',1,?,1)""", (user, json.dumps(profile)))
        with closing(platform.connect()) as source, closing(sqlite3.connect(self.database)) as target:
            source.backup(target)

    def query(self, sql, params=()):
        with closing(sqlite3.connect(self.database)) as db, db:
            return db.execute(sql, params).fetchall()

    def active(self):
        return dict(self.query("SELECT user_id,active FROM platform_users WHERE user_id IN (?,?)", (MEMBER, OTHER)))

    def receipt(self, record):
        return self.query("SELECT state,user_id FROM account_deletion_requests WHERE id=?", (record["id"],))

    def prepare_record(self, *, user=MEMBER, identifier=REQUEST, month="12"):
        subject_record = self.query("SELECT user_id,profile_json FROM platform_users WHERE user_id=?", (user,))[0]
        subject = subject_tag(self.secret, dict(zip(("user_id", "profile_json"), subject_record)))
        return {"id": identifier, "subject": subject, "requestedAt": f"2026-{month}-02T14:30:00+00:00",
                "dueAt": f"2026-{month}-28T23:59:59+00:00", "preparedAt": f"2026-{month}-03T15:00:00+00:00",
                "resolvedAt": None}

    def terminal_record(self, record):
        return {**record, "resolvedAt": record["preparedAt"].replace("15:00", "15:01")}

    def write(self, name, phase, record):
        target = self.archive / (name + ".json")
        target.write_text(encode_checkpoint(self.secret, record, phase), encoding="utf-8")
        return target

    def pending(self, record, user=MEMBER):
        self.query("""INSERT INTO account_deletion_requests
            (id,user_id,reference_hash,state,requested_at,due_at) VALUES (?,?,?,'pending',?,?)""",
                   (record["id"], user, "fictional hash " + record["id"], record["requestedAt"], record["dueAt"]))

    def reconcile(self, **options):
        journal = options.pop("journal", None)
        return reconcile(self.database, journal, self.secret, checkpoint_dir=self.archive, now=NOW, **options)

    def test_terminal_stands_alone_and_replay_is_idempotent(self):
        record = self.terminal_record(self.prepare_record())
        self.write("copied", "completed", record)
        self.write("original", "completed", record)
        self.assertEqual(self.reconcile(), {
            "verifiedRecords": 1, "matchedAccounts": 1, "matchedCancellations": 0, "applied": False,
        })
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})
        self.assertEqual(self.receipt(record), [])
        self.assertEqual(self.reconcile(apply=True)["matchedAccounts"], 1)
        self.assertEqual(self.active(), {MEMBER: 0, OTHER: 1})
        self.assertEqual(self.receipt(record), [("completed", None)])
        self.assertEqual(self.query("SELECT subject,prepared_at FROM account_erasure_checkpoints WHERE request_id=?",
                                    (REQUEST,)), [(record["subject"], record["preparedAt"])])
        self.assertEqual(self.reconcile(apply=True)["matchedAccounts"], 0)
        self.assertEqual(self.query("PRAGMA foreign_key_check"), [])

    def test_prepared_without_terminal_blocks_other_known_actions(self):
        record = self.prepare_record()
        self.write("first", "prepared", record)
        self.write("other", "completed", self.terminal_record(self.prepare_record(user=OTHER, identifier=OTHER_REQUEST)))
        for apply in (False, True):
            with self.subTest(apply=apply), self.assertRaisesRegex(ValueError, "lacks a terminal"):
                self.reconcile(apply=apply)
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})
        self.assertEqual(self.receipt(record), [])

    def test_empty_checkpoint_directory_requires_verified_legacy_coverage(self):
        with self.assertRaisesRegex(ValueError, "neither|Neither"):
            self.reconcile()
        self.journal.touch(mode=0o600)
        with self.assertRaisesRegex(ValueError, "neither|Neither"):
            self.reconcile(journal=self.journal)
        legacy = self.terminal_record(self.prepare_record())
        legacy.pop("preparedAt")
        append_record(self.journal, self.secret, legacy)
        self.assertEqual(1, self.reconcile(journal=self.journal)["matchedAccounts"])

    def test_cancelled_only_clears_matching_pending_request(self):
        record = self.prepare_record()
        other = self.prepare_record(user=OTHER, identifier=OTHER_REQUEST)
        self.pending(record)
        self.write("first-prepared", "prepared", record)
        self.write("first-cancelled", "cancelled", self.terminal_record(record))
        self.write("other-cancelled", "cancelled", self.terminal_record(other))
        self.assertEqual(1, self.reconcile()["matchedCancellations"])
        self.assertEqual(self.receipt(record), [("pending", MEMBER)])
        self.assertEqual(1, self.reconcile(apply=True)["matchedCancellations"])
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})
        self.assertEqual(self.receipt(record), [("cancelled", None)])
        self.assertEqual(self.receipt(other), [])
        self.assertEqual(0, self.reconcile(apply=True)["matchedCancellations"])

    def test_conflicting_terminal_or_prepared_binding_fails(self):
        record = self.prepare_record()
        self.write("first", "completed", self.terminal_record(record))
        competing = self.write("other", "cancelled", self.terminal_record(record))
        with self.assertRaisesRegex(ValueError, "conflict"):
            self.reconcile(apply=True)
        competing.unlink()
        self.write("earlier", "prepared", {**record, "preparedAt": record["requestedAt"]})
        with self.assertRaisesRegex(ValueError, "disagree"):
            self.reconcile(apply=True)
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})

    def test_restored_pending_request_must_have_same_subject(self):
        record = self.prepare_record()
        self.pending(record, user=OTHER)
        self.write("first", "completed", self.terminal_record(record))
        with self.assertRaisesRegex(ValueError, "signed subject"):
            self.reconcile(apply=True)
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})
        self.assertEqual(self.receipt(record), [("pending", OTHER)])

    def test_restored_checkpoint_binding_cannot_change(self):
        record = self.prepare_record()
        self.pending(record)
        self.query("INSERT INTO account_erasure_checkpoints VALUES (?,?,?)",
                   (record["id"], record["subject"], record["requestedAt"]))
        self.write("first", "completed", self.terminal_record(record))
        with self.assertRaisesRegex(ValueError, "signed binding"):
            self.reconcile()
        self.assertEqual(self.receipt(record), [("pending", MEMBER)])

    def test_legacy_confirmation_can_resolve_matching_prepared_checkpoint(self):
        record = self.prepare_record()
        self.write("first", "prepared", record)
        legacy = self.terminal_record(record)
        legacy.pop("preparedAt")
        self.journal.touch(mode=0o600)
        append_record(self.journal, self.secret, legacy)
        self.assertEqual(1, self.reconcile(journal=self.journal, apply=True)["matchedAccounts"])
        self.assertEqual(self.receipt(record), [("completed", None)])
        self.assertEqual(self.query("SELECT prepared_at FROM account_erasure_checkpoints WHERE request_id=?", (REQUEST,)),
                         [(record["preparedAt"],)])

    def test_invalid_signature_and_duplicate_json_keys_fail(self):
        record = self.terminal_record(self.prepare_record())
        target = self.write("first", "completed", record)
        signed = target.read_text()
        target.write_text(signed.replace('"completed"', '"cancelled"'))
        with self.assertRaises(ValueError):
            self.reconcile()
        target.write_text(signed.replace('"completed"', '"prepared", "phase": "completed"'))
        with self.assertRaises(ValueError):
            self.reconcile()
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})

    def test_archive_count_and_file_sizes_are_bounded(self):
        record = self.terminal_record(self.prepare_record())
        first = self.write("first", "completed", record)
        self.write("copy", "completed", record)
        with patch("reconcile_account_erasures.MAX_CHECKPOINT_FILES", 1), self.assertRaises(ValueError):
            self.reconcile()
        first.write_bytes(b" " * (CHECKPOINT_MAX_BYTES + 1))
        with self.assertRaises(ValueError):
            self.reconcile()

    def test_archive_symlinks_and_devices_are_rejected_without_following(self):
        regular = self.archive.parent / "external.json"
        regular.write_text("sensitive fixture file")
        linked = self.archive / "linked.json"
        linked.symlink_to(regular)
        with self.assertRaises(OSError):
            self.reconcile()
        linked.unlink()
        os.mkfifo(linked)
        with self.assertRaises(ValueError):
            self.reconcile()

    def test_old_completed_receipt_requires_register_and_is_not_recreated_when_unprotected(self):
        record = self.terminal_record(self.prepare_record(month="04"))
        self.write("first", "completed", record)
        with self.assertRaisesRegex(ValueError, "retention register"):
            self.reconcile(apply=True)
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})
        self.register.write_text("[]")
        result = self.reconcile(retention_register=self.register, apply=True)
        self.assertEqual((result["matchedAccounts"], self.receipt(record)), (1, []))
        self.assertEqual(self.active(), {MEMBER: 0, OTHER: 1})
        self.assertEqual(self.reconcile(retention_register=self.register, apply=True)["matchedAccounts"], 0)

    def test_expiry_removes_old_resolved_rows_except_registered_preservation(self):
        record = self.terminal_record(self.prepare_record(month="04"))
        other = self.terminal_record(self.prepare_record(user=OTHER, identifier=OTHER_REQUEST, month="04"))
        self.pending(record)
        self.pending(other, user=OTHER)
        self.write("first", "completed", record)
        self.write("other", "cancelled", other)
        self.register.write_text(json.dumps([REQUEST]))
        result = self.reconcile(retention_register=self.register, apply=True)
        self.assertEqual(result["retention"], {"completed": 0, "cancelled": 1, "applied": True, "batchLimited": False})
        self.assertEqual(self.receipt(record), [("completed", None)])
        self.assertEqual(self.receipt(other), [])
        self.assertEqual(self.active(), {MEMBER: 0, OTHER: 1})

    def test_restored_binding_without_independent_outcome_stops_preview_and_apply(self):
        record = self.terminal_record(self.prepare_record(month="04"))
        other = self.terminal_record(self.prepare_record(user=OTHER, identifier=OTHER_REQUEST))
        self.write("other", "cancelled", other)
        self.pending(record)
        self.query("INSERT INTO account_erasure_checkpoints VALUES (?,?,?)",
                   (REQUEST, record["subject"], record["preparedAt"]))
        with self.assertRaisesRegex(ValueError, "lacks verified independent"):
            self.reconcile()
        self.query("UPDATE account_deletion_requests SET state='cancelled',user_id=NULL,resolved_at=? WHERE id=?",
                   (record["resolvedAt"], REQUEST))
        self.register.write_text("[]")
        with self.assertRaisesRegex(ValueError, "lacks verified independent"):
            self.reconcile(apply=True)
        self.assertEqual(self.receipt(record), [("cancelled", None)])
        self.write("terminal", "cancelled", record)
        self.assertEqual(1, self.reconcile(retention_register=self.register, apply=True)["retention"]["cancelled"])
        self.assertEqual(self.receipt(record), [])

    def test_open_safety_case_rolls_back_other_replay_actions(self):
        first = self.terminal_record(self.prepare_record())
        other = self.terminal_record(self.prepare_record(user=OTHER, identifier=OTHER_REQUEST))
        self.write("first", "completed", first)
        self.write("other", "completed", other)
        post = "post_" + "1" * 32
        self.query("""INSERT INTO platform_posts
            (content_id,author_id,content,sport,moderation_status,created_at)
            VALUES (?,?,'Fictional report target','tennis','clean',?)""", (post, OTHER, JOINED))
        self.query("""INSERT INTO safety_intake
            (id,reference_hash,kind,link,details,contact,standing,good_faith,created_at,updated_at)
            VALUES ('fixture-case','fixture-reference','harassment',?,'Fictional report','','',1,?,?)""",
                   ("/feed?post=" + post, JOINED, JOINED))
        with self.assertRaises(PermissionError):
            self.reconcile(apply=True)
        self.assertEqual(self.active(), {MEMBER: 1, OTHER: 1})
        self.assertEqual(self.receipt(first), [])
        self.assertEqual(self.receipt(other), [])

    def test_cli_does_not_disclose_the_request_or_subject_on_error(self):
        record = self.prepare_record()
        self.write("first", "prepared", record)
        result = subprocess.run(
            [sys.executable, ROOT / "tools" / "reconcile_account_erasures.py", "--database", self.database,
             "--checkpoint-dir", self.archive, "--signing-key", self.key, "--apply"],
            check=False, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn("Keep the restore offline", result.stderr)
        for sensitive in (REQUEST, MEMBER, record["subject"]):
            self.assertNotIn(sensitive, result.stderr)

    def test_cli_uses_a_private_regular_key_and_rejects_symlinks(self):
        self.write("complete", "completed", self.terminal_record(self.prepare_record()))
        argv = [sys.executable, ROOT / "tools" / "reconcile_account_erasures.py", "--database", self.database,
                "--checkpoint-dir", self.archive, "--signing-key"]
        valid = subprocess.run([*argv, self.key], check=False, capture_output=True, text=True)
        self.assertEqual(valid.returncode, 0, valid.stderr)
        self.assertEqual(json.loads(valid.stdout)["matchedAccounts"], 1)
        self.key.chmod(0o644)
        public = subprocess.run([*argv, self.key], check=False, capture_output=True, text=True)
        self.assertEqual(public.returncode, 1)
        self.key.chmod(0o600)
        key_link = self.key.with_suffix(".link")
        key_link.symlink_to(self.key)
        linked = subprocess.run([*argv, key_link], check=False, capture_output=True, text=True)
        self.assertEqual(linked.returncode, 1)


if __name__ == "__main__":
    unittest.main()
