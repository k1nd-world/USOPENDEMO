"""Check the owner workspace using fictional accounts and an isolated HTTP server."""
import base64
import hashlib
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch

from owner_access_test import owner_verifier
from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client, enforcement


class OwnerControlsHTTPTest(unittest.TestCase):
    def test_owner_workspace_unlock_and_posting_are_separate(self):
        moderator_password = "fixture moderator password only"
        publisher_password = "fixture publisher password only"
        owner_password = "fixture Owner unlock password only"
        with tempfile.TemporaryDirectory(prefix="k1nd-owner-http-") as temp, patch.dict(os.environ, {
            "K1ND_DATA_DIR": temp, "K1ND_DEMO_PIN": "6253", "K1ND_SECURE_COOKIES": "0",
            "K1ND_MODERATOR_PASSWORD": moderator_password, "K1ND_OWNER_PROFILE_ID": "member_n1m",
            "K1ND_OWNER_PASSWORD_VERIFIER": owner_verifier(owner_password),
        }):
            root = Path(__file__).resolve().parents[1]
            app = runpy.run_path(str(root / "serve.py"), run_name="owner_controls_http_test")

            class QuietHandler(app["SPAHandler"]):
                def log_message(self, *_):
                    pass

            with app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    self.check_scope(app, f"http://127.0.0.1:{http.server_port}", moderator_password,
                                     publisher_password, owner_password)
                finally:
                    http.shutdown()
                    thread.join()

    def check_scope(self, app, base, moderator_password, publisher_password, owner_password):
        guest, staff = Client(base), Client(base)
        self.assertEqual(guest.call("/api/owner/status")[0], 401)
        self.assertFalse(guest.call("/api/platform/bootstrap")[1]["ownerAccess"]["eligible"])
        self.assertIn(staff.login("u_admin", owner_password)[0], (401, 403))
        self.assertEqual(staff.login("u_admin", moderator_password)[0], 200)

        def create(handle, account_type="publisher"):
            response = staff.call("/api/profile/invitations", {"accountType": account_type})
            self.assertEqual(response[0], 201)
            member = InviteForm(base)
            status, created = member.call("/api/profile/create", {"invitation": response[1]["code"], "handle": handle,
                "password": publisher_password, "profile": {"displayName": "Fixture " + handle},
                "avatar": signup_photo()})
            self.assertEqual(status, 201)
            member.csrf = created["csrfToken"]
            self.assertEqual(created["ownerAccess"]["eligible"], handle == "n1m")
            return member

        owner = create("n1m")
        hq = create("fixturehq")
        publisher_candidate = create("fixtureplayer", "member")
        fresh = Client(base)
        self.assertEqual(fresh.login("member_n1m", publisher_password)[0], 200)

        invite_path = "/api/profile/invitations"
        self.assertEqual(owner.call(invite_path)[0], 403)
        self.assertEqual(hq.call("/api/owner/unlock", {"password": owner_password})[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": moderator_password})[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": publisher_password})[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password": owner_password}, csrf=False)[0], 403)
        status, result = owner.call("/api/owner/unlock", {"password": owner_password})
        self.assertEqual(status, 200)
        self.assertTrue(result["ownerAccess"]["unlocked"])
        for path in (invite_path, "/api/submissions/review", "/api/appeals/review", "/api/reports/review"):
            self.assertEqual(owner.call(path)[0], 200, path)
        self.assertEqual(owner.call("/api/evidence/summary")[0], 403)
        self.assertEqual(fresh.call(invite_path)[0], 403)
        self.assertEqual(hq.call(invite_path)[0], 403)
        self.check_publishing_access(app, owner, staff, guest, publisher_candidate)

        status, invitation = owner.call(invite_path, {"accountType": "member"})
        self.assertEqual(status, 201)
        with app["PLATFORM"].connect() as db:
            actor = db.execute("SELECT created_by FROM profile_invitations WHERE public_id=?", (invitation["invitation"]["id"],)).fetchone()[0]
            self.assertEqual(actor, "member_n1m")
        data = owner.call("/api/platform/bootstrap")[1]
        self.assertEqual(data["session"]["user"]["role"], "observer")
        self.assertNotIn("ownerAccess", data["session"]["user"])
        public_profile = next(row for row in guest.call("/api/platform/bootstrap")[1]["profiles"] if row["id"] == "member_n1m")
        self.assertEqual(public_profile["role"], "observer")
        self.assertNotIn("ownerAccess", public_profile)

        status, locked = owner.call("/api/owner/lock", {})
        self.assertEqual(status, 200)
        self.assertFalse(locked["ownerAccess"]["unlocked"])
        self.assertEqual(owner.call(invite_path)[0], 403)
        self.assertTrue(owner.call("/api/auth/session")[1]["authenticated"])
        self.check_owner_post_moderation(app, owner, hq, staff, guest)

    def check_publishing_access(self, app, owner, staff, guest, member):
        path = "/api/profile/publishing-access"
        access = {"handle": "@FixturePlayer", "canPost": True}
        check = "/api/moderation/enforce"
        publish = "/api/publications/commit"
        text = "What a well-placed volley on that final point."
        meta = {"sport": "tennis"}
        self.assertEqual(guest.call(path, access)[0], 401)
        self.assertEqual(staff.call(path, access)[0], 403)
        self.assertEqual(member.call(path, access)[0], 403)
        self.assertEqual(owner.call(path, access, csrf=False)[0], 403)
        self.assertTrue(owner.call(path, {"handle": "fixtureplayer"})[1]["profile"]["canPost"])
        self.assertEqual(owner.call(path, {"handle": "fixtureplayer", "canPost": "true"})[0], 400)
        self.assertEqual(owner.call(path, {"handle": "n1m", "canPost": False})[0], 400)
        status, updated = owner.call(path, access)
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["profile"], {"handle": "fixtureplayer", "displayName": "Fixture fixtureplayer", "canPost": True})
        self.assertEqual(member.call("/api/auth/session")[1]["user"]["role"], "observer")
        self.assertEqual(member.call("/api/safety/inbox")[0], 403)
        status, receipt = member.call(check, enforcement(text, content_type="post", context=meta))
        self.assertEqual((status, receipt["outcome"]), (200, "clean"))
        payload = {"text": text, "contentType": "post", "receiptId": receipt["receiptId"], "signature": receipt["signature"], "metadata": meta}
        status, posted = member.call(publish, payload)
        self.assertEqual(status, 201, posted)
        self.assertEqual(posted["content"]["authorId"], "member_fixtureplayer")
        self.assertTrue(any(post["id"] == posted["content"]["id"] for post in guest.call("/api/platform/bootstrap")[1]["posts"]))
        text = "A fictional match observation for staff review."
        status, held = member.call(check, enforcement(text, content_type="post", client="review", context=meta))
        self.assertEqual((status, held["outcome"]), (200, "review"))
        self.assertEqual(member.call(publish, {**payload, "text": text,
            "receiptId": held["receiptId"], "signature": held["signature"]})[0], 400)
        status, ready = member.call(check, enforcement(text, content_type="post", context=meta))
        self.assertEqual((status, ready["outcome"]), (200, "clean"))
        ready_payload = {**payload, "text":text, "receiptId":ready["receiptId"], "signature":ready["signature"]}
        for _ in range(2):
            self.assertEqual(owner.call(path, {**access, "canPost": False})[0], 200)
        self.assertFalse(member.call("/api/auth/session")[1]["user"]["canPost"])
        self.assertEqual(member.call(check, enforcement(text, content_type="post", context=meta))[0], 403)
        self.assertEqual(member.call(publish, ready_payload)[0], 403)
        for _ in range(2):
            self.assertEqual(owner.call(path, access)[0], 200)
        self.assertTrue(member.call("/api/auth/session")[1]["user"]["canPost"])
        self.assertEqual(member.call(publish, ready_payload)[0], 201)
        with app["PLATFORM"].connect() as db:
            rows = db.execute("SELECT owner_id,can_post FROM publishing_access_changes ORDER BY change_id").fetchall()
        self.assertEqual([tuple(row) for row in rows], [("member_n1m", 0), ("member_n1m", 1)])

    def check_owner_post_moderation(self, app, owner, hq, staff, guest):
        review_path = "/api/submissions"
        publish_path = "/api/publications/commit"

        def checked(client, text, *, client_outcome="clean", content_type="post", media=None, metadata=None):
            metadata = {"sport": "tennis"} if metadata is None else metadata
            status, receipt = client.call("/api/moderation/enforce", enforcement(
                text, content_type=content_type, client=client_outcome, forged_user="member_n1m",
                context=metadata, **({"mediaSha256": media} if media else {})))
            self.assertEqual(status, 200, receipt)
            return receipt, {"text": text, "contentType": content_type, "receiptId": receipt["receiptId"],
                             "signature": receipt["signature"], "metadata": metadata}

        clean, post = checked(owner, "The placement on that rally was excellent.")
        self.assertEqual((clean["outcome"], clean["authorReviewMode"], clean["mediaDecision"]["scanAvailable"]),
                         ("clean", "revise", None))
        status, published = owner.call(publish_path, post)
        self.assertEqual((status, published["content"]["authorId"]), (201, "member_n1m"))
        live = guest.call("/api/platform/bootstrap")[1]["posts"]
        self.assertTrue(any(item["id"] == published["content"]["id"] for item in live))

        held_text = "A fictional court-side observation."
        held, draft = checked(owner, held_text, client_outcome="review")
        self.assertEqual((held["outcome"], held["authorReviewMode"]), ("review", "revise"))
        denied, refused = owner.call(review_path, draft)
        self.assertEqual((denied, refused["code"]), (403, "owner_post_revision_required"))
        self.assertEqual(owner.call(publish_path, draft)[0], 400)
        self.assertEqual(owner.call(review_path)[1]["submissions"], [])
        self.assertEqual(app["EVIDENCE"].get_decision(held["receiptId"])["status"], "enforced")

        # An older client retrying the exact already-queued owner post gets
        # its original receipt and can still track the resolution.
        owner_identity = app["PLATFORM"].get_user("member_n1m")
        legacy, created = app["SUBMISSIONS"].submit(owner_identity, draft, app["SAFETY"].classify)
        self.assertTrue(created)
        self.assertEqual(owner.call(review_path, draft), (200, {"ok": True, "durable": True, "submission": legacy}))
        self.assertEqual(owner.call(review_path, {**draft, "metadata": {"sport": "rugby"}})[0], 400)
        resolution = {"submissionId": legacy["id"], "decision": "approved",
                      "reason": "Reviewed the fictional observation in its original sporting context."}
        self.assertEqual(staff.call(review_path + "/resolve", resolution)[0], 200)
        self.assertEqual(owner.call(review_path, draft)[1]["submission"]["status"], "approved")

        blocked, threat = checked(owner, "I will fucking hurt you.")
        self.assertEqual((blocked["outcome"], blocked["authorReviewMode"]), ("block", "revise"))
        self.assertEqual(owner.call(publish_path, threat)[0], 400)

        upload = signup_photo()
        raw, mime = app["prepare_post_photo"](base64.b64decode(upload["data"]), upload["type"])
        digest = hashlib.sha256(raw).hexdigest()
        evidence = {"sha256": digest, "bytes": len(raw), "ocrTextHash": hashlib.sha256(b"").hexdigest(),
                    "ocrStatus": "active", "visualProvider": "fixture scanner"}
        app["EVIDENCE"].record_media({**evidence, "visualStatus": "unavailable", "serverOutcome": "review",
                                      "serverReason": "The fixture visual scan was unavailable."}, metadata_prepared=True)
        attachment = {"sport": "tennis", "imageUrl": f"data:{mime};base64,{base64.b64encode(raw).decode()}"}
        unscanned, photo_draft = checked(owner, "View from the stands.", media=digest, metadata=attachment)
        self.assertEqual((unscanned["outcome"], unscanned["mediaDecision"]["verified"],
                          unscanned["mediaDecision"]["scanAvailable"]), ("review", True, False))
        self.assertEqual(owner.call(publish_path, photo_draft)[0], 400)
        self.assertEqual(owner.call(review_path, photo_draft)[0], 403)
        app["EVIDENCE"].record_media({**evidence, "visualStatus": "active", "serverOutcome": "clean",
                                      "serverReason": "Both fixture checks completed."}, metadata_prepared=True)
        self.assertEqual(owner.call(publish_path, photo_draft)[0], 400)
        checked_photo, ready_photo = checked(owner, "View from the stands.", media=digest, metadata=attachment)
        self.assertEqual((checked_photo["outcome"], checked_photo["mediaDecision"]["scanAvailable"]), ("clean", True))
        self.assertEqual(owner.call(publish_path, ready_photo)[0], 201)

        other, other_draft = checked(hq, held_text, client_outcome="review")
        self.assertEqual(other["authenticatedUserId"], "member_fixturehq")
        self.assertNotIn("authorReviewMode", other)
        self.assertEqual(hq.call(review_path, other_draft)[0], 201)
        reply, comment = checked(owner, "A fictional comment on the rally.", client_outcome="review", content_type="comment",
                                 metadata={"postId": "p1", "parentId": None})
        self.assertNotIn("authorReviewMode", reply)
        self.assertEqual(owner.call(review_path, comment)[0], 201)


if __name__ == "__main__":
    unittest.main()
