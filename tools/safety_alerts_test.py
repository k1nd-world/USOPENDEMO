"""Verify private alert delivery with a disposable local database and fake SMTP."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
import smtplib
import sqlite3
import sys
import tempfile
from threading import Event, RLock
import unittest
from unittest.mock import Mock, patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "assets" / "server"))
from safety_alerts import BACKUP_AFTER, OWNER_INBOX, RETRY_DELAYS, SafetyAlerts, send_smtp


CASE = "safety_abea5238b1b94d319918c7b1ad9f571b"
CONFIG = {
    "K1ND_SAFETY_SMTP_HOST": "smtp.example.invalid",
    "K1ND_SAFETY_SMTP_USERNAME": "sender-fixture",
    "K1ND_SAFETY_SMTP_PASSWORD": "secret-fixture",
    "K1ND_SAFETY_ALERT_FROM": "outbound@example.invalid",
    "K1ND_SAFETY_ALERT_PRIMARY_EMAIL": "primary@example.invalid",
    "K1ND_SAFETY_ALERT_BACKUP_EMAIL": "backup@example.invalid",
}


class TemporaryPlatform:
    def __init__(self, db_path):
        self.db_path = db_path
        self.lock = RLock()

    def connect(self):
        db = sqlite3.connect(self.db_path)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db


class SafetyAlertsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="k1nd-safety-outbox-")
        self.addCleanup(temp.cleanup)
        self.platform = TemporaryPlatform(Path(temp.name) / "safety.sqlite3")
        self.now = datetime(2026, 12, 8, 23, 10, tzinfo=timezone.utc)
        self.sent = Mock()
        self.alerts = self.service()
        # Startup can initialise the outbox just before creating the cases table.
        with closing(self.platform.connect()) as db, db:
            db.execute("CREATE TABLE safety_intake(id TEXT PRIMARY KEY, details TEXT, contact TEXT, reference_hash TEXT)")

    def service(self, env=None, send=None):
        return SafetyAlerts(self.platform, env=CONFIG if env is None else env,
                            clock=lambda: self.now, send=self.sent if send is None else send)

    def enqueue(self, service=None, *, rollback=False):
        with closing(self.platform.connect()) as db, db:
            db.execute("INSERT INTO safety_intake VALUES(?,?,?,?)",
                       (CASE, "Confidential allegation", "reporter@example.invalid", "private-reference-fixture"))
            (service or self.alerts).enqueue(db, CASE, self.now, self.now + timedelta(hours=48))
            if rollback:
                db.rollback()

    def test_private_primary_and_independent_backup_wait_for_acknowledgement(self):
        self.enqueue()
        self.assertEqual(self.alerts.run_pending(), 1)
        settings, primary, recipient = self.sent.call_args.args
        self.assertEqual(recipient, "primary@example.invalid")
        self.assertEqual(primary["To"], recipient)
        body = primary.get_content()
        for private in ("Confidential allegation", "reporter@example.invalid", "private-reference-fixture", "backup@example.invalid"):
            self.assertNotIn(private, primary.as_string())
        self.assertNotIn("secret-fixture", repr(settings))
        self.assertIn(OWNER_INBOX, body)
        self.assertIn(CASE, body)
        self.assertIn("10 Dec 2026, 23:10 UTC", body)
        self.assertEqual(self.alerts.status()["primary"]["delivered"], 1)

        self.now += BACKUP_AFTER
        reopened = self.service()
        self.assertEqual(reopened.run_pending(), 1)
        _, backup, address = self.sent.call_args.args
        self.assertEqual(backup["To"], "backup@example.invalid")
        self.assertEqual(backup["To"], address)
        self.assertIn("needs backup", backup["Subject"])
        self.assertNotEqual(primary["Message-ID"], backup["Message-ID"])
        self.assertNotIn("primary@example.invalid", backup.as_string())
        self.assertEqual(reopened.run_pending(), 0)

    def test_review_cancels_unsent_escalation_and_rollback_cancels_all_delivery(self):
        self.enqueue(rollback=True)
        self.assertEqual(self.alerts.run_pending(), 0)
        self.enqueue()
        self.assertEqual(self.alerts.run_pending(), 1)
        with closing(self.platform.connect()) as db, db:
            self.alerts.acknowledge(db, CASE, self.now.isoformat())
        self.now += BACKUP_AFTER
        self.assertEqual(self.alerts.run_pending(), 0)
        self.assertEqual(self.alerts.status()["backup"]["waiting"], 0)
        self.sent.assert_called_once()

    def test_primary_timeout_retries_then_accelerates_backup(self):
        self.enqueue()

        def deliver(settings, message, recipient):
            if recipient.startswith("primary"):
                raise TimeoutError("SMTP secret must not appear in logs")

        self.sent.side_effect = deliver
        with self.assertLogs("safety_alerts", level="WARNING") as logs:
            self.assertEqual(self.alerts.run_pending(), 1)
            self.assertEqual(self.alerts.run_pending(), 0)
            self.now += timedelta(seconds=RETRY_DELAYS[0])
            reopened = self.service()
            self.assertEqual(reopened.run_pending(), 2)
        self.assertNotIn("SMTP secret", "\n".join(logs.output))
        first_message, retried_message, backup_message = [item.args[1] for item in self.sent.call_args_list]
        self.assertEqual(first_message["Message-ID"], retried_message["Message-ID"])
        self.assertEqual(backup_message["To"], "backup@example.invalid")
        self.assertEqual(reopened.status()["primary"]["waiting"], 1)
        self.assertEqual(reopened.status()["backup"]["delivered"], 1)

    def test_unconfigured_alerts_stay_queued_and_no_transport_is_called(self):
        unavailable = self.service({})
        self.enqueue(unavailable)
        self.assertEqual(unavailable.run_pending(), 0)
        self.assertEqual(unavailable.status()["smtp"], "unconfigured")
        self.assertEqual(unavailable.status()["backup"]["waiting"], 1)
        self.assertFalse(unavailable.status()["ready"])
        self.sent.assert_not_called()
        invalid = self.service(dict(CONFIG, K1ND_SAFETY_SMTP_SECURITY="none"))
        self.assertEqual(invalid.status()["smtp"], "invalid")
        duplicated = self.service(dict(CONFIG, K1ND_SAFETY_ALERT_BACKUP_EMAIL="PRIMARY@example.invalid"))
        self.assertEqual(duplicated.status()["backup"]["status"], "same_as_primary")
        self.assertFalse(duplicated.status()["ready"])

    def test_expired_worker_lease_can_be_recovered_and_retries_eventually_stop(self):
        backup_only = self.service(dict(CONFIG, K1ND_SAFETY_ALERT_PRIMARY_EMAIL=""))
        self.enqueue(backup_only)
        first = backup_only._claim()
        self.assertIsNotNone(first)
        reopened = self.service(dict(CONFIG, K1ND_SAFETY_ALERT_PRIMARY_EMAIL=""))
        self.assertEqual(reopened.run_pending(), 0)
        self.now += timedelta(minutes=2)
        self.sent.side_effect = smtplib.SMTPRecipientsRefused({"backup@example.invalid": (550, b"private details")})
        with self.assertLogs("safety_alerts", level="WARNING"):
            self.assertEqual(reopened.run_pending(), 1)
            for seconds in RETRY_DELAYS:
                self.now += timedelta(seconds=seconds)
                self.assertEqual(reopened.run_pending(), 1)
        self.now += timedelta(days=1)
        self.assertEqual(reopened.run_pending(), 0)
        self.assertEqual(reopened.status()["backup"]["failed"], 1)

    def test_service_worker_delivers_without_a_browser_request(self):
        delivered = Event()
        service = self.service(send=lambda *_: delivered.set())
        self.enqueue(service)
        service.start()
        try:
            self.assertTrue(delivered.wait(3))
        finally:
            service.stop()
            service.thread.join(3)
        self.assertEqual(service.status()["primary"]["delivered"], 1)

    def test_starttls_authenticates_and_sends_only_after_tls(self):
        starttls = self.service(dict(CONFIG, K1ND_SAFETY_SMTP_SECURITY="starttls"))
        self.enqueue(starttls)
        job = starttls._claim()
        message = starttls._message(job)
        with patch("safety_alerts.smtplib.SMTP") as smtp:
            client = smtp.return_value
            client.send_message.return_value = {}
            send_smtp(starttls.smtp, message, "primary@example.invalid")
        self.assertEqual(smtp.call_args.args, ("smtp.example.invalid", 587))
        self.assertEqual([item[0] for item in client.method_calls],
                         ["ehlo", "starttls", "ehlo", "login", "send_message", "close"])
        self.assertEqual(client.send_message.call_args.kwargs["to_addrs"], ["primary@example.invalid"])
        with patch("safety_alerts.smtplib.SMTP_SSL") as smtp_ssl:
            smtp_ssl.return_value.send_message.return_value = {}
            send_smtp(self.alerts.smtp, message, "primary@example.invalid")
        self.assertEqual(smtp_ssl.call_args.args, ("smtp.example.invalid", 465))
        self.assertEqual([item[0] for item in smtp_ssl.return_value.method_calls], ["login", "send_message", "close"])


if __name__ == "__main__":
    unittest.main()
