"""Check private upload, exact-version review and public display in disposable data."""

import io
import json
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request

from PIL import Image, PngImagePlugin
from pillow_heif import register_heif_opener

from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client


PHOTO = "/api/profile/avatar"
QUEUE = "/api/profile/avatars/review"
DEFAULT = "/assets/images/profile-avatar.svg"
MODERATOR_PASSWORD = "fixture moderator photo review"
MEMBER_PASSWORD = "fixture member photo editing"


def fixture_photo(color, size=(680, 550), image_format="PNG"):
    with Image.new("RGB", size, color) as image, io.BytesIO() as output:
        if image_format == "PNG":
            metadata = PngImagePlugin.PngInfo()
            metadata.add_text("Description", "private fictional test metadata")
            image.save(output, image_format, pnginfo=metadata)
        else:
            image.save(output, image_format)
        return output.getvalue()


class ProfileAvatarHTTPTest(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-avatar-review-test-"))
        self.enterContext(patch.dict(os.environ, {"K1ND_DATA_DIR": temp, "K1ND_DEMO_PIN": "6253",
            "K1ND_SECURE_COOKIES": "0", "K1ND_TRUST_PROXY_HEADERS": "0",
            "K1ND_MODERATOR_PASSWORD": MODERATOR_PASSWORD, "K1ND_OWNER_PROFILE_ID": "member_avatarowner"}))
        root = Path(__file__).resolve().parents[1]
        self.app = runpy.run_path(str(root / "serve.py"), run_name="profile_avatar_http_test")

        class QuietHandler(self.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        server = self.enterContext(self.app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler))
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"
        self.guest, self.staff = Client(self.base), Client(self.base)
        self.assertEqual(self.staff.login("u_admin", MODERATOR_PASSWORD)[0], 200)

    def member(self, handle, *, without_photo=False):
        status, invitation = self.staff.call("/api/profile/invitations", {"accountType": "member"})
        self.assertEqual(status, 201)
        client = InviteForm(self.base)
        status, created = client.call("/api/profile/create", {"invitation": invitation["code"], "handle": handle,
            "password": MEMBER_PASSWORD, "profile": {"displayName": "Photo Fixture"}, "avatar": signup_photo()})
        self.assertEqual(status, 201, created)
        client.csrf = created["csrfToken"]
        self.assertFalse(created["user"]["canPost"])
        if without_photo:
            self.assertEqual(client.call(PHOTO, {"remove": True})[0], 200)
        return client

    def request_binary(self, actor, path, data=None, *, mime="image/png", csrf=True, invitation=None):
        headers = {"Content-Type": mime} if data is not None else {}
        if data is not None and csrf:
            headers["X-K1ND-CSRF"] = actor.csrf
        if invitation is not None:
            headers["X-K1ND-Profile-Form"] = "invitation"
            headers["X-K1ND-Profile-Invitation"] = invitation
        request = Request(self.base + path, data=data, headers=headers)
        try:
            with actor.opener.open(request, timeout=10) as response:
                return response.status, response.headers, response.read()
        except HTTPError as error:
            with error:
                return error.code, error.headers, error.read()

    def avatar(self, actor):
        code, response = actor.call(PHOTO)
        self.assertEqual(code, 200)
        return response

    def image_save(self, actor, color):
        self.assertEqual(self.request_binary(actor, PHOTO, fixture_photo(color))[0], 200)
        return self.avatar(actor)["avatarReview"]

    def public_profile(self, handle):
        code, response = self.guest.call("/api/platform/bootstrap")
        self.assertEqual(code, 200)
        return next(row for row in response["profiles"] if row["handle"] == handle)

    def test_pending_photo_privacy_moderation_stale_decisions_and_removal(self):
        member = self.member("photofixture", without_photo=True)
        owner = self.member("avatarowner", without_photo=True)
        ordinary = self.member("anotherfixture", without_photo=True)
        self.assertEqual(self.avatar(member)["user"]["avatarUrl"], DEFAULT)
        self.assertIsNone(self.avatar(member)["avatarReview"])
        first = self.image_save(member, "red")
        self.assertEqual(first["status"], "pending")
        self.assertEqual(self.public_profile("photofixture")["avatarUrl"], DEFAULT)
        version = first["id"]
        pending, public = first["previewUrl"], f"/api/profile/avatars/{version}.jpg"
        self.assertEqual(self.request_binary(self.guest, pending)[0], 401)
        self.assertEqual(self.request_binary(ordinary, pending)[0], 404)
        self.assertEqual(self.request_binary(owner, pending)[0], 404)
        self.assertEqual(self.request_binary(member, public)[0], 404)
        self.assertEqual(self.guest.call(QUEUE)[0], 401)
        self.assertEqual(ordinary.call(QUEUE)[0], 403)
        self.assertEqual(owner.call(QUEUE)[0], 403)
        self.assertEqual(self.staff.call(QUEUE)[0], 200)
        status, headers, jpeg = self.request_binary(member, pending)
        self.assertEqual((status, headers.get_content_type(), headers["Cache-Control"]), (200, "image/jpeg", "no-store"))
        with Image.open(io.BytesIO(jpeg)) as image:
            self.assertEqual(image.size, (512, 512))
            self.assertFalse(image.getexif())
            self.assertNotIn(b"private fictional test metadata", jpeg)

        second = self.image_save(member, "blue")
        self.assertNotEqual(second["id"], version)
        self.assertEqual(self.request_binary(member, pending)[0], 404)
        self.assertEqual(self.staff.call(QUEUE, {"id": version, "decision": "approve"})[0], 409)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": MODERATOR_PASSWORD})[0], 200)
        self.assertEqual(owner.call("/api/evidence/summary")[0], 403)
        code, queue = owner.call(QUEUE)
        self.assertEqual(code, 200)
        self.assertEqual([row["id"] for row in queue["avatars"]], [second["id"]])
        self.assertEqual(self.request_binary(owner, second["previewUrl"])[0], 200)
        self.assertEqual(owner.call(QUEUE, {"id": second["id"], "decision": "approve"}, csrf=False)[0], 403)
        self.assertEqual(member.call("/api/profile/save", {"displayName": "Rally Fixture", "bio": "Tennis watcher"})[0], 200)
        code, resolved = owner.call(QUEUE, {"id": second["id"], "decision": "approve"})
        self.assertEqual((code, resolved["decision"]["status"]), (200, "approved"))
        active = self.public_profile("photofixture")
        self.assertEqual(active["displayName"], "Rally Fixture")
        self.assertNotIn("avatarReview", active)
        self.assertEqual(self.request_binary(self.guest, active["avatarUrl"])[0], 200)
        self.assertEqual(self.request_binary(member, second["previewUrl"])[0], 404)
        fresh = Client(self.base)
        self.assertEqual(fresh.login("member_photofixture", MEMBER_PASSWORD)[0], 200)
        self.assertEqual(self.avatar(fresh)["avatarReview"]["status"], "approved")

        third = self.image_save(fresh, "green")
        self.assertEqual(self.staff.call(QUEUE, {"id": third["id"], "decision": "reject"})[0], 200)
        rejected = self.avatar(member)
        self.assertEqual(rejected["avatarReview"]["status"], "rejected")
        self.assertIsNone(rejected["avatarReview"]["previewUrl"])
        self.assertEqual(rejected["user"]["avatarUrl"], active["avatarUrl"])
        self.assertEqual(owner.call("/api/owner/lock", {})[0], 200)
        self.assertEqual(owner.call(QUEUE)[0], 403)

        latest = self.image_save(fresh, "yellow")
        code, removed = member.call(PHOTO, {"remove": True})
        self.assertEqual((code, removed["user"]["avatarUrl"], removed["avatarReview"]), (200, DEFAULT, None))
        self.assertEqual(self.request_binary(self.guest, active["avatarUrl"])[0], 404)
        self.assertEqual(self.request_binary(fresh, latest["previewUrl"])[0], 404)
        self.assertEqual(self.staff.call(QUEUE, {"id": latest["id"], "decision": "approve"})[0], 409)

    def test_photo_requires_a_personal_cookie_csrf_and_valid_image(self):
        member = self.member("photofixture", without_photo=True)
        image = fixture_photo("grey")
        self.assertEqual(self.guest.call(PHOTO)[0], 401)
        self.assertEqual(self.request_binary(self.staff, PHOTO, image)[0], 403)
        self.assertEqual(self.request_binary(member, PHOTO, image, csrf=False)[0], 403)
        self.assertEqual(self.request_binary(member, PHOTO, b"<svg></svg>", mime="image/svg+xml")[0], 415)
        self.assertEqual(self.request_binary(member, PHOTO, image[:32])[0], 400)
        self.assertEqual(self.request_binary(member, PHOTO, fixture_photo("red", (2049, 3)))[0], 400)
        self.assertEqual(member.call(PHOTO, {"remove": True, "userId": "member_someone"})[0], 400)
        self.assertIsNone(self.avatar(member)["avatarReview"])

        register_heif_opener()
        heic = fixture_photo("blue", image_format="HEIF")
        self.assertEqual(self.request_binary(member, "/api/media/prepare-heic", heic, mime="image/heic")[0], 403)
        status, headers, jpeg = self.request_binary(member, PHOTO + "/prepare-heic", heic, mime="image/heic")
        self.assertEqual((status, headers.get_content_type()), (200, "image/jpeg"))
        self.assertEqual(self.request_binary(member, PHOTO, jpeg, mime="image/jpeg")[0], 200)
        self.assertEqual(self.avatar(member)["avatarReview"]["status"], "pending")

    def test_signup_heic_is_prepared_with_invite_and_reviewed_privately(self):
        other = self.member("existingfixture")
        existing_review = self.avatar(other)["avatarReview"]
        self.assertEqual(self.staff.call(QUEUE, {"id": existing_review["id"], "decision": "approve"})[0], 200)
        existing_avatar = self.avatar(other)

        status, invitation = self.staff.call("/api/profile/invitations", {"accountType": "member"})
        self.assertEqual(status, 201)
        code = invitation["code"]
        register_heif_opener()
        heic = fixture_photo("blue", (1100, 700), image_format="HEIF")
        prepare = PHOTO + "/prepare-heic"
        self.assertEqual(self.request_binary(self.guest, prepare, heic, mime="image/heic")[0], 401)
        status, _, problem = self.request_binary(self.guest, prepare, heic, mime="image/heic", invitation="invalid")
        self.assertEqual((status, json.loads(problem)["code"]), (403, "signup_invitation"))
        status, headers, jpeg = self.request_binary(self.guest, prepare, heic, mime="image/heic", invitation=code)
        self.assertEqual((status, headers.get_content_type()), (200, "image/jpeg"))
        self.assertFalse(self.guest.call("/api/auth/session")[1]["authenticated"])
        self.assertEqual(self.staff.call(QUEUE)[1]["avatars"], [])

        signup = InviteForm(self.base)
        status, created = signup.call("/api/profile/create", {
            "invitation": code, "handle": "newphotofixture", "password": MEMBER_PASSWORD,
            "profile": {"displayName": "New Photo Fixture"}, "avatar": signup_photo(jpeg),
        })
        self.assertEqual(status, 201, created)
        review = created["avatarReview"]
        self.assertEqual((review["status"], self.public_profile("newphotofixture")["avatarUrl"]), ("pending", DEFAULT))
        self.assertNotIn("avatarReview", self.public_profile("newphotofixture"))
        self.assertEqual(self.avatar(signup)["avatarReview"], review)
        self.assertEqual(self.request_binary(self.guest, review["previewUrl"])[0], 401)
        self.assertEqual(self.request_binary(other, review["previewUrl"])[0], 404)
        status, headers, preview = self.request_binary(signup, review["previewUrl"])
        self.assertEqual((status, headers.get_content_type(), headers["Cache-Control"]), (200, "image/jpeg", "no-store"))
        with Image.open(io.BytesIO(preview)) as image:
            self.assertEqual(image.size, (512, 512))
            self.assertFalse(image.getexif())
        self.assertEqual(self.request_binary(self.guest, prepare, heic, mime="image/heic", invitation=code)[0], 403)

        self.assertEqual(self.staff.call(QUEUE, {"id": review["id"], "decision": "approve"})[0], 200)
        active = self.public_profile("newphotofixture")["avatarUrl"]
        self.assertEqual(self.request_binary(self.guest, active)[0], 200)
        self.assertEqual(self.request_binary(signup, review["previewUrl"])[0], 404)
        self.assertEqual(self.avatar(other), existing_avatar)


if __name__ == "__main__":
    unittest.main(verbosity=2)
