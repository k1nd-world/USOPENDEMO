"""Test sign-in throttles and trusted request handling with disposable data."""
from datetime import datetime, timedelta, timezone
from email.message import Message
import os
from pathlib import Path
import runpy
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "assets/server"))

from personal_profile_test import signup_jpeg
from evidence_store import EvidenceStore
from platform_store import (
    LOGIN_FAILURE_WINDOW, LOGIN_FAILURES_PER_ACCOUNT, LOGIN_FAILURES_PER_PAIR,
    LOGIN_FAILURES_PER_SOURCE, PlatformStore,
)


class AuthenticationLimitsTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-auth-limits-"))
        self.enterContext(patch.dict(os.environ, {"K1ND_DATA_DIR": directory, "K1ND_SECURE_COOKIES": "0"}))
        self.store = PlatformStore(ROOT, EvidenceStore(ROOT))
        self.user = "member_firsttest"
        self.other = "member_secondtest"
        self.password = "local fictional authenticated password"
        for member in (self.user, self.other):
            token = self.store.issue_profile_invitation({"id": "u_admin", "role": "admin"},
                                                       {"accountType": "member"})["code"]
            self.store.create_personal_profile(token, member.removeprefix("member_"), self.password,
                {"displayName": "Fictional Account"}, lambda _: {"outcome":"clean"}, avatar_jpeg=signup_jpeg())

    def record_failures(self, pairs):
        stamp = datetime.now(timezone.utc).isoformat()
        with self.store.connect() as db:
            db.executemany("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES(?,?,?)",
                           ((name, source, stamp) for name, source in pairs))

    def test_account_throttle_does_not_require_one_source(self):
        self.record_failures((self.user, f"192.0.2.{index + 10}") for index in range(LOGIN_FAILURES_PER_ACCOUNT))
        with self.assertRaisesRegex(PermissionError, "Too many unsuccessful sign-in attempts"):
            self.store.authenticate(self.user, self.password, "203.0.113.50")
        self.assertEqual(self.store.authenticate(self.other, self.password, "203.0.113.50")["user"]["id"], self.other)
        expired = datetime.now(timezone.utc) - LOGIN_FAILURE_WINDOW - timedelta(seconds=1)
        with self.store.connect() as db:
            db.execute("UPDATE auth_failures SET created_at=? WHERE user_id=?", (expired.isoformat(), self.user))
        self.assertEqual(self.store.authenticate(self.user, self.password, "203.0.113.50")["user"]["id"], self.user)

    def test_source_throttle_counts_across_accounts(self):
        source = "198.51.100.61"
        self.record_failures((f"member_fixture{index}", source) for index in range(LOGIN_FAILURES_PER_SOURCE))
        with self.assertRaisesRegex(PermissionError, "Too many unsuccessful sign-in attempts"):
            self.store.authenticate(self.user, self.password, source)
        self.assertEqual(self.store.authenticate(self.user, self.password, "198.51.100.62")["user"]["id"], self.user)

    def test_other_verification_activity_does_not_exhaust_the_password_source_limit(self):
        source = "198.51.100.61"
        self.record_failures(("recovery-reset-ip", source) for _ in range(LOGIN_FAILURES_PER_SOURCE))
        self.record_failures(("passkey-start", source) for _ in range(LOGIN_FAILURES_PER_SOURCE))
        self.assertEqual(self.store.authenticate(self.user, self.password, source)["user"]["id"], self.user)

    def test_pair_throttle_and_existing_password_flow(self):
        source = "198.51.100.19"
        for _ in range(LOGIN_FAILURES_PER_PAIR):
            with self.assertRaisesRegex(PermissionError, "not recognised"):
                self.store.authenticate(self.user, "local fictional wrong password", source)
        with self.assertRaisesRegex(PermissionError, "Too many unsuccessful sign-in attempts"):
            self.store.authenticate(self.user, self.password, source)
        self.assertEqual(self.store.authenticate(self.user, self.password, "198.51.100.20")["user"]["id"], self.user)


class RequestHandlingTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-request-handling-"))
        self.enterContext(patch.dict(os.environ, {"K1ND_DATA_DIR": directory, "K1ND_SECURE_COOKIES": "0",
                                                "K1ND_TRUST_PROXY_HEADERS": "1", "K1ND_TRUST_RENDER_EDGE_ONLY": "0"}))
        app = runpy.run_path(str(ROOT / "serve.py"), run_name="request_handling_test")
        self.handler, self.forbidden = app["SPAHandler"], app["Forbidden"]

    @staticmethod
    def fixture(headers, read=None):
        raw_headers = Message()
        for name, value in headers:
            raw_headers[name] = value
        return SimpleNamespace(headers=raw_headers, client_address=("192.0.2.8", 41342), close_connection=False,
                               read_photo_bytes=read if read is not None else Mock(return_value=b"{}"))

    def test_request_uses_rightmost_proxy_address_when_render_edge_scope_is_unverified(self):
        caller = self.fixture([("X-Forwarded-For", "192.0.2.20, 203.0.113.11"),
                               ("CF-Connecting-IP", "198.51.100.9"), ("X-Forwarded-Proto", "http, https")])
        self.assertEqual(self.handler.request_client_address(caller), "203.0.113.11")
        self.assertTrue(self.handler.request_is_secure(caller))

    def test_json_reader_accepts_parameters_and_requires_a_bounded_single_length(self):
        caller = self.fixture([("Content-Type", "application/json; charset=utf-8"), ("Content-Length", "2")])
        self.assertEqual(self.handler.read_json(caller), {})
        caller.read_photo_bytes.assert_called_once_with(2)
        for headers in (
            [("Content-Type", "application/json-other"), ("Content-Length", "2")],
            [("Content-Type", "application/json"), ("Content-Length", "1025")],
            [("Content-Type", "application/json"), ("Content-Length", "2"), ("Content-Length", "2")],
            [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked"), ("Content-Length", "2")],
        ):
            with self.subTest(headers=headers):
                caller = self.fixture(headers)
                with self.assertRaises(ValueError):
                    self.handler.read_json(caller, limit=1024)
                self.assertTrue(caller.close_connection)
                caller.read_photo_bytes.assert_not_called()

    def test_json_reader_closes_an_interrupted_read(self):
        caller = self.fixture([("Content-Type", "application/json"), ("Content-Length", "2")],
                              read=Mock(side_effect=TimeoutError))
        with self.assertRaisesRegex(ValueError, "took too long"):
            self.handler.read_json(caller)
        self.assertTrue(caller.close_connection)

    def test_invalid_tokens_close_rejected_requests_without_reading_the_body(self):
        caller = self.fixture([("X-K1ND-CSRF", "é")])
        caller.current_session = lambda: {"csrfToken":"fictional-csrf"}
        with self.assertRaises(self.forbidden):
            self.handler.require_session(caller)
        self.assertTrue(caller.close_connection)
        caller.read_photo_bytes.assert_not_called()


if __name__ == "__main__":
    unittest.main()
