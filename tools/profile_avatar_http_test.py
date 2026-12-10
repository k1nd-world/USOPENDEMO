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
from uuid import uuid4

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

    def request_binary(self, actor, path, data=None, *, mime="image/png", csrf=True, invitation=None, safety=False):
        headers = {"Content-Type": mime} if data is not None else {}
        if data is not None and csrf:
            headers["X-K1ND-CSRF"] = actor.csrf
        if invitation is not None:
            headers["X-K1ND-Profile-Form"] = "invitation"
            headers["X-K1ND-Profile-Invitation"] = invitation
        if safety:
            headers["X-K1ND-Safety-Form"] = "public"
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

    def safety_request(self, actor, operation, payload):
        status, _, body = self.request_binary(actor, "/api/safety/" + operation, json.dumps(payload).encode(),
                                              mime="application/json", safety=True)
        return status, json.loads(body)

    def report_photo(self, reporter, url, details):
        ref = str(uuid4())
        status, result = self.safety_request(reporter, "submit", {
            "reference": ref, "kind": "intimate-image", "link": url, "details": details,
            "contact": "fictional-private-reporter@example.invalid", "standing": "depicted", "goodFaith": True,
        })
        self.assertEqual(status, 201, result)
        self.assertEqual(set(result["request"]), {"kind", "status", "createdAt", "updatedAt", "reply"})
        status, inbox = self.staff.call("/api/safety/inbox")
        self.assertEqual(status, 200, inbox)
        return ref, next(row for row in inbox["rows"] if row["details"] == details)

    def test_staff_removes_only_the_reported_public_photo_and_keeps_pending_replacement(self):
        member = self.member("portraitfixture", without_photo=True)
        reporter = self.member("captainfixture", without_photo=True)
        approved = self.image_save(member, "navy")
        self.assertEqual(self.staff.call(QUEUE, {"id": approved["id"], "decision": "approve"})[0], 200)
        old_url = self.public_profile("portraitfixture")["avatarUrl"]
        replacement = self.image_save(member, "green")
        ref, row = self.report_photo(reporter, old_url, "Fictional sport portrait safety-report fixture.")
        self.assertEqual((row["target"]["type"], row["canRemove"], row["canHold"], row["held"]),
                         ("avatar", True, False, False))
        self.assertTrue(row["due_at"])
        status, headers, _ = self.request_binary(self.guest, old_url)
        self.assertEqual((status, headers["Cache-Control"]), (200, "no-store"))
        self.assertIn(old_url, reporter.call("/api/platform/bootstrap")[1]["mySafetyHidden"])
        self.assertNotIn(old_url, member.call("/api/platform/bootstrap")[1]["mySafetyHidden"])

        resolve = "/api/safety/resolve"
        decision = {"id": row["id"], "status": "remove", "reply": "We reviewed and removed the reported profile photo."}
        self.assertEqual(self.guest.call(resolve, decision)[0], 401)
        self.assertEqual(reporter.call(resolve, decision)[0], 403)
        self.assertEqual(self.staff.call(resolve, decision, csrf=False)[0], 403)
        self.assertEqual(self.staff.call(resolve, {"id": row["id"], "status": "hold"})[0], 400)
        self.assertEqual(self.request_binary(self.guest, old_url)[0], 200)
        self.assertEqual(self.staff.call(resolve, decision)[0], 200)
        self.assertEqual(self.staff.call(resolve, decision)[0], 200)
        self.assertEqual(self.request_binary(self.guest, old_url)[0], 404)
        self.assertEqual(self.public_profile("portraitfixture")["avatarUrl"], DEFAULT)
        self.assertEqual(self.avatar(member)["avatarReview"]["id"], replacement["id"])
        self.assertEqual(self.request_binary(self.guest, replacement["previewUrl"])[0], 401)
        self.assertEqual(self.request_binary(member, replacement["previewUrl"])[0], 200)

        self.assertEqual(self.safety_request(reporter, "status", {"reference": ref})[1]["request"]["reply"], decision["reply"])
        notices = member.call("/api/notifications")[1]["notifications"]
        self.assertEqual([(n["kind"], n["contentKind"], n["url"]) for n in notices],
                         [("safety_removed", "avatar", "/safety#moderation-actions")])
        self.assertNotIn(old_url, str(notices))
        self.assertNotIn("fictional-private-reporter", str(notices))
        self.assertFalse(any(notice["kind"] == "safety_removed" for notice in reporter.call("/api/notifications")[1]["notifications"]))
        self.assertEqual(self.staff.call("/api/safety/inbox")[1]["corrections"], [])
        with self.app["PLATFORM"].connect() as db:
            history = db.execute("SELECT actor,status FROM safety_intake_events WHERE case_id=?", (row["id"],)).fetchall()
        self.assertEqual([tuple(event) for event in history], [("u_admin", "remove")])

        self.assertEqual(self.staff.call(QUEUE, {"id": replacement["id"], "decision": "approve"})[0], 200)
        new_url = self.public_profile("portraitfixture")["avatarUrl"]
        self.assertNotEqual(new_url, old_url)
        self.assertEqual(self.request_binary(self.guest, new_url)[0], 200)
        self.assertEqual(self.request_binary(self.guest, old_url)[0], 404)

    def test_stale_and_ambiguous_safety_photo_links_cannot_remove_a_different_version(self):
        member = self.member("rallyavatar")
        original = self.avatar(member)["avatarReview"]
        self.assertEqual(self.staff.call(QUEUE, {"id": original["id"], "decision": "approve"})[0], 200)
        old_url = self.public_profile("rallyavatar")["avatarUrl"]
        _, old_case = self.report_photo(self.guest, old_url, "Fictional report before a different photo was approved.")
        replacement = self.image_save(member, "yellow")
        self.assertEqual(self.staff.call(QUEUE, {"id": replacement["id"], "decision": "approve"})[0], 200)
        current_url = self.public_profile("rallyavatar")["avatarUrl"]
        self.assertNotEqual(current_url, old_url)
        resolve = "/api/safety/resolve"
        reply = "We reviewed the fictional safety case and recorded our decision."
        self.assertEqual(self.staff.call(resolve, {"id": old_case["id"], "status": "remove", "reply": reply})[0], 400)
        for link in (current_url + "?replace=1", current_url + "#preview", replacement["previewUrl"], "/user/rallyavatar"):
            with self.subTest(link=link):
                _, row = self.report_photo(self.guest, link, "Fictional link that does not pick one exact public version.")
                self.assertFalse(row["canRemove"])
                self.assertEqual(self.staff.call(resolve, {"id": row["id"], "status": "remove", "reply": reply})[0], 400)
        self.assertEqual(self.public_profile("rallyavatar")["avatarUrl"], current_url)
        self.assertEqual(self.request_binary(self.guest, current_url)[0], 200)
        self.assertEqual(self.request_binary(self.guest, old_url)[0], 404)

    def test_copy_review_for_a_withdrawn_avatar_cannot_remove_a_new_replacement(self):
        author = self.member("courtavatar", without_photo=True)
        candidate_author = self.member("copyavatar", without_photo=True)
        original = self.image_save(author, "navy")
        self.assertEqual(self.staff.call(QUEUE, {"id":original["id"], "decision":"approve"})[0], 200)
        original_url = self.public_profile("courtavatar")["avatarUrl"]
        _, report = self.report_photo(self.guest, original_url, "Fictional avatar copy review exercise.")
        case_id = report["id"]
        self.assertEqual(self.staff.call("/api/safety/resolve", {"id":case_id, "status":"remove",
                         "reply":"We reviewed and removed the fictional profile photo."})[0], 200)
        self.assertEqual(self.request_binary(self.guest, original_url)[0], 404)
        self.assertEqual(self.staff.call("/api/safety/copy-review/scan", {"caseId":case_id})[1]["candidates"], [])
        photo = self.image_save(candidate_author, "navy")
        review = self.app["SAFETY_INTAKE"].copy_review
        review.run_pending()
        self.assertEqual(review.cases()[0]["pendingCount"], 0, "Unapproved photos must not enter the public queue.")
        self.assertEqual(self.staff.call(QUEUE, {"id":photo["id"], "decision":"approve"})[0], 200)
        candidate_url = self.public_profile("copyavatar")["avatarUrl"]
        review.run_pending()
        self.assertEqual(review.cases()[0]["pendingCount"], 1)
        candidate_result = self.staff.call("/api/safety/copy-review/scan", {"caseId":case_id})[1]["candidates"]
        self.assertEqual([(item["type"], item["link"]) for item in candidate_result], [("avatar", candidate_url)])
        self.assertEqual(self.request_binary(self.guest, candidate_url)[0], 200)
        replacement = self.image_save(candidate_author, "yellow")
        self.assertEqual(self.staff.call(QUEUE, {"id":replacement["id"], "decision":"approve"})[0], 200)
        new_url = self.public_profile("copyavatar")["avatarUrl"]
        self.assertNotEqual(new_url, candidate_url)
        self.assertEqual(self.staff.call("/api/safety/copy-review/decide", {"caseId":case_id,
                         "candidate":candidate_result[0]["candidate"], "decision":"remove",
                         "reason":"Fictional stale action must leave the newer photo alone."})[0], 400)
        self.assertEqual(self.request_binary(self.guest, new_url)[0], 200)
        self.assertEqual(self.staff.call("/api/safety/copy-review/scan", {"caseId":case_id})[1]["candidates"], [])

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

    def test_owner_receives_only_current_pending_photo_notifications(self):
        first = self.member("firstportrait")
        signup_version = self.avatar(first)["avatarReview"]["id"]
        owner = self.member("avatarowner")
        self.assertEqual(self.guest.call("/api/notifications")[0], 401)
        self.assertEqual(first.call("/api/notifications")[1]["unread"], 0)

        def notices():
            code, payload = owner.call("/api/notifications")
            self.assertEqual(code, 200, payload)
            return payload["unread"], [row for row in payload["notifications"] if row["kind"] == "avatar_pending"]

        unread, rows = notices()
        self.assertEqual(unread, 1)
        self.assertEqual([row["caseId"] for row in rows], [signup_version])
        self.assertEqual(rows[0]["url"], "/owner?avatar=" + signup_version)
        self.assertNotIn("previewUrl", rows[0])
        self.assertNotIn("jpeg", rows[0])
        self.assertEqual(owner.call(QUEUE + "?avatar=" + signup_version)[0], 403)
        next_version = self.image_save(first, "green")["id"]
        unread, rows = notices()
        self.assertEqual(unread, 1)
        self.assertEqual([row["caseId"] for row in rows], [next_version])

        # A previous release left a pending review with no corresponding
        # notification. Starting the current app recreates exactly one.
        with self.app["PLATFORM"].connect() as db:
            db.execute("DELETE FROM member_notifications WHERE case_id=?", (next_version,))
        self.assertEqual(notices(), (0, []))
        self.app["PLATFORM"]._initialize()
        self.app["PLATFORM"]._initialize()
        unread, rows = notices()
        self.assertEqual(unread, 1)
        self.assertEqual([row["caseId"] for row in rows], [next_version])
        reference = rows[0]["id"]
        self.assertEqual(owner.call("/api/notifications/read", {"id": reference})[1]["unread"], 0)
        self.app["PLATFORM"]._initialize()
        self.assertTrue(notices()[1][0]["readAt"])
        self.assertEqual(owner.call("/api/owner/unlock", {"password": MODERATOR_PASSWORD})[0], 200)
        code, queue = owner.call(QUEUE + "?avatar=" + next_version)
        self.assertEqual(code, 200, queue)
        self.assertEqual(queue["avatars"][0]["id"], next_version)
        self.assertEqual(owner.call(QUEUE, {"id": next_version, "decision": "approve"})[0], 200)
        self.assertEqual(notices(), (0, []))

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
