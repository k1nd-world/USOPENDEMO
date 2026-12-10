"""Exercise public safety intake and staff takedowns on an isolated loopback app."""
import base64
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from PIL import Image, ImageDraw

from server_contract_test import Client, enforcement


ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PASSWORD = "fictional safety moderator password"
RESPONSE = "We handled your report. Thank you for bringing it to our attention."
PUBLIC_FIELDS = {"kind", "status", "createdAt", "updatedAt", "reply"}
PRIVATE_CORRECTION = "This private audit note contains the fictional case evidence."


def fictional_court_jpeg(*, reencoded=False, unrelated=False):
    width, height = 600, 420
    with Image.new("RGB", (width, height), "#9f4d32") as court, BytesIO() as buffer:
        marks = ImageDraw.Draw(court)
        if unrelated:
            marks.polygon([(87, 21), (505, 351), (166, 381)], fill="#353c69")
            marks.ellipse((262, 100, 382, 220), fill="#f8d643")
        else:
            marks.rectangle((95, 86, 503, 354), outline="#fff2d0", width=9)
            marks.line((120, 187, 480, 187), fill="#303a36", width=6)
            marks.ellipse((183, 224, 251, 292), fill="#e9de49")
            marks.polygon([(348, 139), (423, 178), (386, 241)], fill="#23394a")
        if reencoded:
            court.thumbnail((405, 310), Image.Resampling.LANCZOS)
        court.save(buffer, "JPEG", quality=64 if reencoded else 92)
        return buffer.getvalue()


class SafetyIntakeHTTPTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="k1nd-safety-intake-")
        self.addCleanup(temp.cleanup)
        env = patch.dict(os.environ, {"K1ND_DATA_DIR": temp.name, "K1ND_SECURE_COOKIES": "0",
                                     "K1ND_MODERATOR_PASSWORD": FIXTURE_PASSWORD,
                                     "K1ND_OWNER_PROFILE_ID": ""})
        env.start()
        self.addCleanup(env.stop)
        self.app = runpy.run_path(str(ROOT / "serve.py"), run_name="safety_intake_http")

        class Handler(self.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        http = self.app["ThreadingHTTPServer"](("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{http.server_port}"
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(http.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(http.shutdown)
        self.guest = Client(self.base)
        self.staff = Client(self.base)
        self.assertEqual(self.staff.login("u_admin", FIXTURE_PASSWORD)[0], 200)

    def public_post(self, path, values, *, headers=None):
        request = Request(self.base + "/api/safety/" + path, json.dumps(values).encode(),
                          {"Content-Type": "application/json", **({"X-K1ND-Safety-Form": "public"} if headers is None else headers)})
        try:
            with urlopen(request, timeout=6) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            return error.code, json.load(error)

    @staticmethod
    def report(**extra):
        return {"reference": str(uuid4()), "kind": "illegal", "link": "/feed?post=p1",
                "details": "This detail belongs only to the fictional safety team.",
                "contact": "fictional-reporter@example.invalid", **extra}

    def queued_case(self, report):
        status, data = self.staff.call("/api/safety/inbox")
        self.assertEqual(status, 200, data)
        return next(row for row in data["rows"] if row["details"] == report["details"] and row["link"] == report["link"])

    def resolve(self, row, status="remove", reply=RESPONSE):
        return self.staff.call("/api/safety/resolve", {"id": row["id"], "status": status, "reply": reply})

    def visible(self):
        status, body = self.guest.call("/api/platform/bootstrap")
        self.assertEqual(status, 200, body)
        return ({row["id"] for row in body["posts"]}, {row["id"] for row in body["comments"]})

    def correction(self, case, *, client=None, csrf=True):
        return (client or self.staff).call("/api/safety/correct-removal",
            {"caseId": case["id"], "reason": PRIVATE_CORRECTION}, csrf=csrf)

    def submit_and_remove(self, link, **extra):
        report = self.report(link=link, **extra)
        self.assertEqual(self.public_post("submit", report)[0], 201)
        case = self.queued_case(report)
        status, result = self.resolve(case)
        self.assertEqual(status, 200, result)
        return report, case

    def publish(self, client, text, *, kind="post", metadata=None, media_digest=None):
        metadata = metadata or {}
        status, receipt = client.call("/api/moderation/enforce",
            enforcement(text, content_type=kind, context=metadata, mediaSha256=media_digest))
        self.assertEqual((status, receipt["outcome"]), (200, "clean"), receipt)
        status, result = client.call("/api/publications/commit", {"text": text, "contentType": kind, "metadata": metadata,
            "receiptId": receipt["receiptId"], "signature": receipt["signature"]})
        self.assertEqual(status, 201, result)
        return result["content"]

    def published_photo(self, author, text, jpeg):
        jpeg, _ = self.app["prepare_post_photo"](jpeg, "image/jpeg")
        digest = sha256(jpeg).hexdigest()
        self.app["EVIDENCE"].record_media({"sha256":digest,"bytes":len(jpeg),"ocrTextHash":sha256(b"").hexdigest(),
            "ocrStatus":"active","visualProvider":"fictional-test-fixture","visualStatus":"active",
            "serverOutcome":"clean","serverReason":"Fictional illustration fixture"}, metadata_prepared=True)
        value = "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii")
        post = self.publish(author, text, metadata={"imageUrl":value}, media_digest=digest)
        return "/feed?post=" + post["id"], post["id"]

    def test_possible_copy_requires_staff_confirmation_and_exact_public_revision(self):
        from platform_store import DEMO_PINS

        author, member = Client(self.base), Client(self.base)
        self.assertEqual(author.login("u_trusted", DEMO_PINS["u_trusted"])[0], 200)
        self.assertEqual(member.login("u_fan", DEMO_PINS["u_fan"])[0], 200)
        source, source_id = self.published_photo(author, "Fictional source court illustration.", fictional_court_jpeg())
        first, first_id = self.published_photo(author, "Fictional cropped draw layout.", fictional_court_jpeg(reencoded=True))
        second, second_id = self.published_photo(author, "Different publication of the fictional court drawing.",
                                                   fictional_court_jpeg(reencoded=True))
        spare, spare_id = self.published_photo(author, "Fictional alternative arrangement for case testing.",
                                                fictional_court_jpeg(unrelated=True))
        original, closed = self.submit_and_remove(source, kind="intimate-image", standing="depicted", goodFaith=True)
        case_id = closed["id"]
        original_status = self.public_post("status", {"reference":original["reference"]})[1]
        self.assertNotIn(source_id, self.visible()[0])
        self.assertTrue({first_id, second_id, spare_id}.issubset(self.visible()[0]))
        self.assertEqual(self.guest.call("/api/safety/inbox")[0], 401)
        self.assertEqual(member.call("/api/safety/inbox")[0], 403)
        scan, decide = "/api/safety/copy-review/scan", "/api/safety/copy-review/decide"
        self.assertEqual(self.guest.call(scan, {"caseId":case_id})[0], 401)
        self.assertEqual(member.call(scan, {"caseId":case_id})[0], 403)
        self.assertEqual(self.staff.call(scan, {"caseId":case_id}, csrf=False)[0], 403)
        inbox = self.staff.call("/api/safety/inbox")[1]
        self.assertIn({"caseId":case_id, "receivedAt":closed["created_at"], "dueAt":closed["due_at"],
                       "removedAt":original_status["request"]["updatedAt"], "availability":"ready", "pendingCount":0,
                       "progress":{"complete":False,"examined":0,"skipped":0}}, inbox["copyReviews"])
        status, result = self.staff.call(scan, {"caseId":case_id})
        self.assertEqual(status, 200, result)
        self.assertFalse(result["limited"])
        matches = {item["link"]:item for item in result["candidates"]}
        self.assertEqual(set(matches), {first, second})
        for candidate in matches.values():
            self.assertEqual(set(candidate), {"candidate", "type", "link"})
            self.assertEqual(candidate["type"], "post")
        self.assertTrue({first_id, second_id, spare_id}.issubset(self.visible()[0]), "Matching must not remove content.")
        decision = {"caseId":case_id, "candidate":matches[first]["candidate"], "decision":"remove",
                    "reason":"Staff confirmed this is the same fictional court illustration."}
        self.assertEqual(member.call(decide, decision)[0], 403)
        self.assertEqual(self.staff.call(decide, decision, csrf=False)[0], 403)
        self.assertEqual(self.staff.call(decide, {**decision, "candidate":decision["candidate"] + "a"})[0], 400)
        self.assertEqual(self.staff.call(decide, decision)[0], 200)
        self.assertEqual(self.staff.call(decide, decision)[0], 200)
        self.assertNotIn(first_id, self.visible()[0])
        self.assertTrue({second_id, spare_id}.issubset(self.visible()[0]))
        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE platform_posts SET revision=revision+1 WHERE content_id=?", (second_id,))
        stale = {**decision, "candidate":matches[second]["candidate"]}
        self.assertEqual(self.staff.call(decide, stale)[0], 400)
        self.assertTrue({second_id, spare_id}.issubset(self.visible()[0]))
        self.app["SAFETY_INTAKE"].copy_review.run_pending()
        refreshed = self.staff.call(scan, {"caseId":case_id})[1]["candidates"]
        self.assertEqual([item["link"] for item in refreshed], [second])
        dismiss = {**stale, "candidate":refreshed[0]["candidate"], "decision":"dismiss",
                   "reason":"Staff left the changed item available after reviewing it."}
        self.assertEqual(self.staff.call(decide, dismiss)[0], 200)
        self.assertEqual(self.staff.call(scan, {"caseId":case_id})[1]["candidates"], [])
        self.assertEqual(self.public_post("status", {"reference":original["reference"]})[1], original_status)
        self.assertEqual(set(original_status["request"]), PUBLIC_FIELDS)

    def test_existing_scan_resumes_and_new_upload_candidates_arrive_without_another_scan(self):
        from platform_store import DEMO_PINS
        from safety_copy_review import SafetyCopyReview

        author = Client(self.base)
        self.assertEqual(author.login("u_trusted", DEMO_PINS["u_trusted"])[0], 200)
        source, _ = self.published_photo(author, "Fictional source court for the paged check.", fictional_court_jpeg())
        unrelated = fictional_court_jpeg(unrelated=True)
        copy = fictional_court_jpeg(reencoded=True)
        existing = [self.published_photo(author, f"Fictional court study number {index}.", unrelated)[1]
                    for index in range(5)]
        last_existing = sorted(existing)[-1]
        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE platform_posts SET image_url=? WHERE content_id=?",
                       ("data:image/jpeg;base64," + base64.b64encode(copy).decode("ascii"), last_existing))
        _, closed = self.submit_and_remove(source, kind="intimate-image", standing="depicted", goodFaith=True)
        case_id = closed["id"]
        scan = "/api/safety/copy-review/scan"
        with patch("safety_copy_review.SURFACE_LIMIT", 2):
            for examined, complete in [(2, False), (4, False), (5, True)]:
                status, result = self.staff.call(scan, {"caseId":case_id})
                self.assertEqual(status, 200, result)
                self.assertEqual(result["progress"], {"complete":complete,"examined":examined,"skipped":0})
                self.assertEqual(result["limited"], not complete)
                self.assertEqual([item["link"] for item in result["candidates"]],
                                 ["/feed?post=" + last_existing] if complete else [])

        new_copy, copy_id = self.published_photo(author, "Another version of the fictional court study.", copy)
        _, unrelated_id = self.published_photo(author, "An unrelated fictional polygon study.", unrelated)
        copy_review = self.app["SAFETY_INTAKE"].copy_review
        restarted = SafetyCopyReview(copy_review.platform, copy_review.digest, copy_review.set_visibility)
        self.assertEqual(restarted.cases()[0]["pendingCount"], 1)
        restarted.run_pending()
        self.assertEqual(restarted.cases()[0]["pendingCount"], 2)
        inbox = self.staff.call("/api/safety/inbox")[1]
        self.assertEqual(inbox["copyReviews"][0]["pendingCount"], 2)
        self.assertNotIn("data:image", json.dumps(inbox["copyReviews"]))
        result = self.staff.call(scan, {"caseId":case_id})[1]
        self.assertEqual(result["progress"], {"complete":True,"examined":5,"skipped":0})
        self.assertEqual({item["link"] for item in result["candidates"]}, {"/feed?post=" + last_existing, new_copy})
        self.assertTrue({copy_id, unrelated_id}.issubset(self.visible()[0]))

        candidate = next(item for item in result["candidates"] if item["link"] == new_copy)
        status, _ = self.staff.call("/api/safety/copy-review/decide", {
            "caseId":case_id,"candidate":candidate["candidate"],"decision":"remove",
            "reason":"Staff verified this is the same fictional court image."})
        self.assertEqual(status, 200)
        self.assertNotIn(copy_id, self.visible()[0])
        self.assertIn(unrelated_id, self.visible()[0])

    def test_guest_submit_retry_and_tracking_keep_private_intake_fields_out_of_the_response(self):
        report = self.report()
        self.assertEqual(self.public_post("submit", report, headers={})[0], 403)
        self.assertEqual(self.public_post("submit", report, headers={"X-K1ND-Safety-Form": "public", "Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.public_post("submit", {**report, "reference": "not-a-reference"})[0], 400)
        self.assertEqual(self.public_post("submit", {**report, "link": "https://fictional.example/feed?post=p1"})[0], 400)
        self.assertEqual(self.public_post("submit", {**report, "kind": ""})[0], 400)

        report["kind"] = "community-standards"
        status, accepted = self.public_post("submit", report)
        self.assertEqual(status, 201, accepted)
        self.assertEqual(set(accepted["request"]), PUBLIC_FIELDS)
        self.assertEqual(accepted["request"]["status"], "received")
        self.assertEqual(self.public_post("submit", report), (200, accepted))
        self.assertEqual(self.public_post("submit", {**report, "details": "A different fictional report."})[0], 400)
        self.assertEqual(self.public_post("status", {"reference": report["reference"]}), (200, accepted))
        self.assertEqual(self.public_post("status", {"reference": str(uuid4())}), (200, {"ok": True, "request": None}))
        self.assertEqual(self.public_post("status", {"reference": report["reference"]}, headers={})[0], 403)
        with self.app["PLATFORM"].connect() as db:
            stored_ref = db.execute("SELECT reference_hash FROM safety_intake").fetchone()[0]
            self.assertNotEqual(stored_ref, report["reference"])
            self.assertRegex(stored_ref, r"^[a-f0-9]{64}$")

        self.assertEqual(self.guest.call("/api/safety/inbox")[0], 401)
        from platform_store import DEMO_PINS

        member = Client(self.base)
        self.assertEqual(member.login("u_fan", DEMO_PINS["u_fan"])[0], 200)
        case = self.queued_case(report)
        self.assertEqual(case["contact"], report["contact"])
        self.assertEqual(member.call("/api/safety/inbox")[0], 403)
        data = {"id": case["id"], "status": "reviewing", "reply": RESPONSE}
        self.assertEqual(self.guest.call("/api/safety/resolve", data)[0], 401)
        self.assertEqual(member.call("/api/safety/resolve", data)[0], 403)
        self.assertEqual(self.staff.call("/api/safety/resolve", data, csrf=False)[0], 403)
        self.assertEqual(self.resolve(case, "reviewing")[0], 200)
        _, tracking = self.public_post("status", {"reference": report["reference"]})
        self.assertEqual(set(tracking["request"]), PUBLIC_FIELDS)
        self.assertEqual((tracking["request"]["status"], tracking["request"]["reply"]), ("reviewing", RESPONSE))
        for field in ("details", "contact", "link"):
            self.assertNotIn(report[field], json.dumps(tracking))

    def test_urgent_request_requires_a_private_contact_standing_and_explicit_declaration(self):
        self.assertEqual(self.public_post("submit", self.report(contact=""))[0], 201)
        urgent = self.report(kind="intimate-image", details="This is a fictional test of the urgent reporting route.",
                             standing="depicted", goodFaith=True)
        for field, value in (("contact", ""), ("standing", "reader"), ("goodFaith", False), ("goodFaith", "true")):
            with self.subTest(field=field, value=value):
                self.assertEqual(self.public_post("submit", {**urgent, field: value})[0], 400)

        self.assertEqual(self.public_post("submit", urgent)[0], 201)
        case = self.queued_case(urgent)
        self.assertEqual(case["standing"], "depicted")
        self.assertEqual(datetime.fromisoformat(case["due_at"]) - datetime.fromisoformat(case["created_at"]), timedelta(hours=48))
        status, data = self.staff.call("/api/safety/inbox")
        self.assertEqual(status, 200, data)
        self.assertEqual(data["rows"][0]["id"], case["id"])
        self.assertIn("p1", self.visible()[0], "Filing the report must not automatically take down the post.")

    def test_private_linked_complaint_keeps_original_deadline_and_case_status_separate(self):
        image = self.report(kind="intimate-image", details="Original fictional report about a court graphic.",
                            standing="depicted", goodFaith=True)
        self.assertEqual(self.public_post("submit", image)[0], 201)
        original = self.queued_case(image)
        self.assertEqual(self.resolve(original, "reviewing")[0], 200)
        complaint = self.report(kind="intimate-complaint", originalReference=image["reference"],
                                link="", contact="", details="I would like a second review of the fictional graphic case.")
        code, receipt = self.public_post("submit", complaint)
        self.assertEqual(code, 201, receipt)
        self.assertEqual(set(receipt["request"]), PUBLIC_FIELDS)
        self.assertEqual(self.public_post("submit", complaint), (200, receipt))
        self.assertNotIn(image["reference"], json.dumps(receipt))

        code, staff = self.staff.call("/api/safety/inbox")
        self.assertEqual(code, 200, staff)
        self.assertNotIn(image["reference"], json.dumps(staff))
        linked = next(row for row in staff["rows"] if row["kind"] == "intimate-complaint")
        self.assertEqual(linked["link"], image["link"])
        self.assertEqual(linked["originalReport"],
                         {"status": "reviewing", "createdAt": original["created_at"],
                          "dueAt": original["due_at"], "reply": RESPONSE})
        self.assertIsNone(linked["due_at"])
        self.assertNotEqual(linked["id"], original["id"])
        self.assertIn("p1", self.visible()[0])
        with self.app["PLATFORM"].connect() as db:
            paged = db.execute("SELECT case_id, due_at FROM safety_alert_outbox WHERE tier='primary'").fetchall()
        self.assertEqual(dict(paged), {original["id"]: original["due_at"], linked["id"]: None})

        result = "We have finished reviewing the fictional complaint."
        self.assertEqual(self.resolve(linked, "closed", result)[0], 200)
        status, tracked = self.public_post("status", {"reference": complaint["reference"]})
        self.assertEqual((status, tracked["request"]["status"], tracked["request"]["reply"]), (200, "closed", result))
        self.assertEqual(set(tracked["request"]), PUBLIC_FIELDS)
        _, first = self.public_post("status", {"reference": image["reference"]})
        self.assertEqual((first["request"]["status"], first["request"]["reply"]), ("reviewing", RESPONSE))
        self.assertEqual(self.queued_case(image)["due_at"], original["due_at"])
        self.assertIn("p1", self.visible()[0])

    def test_linked_complaints_need_the_original_bearer_reference_and_allow_lost_reference_path(self):
        ordinary = self.report()
        self.assertEqual(self.public_post("submit", ordinary)[0], 201)
        image = self.report(kind="intimate-image", details="Fictional closed report about a separate court image.",
                            standing="representative", goodFaith=True)
        self.assertEqual(self.public_post("submit", image)[0], 201)
        original = self.queued_case(image)
        self.assertEqual(self.resolve(original, "closed")[0], 200)
        body = self.report(kind="intimate-complaint", link="", contact="",
                           details="Please review this fictional decision about the court image.")
        errors = []
        for ref in ("not-a-reference", str(uuid4()), ordinary["reference"], original["id"]):
            code, error = self.public_post("submit", {**body, "originalReference": ref})
            self.assertEqual(code, 400)
            self.assertEqual(error["code"], "safety_original_reference")
            self.assertNotIn(ref, json.dumps(error))
            errors.append(error)
        self.assertTrue(all(error == errors[0] for error in errors))
        self.assertEqual(self.public_post("submit", {**body, "reference": image["reference"],
                                                     "originalReference": image["reference"]})[0], 400)
        self.assertEqual(self.public_post("submit", {**body, "link": "/feed?post=p2",
                                                     "originalReference": image["reference"]})[0], 400)
        self.assertEqual(self.public_post("submit", {**self.report(), "originalReference": image["reference"]})[0], 400)
        self.assertIsNone(self.public_post("status", {"reference": body["reference"]})[1]["request"])

        linked = {**body, "originalReference": " " + image["reference"].upper() + " "}
        self.assertEqual(self.public_post("submit", linked)[0], 201)
        row = self.queued_case({**linked, "link": image["link"]})
        self.assertEqual(row["originalReport"]["status"], "closed")
        self.assertEqual(self.public_post("submit", body)[0], 400, "A retry cannot unlink the existing complaint.")

        lost = self.report(kind="intimate-complaint", link="/feed?post=p2", contact="",
                           details="Fictional reporter lost the original safety reference.")
        self.assertEqual(self.public_post("submit", lost)[0], 201)
        lost_row = self.queued_case(lost)
        self.assertIsNone(lost_row.get("originalReport"))
        self.assertIsNone(lost_row["due_at"])

    @patch("safety_intake.datetime")
    def test_guest_duplicates_and_bursts_cannot_hide_content_or_block_distinct_reports_upfront(self, clock):
        clock.now.return_value = datetime(2026, 12, 8, 12, tzinfo=timezone.utc)
        posts_before, comments_before = self.visible()
        original = self.report()
        status, accepted = self.public_post("submit", original)
        self.assertEqual(status, 201, accepted)
        for _ in range(5):
            duplicate = self.report(link="/?post=p1", details=" ".join(original["details"].upper().split()).replace(" ", "  "),
                                    contact=original["contact"].upper())
            status, body = self.public_post("submit", duplicate)
            self.assertEqual(status, 409, body)
            self.assertEqual(set(body), {"ok", "error"})
            self.assertNotIn(original["reference"], json.dumps(body))
            self.assertEqual(self.public_post("status", {"reference": duplicate["reference"]})[1]["request"], None)

        for details, contact in (("Another guest on the same connection saw a separate concern.", original["contact"]),
                                 (original["details"], "other-fictional-guest@example.invalid")):
            status, body = self.public_post("submit", self.report(details=details, contact=contact))
            self.assertEqual(status, 201, body)
        limited = self.report(details="Yet another fictional case about the same exact target.")
        self.assertEqual(self.public_post("submit", limited)[0], 429)
        self.assertEqual(self.public_post("submit", original), (200, accepted))
        self.assertEqual(self.public_post("submit", self.report(link="/feed?post=p1&reply=c1"))[0], 201)
        self.assertEqual(self.public_post("submit", self.report(link="/feed?post=p2"))[0], 201)

        for index in range(10):
            report = self.report(link="/arena", details=f"Fictional concern for the standard connection allowance {index}")
            self.assertEqual(self.public_post("submit", report)[0], 201)
        self.assertEqual(self.public_post("submit", self.report(link="/feed?post=p3"))[0], 429)
        urgent = self.report(kind="intimate-image", standing="depicted", goodFaith=True)
        self.assertEqual(self.public_post("submit", urgent)[0], 201)
        self.assertEqual(self.visible(), (posts_before, comments_before))
        self.assertEqual(self.staff.call("/api/safety/inbox")[1]["rows"][0]["kind"], "intimate-image")

    def test_matchday_concern_can_be_tracked_without_an_ambiguous_room_takedown(self):
        posts_before, comments_before = self.visible()
        report = self.report(link="/arena", details="Fictional reaction from the Court 1 conversation, around 14:25.")
        self.assertEqual(self.public_post("submit", report)[0], 201)
        case = self.queued_case(report)
        self.assertFalse(case["canRemove"])
        self.assertEqual(self.resolve(case)[0], 400)
        self.assertEqual(self.resolve(case, "reviewing")[0], 200)
        status, tracked = self.public_post("status", {"reference": report["reference"]})
        self.assertEqual(status, 200, tracked)
        self.assertEqual(tracked["request"]["status"], "reviewing")
        self.assertEqual(self.visible(), (posts_before, comments_before))

    def test_urgent_staff_hold_and_restore_alert_the_owner_and_author_without_exposing_reporter(self):
        self.app["SAFETY_INTAKE"].owner_id = "u_trusted"
        with self.app["PLATFORM"].connect() as db:
            author_id = db.execute("SELECT author_id FROM platform_posts WHERE content_id='p1'").fetchone()[0]
            db.execute("UPDATE platform_users SET profile_json=json_set(profile_json,'$.personalProfile',1) WHERE user_id IN (?,?)",
                       ("u_trusted", author_id))
        report = self.report(kind="immediate-safety")
        self.assertEqual(self.public_post("submit", report)[0], 201)
        self.assertIn("p1", self.visible()[0], "a report alone never hides the post for the public")
        self.assertEqual(self.public_post("submit", report)[0], 200)
        case = self.queued_case(report)
        self.assertTrue(case["canHold"])
        self.assertEqual(self.guest.call("/api/safety/ack", {"id": case["id"]})[0], 401)
        status, ack = self.staff.call("/api/safety/ack", {"id": case["id"]})
        self.assertEqual(status, 200, ack)
        self.assertEqual(self.staff.call("/api/safety/ack", {"id": case["id"]}), (status, ack))
        self.assertEqual(self.queued_case(report)["acknowledgedAt"], ack["acknowledgedAt"])
        self.assertEqual(self.queued_case(report)["status"], "received")
        with self.app["PLATFORM"].connect() as db:
            notices = db.execute("SELECT kind,case_id FROM member_notifications WHERE recipient_id='u_trusted'").fetchall()
        self.assertEqual([tuple(row) for row in notices], [("safety_reported", case["id"])])
        self.assertEqual(self.resolve(case, "hold")[0], 200)
        self.assertNotIn("p1", self.visible()[0])
        self.assertTrue(self.queued_case(report)["held"])
        self.assertIn("p1", self.guest.call("/api/feed/removals?post=p1")[1]["postIds"])
        self.assertEqual(self.resolve(case, "restore", "We reviewed and restored the fictional post.")[0], 200)
        self.assertIn("p1", self.visible()[0])
        notifications = self.app["NOTIFICATIONS"].list_for_member(author_id)["notifications"]
        self.assertEqual([n["kind"] for n in notifications[:2]], ["safety_restored", "safety_held"])
        self.assertTrue(all(report["contact"] not in str(notice) for notice in notifications))

    def test_staff_removal_requires_an_exact_link_and_hides_only_its_target(self):
        posts_before, comments_before = self.visible()
        self.assertTrue({"p1", "p2"}.issubset(posts_before))
        self.assertTrue({"c1", "c5", "c7"}.issubset(comments_before))
        for link in ("/feed?post=p1&reply=c7", "/feed?post=p1&reply=", "/feed?post=p1&post=p2",
                     "/feed?post=p1&reply=c1&reply=c7", "/feed?post=nonexistent-fixture", "/profile"):
            with self.subTest(link=link):
                report = self.report(link=link)
                self.assertEqual(self.public_post("submit", report)[0], 201)
                case = self.queued_case(report)
                self.assertEqual(self.resolve(case)[0], 400)
                self.assertEqual(self.public_post("status", {"reference": report["reference"]})[1]["request"]["status"], "received")
                self.assertEqual(self.visible(), (posts_before, comments_before))

        comment = self.report(link="/feed?post=p1&reply=c1")
        self.assertEqual(self.public_post("submit", comment)[0], 201)
        reply_case = self.queued_case(comment)
        status, resolved = self.resolve(reply_case)
        self.assertEqual((status, resolved["request"]["status"]), (200, "closed"))
        self.assertEqual(self.visible(), (posts_before, comments_before - {"c1"}))
        self.assertEqual(self.resolve(reply_case), (200, resolved))
        self.assertEqual(self.resolve(reply_case, "closed")[0], 400)

        post = self.report(link="/feed?post=p2")
        self.assertEqual(self.public_post("submit", post)[0], 201)
        self.assertEqual(self.resolve(self.queued_case(post))[0], 200)
        posts, comments = self.visible()
        self.assertEqual(posts, posts_before - {"p2"})
        self.assertEqual(comments, comments_before - {"c1", "c5", "c7"})
        self.assertEqual(self.public_post("status", {"reference": post["reference"]})[1]["request"]["reply"], RESPONSE)

    def test_post_and_reply_corrections_restore_exact_text_and_keep_a_private_audit(self):
        from platform_store import DEMO_PINS

        author, reader = Client(self.base), Client(self.base)
        self.assertEqual(author.login("u_trusted", DEMO_PINS["u_trusted"])[0], 200)
        self.assertEqual(reader.login("u_fan", DEMO_PINS["u_fan"])[0], 200)
        post = self.publish(author, "A clean fictional forehand down the line.")
        context = {"postId": post["id"]}
        reply = self.publish(reader, "The next fictional point goes to a tiebreak.", kind="comment", metadata=context)
        child = self.publish(reader, "We could see a long fictional rally.", kind="comment",
                             metadata={**context, "parentId": reply["id"]})
        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE platform_users SET profile_json=json_set(profile_json,'$.personalProfile',1) WHERE user_id='u_trusted'")
        post_link = f"/feed?post={post['id']}"
        _, reply_case = self.submit_and_remove(post_link + f"&reply={reply['id']}")
        post_report, post_case = self.submit_and_remove(post_link)
        self.assertNotIn(post["id"], self.visible()[0])
        self.assertNotIn(child["id"], self.visible()[1])
        self.assertEqual(self.correction(post_case, client=self.guest)[0], 401)
        self.assertEqual(self.correction(post_case, client=reader)[0], 403)
        self.assertEqual(self.correction(post_case, csrf=False)[0], 403)
        self.assertEqual(self.correction(reply_case)[0], 400)
        candidates = self.staff.call("/api/safety/inbox")[1]["corrections"]
        self.assertEqual([candidate["id"] for candidate in candidates], [post_case["id"]])
        self.assertNotIn(post_report["contact"], json.dumps(candidates))
        status, corrected = self.correction(post_case)
        self.assertEqual(status, 200, corrected)
        self.assertEqual(self.correction(post_case), (status, corrected))
        self.assertIn(post["id"], self.visible()[0])
        self.assertNotIn(reply["id"], self.visible()[1])
        self.assertNotIn(child["id"], self.visible()[1])
        self.assertEqual(self.correction(reply_case)[0], 200)
        self.assertTrue({reply["id"], child["id"]}.issubset(self.visible()[1]))
        public = self.public_post("status", {"reference": post_report["reference"]})[1]["request"]
        self.assertEqual((public["status"], set(public)), ("closed", PUBLIC_FIELDS))
        self.assertIn("restored the contribution", public["reply"])
        self.assertNotIn(PRIVATE_CORRECTION, json.dumps(public))
        with self.app["PLATFORM"].connect() as db:
            audit = db.execute("SELECT actor,reply FROM safety_intake_events WHERE case_id=? AND status='removal-corrected'",
                               (post_case["id"],)).fetchall()
        self.assertEqual([tuple(row) for row in audit], [("u_admin", PRIVATE_CORRECTION)])
        notifications = self.app["NOTIFICATIONS"].list_for_member("u_trusted")["notifications"]
        self.assertEqual([notice["kind"] for notice in notifications[:2]], ["safety_restored", "safety_removed"])
        self.assertNotIn(PRIVATE_CORRECTION, json.dumps(notifications))
        self.assertNotIn(post_report["contact"], json.dumps(notifications))

    def test_author_removal_and_other_staff_decisions_prevent_restoration(self):
        from platform_store import DEMO_PINS

        author = Client(self.base)
        self.assertEqual(author.login("u_trusted", DEMO_PINS["u_trusted"])[0], 200)
        post = self.publish(author, "A fictional afternoon on the hard court.")
        link = f"/feed?post={post['id']}"
        _, case = self.submit_and_remove(link)
        status, body = author.call("/api/posts/remove", {"postId": post["id"], "expectedRevision": post["revision"]})
        self.assertEqual(status, 200, body)
        self.assertEqual(self.correction(case)[0], 400)
        self.assertNotIn(post["id"], self.visible()[0])
        _, removed = self.submit_and_remove("/feed?post=p1&reply=c1")
        _, other = self.submit_and_remove("/feed?post=p1&reply=c1", details="Separate evidence for retention of the fictional removal.")
        self.assertEqual(self.correction(removed)[0], 400)
        self.assertEqual(self.correction(other)[0], 400)
        self.assertNotIn("c1", self.visible()[1])

    def test_legacy_removals_photos_and_author_deleted_held_posts_stay_hidden(self):
        from platform_store import DEMO_PINS

        author = Client(self.base)
        self.assertEqual(author.login("u_trusted", DEMO_PINS["u_trusted"])[0], 200)
        held_post = self.publish(author, "A second fictional afternoon on a hard court.")
        held = self.report(link=f"/feed?post={held_post['id']}", kind="immediate-safety")
        self.assertEqual(self.public_post("submit", held)[0], 201)
        case = self.queued_case(held)
        self.assertEqual(self.resolve(case, "hold")[0], 200)
        self.assertEqual(author.call("/api/posts/remove", {"postId": held_post["id"], "expectedRevision": held_post["revision"]})[0], 200)
        self.assertFalse(self.queued_case(held)["held"])
        self.assertEqual(self.resolve(case, "restore")[0], 400)
        self.assertEqual(self.resolve(case, "closed")[0], 200)
        self.assertNotIn(held_post["id"], self.visible()[0])

        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE platform_posts SET image_url='/fictional-attachment.jpg' WHERE content_id='p1'")
            db.execute("UPDATE platform_comments SET moderation_status='removed' WHERE content_id='c7'")
        _, photo_case = self.submit_and_remove("/feed?post=p1")
        _, legacy_case = self.submit_and_remove("/feed?post=p2&reply=c7")
        self.assertEqual(self.correction(photo_case)[0], 400)
        self.assertEqual(self.correction(legacy_case)[0], 400)
        self.assertNotIn("p1", self.visible()[0])
        self.assertNotIn("c7", self.visible()[1])


if __name__ == "__main__":
    unittest.main()
