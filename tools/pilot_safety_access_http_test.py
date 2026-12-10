"""Exercise the owner authenticator and two-person drill with disposable data."""
import base64
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import runpy
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from server_contract_test import Client


ROOT = Path(__file__).resolve().parents[1]
PASSWORD = "local fictional account password"
OWNER_PASSWORD = "local fictional owner controls password"
BACKUP_EMAIL = "backup@example.invalid"


class PilotSafetyAccessTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="k1nd-pilot-safety-")
        self.addCleanup(temp.cleanup)
        env = patch.dict(os.environ, {
            "K1ND_DATA_DIR":temp.name, "K1ND_SECURE_COOKIES":"0",
            "K1ND_OWNER_PROFILE_ID":"member_n1m", "K1ND_MODERATOR_PASSWORD":OWNER_PASSWORD,
            "K1ND_SAFETY_SMTP_HOST":"smtp.example.invalid", "K1ND_SAFETY_SMTP_USERNAME":"fixture",
            "K1ND_SAFETY_SMTP_PASSWORD":"fixture", "K1ND_SAFETY_ALERT_FROM":"primary@example.invalid",
            "K1ND_SAFETY_ALERT_PRIMARY_EMAIL":"primary@example.invalid", "K1ND_SAFETY_ALERT_BACKUP_EMAIL":BACKUP_EMAIL,
        })
        env.start()
        self.addCleanup(env.stop)
        self.app = runpy.run_path(str(ROOT / "serve.py"), run_name="pilot_safety_access_test")
        from profile_avatar import normalize_avatar
        from phone_authentication import _totp
        self.generate_code = _totp
        avatar = normalize_avatar((ROOT / "assets/images/tennis-ball.jpg").read_bytes(), "image/jpeg")
        platform = self.app["PLATFORM"]
        for handle in ("n1m","cass1e","bystander"):
            options = {"accountType":"member"}
            if handle == "cass1e":
                options.update(email=BACKUP_EMAIL, handle=handle)
            invite = platform.issue_profile_invitation({"id":"u_admin", "role":"admin"}, options,
                                                      owner_authorized=lambda db: True)
            platform.create_personal_profile(invite["code"], handle, PASSWORD, {"displayName":"Fictional "+handle},
                                              self.app["SAFETY"].classify, avatar_jpeg=avatar)

        class Quiet(self.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        http = self.app["ThreadingHTTPServer"](("127.0.0.1", 0), Quiet)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        self.base = f"http://127.0.0.1:{http.server_port}"

    def client(self, handle):
        client = Client(self.base)
        self.assertEqual(client.login("member_" + handle, PASSWORD)[0], 200)
        return client

    def test_phone_setup_requires_password_and_protects_new_sessions_with_replay_and_backup_controls(self):
        primary, old_session, witness = self.client("n1m"), self.client("n1m"), self.client("bystander")
        base = "/api/profile/phone-auth"
        self.assertEqual(witness.call(base + "/start", {"password":PASSWORD})[0], 403)
        self.assertEqual(primary.call(base + "/start", {"password":PASSWORD}, csrf=False)[0], 403)
        self.assertEqual(primary.call(base + "/start", {"password":"wrong fictional password"})[0], 403)
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0) + timedelta(seconds=10)
        self.app["PHONE_AUTH"].clock = lambda: now
        status, setup = primary.call(base + "/start", {"password":PASSWORD})
        self.assertEqual(status, 200)
        self.assertTrue(setup["qr"].startswith("data:image/png;base64,"))
        key = base64.b32decode(setup["key"])
        code = lambda: self.generate_code(key, int(now.timestamp())//30)
        status, result = primary.call(base + "/confirm", {"code":code()})
        self.assertEqual(status, 200, result)
        self.assertEqual(len(result["backupCodes"]), 8)
        self.assertFalse(old_session.call("/api/auth/session")[1]["authenticated"])
        self.assertTrue(primary.call(base)[1]["enabled"])
        attempt = Client(self.base)
        status, missing = attempt.login("member_n1m", PASSWORD)
        self.assertEqual((status, missing["code"]), (401, "phone_code_required"))
        self.assertFalse(attempt.call("/api/auth/session")[1]["authenticated"])
        # A pre-upgrade caller cannot create a password-only session after rollback.
        with self.assertRaises(sqlite3.IntegrityError):
            self.app["PLATFORM"].authenticate("member_n1m", PASSWORD)
        cred = {"userId":"member_n1m", "pin":PASSWORD}
        self.assertEqual(attempt.call("/api/auth/login", {**cred, "phoneCode":code()})[0], 403)
        now += timedelta(seconds=30)
        self.assertEqual(attempt.call("/api/auth/login", {**cred, "phoneCode":code()})[0], 200)
        self.assertEqual(Client(self.base).call("/api/auth/login", {**cred, "phoneCode":code()})[0], 403)
        backup = result["backupCodes"][0]
        self.assertEqual(Client(self.base).call("/api/auth/login", {**cred, "phoneCode":backup})[0], 200)
        self.assertEqual(Client(self.base).call("/api/auth/login", {**cred, "phoneCode":backup})[0], 403)
        now += timedelta(seconds=30)
        self.assertEqual(primary.call(base + "/disable", {"password":PASSWORD, "code":code()})[0], 200)
        self.assertEqual(Client(self.base).login("member_n1m", PASSWORD)[0], 200)

    def test_hosted_moderator_can_opt_in_and_keep_inbox_access_with_a_backup_code(self):
        moderator, old_session, wrong_role = Client(self.base), Client(self.base), self.client("cass1e")
        for client in (moderator, old_session):
            self.assertEqual(client.login("u_admin", OWNER_PASSWORD)[0], 200)
        base = "/api/profile/phone-auth"
        self.assertEqual(moderator.call(base)[1], {"ok":True, "eligible":True, "enabled":False})
        self.assertEqual(moderator.call("/api/safety/inbox")[0], 200, "Unenrolled moderators retain access after upgrade.")
        self.assertEqual(wrong_role.call(base)[1], {"ok":True, "eligible":False, "enabled":False})
        self.assertEqual(moderator.call(base + "/start", {"password":PASSWORD})[0], 403)
        self.assertEqual(moderator.call(base + "/start", {"password":OWNER_PASSWORD}, csrf=False)[0], 403)
        with patch.dict(os.environ, {"K1ND_MODERATOR_PASSWORD":""}):
            self.assertEqual(moderator.call(base)[1], {"ok":True, "eligible":False, "enabled":False})
            self.assertEqual(moderator.call(base + "/start", {"password":OWNER_PASSWORD})[0], 403)

        now = datetime.now(timezone.utc).replace(second=0, microsecond=0) + timedelta(seconds=10)
        self.app["PHONE_AUTH"].clock = lambda: now
        status, setup = moderator.call(base + "/start", {"password":OWNER_PASSWORD})
        self.assertEqual(status, 200, setup)
        code = self.generate_code(base64.b32decode(setup["key"]), int(now.timestamp())//30)
        status, result = moderator.call(base + "/confirm", {"code":code})
        self.assertEqual(status, 200, result)
        self.assertEqual(old_session.call("/api/safety/inbox")[0], 401)
        self.assertEqual(moderator.call("/api/safety/inbox")[0], 200)
        attempt = Client(self.base)
        status, missing = attempt.login("u_admin", OWNER_PASSWORD)
        self.assertEqual((status, missing["code"]), (401, "phone_code_required"))
        with self.assertRaises(sqlite3.IntegrityError):
            self.app["PLATFORM"].authenticate("u_admin", OWNER_PASSWORD)
        backup = result["backupCodes"][0]
        credentials = {"userId":"u_admin", "pin":OWNER_PASSWORD, "phoneCode":backup}
        self.assertEqual(attempt.call("/api/auth/login", credentials)[0], 200)
        self.assertEqual(attempt.call("/api/safety/inbox")[0], 200)
        self.assertEqual(Client(self.base).call("/api/auth/login", credentials)[0], 403)

    def test_delayed_clearly_labelled_drill_is_separate_from_the_live_inbox(self):
        primary, backup, witness = self.client("n1m"), self.client("cass1e"), self.client("bystander")
        alerts = self.app["SAFETY_ALERTS"]
        alerts.send = Mock()
        alerts.thread = Mock()
        alerts.thread.is_alive.return_value = True
        start = "/api/safety/drill/start"
        self.assertEqual(witness.call("/api/safety/drill")[0], 403)
        self.assertEqual(backup.call("/api/safety/inbox")[0], 403)
        self.assertEqual(backup.call(start, {})[0], 403)
        self.assertEqual(primary.call(start, {})[0], 403)
        self.assertEqual(primary.call("/api/owner/unlock", {"password":OWNER_PASSWORD})[0], 200)
        status, result = primary.call(start, {})
        self.assertEqual(status, 200, result)
        drill = result["drill"]
        self.assertEqual(primary.call(start, {})[1]["drill"]["id"], drill["id"])
        self.assertEqual(primary.call("/api/safety/inbox")[1]["rows"], [])
        self.assertEqual(alerts.run_pending(), 1)
        self.assertIn("[DRILL ONLY]", alerts.send.call_args.args[1]["Subject"])
        self.assertEqual(alerts.status()["primary"]["delivered"], 0)
        self.assertEqual(backup.call("/api/safety/drill/ack", {"id":drill["id"]})[0], 400)
        alerts.clock = lambda: datetime.fromisoformat(drill["startedAt"]) + timedelta(minutes=10, seconds=1)
        self.assertEqual(alerts.run_pending(), 1)
        self.assertEqual(alerts.send.call_args.args[2], BACKUP_EMAIL)
        status, accepted = backup.call("/api/safety/drill/ack", {"id":drill["id"]})
        self.assertEqual(status, 200, accepted)
        self.assertEqual(accepted["drill"]["acknowledgedBy"], "backup")
        self.assertFalse(accepted["drill"]["active"])
        self.assertEqual(primary.call("/api/safety/inbox")[1]["rows"], [])


if __name__ == "__main__":
    unittest.main()
