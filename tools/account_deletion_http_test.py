"""Exercise account deletion through disposable web sessions and a separate restore."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import runpy
import sqlite3
import tempfile
from threading import Event, Thread
import unittest
from unittest.mock import patch

from personal_profile_test import InviteForm, signup_photo
from reconcile_account_erasures import reconcile
from server_contract_test import Client, enforcement


ROOT = Path(__file__).resolve().parents[1]
ACCOUNT = "/api/account/deletion"
QUEUE = "/api/owner/account-deletions"
MEMBER_PASSWORD = "fictional personal deletion password"
OWNER_UNLOCK = "fictional standalone Owner password"
CONFIRM = {"password": MEMBER_PASSWORD, "confirm": True}


class AccountDeletionHTTPTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.journal = root / "independent-erasure-journal"
        self.journal.touch(mode=0o600)
        self.restore = root / "offline-restore.sqlite3"
        self.env = self.enterContext(patch.dict(os.environ, {
            "K1ND_DATA_DIR": str(root / "application"),
            "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
            "K1ND_MODERATOR_PASSWORD": OWNER_UNLOCK,
            "K1ND_OWNER_PROFILE_ID": "member_fixtureowner",
            "K1ND_ACCOUNT_ERASURE_POLICY": "", "K1ND_ACCOUNT_ERASURE_JOURNAL": str(self.journal),
            "K1ND_SAFETY_SMTP_HOST": "",
        }))
        self.app = runpy.run_path(str(ROOT / "serve.py"), run_name="isolated_deletion_http")

        class Handler(self.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        http = self.enterContext(self.app["ThreadingHTTPServer"](("127.0.0.1", 0), Handler))
        thread = Thread(target=http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        self.base = f"http://127.0.0.1:{http.server_port}"
        self.guest = Client(self.base)
        self.staff = Client(self.base)
        self.assertEqual(self.staff.login("u_admin", OWNER_UNLOCK)[0], 200)
        self.owner = self.create("fixtureowner")

    def create(self, handle):
        status, invite = self.staff.call("/api/profile/invitations", {"accountType": "member"})
        self.assertEqual(status, 201)
        member = InviteForm(self.base)
        status, result = member.call("/api/profile/create", {
            "invitation": invite["code"], "handle": handle, "password": MEMBER_PASSWORD,
            "profile": {"displayName": "Fictional Deletion Member"}, "avatar": signup_photo(),
        })
        self.assertEqual(status, 201)
        member.csrf = result["csrfToken"]
        return member

    def public_status(self, reference):
        client = Client(self.base)
        client.opener.addheaders.append(("X-K1ND-Deletion-Form", "public"))
        return client.call(ACCOUNT + "/status", {"reference": reference})

    def unlock(self):
        self.assertEqual(self.owner.call("/api/owner/unlock", {"password": OWNER_UNLOCK})[0], 200)

    def test_authentication_duplicate_cancel_and_private_lookup(self):
        member = self.create("fixturedelete")
        other = self.create("fixtureother")
        self.assertEqual(self.guest.call(ACCOUNT)[0], 401)
        self.assertEqual(member.call(ACCOUNT + "/request", CONFIRM, csrf=False)[0], 403)
        self.assertEqual(member.call(ACCOUNT + "/request", {"password": MEMBER_PASSWORD})[0], 400)
        self.assertEqual(member.call(ACCOUNT + "/request", {**CONFIRM, "password": "a wrong fictional password"})[0], 403)
        self.assertEqual(self.owner.call(ACCOUNT)[1]["reason"], "owner_handoff")
        self.assertEqual(self.owner.call(ACCOUNT + "/request", CONFIRM)[0], 403)
        self.assertEqual(self.staff.call(ACCOUNT)[1]["reason"], "personal_profile_required")
        self.assertEqual(self.staff.call(QUEUE)[0], 403)
        self.assertEqual(self.owner.call(QUEUE)[0], 403)
        self.assertEqual(member.call(ACCOUNT + "/reference", CONFIRM)[0], 409)

        second = Client(self.base)
        self.assertEqual(second.login("member_fixturedelete", MEMBER_PASSWORD)[0], 200)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda client: client.call(ACCOUNT + "/request", CONFIRM), [member, second]))
        self.assertEqual(sorted(code for code, _ in results), [200, 201])
        reference = results[0][1]["reference"]
        self.assertEqual(reference, results[1][1]["reference"])
        self.assertNotIn(reference, str(member.call(ACCOUNT)[1]))
        self.assertEqual(other.call(ACCOUNT)[1]["request"], None)
        self.assertEqual(self.guest.call(ACCOUNT + "/status", {"reference": reference})[0], 403)
        status, result = self.public_status(reference)
        self.assertEqual(status, 200)
        self.assertEqual(set(result["request"]), {"state", "requestedAt", "dueAt", "resolvedAt"})
        self.assertEqual(result["request"]["state"], "pending")
        self.assertEqual(self.public_status("del_" + "A" * 43)[1]["request"], None)
        self.assertEqual(member.call(ACCOUNT + "/reference", CONFIRM)[1]["reference"], reference)

        self.unlock()
        first = self.owner.call(QUEUE)[1]["requests"][0]
        self.assertEqual(first["handle"], "fixturedelete")
        self.assertNotIn(reference, str(first))
        self.assertEqual(member.call(ACCOUNT + "/cancel", {})[1]["request"]["state"], "cancelled")
        self.assertEqual(self.public_status(reference)[1]["request"]["state"], "cancelled")
        self.assertEqual(member.call(ACCOUNT + "/reference", CONFIRM)[0], 409)
        self.assertIsNone(member.call(ACCOUNT)[1]["request"])
        self.assertNotEqual(member.call(ACCOUNT + "/request", CONFIRM)[1]["reference"], reference)

    def test_one_time_authenticator_with_password_confirmation(self):
        member = self.create("fixtureauth")
        user = "member_fixtureauth"
        code = "12345678901234567890"
        phone = self.app["PHONE_AUTH"]
        platform = self.app["PLATFORM"]
        with closing(platform.connect()) as db, db:
            db.execute("INSERT INTO phone_authentication VALUES (?,?,-1)", (user, b"fictional nonce"))
            db.execute("INSERT INTO phone_recovery_codes VALUES (?,?)", (user, phone._backup_digest(user, code)))
        self.assertTrue(member.call(ACCOUNT)[1]["requiresCode"])
        self.assertEqual(member.call(ACCOUNT + "/request", CONFIRM)[1]["code"], "phone_code_required")
        self.assertEqual(member.call(ACCOUNT + "/request", {**CONFIRM, "code": "000000"})[1]["code"], "phone_code_invalid")
        self.assertEqual(member.call(ACCOUNT + "/request", {**CONFIRM, "code": code})[0], 201)
        self.assertEqual(member.call(ACCOUNT + "/reference", {**CONFIRM, "code": code})[1]["code"], "phone_code_invalid")

    def test_approved_erasure_and_replay_after_restore(self):
        member = self.create("fixturereplay")
        survivor = self.create("fixturesurvivor")
        platform = self.app["PLATFORM"]
        secret = self.app["EVIDENCE"].secret
        reference = member.call(ACCOUNT + "/request", CONFIRM)[1]["reference"]
        self.unlock()
        status, queue = self.owner.call(QUEUE)
        self.assertEqual(status, 200)
        payload = {"id": queue["requests"][0]["id"], "confirm": True}
        self.assertEqual(queue["backupMode"], "checkpoint")
        self.assertFalse(queue["canFulfil"])
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", payload)[0], 503)
        self.assertEqual(member.call(QUEUE + "/fulfil", payload)[0], 403)
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", {**payload, "confirm": False})[0], 400)
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", payload, csrf=False)[0], 403)
        self.assertEqual(self.journal.read_bytes(), b"")

        with closing(platform.connect()) as source, closing(sqlite3.connect(self.restore)) as target, target:
            source.backup(target)
            target.execute("ALTER TABLE dm_conversations DROP COLUMN erasure_archive")
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = "approved-v1"
        self.journal.chmod(0o644)
        self.assertEqual(self.owner.call(QUEUE)[1]["backupMode"], "checkpoint")
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", payload)[0], 503)
        self.journal.chmod(0o600)
        self.assertEqual(self.owner.call(QUEUE)[1]["backupMode"], "journal")
        status, result = self.owner.call(QUEUE + "/fulfil", payload)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["request"]["state"], "completed")
        self.assertEqual(result["request"]["id"], payload["id"])
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", payload), (200, result))
        self.assertEqual(len(self.journal.read_text().splitlines()), 1)
        self.assertNotIn("fixturereplay", self.journal.read_text())
        self.assertEqual(self.public_status(reference)[1]["request"]["state"], "completed")
        self.assertFalse(member.call("/api/auth/session")[1]["authenticated"])
        self.assertTrue(survivor.call("/api/auth/session")[1]["authenticated"])
        self.assertEqual(self.guest.login("member_fixturereplay", MEMBER_PASSWORD)[0], 403)

        self.assertEqual(reconcile(self.restore, self.journal, secret), {
            "verifiedRecords": 1, "matchedAccounts": 1, "applied": False,
        })
        self.assertEqual(reconcile(self.restore, self.journal, secret, apply=True)["matchedAccounts"], 1)
        self.assertEqual(reconcile(self.restore, self.journal, secret, apply=True)["matchedAccounts"], 0)
        with closing(sqlite3.connect(self.restore)) as db:
            self.assertEqual(db.execute("SELECT active FROM platform_users WHERE user_id='member_fixturereplay'").fetchone(), (0,))
            self.assertEqual(db.execute("SELECT state,user_id FROM account_deletion_requests").fetchone(), ("completed", None))
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        recorded = self.journal.read_text()
        self.journal.write_text(recorded.replace('"resolvedAt":', '"invalid":'))
        with self.assertRaises(ValueError):
            reconcile(self.restore, self.journal, secret, apply=True)

    def test_open_public_and_matchday_views_are_invalidated_after_erasure(self):
        from live_audience_arena import ARENA_CODE, ARENA_ID

        member = self.create("fixtureinvalidate")
        self.create("fixturesurvivor")
        member_id, survivor_id = "member_fixtureinvalidate", "member_fixturesurvivor"
        arena = self.app["AUDIENCE_ARENA"]
        pass_input = {"displayName": "Fictional Fixture Member", "roomCode": ARENA_CODE}
        linked = arena.join(pass_input, member_id=member_id)
        reader = arena.join({**pass_input, "displayName": "Fictional Reader"})
        arena.submit(linked["session"], {"text": "The serve was excellent today."})
        arena.submit(reader["session"], {"text": "What a close set of tennis."})
        before = arena.summary("fan", reader["session"]["participantId"], ARENA_ID)
        self.assertEqual(len(before["roomStream"]), 2)

        with closing(self.app["PLATFORM"].connect()) as db, db:
            for key in ("fixture-shared", "fixture-solo"):
                db.execute("""INSERT INTO platform_posts
                    (content_id, author_id, content, sport, image_url, moderation_status, created_at)
                    VALUES (?,?,'Fictional photo post','tennis','data:image/jpeg;base64,fixture','clean',?)""",
                           (key, member_id, datetime.now(timezone.utc).isoformat()))
            db.execute("""INSERT INTO platform_comments
                (content_id,post_id,author_id,content,moderation_status,created_at)
                VALUES ('fixture-parent','fixture-shared',?,'Personal reply','clean',?)""",
                       (member_id, datetime.now(timezone.utc).isoformat()))
            db.execute("""INSERT INTO platform_comments
                (content_id,post_id,parent_id,author_id,content,moderation_status,created_at)
                VALUES ('fixture-survivor','fixture-shared','fixture-parent',?,'Surviving reply','clean',?)""",
                       (survivor_id, datetime.now(timezone.utc).isoformat()))
        route = "/api/feed/removals?post=fixture-shared&post=fixture-solo&comment=fixture-parent"
        self.assertEqual(self.guest.call(route), (200, {
            "ok": True, "postIds": [], "commentIds": [], "erasedPostIds": [], "erasedCommentIds": [],
        }))

        self.assertEqual(member.call(ACCOUNT + "/request", CONFIRM)[0], 201)
        self.unlock()
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = "approved-v1"
        request_id = self.owner.call(QUEUE)[1]["requests"][0]["id"]
        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(arena.wait_for_revision, before["revision"], timeout=4)
            fulfil = self.owner.call(QUEUE + "/fulfil", {"id": request_id, "confirm": True})
            self.assertEqual(fulfil[0], 200, fulfil)
            new_revision = waiting.result(timeout=5)
        self.assertGreater(new_revision, before["revision"])
        after = arena.summary("fan", reader["session"]["participantId"], ARENA_ID)
        self.assertEqual(after["revision"], new_revision)
        self.assertEqual([item["safePreview"] for item in after["roomStream"]], ["What a close set of tennis."])
        self.assertIsNone(arena.session(linked["token"]))
        with self.assertRaisesRegex(PermissionError, "Sign in again"):
            arena.join(pass_input, member_id=member_id)
        self.assertEqual(arena.summary("fan", reader["session"]["participantId"], ARENA_ID)["counters"]["participants"], 1)

        self.assertEqual(self.guest.call(route), (200, {
            "ok": True, "postIds": ["fixture-solo"], "commentIds": [],
            "erasedPostIds": ["fixture-shared"], "erasedCommentIds": ["fixture-parent"],
        }))
        feed = self.guest.call("/api/platform/bootstrap")[1]
        shared = next(post for post in feed["posts"] if post["id"] == "fixture-shared")
        self.assertIsNone(shared["imageUrl"])
        self.assertEqual(shared["content"], "Post deleted")
        replies = {reply["id"]: reply for reply in feed["comments"] if reply["postId"] == "fixture-shared"}
        self.assertEqual(replies["fixture-parent"]["content"], "Comment deleted")
        self.assertEqual(replies["fixture-survivor"]["parentId"], "fixture-parent")
        self.assertEqual(replies["fixture-survivor"]["content"], "Surviving reply")

    def test_due_date_uses_uk_calendar_month(self):
        from account_deletion import _response_due

        recorded = datetime(2026, 10, 31, 12, tzinfo=timezone.utc)
        self.assertEqual(_response_due(recorded), datetime(2026, 11, 30, 23, 59, 59, tzinfo=timezone.utc))

    def test_manual_checkpoint_authenticity_and_terminal_outcomes(self):
        member = self.create("fixturemanual")
        other = self.create("fixturecancel")
        reference = member.call(ACCOUNT + "/request", CONFIRM)[1]["reference"]
        other.call(ACCOUNT + "/request", CONFIRM)
        self.unlock()
        requests = {entry["handle"]: entry for entry in self.owner.call(QUEUE)[1]["requests"]}
        target = {"id": requests["fixturemanual"]["id"], "confirm": True}
        cancel = {"id": requests["fixturecancel"]["id"], "confirm": True}
        self.assertFalse(requests["fixturemanual"]["hasCheckpoint"])
        self.assertEqual(member.call(QUEUE + "/checkpoint", target)[0], 403)
        self.assertEqual(self.owner.call(QUEUE + "/checkpoint", target, csrf=False)[0], 403)
        self.assertFalse(self.owner.call(QUEUE)[1]["canFulfil"])
        self.assertEqual(self.owner.call(QUEUE + "/checkpoint", target)[0], 503)
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = "checkpoint-v1"
        self.assertTrue(self.owner.call(QUEUE)[1]["canFulfil"])
        status, prepared = self.owner.call(QUEUE + "/checkpoint", target)
        self.assertEqual(status, 200)
        self.assertEqual(self.owner.call(QUEUE + "/checkpoint", target), (status, prepared))
        self.assertNotIn(reference, prepared["checkpoint"])
        self.assertNotIn("fixturemanual", prepared["checkpoint"])
        self.assertTrue(prepared["filename"].endswith("-prepared.json"))
        other_prepared = self.owner.call(QUEUE + "/checkpoint", cancel)[1]["checkpoint"]
        self.assertTrue(all(item["hasCheckpoint"] for item in self.owner.call(QUEUE)[1]["requests"]))
        manual = {**target, "checkpoint": prepared["checkpoint"], "archived": True}
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = ""
        self.assertFalse(self.owner.call(QUEUE)[1]["canFulfil"])
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", manual)[0], 503)
        self.assertTrue(member.call("/api/auth/session")[1]["authenticated"])
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = "checkpoint-v1"
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", target)[0], 503)
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", {**manual, "archived": False})[0], 400)
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", {**manual, "checkpoint": other_prepared})[0], 400)
        document = json.loads(prepared["checkpoint"])
        document["record"]["subject"] = "f" * 64
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", {**manual, "checkpoint": json.dumps(document)})[0], 400)
        self.assertTrue(member.call("/api/auth/session")[1]["authenticated"])

        self.assertEqual(other.call(ACCOUNT + "/cancel", {})[1]["request"]["state"], "cancelled")
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", {**cancel, "checkpoint": other_prepared, "archived": True})[0], 409)
        self.assertEqual(json.loads(self.owner.call(QUEUE + "/checkpoint", cancel)[1]["checkpoint"])["phase"], "cancelled")
        status, result = self.owner.call(QUEUE + "/fulfil", manual)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["request"]["state"], "completed")
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", manual), (200, result))
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = ""
        outcome = self.owner.call(QUEUE + "/checkpoint", target)[1]
        self.assertTrue(outcome["filename"].endswith("-completed.json"))
        self.assertEqual(json.loads(outcome["checkpoint"])["phase"], "completed")
        self.assertEqual(self.owner.call(QUEUE + "/fulfil", {**manual, "checkpoint": outcome["checkpoint"]})[0], 400)
        self.assertEqual(self.public_status(reference)[1]["request"]["state"], "completed")
        self.assertFalse(member.call("/api/auth/session")[1]["authenticated"])
        self.assertTrue(other.call("/api/auth/session")[1]["authenticated"])
        resolved = datetime.fromisoformat(result["request"]["resolvedAt"])
        self.app["ACCOUNT_DELETION"].clock = lambda: resolved + timedelta(days=120)
        self.assertIsNone(self.public_status(reference)[1]["request"])

    def test_in_flight_moderation_cannot_restore_erased_personal_data(self):
        member = self.create("fixtureconcurrent")
        self.assertEqual(member.call(ACCOUNT + "/request", CONFIRM)[0], 201)
        self.unlock()
        self.env["K1ND_ACCOUNT_ERASURE_POLICY"] = "approved-v1"
        request_id = self.owner.call(QUEUE)[1]["requests"][0]["id"]
        arrived, resume = Event(), Event()
        draft = "A fictional rally stayed level after a long first set."
        classify = self.app["SAFETY"].classify

        def pause_before_receipt(text, *args, **kwargs):
            if text == draft:
                arrived.set()
                if not resume.wait(8):
                    raise RuntimeError("The deletion fixture did not resume moderation.")
            return classify(text, *args, **kwargs)

        with patch.object(self.app["SAFETY"], "classify", side_effect=pause_before_receipt):
            with ThreadPoolExecutor(max_workers=1) as pool:
                pending = pool.submit(member.call, "/api/moderation/enforce", enforcement(draft))
                try:
                    self.assertTrue(arrived.wait(5))
                    self.assertEqual(self.owner.call(QUEUE + "/fulfil", {"id": request_id, "confirm": True})[0], 200)
                finally:
                    resume.set()
                self.assertEqual(pending.result()[0], 401)
        with closing(self.app["PLATFORM"].connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM decisions WHERE user_id=?",
                                        ("member_fixtureconcurrent",)).fetchone()[0], 0)
