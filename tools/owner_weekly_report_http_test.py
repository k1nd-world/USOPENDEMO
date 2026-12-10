"""Weekly Owner report checks using disposable accounts and safety records."""

from contextlib import closing
from datetime import date, datetime, timedelta, timezone
import json
import os
from pathlib import Path
import runpy
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client


ROOT = Path(__file__).resolve().parents[1]
REPORT = "/api/owner/weekly-report"
OWNER = "member_weeklyowner"
MEMBER = "member_weeklypeer"
PASSWORD = "fictional weekly report member password"
UNLOCK = "fictional weekly report owner password"
NOW = datetime(2026, 12, 10, 15, tzinfo=timezone.utc)
WEEK = "?from=2026-12-01&to=2026-12-07"
PRIVATE = "fictional report narrative and identity"


class OwnerWeeklyReportHTTPTest(unittest.TestCase):
    def setUp(self):
        data = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-weekly-report-"))
        self.environ = self.enterContext(patch.dict(os.environ, {
            "K1ND_DATA_DIR": data, "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
            "K1ND_MODERATOR_PASSWORD": UNLOCK, "K1ND_OWNER_PROFILE_ID": OWNER, "K1ND_SAFETY_SMTP_HOST": "",
        }))
        self.environ.pop("K1ND_OWNER_PASSWORD_VERIFIER", None)
        app = runpy.run_path(str(ROOT / "serve.py"), run_name="owner_weekly_report_http_test")
        self.platform, self.report = app["PLATFORM"], app["OWNER_WEEKLY_REPORT"]
        self.report.clock = lambda: NOW

        class Handler(app["SPAHandler"]):
            def log_message(self, *_):
                pass

        http = self.enterContext(app["K1NDHTTPServer"](("127.0.0.1", 0), Handler))
        thread = Thread(target=http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        self.base = f"http://127.0.0.1:{http.server_port}"
        self.guest, self.staff = Client(self.base), Client(self.base)
        self.assertEqual(self.staff.login("u_admin", UNLOCK)[0], 200)
        self.owner = self.profile(OWNER)

    def profile(self, user):
        code, invite = self.staff.call("/api/profile/invitations", {"accountType": "member"})
        self.assertEqual(code, 201, invite)
        client = InviteForm(self.base)
        code, result = client.call("/api/profile/create", {
            "invitation": invite["code"], "handle": user.removeprefix("member_"), "password": PASSWORD,
            "profile": {"displayName": PRIVATE}, "avatar": signup_photo(),
        })
        self.assertEqual(code, 201, result)
        client.csrf = result["csrfToken"]
        return client

    def unlock(self):
        self.assertEqual(self.owner.call("/api/owner/unlock", {"password": UNLOCK})[0], 200)

    def get_report(self, query=""):
        code, result = self.owner.call(REPORT + query)
        self.assertEqual(code, 200, result)
        self.assertEqual({"ok", "report"}, set(result))
        self.assertIs(result["ok"], True)
        return result["report"]

    def counts(self, report, identifier):
        return [metric["value"] for group in report["groups"] if group["id"] == identifier for metric in group["metrics"]]

    @staticmethod
    def case(db, identifier, created, *, kind="community-standards", status="received", due=None, updated=None):
        db.execute("""INSERT INTO safety_intake
            (id,reference_hash,kind,link,details,contact,standing,good_faith,status,created_at,updated_at,due_at)
            VALUES (?,? ,?,'',?,'private-weekly@example.invalid','',1,?,?,?,?)""",
                   (identifier, "reference-" + identifier, kind, PRIVATE, status, created, updated or created, due))

    @staticmethod
    def case_event(db, identifier, action, created, *, actor="u_admin"):
        db.execute("INSERT INTO safety_intake_events VALUES (?,?,?,?,?)", (identifier, actor, action, PRIVATE, created))

    @staticmethod
    def appeal(db, identifier, created, status="pending", resolved=None):
        db.execute("""INSERT INTO appeals(appeal_id,user_id,statement,status,created_at,resolved_at)
            VALUES (?,?,?,?,?,?)""", (identifier, MEMBER, PRIVATE, status, created, resolved))

    @staticmethod
    def deletion(db, identifier, created, *, state="pending", due="2026-12-20T12:00:00Z", resolved=None, user=None):
        db.execute("""INSERT INTO account_deletion_requests
            (id,user_id,reference_hash,state,requested_at,due_at,resolved_at) VALUES (?,?,?,?,?,?,?)""",
                   (identifier, user, "private-deletion-" + identifier, state, created, due, resolved))

    def test_only_the_unlocked_designated_owner_can_read(self):
        self.assertEqual(self.guest.call(REPORT)[0], 401)
        self.assertEqual(self.staff.call(REPORT)[0], 403)
        self.assertEqual(self.profile(MEMBER).call(REPORT)[0], 403)
        self.assertEqual(self.owner.call(REPORT)[0], 403)
        self.unlock()
        with self.owner.opener.open(self.base + REPORT, timeout=10) as response:
            self.assertEqual(response.status, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.environ["K1ND_MODERATOR_PASSWORD"] = "different fictional moderator value"
        self.assertEqual(self.owner.call(REPORT)[0], 403)
        # Read-only authorization rejects the rotated verifier without writing
        # a grant revocation during this GET.
        with closing(self.platform.connect()) as db:
            self.assertIsNone(db.execute("SELECT revoked_at FROM owner_staff_grants WHERE user_id=?", (OWNER,)).fetchone()[0])
        self.environ["K1ND_MODERATOR_PASSWORD"] = UNLOCK
        self.assertEqual(self.owner.call("/api/owner/lock", {})[0], 200)
        self.assertEqual(self.owner.call(REPORT)[0], 403)

    def test_defaults_and_explicit_date_validation(self):
        self.unlock()
        self.report.clock = lambda: datetime(2026, 7, 19, 23, 30, tzinfo=timezone.utc)
        report = self.get_report()
        self.assertEqual((report["from"], report["to"], report["timeZone"], report["asOf"]),
                         ("2026-07-13", "2026-07-19", "Europe/London", "2026-07-19T23:30:00+00:00"))
        anchor = date(2026, 7, 20)
        self.assertEqual(self.get_report(f"?from={anchor - timedelta(days=89)}&to={anchor}")["to"], anchor.isoformat())
        for query in (
            "?from=2026-07-01", "?from=2026-07-01&to=", "?from=&to=2026-07-01",
            "?from=2026-07-01&to=2026-07-02&from=2026-07-01",
            "?from=2026-07-01&to=2026-07-02&to=",
            "?from=2026-07-1&to=2026-07-02", "?from=2026-02-29&to=2026-07-02",
            "?from=2026-07-02&to=2026-07-01", "?from=2026-07-20&to=2026-07-21",
            f"?from={anchor - timedelta(days=90)}&to={anchor}",
            "?from=2026-07-01&x=2026-07-06", "?from=2026-07-01&to=%FF",
        ):
            with self.subTest(query=query):
                status, body = self.owner.call(REPORT + query)
                self.assertEqual(status, 400, body)
                self.assertEqual(set(body), {"ok", "error"})

    def test_london_midnights_are_exact_at_both_clock_changes(self):
        self.unlock()
        with closing(self.platform.connect()) as db, db:
            for i, stamp in enumerate((
                "2026-03-28T23:59:59.999999Z", "2026-03-29T00:00:00Z",
                "2026-03-29T23:59:59.999999+01:00", "2026-03-29T23:00:00Z",
                "2026-10-24T22:59:59.999999Z", "2026-10-24T23:00:00Z",
                "2026-10-25T01:30:00+01:00", "2026-10-25T01:30:00+00:00",
                "2026-10-25T23:59:59.999999Z", "2026-10-26T00:00:00Z",
                "2026-03-29T00:00:00", "2026-03-29T00:00:00+00:90",
            ), start=1):
                self.case(db, f"fixture-time-{i}", stamp)
        self.assertEqual(self.counts(self.get_report("?from=2026-03-29&to=2026-03-29"), "safety")[:2], [2, 0])
        self.assertEqual(self.counts(self.get_report("?from=2026-10-25&to=2026-10-25"), "safety")[:2], [4, 0])

    def test_aggregates_use_durable_data_without_identifiers_or_double_counting(self):
        self.profile(MEMBER)
        self.unlock()
        with closing(self.platform.connect()) as db, db:
            self.case(db, "safety-linked", "2026-12-01T08:00:00Z", kind="immediate-safety", status="closed",
                      updated="2026-12-09T16:00:00Z")
            self.case_event(db, "safety-linked", "acknowledged", "2026-12-01T08:05:00Z")
            self.case_event(db, "safety-linked", "acknowledged", "2026-12-01T08:59:00Z")
            self.case_event(db, "safety-linked", "acknowledged", "2026-12-01T07:59:00Z")
            self.case_event(db, "safety-linked", "acknowledged", "2026-12-01T08:00:00Z", actor="")
            self.case_event(db, "safety-linked", "remove", "2026-12-04T12:00:00Z")
            self.case_event(db, "safety-linked", "closed", "2026-12-06T12:00:00Z")
            self.case(db, "safety-late-ack", "2026-12-07T23:50:00Z", kind="child-safety", status="reviewing")
            self.case_event(db, "safety-late-ack", "acknowledged", "2026-12-08T00:05:00Z")
            self.case(db, "safety-automatic", "2026-12-03T12:00:00Z", kind="intimate-image", status="reviewing",
                      due="2026-12-05T12:00:00Z")
            for tier in ("primary", "backup"):
                db.execute("""INSERT INTO safety_alert_outbox
                    (case_id,tier,created_at,next_attempt_at,sent_at,acknowledged_at) VALUES (?,?,?,?,?,?)""",
                           ("safety-automatic", tier, "2026-12-03T12:00:00Z", "2026-12-03T12:00:00Z",
                            "2026-12-03T12:01:00Z", "2026-12-03T12:02:00Z"))
            self.case_event(db, "safety-automatic", "acknowledged", "2026-12-11T12:02:00Z")
            self.case_event(db, "safety-automatic", "reviewing", "2026-12-03T12:02:00Z")
            self.case(db, "safety-historic-closure", "2026-11-28T12:00:00Z", status="closed")
            self.case_event(db, "safety-historic-closure", "closed", "2026-12-03T12:00:00Z")
            self.case(db, "safety-missing-time", "2026-12-03T13:00:00Z", status="closed")
            self.case_event(db, "safety-missing-time", "closed", "uncertain")
            self.case(db, "safety-historic-work", "2026-11-28T12:01:00Z", kind="child-safety", due=NOW.isoformat())
            self.case(db, "drill_fixture", "2026-12-05T12:01:00Z", kind="child-safety")
            self.case(db, "other-drill-fixture", "2026-12-05T12:01:00Z", kind="rota-drill")
            legacy = (
                ("fixture-linked", "target-linked", "Threat or safety concern", "reviewed", "2026-12-01T07:59:00Z", "2026-12-04T12:00:00Z"),
                ("fixture-legacy", "target-legacy", "Other", "dismissed", "2026-12-03T13:30:00Z", "2026-12-05T12:00:00Z"),
            )
            for report_id, target, reason, status, created, resolved in legacy:
                db.execute("""INSERT INTO member_reports
                    (report_id,reporter_id,target_type,target_id,reason,status,created_at,resolved_at)
                    VALUES (?,?,'post',?,?,?,?,?)""", (report_id, MEMBER, target, reason, status, created, resolved))
            db.execute("INSERT INTO safety_intake_member_reports VALUES ('safety-linked','fixture-linked')")

            db.execute("UPDATE appeals SET created_at='2026-12-01T11:11:00Z' WHERE appeal_id='ap1'")
            self.appeal(db, "ap_upheld", "2026-12-03T12:00:00Z", "upheld", "2026-12-04T12:00:00Z")
            self.appeal(db, "ap_overturned", "2026-11-29T12:00:00Z", "overturned", "2026-12-04T12:00:00Z")
            self.appeal(db, "ap_corrected", "2026-12-05T12:00:00Z", "corrected", "2026-12-06T12:00:00Z")
            self.appeal(db, "ap_unknown", "2026-12-06T12:00:00Z", "overturned", "uncertain")
            self.appeal(db, "ap_wrong_order", "2026-12-05T12:00:00Z", "upheld", "2026-12-04T12:00:00Z")
            self.appeal(db, "ap_pending", "2026-11-29T12:00:00Z")
            self.deletion(db, "acd_complete", "2026-11-29T12:00:00Z", state="completed", resolved="2026-12-04T12:00:00Z")
            self.deletion(db, "acd_cancel", "2026-12-02T12:00:00Z", state="cancelled", resolved="2026-12-04T12:00:00Z")
            self.deletion(db, "acd_pending", "2026-11-29T12:00:00Z", due="2026-12-01T12:00:00Z", user=MEMBER)
        report = self.get_report(WEEK)
        self.assertEqual(self.counts(report, "safety"), [5, 3, 3, 2, 10.0])
        self.assertEqual(self.counts(report, "appeals"), [4, 1, 1, 1])
        self.assertEqual(self.counts(report, "deletion"), [1, 1, 1])
        self.assertEqual(self.counts(report, "workload"), [3, 2, 1, 1, 1, 1])
        self.assertEqual(self.counts(self.get_report("?from=2026-12-10&to=2026-12-10"), "safety"),
                         [0, 0, 0, 0, None])
        self.assertEqual(self.counts(self.get_report("?from=2026-12-10&to=2026-12-10"), "workload"),
                         [3, 2, 1, 1, 1, 1])
        encoded = json.dumps(report)
        for private in (MEMBER, OWNER, PRIVATE, "private-weekly@example.invalid", "safety-linked", "ap_upheld", "acd_complete"):
            self.assertNotIn(private, encoded)
        for group in report["groups"]:
            self.assertEqual(set(group), {"id", "label", "metrics"})
            for metric in group["metrics"]:
                self.assertEqual(set(metric), {"label", "value", "unit"})
                self.assertIsInstance(metric["value"], (int, float, type(None)))

    def test_every_group_uses_the_authorised_read_only_snapshot(self):
        from owner_weekly_report import _appeals

        self.unlock()

        def concurrent_change(db, bounds):
            self.assertEqual(db.execute("PRAGMA query_only").fetchone()[0], 1)
            with closing(self.platform.connect()) as writer, writer:
                self.appeal(writer, "ap_after_snapshot", "2026-12-01T08:00:00Z")
            return _appeals(db, bounds)

        with patch("owner_weekly_report._appeals", side_effect=concurrent_change):
            first = self.get_report(WEEK)
        self.assertEqual(self.counts(first, "appeals"), [0, 0, 0, 0])
        self.assertEqual(self.counts(self.get_report(WEEK), "appeals"), [1, 0, 0, 0])


if __name__ == "__main__":
    unittest.main()
