"""Test private and revocable invitations with fictional accounts."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client


INVITES = "/api/profile/invitations"
PROFILE = "/api/profile/private"
PASSWORD = "fixture member password only"
MODERATOR = "fixture moderator password only"
OWNER = "fixture separate Owner password only"


class ScopedInvitationHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="k1nd-invitation-http-")
        cls.addClassCleanup(temp.cleanup)
        salt = b"test-owner-salt!"
        verifier = hashlib.pbkdf2_hmac("sha256", OWNER.encode(), salt, 600_000)
        env = patch.dict(os.environ, {
            "K1ND_DATA_DIR": temp.name, "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
            "K1ND_MODERATOR_PASSWORD": MODERATOR, "K1ND_OWNER_PROFILE_ID": "member_fixtureowner",
            "K1ND_OWNER_PASSWORD_VERIFIER": f"{salt.hex()}:{verifier.hex()}",
        })
        env.start()
        cls.addClassCleanup(env.stop)
        cls.app = runpy.run_path(str(Path(__file__).resolve().parents[1] / "serve.py"),
                                 run_name="scoped_invitation_http_test")

        class QuietHandler(cls.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        http = cls.app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler)
        cls.base = f"http://127.0.0.1:{http.server_port}"
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(http.shutdown)
        staff = Client(cls.base)
        status, _ = staff.login("u_admin", MODERATOR)
        if status != 200:
            raise RuntimeError("Could not sign in the local fixture moderator")
        code = staff.call(INVITES, {"accountType": "member"})[1]["code"]
        status, _ = cls.redeem(code, "FixtureOwner")
        if status != 201:
            raise RuntimeError("Could not register the local fixture Owner")

    @classmethod
    def redeem(cls, code, handle, client=None):
        return (client or InviteForm(cls.base)).call("/api/profile/create", {
            "invitation": code, "handle": handle, "password": PASSWORD,
            "profile": {"displayName": f"Fixture {handle}"}, "avatar": signup_photo(),
        })

    def setUp(self):
        self.owner = Client(self.base)
        self.staff = Client(self.base)
        self.guest = Client(self.base)
        self.assertEqual(self.owner.login("member_fixtureowner", PASSWORD)[0], 200)
        self.assertEqual(self.staff.login("u_admin", MODERATOR)[0], 200)

    def unlock(self):
        self.assertEqual(self.owner.call("/api/owner/unlock", {"password": OWNER})[0], 200)

    def invite(self, payload=None):
        status, result = self.owner.call(INVITES, payload or {"accountType": "member"})
        self.assertEqual(status, 201, result)
        return result["code"], result["invitation"]

    def test_email_and_handle_are_bound_privately_at_redemption(self):
        payload = {"accountType": "member", "email": "Fixture.Recipient@example.invalid", "handle": "FixtureInvitee"}
        self.assertEqual(self.guest.call(PROFILE)[0], 401)
        self.assertEqual(self.staff.call(PROFILE)[0], 403)
        self.assertEqual(self.owner.call(PROFILE), (200, {"ok": True, "email": None}))
        self.assertEqual(self.owner.call(INVITES, payload)[0], 403)
        self.assertEqual(self.staff.call(INVITES, payload)[0], 403)
        self.unlock()
        code, scoped = self.invite(payload)
        self.assertEqual(scoped["email"], payload["email"].lower())
        self.assertEqual(scoped["handle"], "fixtureinvitee")
        with self.app["PLATFORM"].connect() as db:
            prior_verifier_hash = hashlib.sha256(code.encode("ascii")).hexdigest()
            self.assertIsNone(db.execute("SELECT 1 FROM profile_invitations WHERE token_hash=?", (prior_verifier_hash,)).fetchone())
        self.assertEqual(self.owner.call(INVITES, payload)[0], 400)
        _, staff_rows = self.staff.call(INVITES)
        self.assertFalse(staff_rows["canManagePrivate"])
        self.assertNotIn(payload["email"].lower(), str(staff_rows))
        _, owner_rows = self.owner.call(INVITES)
        self.assertTrue(owner_rows["canManagePrivate"])
        self.assertIn(scoped, owner_rows["invitations"])
        self.assertNotIn(code, str(owner_rows))

        generic, _ = self.invite()
        self.assertEqual(self.redeem(code, "WrongFixture")[0], 400)
        self.assertEqual(self.redeem(generic, "FixtureInvitee")[0], 400)
        client = InviteForm(self.base)
        status, result = self.redeem(code, "FixtureInvitee", client)
        self.assertEqual(status, 201, result)
        self.assertNotIn("email", result["user"])
        self.assertNotIn(payload["email"].lower(), str(self.guest.call("/api/platform/bootstrap")[1]))
        self.assertEqual(client.call(PROFILE), (200, {"ok": True, "email": payload["email"].lower()}))
        self.assertEqual(self.owner.call(PROFILE + "?userId=member_fixtureinvitee"), (200, {"ok": True, "email": None}))
        self.assertEqual(self.app["PLATFORM"].private_profile_email("member_fixtureinvitee"), payload["email"].lower())
        self.assertEqual(self.redeem(code, "FixtureInvitee")[0], 403)
        history = self.owner.call(INVITES)[1]["invitations"]
        used = next(row for row in history if row["id"] == scoped["id"])
        self.assertTrue(used["usedAt"])
        self.assertNotIn("email", used)
        self.assertNotIn("handle", used)
        with closing(self.app["PLATFORM"].connect()) as db:
            stored = db.execute("SELECT recipient_email,reserved_handle FROM profile_invitations WHERE public_id=?",
                                (scoped["id"],)).fetchone()
        self.assertEqual(tuple(stored), (None, None))

    def test_cancellation_is_owner_only_atomic_and_idempotent(self):
        self.unlock()
        first_code, first = self.invite(
            {"accountType":"member", "email":"fixturecancelledone@example.invalid", "handle":"fixturecancelledone"})
        second_code, second = self.invite(
            {"accountType":"member", "email":"fixturecancelledtwo@example.invalid", "handle":"fixturecancelledtwo"})
        used_code, used = self.invite()
        self.assertEqual(self.redeem(used_code, "FixtureAlreadyUsed")[0], 201)
        ids = {"ids": [first["id"], second["id"]]}
        self.assertEqual(self.staff.call(INVITES + "/revoke", ids)[0], 403)
        self.assertEqual(self.owner.call(INVITES + "/revoke", ids, csrf=False)[0], 403)
        self.assertEqual(self.owner.call(INVITES + "/revoke", {"ids": [first["id"], used["id"]]})[0], 400)
        latest = self.owner.call(INVITES)[1]["invitations"]
        active_first = next(row for row in latest if row["id"] == first["id"])
        self.assertIsNone(active_first["revokedAt"])
        self.assertEqual(active_first["email"], first["email"])
        status, cancelled = self.owner.call(INVITES + "/revoke", ids)
        self.assertEqual(status, 200, cancelled)
        self.assertTrue(all(row["revokedAt"] and not row["usedAt"] for row in cancelled["invitations"]))
        self.assertTrue(all("email" not in row and "handle" not in row for row in cancelled["invitations"]))
        self.assertEqual(self.owner.call(INVITES + "/revoke", ids), (status, cancelled))
        self.assertEqual(self.redeem(first_code, "FixtureCancelledOne")[0], 403)
        self.assertEqual(self.redeem(second_code, "FixtureCancelledTwo")[0], 403)
        with closing(self.app["PLATFORM"].connect()) as db:
            audit = db.execute("""SELECT revoked_by,revoked_at,expires_at,recipient_email,reserved_handle
                FROM profile_invitations WHERE public_id=?""", (first["id"],)).fetchone()
        self.assertEqual(audit["revoked_by"], "member_fixtureowner")
        self.assertEqual(audit["revoked_at"], audit["expires_at"])
        self.assertEqual((audit["recipient_email"], audit["reserved_handle"]), (None, None))

    def test_cancel_and_redeem_never_both_succeed(self):
        self.unlock()
        email = "fixtureracinginvite@example.invalid"
        code, invitation = self.invite({"accountType":"member", "email":email, "handle":"fixtureracinginvite"})
        with ThreadPoolExecutor(max_workers=2) as workers:
            redeem = workers.submit(self.redeem, code, "FixtureRacingInvite")
            revoke = workers.submit(self.owner.call, INVITES + "/revoke", {"ids": [invitation["id"]]})
        redeemed, cancelled = redeem.result()[0], revoke.result()[0]
        self.assertIn((redeemed, cancelled), ((201, 400), (403, 200)))
        store = self.app["PLATFORM"]
        self.assertEqual(store.private_profile_email("member_fixtureracinginvite"), email if redeemed == 201 else None)
        with closing(store.connect()) as db:
            contact = db.execute("SELECT recipient_email,reserved_handle FROM profile_invitations WHERE public_id=?",
                                 (invitation["id"],)).fetchone()
        self.assertEqual(tuple(contact), (None, None))

    def test_legacy_inactive_contacts_are_hidden_and_scrubbed_in_bounded_batches(self):
        from evidence_store import EvidenceStore
        from platform_store import PlatformStore

        root = Path(__file__).resolve().parents[1]
        moderator = {"id":"u_admin", "role":"admin"}
        initial = "2020-01-01T00:00:00+00:00"
        old = "2020-01-07T00:00:00+00:00"
        case_ids = tuple(f"invite_fixture_privacy_{state}" for state in ("used", "revoked", "expired", "active"))
        with tempfile.TemporaryDirectory(prefix="k1nd-invitation-legacy-") as directory, patch.dict(
            os.environ, {"K1ND_DATA_DIR":directory}
        ):
            evidence = EvidenceStore(root)
            store = PlatformStore(root, evidence)
            with closing(store.connect()) as db, db:
                for state, public_id in zip(("used", "revoked", "expired", "active"), case_ids):
                    db.execute("""INSERT INTO profile_invitations
                        (token_hash,public_id,created_at,expires_at,used_at,revoked_at,revoked_by,recipient_email,reserved_handle)
                        VALUES (?,?,?,?,?,?,?,?,?)""",
                        ("fixturehash_" + state, public_id, initial, "2099-01-01T00:00:00+00:00" if state == "active" else old,
                         old if state == "used" else None, old if state == "revoked" else None,
                         moderator["id"] if state == "revoked" else None,
                         f"fixture{state}@example.invalid", f"fixture{state}"))

            def contacts():
                with closing(store.connect()) as db:
                    return {row["public_id"]: (row["recipient_email"], row["reserved_handle"]) for row in db.execute(
                        "SELECT public_id,recipient_email,reserved_handle FROM profile_invitations WHERE public_id LIKE 'invite_fixture_privacy_%'")}

            rows = {row["id"]:row for row in store.recent_profile_invitations(moderator, include_contact=True)}
            for public_id in case_ids[:3]:
                self.assertNotIn("email", rows[public_id])
                self.assertNotIn("handle", rows[public_id])
                self.assertIsNotNone(contacts()[public_id][0])
            self.assertEqual(rows[case_ids[-1]]["email"], "fixtureactive@example.invalid")

            with patch("platform_store.INVITATION_CONTACT_BATCH", 2):
                store = PlatformStore(root, evidence)
                self.assertEqual(sum(contacts()[public_id] == (None, None) for public_id in case_ids[:3]), 2)
                store.issue_profile_invitation(moderator, {"accountType":"member"})
            updated = contacts()
            self.assertTrue(all(updated[public_id] == (None, None) for public_id in case_ids[:3]))
            self.assertEqual(updated[case_ids[-1]], ("fixtureactive@example.invalid", "fixtureactive"))
            with closing(store.connect()) as db:
                audits = {row["public_id"]:tuple(row)[1:] for row in db.execute("""SELECT public_id,created_at,expires_at,
                    used_at,revoked_at,revoked_by FROM profile_invitations WHERE public_id LIKE 'invite_fixture_privacy_%'""")}
            self.assertEqual(audits[case_ids[0]], (initial, old, old, None, None))
            self.assertEqual(audits[case_ids[1]], (initial, old, None, old, moderator["id"]))
            self.assertEqual(audits[case_ids[2]], (initial, old, None, None, None))


if __name__ == "__main__":
    unittest.main()
