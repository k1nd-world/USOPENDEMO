"""Exercise the hosted log boundary with fictional requests on loopback."""

from contextlib import redirect_stderr
from http.client import HTTPConnection, RemoteDisconnected
from io import StringIO
import os
from pathlib import Path
import runpy
from threading import Thread
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]


class RequestLogPrivacyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        directory = cls.enterClassContext(TemporaryDirectory(prefix="k1nd-private-log-test-"))
        cls.enterClassContext(patch.dict(os.environ, {
            "K1ND_DATA_DIR": directory, "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
            "K1ND_SAFETY_SMTP_HOST": "", "K1ND_TRUST_PROXY_HEADERS": "true",
        }))
        cls.app = runpy.run_path(str(ROOT / "serve.py"), run_name="isolated_request_log_privacy")

    def setUp(self):
        class FixtureHandler(self.app["SPAHandler"]):
            def do_GET(self):
                if self.path == "/fixture-handler-error":
                    raise RuntimeError("fictional-private-worker-detail")
                return super().do_GET()

        self.output = self.enterContext(redirect_stderr(StringIO()))
        server = self.enterContext(self.app["K1NDHTTPServer"](("127.0.0.1", 0), FixtureHandler))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.port = server.server_port

    def request(self, method, path):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request(method, path, headers={"X-Forwarded-For": "198.51.100.77",
                                                       "Cookie": "k1nd_session=fictional-private-cookie"})
            with connection.getresponse() as response:
                response.read()
                return response.status
        finally:
            connection.close()

    def test_standard_requests_only_emit_known_fields(self):
        self.assertEqual(self.request("GET", "/api/health?marker=fictional-health-query"), 200)
        self.assertEqual(self.request("GET", "/api/audience-arena/public?code=fictional-room-pass"), 200)
        self.assertEqual(self.request("GET", "/api/fictional-path-value/missing.json"), 404)
        self.assertEqual(self.request("GET", "/u/fictional-profile-handle?case=fictional-case-reference"), 200)
        self.assertEqual(self.request("HEAD", "/assets/js/app.js?marker=fictional-static-query"), 200)
        log = self.output.getvalue()
        for event in ("GET area=health status=200", "GET area=audience-arena status=200",
                      "GET area=api status=404", "GET area=page status=200", "HEAD area=asset status=200"):
            self.assertIn("http_request method=" + event, log)
        for private in ("fictional-", "127.0.0.1", "198.51.100.77", "k1nd_session", "app.js"):
            self.assertNotIn(private, log)

    def test_parser_and_worker_errors_omit_untrusted_content(self):
        status = self.request("FICTIONALPRIVATEVERB", "/fictional-target?marker=fictional-query")
        self.assertEqual(status, 501)
        with self.assertRaises(RemoteDisconnected):
            self.request("GET", "/fixture-handler-error")
        log = self.output.getvalue()
        self.assertIn("http_request method=OTHER area=page status=501", log)
        self.assertIn("http_worker_error type=RuntimeError", log)
        for private in ("FICTIONALPRIVATEVERB", "fictional-", "127.0.0.1", "198.51.100.77"):
            self.assertNotIn(private, log)
