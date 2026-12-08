"""Exercise the preview profile HTTP flow using only a fresh local database."""
import base64
import importlib.util
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server_contract_test import Client
from issue_profile_invite import issue

ROOT = Path(__file__).resolve().parents[1]
PASSWORD = "a fictional tennis tester password"


def signup_jpeg():
    with Image.new("RGB", (48, 48), "navy") as image, io.BytesIO() as output:
        image.save(output, "JPEG")
        return output.getvalue()


def signup_photo(jpeg=None):
    data = signup_jpeg() if jpeg is None else jpeg
    return {"type": "image/jpeg", "data": base64.b64encode(data).decode("ascii")}


class InviteForm(Client):
    def __init__(self, base):
        super().__init__(base)
        self.opener.addheaders.append(("X-K1ND-Profile-Form", "invitation"))


class PersonalProfileTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        os.environ.update(K1ND_DATA_DIR=cls.temp.name, K1ND_DEMO_PIN="6253", K1ND_SECURE_COOKIES="0")
        spec = importlib.util.spec_from_file_location("preview_server", ROOT / "serve.py")
        server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(server)
        cls.server = server
        class QuietHandler(server.SPAHandler):
            def log_message(self, *args):
                pass
        http = server.ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.base = "http://127.0.0.1:" + str(http.server_port)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(http.shutdown)

    def test_profile_lifecycle_and_boundaries(self):
        anon, invited = Client(self.base), Client(self.base)
        create, save = "/api/profile/create", "/api/profile/save"
        fields = {"displayName": "River Fan", "bio": "Club tennis on Saturdays."}
        code = issue(self.server.EVIDENCE.db_path)
        registration = {"handle": "RallyRiver", "password": PASSWORD, "profile": fields,
                        "invitation": code, "avatar": signup_photo()}
        self.assertEqual(anon.call(create, registration)[0], 403)
        _, shared = invited.login("u_fan", "6253")
        self.assertEqual(invited.call(save, fields)[0], 403)
        self.assertEqual(invited.call(create, {**registration, "invitation":"invalid"})[0], 403)
        self.assertEqual(invited.call(create, registration, csrf=False)[0], 403)
        self.assertEqual(invited.call(create, {**registration, "role": "admin"})[0], 400)
        self.assertEqual(invited.call(create, {**registration, "handle": "amirahassan"})[0], 400)
        self.assertEqual(invited.call(create, {**registration, "profile": {**fields, "bio": "I think she looks like a man"}})[0], 400)
        status, invalid_emoji = invited.call(create, {**registration, "profile": {**fields, "bio": "Club tennis 🙈"}})
        self.assertEqual((status, invalid_emoji.get("code")), (400, "unsupported_emoji"))
        original_cookie = next(iter(invited.jar)).value
        status, result = invited.call(create, registration)
        self.assertEqual(status, 201, result)
        self.assertNotEqual(invited.csrf, result["csrfToken"])
        invited.csrf = result["csrfToken"]
        user = result["user"]
        self.assertTrue(user["personalProfile"])
        self.assertEqual((user["role"], user["verificationStatus"], user["canPost"]), ("observer", "unverified", False))
        self.assertIsNone(self.server.PLATFORM.session(original_cookie))
        self.assertEqual(invited.call(create, registration)[0], 403)
        self.assertEqual(invited.call("/api/moderation/enforce", {"contentType":"post", "text":"A great rally."})[0], 403)
        self.assertEqual(invited.call("/api/moderation/enforce", {"contentType":"comment", "text":"A great rally."})[0], 403)
        self.assertEqual(invited.call("/api/cases")[0], 403)
        self.assertEqual(invited.call(save, fields, csrf=False)[0], 403)
        self.assertEqual(invited.call(save, {**fields, "id":"u_fan"})[0], 400)
        self.assertEqual(invited.call(save, {**fields, "canPost":True})[0], 400)
        self.assertEqual(invited.call(save, {**fields, "bio":"I think she looks like a man"})[0], 400)
        status, invalid_emoji = invited.call(save, {**fields, "displayName": "River 🐵"})
        self.assertEqual((status, invalid_emoji.get("code")), (400, "unsupported_emoji"))
        self.assertEqual(invited.call("/api/auth/session")[1]["user"]["bio"], fields["bio"])
        edited = {**fields, "bio":"Racket stringer and doubles fan 🎾.", "favouriteSport":"Tennis"}
        status, saved = invited.call(save, edited)
        self.assertEqual((status, saved["user"]["bio"]), (200, edited["bio"]))
        catalog = anon.call("/api/platform/bootstrap")[1]["profiles"]
        public = next(p for p in catalog if p["id"] == user["id"])
        self.assertEqual(public["bio"], edited["bio"])
        self.assertFalse({"password", "pin_hash", "pin_salt", "csrfToken"} & public.keys())
        self.assertEqual(next(p for p in catalog if p["id"] == "u_fan"), shared["user"])
        self.assertEqual(invited.call("/api/auth/logout", {})[0], 200)
        self.assertFalse(invited.call("/api/auth/session")[1]["authenticated"])
        self.assertEqual(invited.login(user["id"], "incorrect")[0], 403)
        other_device = Client(self.base)
        self.assertEqual(other_device.login(user["id"], PASSWORD)[1]["user"], saved["user"])
        fresh = self.server.PlatformStore(ROOT, self.server.EVIDENCE)
        self.assertEqual(fresh.get_user(user["id"]), saved["user"])
        another = Client(self.base)
        another.login("u_adult", "6253")
        self.assertEqual(another.call(create, registration)[0], 403)

    def test_signup_rejects_bad_photos_without_consuming_the_invitation(self):
        create = "/api/profile/create"
        form = InviteForm(self.base)
        database = self.server.EVIDENCE.db_path
        code = issue(database)
        registration = {"handle": "SignupPhotoRetry", "password": PASSWORD,
                        "profile": {"displayName": "Fictional Photo Retry"}, "invitation": code}
        valid_avatar = signup_photo()
        bad_photos = {
            "missing": {},
            "empty": {"avatar": {"type": "image/jpeg", "data": ""}},
            "bad encoding": {"avatar": {"type": "image/jpeg", "data": "not-base64"}},
            "wrong type": {"avatar": {**valid_avatar, "type": "image/png"}},
            "corrupt JPEG": {"avatar": {**valid_avatar, "data": valid_avatar["data"][:24]}},
        }
        for name, extra in bad_photos.items():
            with self.subTest(name=name):
                status, payload = form.call(create, {**registration, **extra})
                self.assertEqual((status, payload.get("code")), (400, "signup_photo"), payload)
                self.assertIsNone(self.server.PLATFORM.get_user("member_signupphotoretry"))
                self.assertFalse(form.call("/api/auth/session")[1]["authenticated"])
        status, result = form.call(create, {**registration, "avatar": valid_avatar})
        self.assertEqual(status, 201, result)
        self.assertEqual(result["avatarReview"]["status"], "pending")
        self.assertEqual(InviteForm(self.base).call(create, {
            **registration, "handle": "SignupPhotoOther", "avatar": valid_avatar,
        })[0], 403)

    def test_signup_rolls_back_when_avatar_cannot_be_saved(self):
        create = "/api/profile/create"
        preview = Client(self.base)
        self.assertEqual(preview.login("u_fan", "6253")[0], 200)
        user_id = "member_signupphotorollback"
        code = issue(self.server.EVIDENCE.db_path)
        registration = {"handle": "SignupPhotoRollback", "password": PASSWORD,
                        "profile": {"displayName": "Fictional Signup Rollback"}, "invitation": code,
                        "avatar": signup_photo()}
        with self.server.PLATFORM.connect() as db:
            db.executescript("""
                CREATE TRIGGER test_signup_avatar_storage_failure
                BEFORE INSERT ON profile_avatar_reviews
                WHEN NEW.user_id = 'member_signupphotorollback'
                BEGIN
                    SELECT RAISE(ABORT, 'fictional avatar storage failure');
                END;
            """)
        try:
            self.assertEqual(preview.call(create, registration)[0], 500)
            self.assertIsNone(self.server.PLATFORM.get_user(user_id))
            self.assertEqual(preview.call("/api/auth/session")[1]["user"]["id"], "u_fan")
        finally:
            with self.server.PLATFORM.connect() as db:
                db.execute("DROP TRIGGER test_signup_avatar_storage_failure")
        status, retry = preview.call(create, registration)
        self.assertEqual(status, 201, retry)
        self.assertEqual((retry["user"]["id"], retry["avatarReview"]["status"]), (user_id, "pending"))

    def test_individual_invitation_expiry_and_competing_guest_requests(self):
        database = self.server.EVIDENCE.db_path
        form = InviteForm(self.base)
        expired, current = issue(database), issue(database)
        with self.server.PLATFORM.connect() as db:
            db.execute("UPDATE profile_invitations SET expires_at=? WHERE token_hash=?",
                       ("2000-01-01T00:00:00+00:00", hashlib.sha256(expired.encode()).hexdigest()))
            self.assertIsNone(db.execute("SELECT token_hash FROM profile_invitations WHERE token_hash=?", (current,)).fetchone())
        fields = {"displayName":"Fictional Visitor","bio":""}
        payload = {"handle":"Quickserve", "password":PASSWORD, "profile":fields,
                   "invitation":expired, "avatar":signup_photo()}
        status, problem = form.call("/api/profile/create", payload)
        self.assertEqual((status, problem.get("code")), (403, "signup_invitation"))
        payload["invitation"] = current
        def redeem(handle):
            return InviteForm(self.base).call("/api/profile/create", {**payload, "handle":handle})
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(redeem, ("Quickserveone", "Quickservetwo")))
        statuses = sorted(status for status, _ in results)
        self.assertIn(statuses, ([201, 403], [201, 503]))
        added = next(data["user"] for status, data in results if status == 201)
        self.assertEqual(added["bio"], "")
        self.assertEqual(Client(self.base).login(added["id"], PASSWORD)[1]["user"], added)
        status, problem = redeem("Quickservethree")
        self.assertEqual((status, problem.get("code")), (403, "signup_invitation"))
        reserved = issue(database)
        self.assertEqual(form.call("/api/profile/create", {**payload, "invitation":reserved, "handle":added["handle"]})[0], 400)
        self.assertEqual(form.call("/api/profile/create", {**payload, "invitation":reserved, "handle":"Freecourt"})[0], 201)

    def test_signing_out_and_in_on_the_same_connection(self):
        connection = http.client.HTTPConnection(urlsplit(self.base).netloc, timeout=5)
        self.addCleanup(connection.close)

        def post(path, body, **headers):
            connection.request("POST", path, body=json.dumps(body),
                               headers={"Content-Type": "application/json", **headers})
            response = connection.getresponse()
            return response.status, response.headers, response.read()

        status, headers, body = post("/api/auth/login", {"userId": "u_trusted", "pin": "6253"})
        self.assertEqual(status, 200)
        original_connection = connection.sock
        status, _, _ = post("/api/auth/logout", {},
                            Cookie=headers["Set-Cookie"].split(";", 1)[0],
                            **{"X-K1ND-CSRF": json.loads(body)["csrfToken"]})
        self.assertEqual(status, 200)
        self.assertIs(connection.sock, original_connection)
        status, _, body = post("/api/auth/login", {"userId": "u_fan", "pin": "6253"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["user"]["id"], "u_fan")


if __name__ == "__main__":
    unittest.main()
