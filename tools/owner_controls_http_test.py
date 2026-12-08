"""Check the owner workspace using fictional accounts and an isolated HTTP server."""
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from owner_access_test import owner_verifier
from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client


class OwnerControlsHTTPTest(unittest.TestCase):
    def test_owner_workspace_requires_a_separate_session_unlock(self):
        moderator_password = "fixture moderator password only"
        publisher_password = "fixture publisher password only"
        owner_password = "fixture Owner unlock password only"
        with tempfile.TemporaryDirectory(prefix="k1nd-owner-http-") as temp, patch.dict(os.environ, {
            "K1ND_DATA_DIR": temp, "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
            "K1ND_MODERATOR_PASSWORD": moderator_password, "K1ND_OWNER_PROFILE_ID": "member_n1m",
            "K1ND_OWNER_PASSWORD_VERIFIER": owner_verifier(owner_password),
        }):
            root = Path(__file__).resolve().parents[1]
            app = runpy.run_path(str(root / "serve.py"), run_name="owner_controls_http_test")

            class QuietHandler(app["SPAHandler"]):
                def log_message(self, *_):
                    pass

            with app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    self.check_scope(app, f"http://127.0.0.1:{http.server_port}", moderator_password,
                                     publisher_password, owner_password)
                finally:
                    http.shutdown()
                    thread.join()

    def check_scope(self, app, base, moderator_password, publisher_password, owner_password):
        guest, staff = Client(base), Client(base)
        self.assertEqual(guest.call("/api/owner/status")[0], 401)
        self.assertFalse(guest.call("/api/platform/bootstrap")[1]["ownerAccess"]["eligible"])
        self.assertIn(staff.login("u_admin", owner_password)[0], (401, 403))
        self.assertEqual(staff.login("u_admin", moderator_password)[0], 200)

        def create(handle):
            response = staff.call("/api/profile/invitations", {"accountType": "publisher"})
            self.assertEqual(response[0], 201)
            member = InviteForm(base)
            status, created = member.call("/api/profile/create", {"invitation": response[1]["code"], "handle": handle,
                "password": publisher_password, "profile": {"displayName": "Fixture " + handle},
                "avatar": signup_photo()})
            self.assertEqual(status, 201)
            member.csrf = created["csrfToken"]
            self.assertEqual(created["ownerAccess"]["eligible"], handle == "n1m")
            return member

        owner = create("n1m")
        hq = create("fixturehq")
        fresh = Client(base)
        self.assertEqual(fresh.login("member_n1m", publisher_password)[0], 200)

        invite_path = "/api/profile/invitations"
        self.assertEqual(owner.call(invite_path)[0], 403)
        self.assertEqual(hq.call("/api/owner/unlock", {"password": owner_password})[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": moderator_password})[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": publisher_password})[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": owner_password}, csrf=False)[0], 403)
        status, result = owner.call("/api/owner/unlock", {"password": owner_password})
        self.assertEqual(status, 200)
        self.assertTrue(result["ownerAccess"]["unlocked"])
        for path in (invite_path, "/api/submissions/review", "/api/appeals/review", "/api/reports/review"):
            self.assertEqual(owner.call(path)[0], 200, path)
        self.assertEqual(owner.call("/api/evidence/summary")[0], 403)
        self.assertEqual(fresh.call(invite_path)[0], 403)
        self.assertEqual(hq.call(invite_path)[0], 403)

        status, invitation = owner.call(invite_path, {"accountType": "member"})
        self.assertEqual(status, 201)
        with app["PLATFORM"].connect() as db:
            actor = db.execute("SELECT created_by FROM profile_invitations WHERE public_id=?", (invitation["invitation"]["id"],)).fetchone()[0]
            self.assertEqual(actor, "member_n1m")
        data = owner.call("/api/platform/bootstrap")[1]
        self.assertEqual(data["session"]["user"]["role"], "observer")
        self.assertNotIn("ownerAccess", data["session"]["user"])
        public_profile = next(row for row in guest.call("/api/platform/bootstrap")[1]["profiles"] if row["id"] == "member_n1m")
        self.assertEqual(public_profile["role"], "observer")
        self.assertNotIn("ownerAccess", public_profile)

        status, locked = owner.call("/api/owner/lock", {})
        self.assertEqual(status, 200)
        self.assertFalse(locked["ownerAccess"]["unlocked"])
        self.assertEqual(owner.call(invite_path)[0], 403)
        self.assertTrue(owner.call("/api/auth/session")[1]["authenticated"])


if __name__ == "__main__":
    unittest.main()
