"""Appeal delivery retries against a disposable local server and database only."""
import importlib.util
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server_contract_test import Client, enforcement

ROOT = Path(__file__).resolve().parents[1]


class AppealRetryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        os.environ.update(K1ND_DATA_DIR=cls.temp.name, K1ND_DEMO_PIN="6253", K1ND_SECURE_COOKIES="0")
        spec = importlib.util.spec_from_file_location("appeal_retry_server", ROOT / "serve.py")
        cls.server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.server)

        class QuietHandler(cls.server.SPAHandler):
            def log_message(self, *args):
                pass

        http = cls.server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.base = "http://127.0.0.1:" + str(http.server_port)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(http.shutdown)

    def client(self, user):
        client = Client(self.base)
        self.assertEqual(client.login(user, "6253")[0], 200)
        return client

    def fixture(self, client):
        status, receipt = client.call("/api/moderation/enforce", enforcement("You are an idiot.", "comment"))
        self.assertEqual(status, 200)
        return {
            "appealId": "ap_retry_" + uuid.uuid4().hex,
            "receiptId": receipt["receiptId"], "localEventId": "fictional-retry-event",
            "userId": "u_admin",  # Body identity is deliberately ignored.
            "statement": "Please reconsider this fictional quotation in its original sporting context.",
        }

    def saved(self, appeal_id):
        with self.server.EVIDENCE.connect() as db:
            return dict(db.execute("SELECT * FROM appeals WHERE appeal_id=?", (appeal_id,)).fetchone())

    def test_lost_response_replay_preserves_one_appeal_and_resolution(self):
        owner, admin = self.client("u_trusted"), self.client("u_admin")
        payload = self.fixture(owner)
        self.assertEqual(Client(self.base).call("/api/appeals", payload)[0], 401)
        self.assertEqual(owner.call("/api/appeals", payload, csrf=False)[0], 403)
        status, original = owner.call("/api/appeals", payload)
        self.assertEqual(status, 201)
        self.assertFalse(original["idempotent"])
        before = self.saved(payload["appealId"])
        self.assertEqual(before["user_id"], "u_trusted")

        # Treat the first successful response as lost, then resend the same ID.
        status, retry = owner.call("/api/appeals", payload)
        self.assertEqual(status, 200)
        self.assertTrue(retry["idempotent"])
        self.assertEqual(retry["status"], "pending")
        self.assertEqual(self.saved(payload["appealId"]), before)

        for change in ({"statement": "This changed statement must not replace the saved appeal."},
                       {"localEventId": "different-event"}, {"receiptId": None}):
            self.assertEqual(owner.call("/api/appeals", {**payload, **change})[0], 400)
        other = self.client("u_adult")
        self.assertEqual(other.call("/api/appeals", payload)[0], 403)
        self.assertEqual(other.call("/api/appeals", {**payload, "receiptId": None})[0], 403)
        self.assertEqual(self.saved(payload["appealId"]), before)

        self.assertEqual(admin.call("/api/appeals/adjudicate", {
            "appealId": payload["appealId"], "decision": "upheld", "notes": "Fictional review confirms the original decision.",
        })[0], 200)
        resolved = self.saved(payload["appealId"])
        status, late_receipt = owner.call("/api/appeals", payload)
        self.assertEqual(status, 200)
        self.assertEqual(late_receipt["status"], "upheld")
        self.assertEqual(late_receipt["resolvedAt"], resolved["resolved_at"])
        self.assertEqual(self.saved(payload["appealId"]), resolved)
        with self.server.EVIDENCE.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM appeals WHERE appeal_id=?", (payload["appealId"],)).fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM adjudications WHERE appeal_id=?", (payload["appealId"],)).fetchone()[0], 1)

    def test_seed_reserved_and_concurrent_retry_is_duplicate_safe(self):
        owner = self.client("u_trusted")
        payload = self.fixture(owner)
        self.assertEqual(owner.call("/api/appeals", {**payload, "appealId": "ap1", "receiptId": None})[0], 403)
        self.assertEqual(owner.call("/api/appeals", {**payload, "appealId": ""})[0], 400)
        # Independent store locks share the disposable DB: the SQL transaction
        # must protect against duplicate insertions, not only one Python lock.
        stores = [self.server.EVIDENCE, self.server.EVIDENCE.__class__(ROOT)]
        bound = {**payload, "userId": "u_trusted"}
        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda index: stores[index % 2].record_appeal(bound), range(6)))
        self.assertEqual(sum(not row["idempotent"] for row in results), 1)
        self.assertEqual(len({row["createdAt"] for row in results}), 1)
        self.assertEqual(self.saved(payload["appealId"])["statement"], payload["statement"])


if __name__ == "__main__":
    unittest.main()
