"""Exercise hosted image scanning and signed publication end to end on loopback."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from server_contract_test import Client, enforcement


ROOT = Path(__file__).resolve().parents[1]
CAPTION = "A calm day on the tennis court."


class HostedMediaHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        data = tempfile.TemporaryDirectory(prefix="k1nd-hosted-media-http-")
        cls.addClassCleanup(data.cleanup)
        env = patch.dict(os.environ, {"K1ND_DATA_DIR": data.name, "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
                                      "K1ND_TRUST_PROXY_HEADERS": "0", "K1ND_MEDIA_MODEL_DIR": str(ROOT / "assets/server/media_models")})
        env.start()
        cls.addClassCleanup(env.stop)
        spec = importlib.util.spec_from_file_location("hosted_media_http_preview", ROOT / "serve.py")
        app = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(app)

        class QuietHandler(app.SPAHandler):
            def log_message(self, *_):
                pass

        server = app.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.base = f"http://127.0.0.1:{server.server_port}"
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(worker.join)
        cls.addClassCleanup(server.shutdown)

    def setUp(self):
        self.author = Client(self.base)
        status, login = self.author.login("u_trusted", "6253")
        self.assertEqual(status, 200, login)

    def scan(self, path, mime):
        raw = (ROOT / path).read_bytes()
        request = Request(self.base + "/api/media/analyze", data=raw,
                          headers={"Content-Type": mime, "X-K1ND-CSRF": self.author.csrf})
        with self.author.opener.open(request, timeout=20) as response:
            self.assertEqual(response.status, 200)
            result = json.load(response)
        self.assertEqual(result["sourceSha256"], hashlib.sha256(raw).hexdigest())
        canonical = base64.b64decode(result["preparedImage"].split(",", 1)[1], validate=True)
        self.assertEqual(result["sha256"], hashlib.sha256(canonical).hexdigest())
        self.assertTrue(result["ocr"]["ok"], result)
        self.assertIn("Tesseract", result["ocr"]["engine"])
        self.assertEqual(result["visualClassifier"]["status"], "active")
        return result

    def test_cleared_photo_publishes_and_a_fresh_guest_sees_the_photo(self):
        result = self.scan("assets/images/clay-lines.jpg", "image/jpeg")
        self.assertEqual(result["serverMediaDecision"]["outcome"], "clean")
        status, receipt = self.author.call("/api/moderation/enforce", enforcement(CAPTION, mediaSha256=result["sha256"]))
        self.assertEqual(status, 200, receipt)
        self.assertEqual(receipt["outcome"], "clean")
        self.assertTrue(receipt["mediaDecision"]["scanAvailable"])
        url = result["preparedImage"]
        status, post = self.author.call("/api/publications/commit", {"text": CAPTION, "contentType": "post",
            "receiptId": receipt["receiptId"], "signature": receipt["signature"],
            "metadata": {"imageUrl": url, "imageAlt": "White lines on an orange clay court", "sport": "tennis"}})
        self.assertEqual(status, 201, post.get("error"))
        status, guest = Client(self.base).call("/api/platform/bootstrap")
        self.assertEqual(status, 200)
        published = next(item for item in guest["posts"] if item["id"] == post["content"]["id"])
        self.assertEqual(published["imageUrl"], url)
        self.assertEqual(published["imageAlt"], "White lines on an orange clay court")

    def test_embedded_threat_never_gets_a_clean_photo_receipt(self):
        result = self.scan("assets/images/media-challenges/threat-text.png", "image/png")
        self.assertEqual(result["serverMediaDecision"]["outcome"], "block")
        status, receipt = self.author.call("/api/moderation/enforce", enforcement(CAPTION, mediaSha256=result["sha256"]))
        self.assertEqual(status, 200, receipt)
        self.assertEqual(receipt["outcome"], "block")

    def test_weights_are_private(self):
        with self.assertRaises(HTTPError) as error:
            urlopen(self.base + "/assets/server/media_models/image-safety-classifier-xs.onnx", timeout=10)
        self.assertIn(error.exception.code, (403, 404))


if __name__ == "__main__":
    unittest.main()
