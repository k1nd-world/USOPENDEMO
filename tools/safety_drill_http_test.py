"""Rehearse the owner-to-backup handoff on an isolated app with fake mail."""

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from owner_access_test import owner_verifier
from personal_profile_test import InviteForm, signup_photo
from safety_alerts_test import CONFIG
from server_contract_test import Client

ROOT = Path(__file__).resolve().parents[1]
DRILL = "/api/safety/drill"
MODERATOR_PASSWORD = "fictional drill moderator password"
OWNER_PASSWORD = "fictional drill owner unlock password"
MEMBER_PASSWORD = "fictional drill member sign-in password"


class SafetyDrillHTTPTest(unittest.TestCase):
    def test_primary_to_backup_handoff_uses_private_labelled_mail(self):
        with tempfile.TemporaryDirectory(prefix="k1nd-safety-drill-") as location, patch.dict(os.environ, {
            **CONFIG, "K1ND_DATA_DIR":location, "K1ND_SECURE_COOKIES":"0",
            "K1ND_MODERATOR_PASSWORD":MODERATOR_PASSWORD, "K1ND_OWNER_PROFILE_ID":"member_drillprimary",
            "K1ND_OWNER_PASSWORD_VERIFIER":owner_verifier(OWNER_PASSWORD),
        }):
            app = runpy.run_path(str(ROOT / "serve.py"), run_name="safety_drill_http_test")
            mail = app["SAFETY_ALERTS"]
            delivered = []
            clock_offset = timedelta(seconds=1)
            mail.clock = lambda: datetime.now(timezone.utc) + clock_offset
            mail.send = lambda _, message, recipient: delivered.append((message, recipient))

            class QuietHandler(app["SPAHandler"]):
                def log_message(self, *_):
                    pass

            with app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    base = f"http://127.0.0.1:{http.server_port}"
                    guest, moderator = Client(base), Client(base)
                    self.assertEqual(guest.call(DRILL)[0], 401)
                    self.assertEqual(moderator.login("u_admin", MODERATOR_PASSWORD)[0], 200)
                    self.assertEqual(moderator.call(DRILL)[0], 403)

                    primary = self.invited_profile(base, moderator, "drillprimary")
                    self.assertFalse(primary.call(DRILL)[1]["canStart"])
                    self.assertEqual(primary.call("/api/owner/unlock", {"password":OWNER_PASSWORD})[0], 200)
                    backup_email = CONFIG["K1ND_SAFETY_ALERT_BACKUP_EMAIL"]
                    backup = self.invited_profile(base, primary, "drillbackup", email=backup_email)
                    self.assertEqual(backup.call(DRILL)[1]["role"], "backup")
                    self.assertEqual(backup.call(DRILL + "/start", {})[0], 403)
                    self.assertEqual(backup.call("/api/safety/inbox")[0], 403)
                    self.assertEqual(primary.call(DRILL + "/start", {})[0], 400)

                    self.assertEqual(primary.call("/api/owner/lock", {})[0], 200)
                    mail.start()
                    self.assertEqual(primary.call(DRILL + "/start", {})[0], 403)
                    self.assertEqual(primary.call("/api/owner/unlock", {"password":OWNER_PASSWORD})[0], 200)
                    status, result = primary.call(DRILL + "/start", {})
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result["drill"]["mode"], "handoff")
                    drill_id = result["drill"]["id"]
                    self.assertEqual(primary.call(DRILL + "/start", {})[1]["drill"]["id"], drill_id)
                    self.assertEqual(backup.call(DRILL + "/ack", {"id":drill_id})[0], 400)
                    self.assertEqual(mail.run_pending(), 1)
                    self.assertEqual(primary.call(DRILL)[1]["drill"]["deliveries"]["primary"]["status"], "accepted")
                    self.assertEqual(backup.call(DRILL)[1]["drill"]["deliveries"]["backup"]["status"], "pending")
                    self.assertNotIn(drill_id, str(primary.call("/api/safety/inbox")[1]))

                    clock_offset += timedelta(minutes=10)
                    self.assertEqual(mail.run_pending(), 1)
                    self.assertEqual([recipient for _, recipient in delivered],
                                     [CONFIG["K1ND_SAFETY_ALERT_PRIMARY_EMAIL"], backup_email])
                    for message, _ in delivered:
                        self.assertTrue(message["Subject"].startswith("[DRILL ONLY]"))
                        self.assertIn("/safety-drill", message.get_content())
                        self.assertNotIn(drill_id, message.get_content())
                    status, result = backup.call(DRILL + "/ack", {"id":drill_id})
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result["drill"]["acknowledgedBy"], "backup")
                    self.assertFalse(primary.call(DRILL)[1]["drill"]["active"])
                    self.assertEqual(mail.run_pending(), 0)

                    # Immediately retest without a cooldown and prove an early
                    # acknowledgement cannot prevent delivery to either inbox.
                    clock_offset = timedelta(seconds=1)
                    self.assertEqual(primary.call(DRILL + "/start", {"mode":"unknown"})[0], 400)
                    status, result = primary.call(DRILL + "/start", {"mode":"delivery"})
                    self.assertEqual(status, 200, result)
                    simultaneous = result["drill"]
                    self.assertNotEqual(simultaneous["id"], drill_id)
                    self.assertEqual(simultaneous["mode"], "delivery")
                    self.assertEqual(simultaneous["deliveries"]["primary"]["nextAttemptAt"],
                                     simultaneous["deliveries"]["backup"]["nextAttemptAt"])
                    selected = {"id":simultaneous["id"]}
                    self.assertEqual(primary.call(DRILL + "/ack", selected)[0], 400)
                    self.assertEqual(backup.call(DRILL + "/ack", selected)[0], 400)
                    self.assertEqual(mail.run_pending(), 2)
                    status, result = backup.call(DRILL + "/ack", selected)
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result["drill"]["acknowledgedBy"], "backup")
                    self.assertTrue(all(d["status"] == "accepted" for d in result["drill"]["deliveries"].values()))
                finally:
                    mail.stop()
                    if mail.thread:
                        mail.thread.join(3)
                    http.shutdown()
                    thread.join()

    def invited_profile(self, base, issuer, handle, *, email=None):
        invite = {"accountType":"member"}
        if email:
            invite.update(email=email, handle=handle)
        status, result = issuer.call("/api/profile/invitations", invite)
        self.assertEqual(status, 201, result)
        client = InviteForm(base)
        status, result = client.call("/api/profile/create", {
            "invitation":result["code"], "handle":handle, "password":MEMBER_PASSWORD,
            "profile":{"displayName":"Fictional drill member"}, "avatar":signup_photo(),
        })
        self.assertEqual(status, 201, result)
        client.csrf = result["csrfToken"]
        return client


if __name__ == "__main__":
    unittest.main()
