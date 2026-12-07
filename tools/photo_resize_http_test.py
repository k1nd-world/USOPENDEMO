"""Exercise photo preparation with the pinned decoder and a disposable server."""

import http.client
import io
import os
from pathlib import Path
import runpy
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request

from PIL import Image, ImageDraw
from pillow_heif import register_heif_opener

from server_contract_test import Client


ROUTE = "/api/media/prepare-heic"
ATTACHMENT_LIMIT = 1536 * 1024


class PhotoResizeHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = cls.enterClassContext(tempfile.TemporaryDirectory(prefix="k1nd-photo-resize-"))
        cls.enterClassContext(patch.dict(os.environ, {"K1ND_DATA_DIR": temp, "K1ND_DEMO_PIN": "6253",
            "K1ND_SECURE_COOKIES": "0", "K1ND_TRUST_PROXY_HEADERS": "0"}))
        root = Path(__file__).resolve().parents[1]
        cls.app = runpy.run_path(str(root / "serve.py"), run_name="photo_resize_http_test")

        class QuietHandler(cls.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        server = cls.enterClassContext(cls.app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler))
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        cls.addClassCleanup(worker.join)
        cls.addClassCleanup(server.shutdown)
        cls.base = f"http://127.0.0.1:{server.server_port}"

        register_heif_opener()
        with Image.new("RGB", (2400, 1800), "red") as photo:
            ImageDraw.Draw(photo).rectangle((1200, 0, 2399, 1799), "blue")
            exif = Image.Exif()
            exif[274] = 6
            exif[270] = "Fixture private image metadata"
            with io.BytesIO() as heic:
                photo.save(heic, "HEIF", exif=exif.tobytes())
                padding = ATTACHMENT_LIMIT + 1024 - heic.tell()
                heic.write(struct.pack("!I4s", padding, b"free") + bytes(padding - 8))
                cls.original = heic.getvalue()

    def setUp(self):
        self.publisher = Client(self.base)
        self.assertEqual(self.publisher.login("u_trusted", "6253")[0], 200)

    def request(self, client, data, *, mime="image/heic", csrf=True):
        headers = {"Content-Type": mime}
        if csrf:
            headers["X-K1ND-CSRF"] = client.csrf
        request = Request(self.base + ROUTE, data=data, headers=headers)
        try:
            with client.opener.open(request, timeout=10) as response:
                return response.status, response.headers, response.read()
        except HTTPError as error:
            with error:
                return error.code, error.headers, error.read()

    def totals(self):
        with self.app["EVIDENCE"].connect() as db:
            return tuple(db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0]
                         for name in ("media_evidence", "platform_posts"))

    def test_resized_primary_is_upright_private_and_not_published(self):
        before = self.totals()
        self.assertGreater(len(self.original), ATTACHMENT_LIMIT)
        status, headers, jpeg = self.request(self.publisher, self.original, mime="image/heif")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "image/jpeg")
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertLessEqual(len(jpeg), ATTACHMENT_LIMIT)
        with Image.open(io.BytesIO(jpeg)) as resized:
            self.assertEqual(resized.size, (1440, 1920))
            self.assertFalse(resized.getexif())
            self.assertGreater(resized.getpixel((720, 300))[0], 180)  # red now on top
            self.assertGreater(resized.getpixel((720, 1500))[2], 180)  # blue on bottom
        self.assertEqual(self.totals(), before)

    def test_guest_nonpublisher_csrf_and_invalid_images_rejected(self):
        nonpublisher = Client(self.base)
        self.assertEqual(nonpublisher.login("u_adult", "6253")[0], 200)
        for expected, client, csrf, mime in ((401, Client(self.base), False, "image/heic"),
                (403, nonpublisher, True, "image/heic"), (403, self.publisher, False, "image/heic"),
                (415, self.publisher, True, "image/jpeg"), (400, self.publisher, True, "image/heic")):
            with self.subTest(status=expected):
                self.assertEqual(self.request(client, b"not a HEIC", mime=mime, csrf=csrf)[0], expected)

    def test_busy_and_oversize_return_before_reading_body(self):
        slot = self.app["PHOTO_PREPARATION_SLOT"]
        with slot:
            status, headers, _ = self.request(self.publisher, b"this will not be decoded")
            self.assertEqual(status, 503)
            self.assertEqual(headers["Retry-After"], "2")
        host = self.base.removeprefix("http://")
        connection = http.client.HTTPConnection(host, timeout=5)
        try:
            connection.putrequest("POST", ROUTE)
            connection.putheader("Content-Type", "image/heic")
            connection.putheader("Content-Length", str(self.app["MAX_HEIC_BYTES"] + 1))
            connection.putheader("X-K1ND-CSRF", self.publisher.csrf)
            connection.putheader("Cookie", "; ".join(f"{cookie.name}={cookie.value}" for cookie in self.publisher.jar))
            connection.endheaders()
            with connection.getresponse() as response:
                self.assertEqual(response.status, 413)
        finally:
            connection.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
