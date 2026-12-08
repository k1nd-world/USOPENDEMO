"""Exercise lightweight feed discovery with fictional posts on a disposable server."""
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import urlopen

from server_contract_test import Client


class FeedUpdatesHTTPTest(unittest.TestCase):
    def test_updates_exclude_fixtures_and_are_scoped_to_the_signed_in_following_view(self):
        with tempfile.TemporaryDirectory(prefix="k1nd-feed-updates-") as data, patch.dict(os.environ, {
            "K1ND_DATA_DIR": data, "K1ND_SECURE_COOKIES": "0", "K1ND_DEMO_PIN": "6253",
        }):
            root = Path(__file__).resolve().parents[1]
            app = runpy.run_path(str(root / "serve.py"), run_name="feed_updates_http_test")
            with app["PLATFORM"].connect() as db:
                timestamp = "2026-12-08T15:00:00.000001+00:00"
                db.executemany("""INSERT INTO platform_posts
                    (content_id,publication_id,author_id,content,sport,moderation_status,created_at)
                    VALUES (?,?,?,'Fictional test post','tennis',?,?)""", [
                    ("feed-a", "stub-a", "u_fan", "clean", timestamp),
                    ("feed-b", "stub-b", "u_fan", "clean", timestamp),
                    ("feed-c", "stub-c", "u_trusted", "clean", timestamp),
                    ("feed-removed", "stub-removed", "u_fan", "removed", timestamp),
                    ("feed-sample", None, "u_fan", "clean", timestamp),
                ])

            class QuietHandler(app["SPAHandler"]):
                def log_message(self, *_):
                    pass

            with app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    self.check_http(f"http://127.0.0.1:{http.server_port}")
                finally:
                    http.shutdown()
                    thread.join()

    def check_http(self, url):
        visitor, reader = Client(url), Client(url)
        with urlopen(url + "/feed", timeout=5) as shell:
            self.assertEqual(shell.headers["Cache-Control"], "no-cache")
        status, payload = visitor.call("/api/feed/updates?after=feed-a")
        self.assertEqual((status, payload), (200, {"ok": True, "postIds": ["feed-c", "feed-b"], "hasMore": False}))
        self.assertEqual(visitor.call("/api/feed/updates?view=following")[0], 401)
        self.assertEqual(visitor.call("/api/feed/updates?view=people")[0], 400)
        self.assertEqual(reader.login("u_adult", "6253")[0], 200)
        self.assertEqual(reader.call("/api/social/preferences", {"kind": "follow", "targetId": "u_fan", "active": True})[0], 200)
        self.assertEqual(reader.call("/api/social/preferences", {"kind": "follow", "targetId": "u_trusted", "active": False})[0], 200)
        status, payload = reader.call("/api/feed/updates?view=following&after=feed-a", csrf=False)
        self.assertEqual((status, payload), (200, {"ok": True, "postIds": ["feed-b"], "hasMore": False}))
        self.assertEqual(reader.call("/api/platform/bootstrap")[1]["feedCursor"], "feed-c")


if __name__ == "__main__":
    unittest.main()
