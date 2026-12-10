"""Disposable HTTP photo persistence/binding checks on an ephemeral loopback port.

The image scanner uses deterministic outcomes for the metadata and binding
checks. The independent hosted-media suite runs the actual OCR/classifier.
"""
import base64
import hashlib
import http.client
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request
import zlib

from PIL import Image, TiffImagePlugin

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server_contract_test import Client, enforcement

ROOT = Path(__file__).resolve().parents[1]
MAX_PHOTO_BYTES = 1536 * 1024
CAPTION = "A calm day on the tennis court."


def padded_png(original, size):
    if original[-8:-4] != b"IEND":
        raise AssertionError("Bundled PNG must end with IEND.")
    payload = b"a" * (size - len(original) - 12)
    chunk_type = b"npAD"  # ancillary/private chunk, ignored by image decoders
    chunk = struct.pack("!I", len(payload)) + chunk_type + payload
    chunk += struct.pack("!I", zlib.crc32(chunk_type + payload) & 0xffffffff)
    result = original[:-12] + chunk + original[-12:]
    assert len(result) == size
    return result


def padded_jpeg(original, size):
    if not original.startswith(b"\xff\xd8"):
        raise AssertionError("Bundled JPEG must start with SOI.")
    remaining, segments = size - len(original), []
    while remaining:
        length = min(remaining, 65537)
        if 0 < remaining - length < 4:
            length -= 4 - (remaining - length)
        if length < 4:
            raise AssertionError("Cannot pad this JPEG to the requested size.")
        payload = b"a" * (length - 4)
        segments.append(b"\xff\xfe" + struct.pack("!H", len(payload) + 2) + payload)
        remaining -= length
    result = original[:2] + b"".join(segments) + original[2:]
    assert len(result) == size
    return result


class PhotoPublicationHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="k1nd-photo-http-")
        cls.addClassCleanup(cls.temp.cleanup)
        os.environ.update(K1ND_DATA_DIR=cls.temp.name, K1ND_DEMO_PIN="6253", K1ND_SECURE_COOKIES="0", K1ND_TRUST_PROXY_HEADERS="0")
        spec = importlib.util.spec_from_file_location("photo_publication_server", ROOT / "serve.py")
        cls.server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.server)
        assert cls.server.EVIDENCE.db_path.parent.resolve() == Path(cls.temp.name).resolve()

        class QuietHandler(cls.server.SPAHandler):
            def log_message(self, *args):
                pass

        http = cls.server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.base = "http://127.0.0.1:" + str(http.server_port)
        worker = threading.Thread(target=http.serve_forever, daemon=True)
        worker.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(worker.join)
        cls.addClassCleanup(http.shutdown)
        cls.png = (ROOT / "assets/images/k1nd-world-wordmark.png").read_bytes()
        cls.jpeg = (ROOT / "assets/images/tennis-ball.jpg").read_bytes()

    def setUp(self):
        self.author = Client(self.base)
        status, result = self.author.login("u_trusted", "6253")
        self.assertEqual(status, 200, result)

    def seed_evidence(self, raw, outcome="clean", *, prepared=True):
        digest = hashlib.sha256(raw).hexdigest()
        self.server.EVIDENCE.record_media({
            "sha256":digest, "bytes":len(raw), "width":1, "height":1,
            "ocrTextHash":hashlib.sha256(b"").hexdigest(), "ocrConfidence":1,
            "ocrStatus":"active", "visualProvider":"Deterministic test evidence; scanner not invoked",
            "visualStatus":"active", "classifications":[{"label":"tennis court", "confidence":0.99}],
            "safetySignals":[] if outcome == "clean" else [{"outcome":outcome, "label":"synthetic safety hold"}],
            "serverOutcome":outcome, "serverReason":"Disposable integration fixture evidence",
        }, metadata_prepared=prepared)
        return digest

    def prepare(self, raw, mime):
        request = urllib.request.Request(self.base + "/api/media/analyze", data=raw,
            headers={"Content-Type":mime, "X-K1ND-CSRF":self.author.csrf})
        scanned = []

        def inspect(data):
            scanned.append(data)
            return {"ok":True, "engine":"deterministic scanner fixture", "text":"", "confidence":1,
                    "observations":[], "visualOk":True, "classifications":[{"label":"tennis court", "confidence":.99}]}

        with patch.object(self.server, "HOSTED_MEDIA_ENABLED", True), patch.object(self.server, "analyze_hosted_media", inspect):
            with self.author.opener.open(request, timeout=20) as response:
                self.assertEqual(response.headers["Cache-Control"], "no-store")
                result = json.load(response)
        prepared = base64.b64decode(result["preparedImage"].split(",", 1)[1], validate=True)
        self.assertEqual(scanned, [prepared])
        self.assertEqual(result["sourceSha256"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(result["sha256"], hashlib.sha256(prepared).hexdigest())
        self.assertTrue(self.server.EVIDENCE.get_media(result["sha256"])["metadata_prepared"])
        return prepared, result["sha256"]

    def check(self, digest):
        status, receipt = self.author.call("/api/moderation/enforce", enforcement(CAPTION, mediaSha256=digest))
        self.assertEqual(status, 200, receipt)
        return receipt

    def payload(self, receipt, raw, mime):
        return {"contentType":"post", "text":CAPTION, "receiptId":receipt["receiptId"], "signature":receipt["signature"],
                "metadata":{"sport":"tennis", "imageUrl":"data:" + mime + ";base64," + base64.b64encode(raw).decode(),
                            "imageAlt":"Fictional tennis photo", "photoKey":None, "moderationStatus":"clean"}}

    def totals(self):
        with self.server.EVIDENCE.connect() as db:
            return tuple(db.execute("SELECT COUNT(*) FROM " + name).fetchone()[0] for name in ("publications", "platform_posts"))

    def test_small_and_limit_photos_survive_authoritative_reload_and_second_client(self):
        cases = (("small PNG", self.png, "image/png"), ("small JPEG", self.jpeg, "image/jpeg"),
                 ("limit PNG", padded_png(self.png, MAX_PHOTO_BYTES), "image/png"),
                 ("limit JPEG", padded_jpeg(self.jpeg, MAX_PHOTO_BYTES), "image/jpeg"))
        for label, raw, mime in cases:
            with self.subTest(photo=label, bytes=len(raw)):
                raw, digest = self.prepare(raw, mime)
                receipt = self.check(digest)
                self.assertEqual(receipt["outcome"], "clean")
                payload = self.payload(receipt, raw, mime)
                before = self.totals()
                status, publication = self.author.call("/api/publications/commit", payload)
                self.assertEqual(status, 201, publication)
                post = publication["content"]
                self.assertEqual(post["imageUrl"], payload["metadata"]["imageUrl"])
                self.assertIsNone(post["photoKey"])
                self.assertEqual(self.totals(), tuple(value + 1 for value in before))
                # Two independent cookie jars have no browser state or cached post.
                for fresh in (Client(self.base), Client(self.base)):
                    status, feed = fresh.call("/api/platform/bootstrap")
                    self.assertEqual(status, 200)
                    self.assertFalse(feed["session"]["authenticated"])
                    restored = next(item for item in feed["posts"] if item["id"] == post["id"])
                    self.assertEqual(restored["imageUrl"], payload["metadata"]["imageUrl"])
                    published_bytes = base64.b64decode(restored["imageUrl"].split(",", 1)[1], validate=True)
                    self.assertEqual(hashlib.sha256(published_bytes).hexdigest(), digest)
                reopened = self.server.PlatformStore(ROOT, self.server.EVIDENCE).feed()
                self.assertEqual(next(item for item in reopened["posts"] if item["id"] == post["id"])["imageUrl"], post["imageUrl"])

    def test_gps_and_device_metadata_do_not_get_scanned_or_published(self):
        with Image.new("RGB", (96, 60), "orange") as image, BytesIO() as encoded:
            exif = Image.Exif()
            exif[274] = 6
            exif[271] = "Fictional camera"
            exif[34853] = {1:"N", 2:tuple(TiffImagePlugin.IFDRational(value, 1) for value in (0, 1, 2)),
                           3:"E", 4:tuple(TiffImagePlugin.IFDRational(value, 1) for value in (0, 3, 4))}
            image.save(encoded, "JPEG", exif=exif, comment=b"private source comment")
            original = encoded.getvalue()
        with Image.open(BytesIO(original)) as source:
            self.assertTrue(source.getexif().get_ifd(34853))
        safe, digest = self.prepare(original, "image/jpeg")
        self.assertNotEqual(original, safe)
        with Image.open(BytesIO(safe)) as prepared:
            self.assertEqual(prepared.size, (60, 96))
            self.assertFalse(prepared.getexif())
            self.assertNotIn("comment", prepared.info)
        receipt = self.check(digest)
        status, rejected = self.author.call("/api/publications/commit", self.payload(receipt, original, "image/jpeg"))
        self.assertEqual(status, 400, rejected)
        status, publication = self.author.call("/api/publications/commit", self.payload(receipt, safe, "image/jpeg"))
        self.assertEqual(status, 201, publication)
        _, guest = Client(self.base).call("/api/platform/bootstrap")
        post = next(item for item in guest["posts"] if item["id"] == publication["content"]["id"])
        self.assertEqual(base64.b64decode(post["imageUrl"].split(",", 1)[1]), safe)

    def test_legacy_evidence_cannot_create_a_new_raw_attachment(self):
        raw = self.jpeg + b"private legacy source data"
        receipt = self.check(self.seed_evidence(raw, prepared=False))
        status, rejected = self.author.call("/api/publications/commit", self.payload(receipt, raw, "image/jpeg"))
        self.assertEqual((status, rejected["code"]), (400, "photo_attachment_invalid"))
        self.assertIn("private metadata", rejected["error"])
        receipt = self.check(self.seed_evidence(raw, "review", prepared=False))
        payload = self.payload(receipt, raw, "image/jpeg")
        payload["metadata"].pop("moderationStatus")
        status, rejected = self.author.call("/api/submissions", payload)
        self.assertEqual(status, 400, rejected)
        self.assertIn("private metadata", rejected["error"])

    def test_animated_media_keeps_frames_and_drops_private_file_details(self):
        for container, mime, metadata in (
            ("GIF", "image/gif", {"comment":b"private source comment"}),
            ("WEBP", "image/webp", {"xmp":b"<xmp>private source comment</xmp>"}),
        ):
            with self.subTest(format=container), Image.new("RGBA", (50, 35), "red") as first, \
                    Image.new("RGBA", (50, 35), "blue") as second, BytesIO() as encoded:
                first.save(encoded, container, save_all=True, append_images=[second], loop=2,
                           duration=[100, 230], **metadata)
                safe, _ = self.prepare(encoded.getvalue(), mime)
                self.assertNotIn(b"private source comment", safe)
                with Image.open(BytesIO(safe)) as prepared:
                    self.assertEqual(prepared.n_frames, 2)
                    self.assertEqual(prepared.info["loop"], 2)
                    sizes = []
                    for frame in range(2):
                        prepared.seek(frame)
                        prepared.load()
                        sizes.append(prepared.info["duration"])
                    self.assertEqual(sizes, [100, 230])

    def test_swapped_omitted_or_mislabeled_bytes_fail_before_publication_and_can_retry(self):
        receipt = self.check(self.seed_evidence(self.png))
        valid = self.payload(receipt, self.png, "image/png")
        mutations = (
            self.payload(receipt, self.png + b"changed", "image/png"),
            self.payload(receipt, self.png, "image/jpeg"),
            {**valid, "metadata":{"sport":"tennis"}},
            {**valid, "signature":"not-the-signature"},
        )
        before = self.totals()
        for payload in mutations:
            status, rejected = self.author.call("/api/publications/commit", payload)
            self.assertEqual(status, 400, rejected)
            self.assertEqual(self.totals(), before)
        status, corrected = self.author.call("/api/publications/commit", valid)
        self.assertEqual(status, 201, corrected)
        self.assertEqual(corrected["content"]["imageUrl"], valid["metadata"]["imageUrl"])

    def test_description_rejection_has_a_field_code_and_allows_correction(self):
        receipt = self.check(self.seed_evidence(self.png))
        valid = self.payload(receipt, self.png, "image/png")
        before = self.totals()
        for description in ("x" * 301, "The bench is at ju-fixture@example.invalid"):
            rejected = {**valid, "metadata":{**valid["metadata"], "imageAlt":description}}
            status, body = self.author.call("/api/publications/commit", rejected)
            self.assertEqual((status, body.get("code")), (400, "photo_description_invalid"))
            self.assertEqual(self.totals(), before)
        status, published = self.author.call("/api/publications/commit", valid)
        self.assertEqual(status, 201, published)
        self.assertEqual(published["content"]["imageAlt"], valid["metadata"]["imageAlt"])

    def test_unsafe_unknown_and_review_evidence_cannot_be_forged_clean(self):
        for index, outcome in enumerate(("block", "review", "unknown")):
            with self.subTest(outcome=outcome):
                raw = self.png + bytes([index + 10])
                digest = hashlib.sha256(raw).hexdigest() if outcome == "unknown" else self.seed_evidence(raw, outcome)
                receipt = self.check(digest)
                self.assertNotEqual(receipt["outcome"], "clean")
                before = self.totals()
                status, rejected = self.author.call("/api/publications/commit", self.payload(receipt, raw, "image/png"))
                self.assertEqual(status, 400, rejected)
                self.assertEqual(self.totals(), before)

    def test_media_endpoint_rejects_oversize_or_mismatched_types_without_scanner_changes(self):
        for raw, mime, expected in ((self.png, "image/jpeg", 400), (b"<svg/>", "image/svg+xml", 400)):
            with self.subTest(mime=mime, bytes=len(raw)):
                request = urllib.request.Request(self.base + "/api/media/analyze", data=raw,
                    headers={"Content-Type":mime, "X-K1ND-CSRF":self.author.csrf})
                try:
                    response = self.author.opener.open(request, timeout=10)
                except urllib.error.HTTPError as error:
                    response = error
                self.assertEqual(response.status, expected, json.loads(response.read()))
        # The service rejects an excessive Content-Length before reading a body.
        # Send only the headers so an eager urllib body write cannot mask its 413
        # with a client-side broken pipe after the server closes the connection.
        connection = http.client.HTTPConnection(self.base.removeprefix("http://"), timeout=10)
        try:
            connection.putrequest("POST", "/api/media/analyze")
            connection.putheader("Content-Type", "image/png")
            connection.putheader("Content-Length", str(MAX_PHOTO_BYTES + 1))
            connection.putheader("X-K1ND-CSRF", self.author.csrf)
            connection.putheader("Cookie", "; ".join(cookie.name + "=" + cookie.value for cookie in self.author.jar))
            connection.endheaders()
            response = connection.getresponse()
            self.assertEqual(response.status, 413, json.loads(response.read()))
        finally:
            connection.close()

    def test_animated_png_has_an_actionable_format_error(self):
        with Image.new("RGBA", (24, 24), "red") as first, Image.new("RGBA", (24, 24), "blue") as second, BytesIO() as encoded:
            first.save(encoded, "PNG", save_all=True, append_images=[second], duration=[100, 230])
            request = urllib.request.Request(self.base + "/api/media/analyze", data=encoded.getvalue(),
                headers={"Content-Type":"image/png", "X-K1ND-CSRF":self.author.csrf})
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                self.author.opener.open(request, timeout=10)
        self.assertEqual(rejected.exception.status, 400)
        self.assertIn("Animated PNG photos aren’t supported", json.loads(rejected.exception.read())["error"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
