"""Exercise hosted-style staff access and invitations on a disposable database."""
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest

from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client, enforcement


class PublisherInvitationTest(unittest.TestCase):
    def test_publisher_invitation_with_separate_hosted_moderator_password(self):
        with tempfile.TemporaryDirectory() as temp:
            password = "fictional moderator password for test only"
            os.environ.update(K1ND_DATA_DIR=temp, K1ND_HOSTED="1", K1ND_DEMO_PIN="6253", K1ND_SECURE_COOKIES="0",
                              K1ND_MODERATOR_PASSWORD=password)
            app = runpy.run_path(str(Path(__file__).resolve().parents[1] / "serve.py"), run_name="publisher_invitation_test")

            class Quiet(app["SPAHandler"]):
                def log_message(self, *_):
                    pass

            with app["ThreadingHTTPServer"](("127.0.0.1", 0), Quiet) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    self.check_invitation(f"http://127.0.0.1:{http.server_port}", password)
                finally:
                    http.shutdown()
                    thread.join()

    def check_invitation(self, base, password):
        guest, preview, admin = Client(base), Client(base), Client(base)
        path = "/api/profile/invitations"
        self.assertTrue(guest.call("/api/platform/bootstrap")[1]["staffPasswordRequired"])
        self.assertEqual(admin.login("u_admin", "6253")[0], 403)
        self.assertEqual(preview.login("u_trusted", "6253")[0], 200)
        self.assertEqual(preview.call(path, {"accountType": "publisher"})[0], 403)
        self.assertEqual(admin.login("u_admin", password)[0], 200)
        self.assertEqual(admin.call(path, {"accountType": "publisher"}, csrf=False)[0], 403)
        self.assertEqual(admin.call(path, {"accountType": "admin"})[0], 400)
        for account_type in ("member", "publisher"):
            status, invite = admin.call(path, {"accountType": account_type})
            self.assertEqual(status, 201, invite)
            self.assertNotIn(invite["code"], str(admin.call(path)[1]))
            account = InviteForm(base)
            profile = {"invitation": invite["code"], "handle": "fixture" + account_type,
                       "password": "fictional member password for test only",
                       "profile": {"displayName": "Fixture " + account_type}, "avatar": signup_photo()}
            status, created = account.call("/api/profile/create", profile)
            self.assertEqual(status, 201, created)
            self.assertEqual(created["user"]["role"], "observer")
            self.assertIs(created["user"]["canPost"], account_type == "publisher")
            account.csrf = created["csrfToken"]
            status, _ = account.call("/api/moderation/enforce", enforcement("The tennis was excellent today.", "post"))
            self.assertEqual(status, 200 if account_type == "publisher" else 403)
            self.assertEqual(InviteForm(base).call("/api/profile/create", profile)[0], 403)
        self.assertTrue(all(row["usedAt"] for row in admin.call(path)[1]["invitations"]))


if __name__ == "__main__":
    unittest.main()
