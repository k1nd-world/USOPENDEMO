"""Exercise the hosted Matchday lifecycle through the actual app with disposable data."""
import os
from pathlib import Path
import runpy
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client


ROOT = Path(__file__).resolve().parents[1]
OWNER_API = "/api/audience-arena/hosted-event"
PUBLIC_API = "/api/audience-arena/public"
SUMMARY_API = "/api/audience-arena/summary"
JOIN_API = "/api/audience-arena/join"
MESSAGE_API = "/api/audience-arena/message"


class HostedMatchdayHTTPTest(unittest.TestCase):
    def test_hosted_match_lifecycle_and_sample_isolation(self):
        fixture_password = "fictional Matchday fixture password"
        fixture_owner_signin = "fictional Matchday owner sign-in"
        with tempfile.TemporaryDirectory(prefix="k1nd-hosted-matchday-") as temp, patch.dict(os.environ, {
            "K1ND_DATA_DIR": temp, "K1ND_SECURE_COOKIES": "0", "K1ND_MODERATOR_PASSWORD": fixture_password,
            "K1ND_OWNER_PROFILE_ID": "member_matchdayfixture",
        }):
            app = runpy.run_path(str(ROOT / "serve.py"), run_name="hosted_matchday_test")

            class QuietHandler(app["SPAHandler"]):
                def log_message(self, *_):
                    pass

            with app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler) as http:
                thread = threading.Thread(target=http.serve_forever, daemon=True)
                thread.start()
                try:
                    self.check_room(f"http://127.0.0.1:{http.server_port}", fixture_password, fixture_owner_signin)
                finally:
                    http.shutdown()
                    thread.join()

    def check_room(self, base, fixture_password, fixture_owner_signin):
        guest, staff, visitor, attendee = Client(base), Client(base), Client(base), Client(base)
        self.assertEqual(guest.call(OWNER_API)[0], 401)
        self.assertIsNone(guest.call(PUBLIC_API)[1]["arena"]["featuredEvent"])
        self.assertEqual(staff.login("u_admin", fixture_password)[0], 200)
        self.assertEqual(staff.call(OWNER_API)[0], 403)
        owner = InviteForm(base)
        code = staff.call("/api/profile/invitations", {"accountType":"publisher"})[1]["code"]
        status, created = owner.call("/api/profile/create", {"invitation":code, "handle":"matchdayfixture",
            "password":fixture_owner_signin, "profile":{"displayName":"Matchday Fixture"}, "avatar":signup_photo()})
        self.assertEqual(status, 201)
        owner.csrf = created["csrfToken"]
        self.assertEqual(owner.call(OWNER_API)[0], 403)
        self.assertEqual(owner.call("/api/owner/unlock", {"password":fixture_password})[0], 200)
        self.assertIsNone(owner.call(OWNER_API)[1]["event"])

        fields = {"title":"Fictional winter exhibition", "court":"Community court", "player":"Riley Snow",
            "opponent":"Jordan Lake", "localStart":"2027-06-12T19:00", "timeZone":"Europe/London",
            "phase":"waiting", "revision":0}
        self.assertEqual(owner.call(OWNER_API, fields, csrf=False)[0], 403)
        self.assertEqual(owner.call(OWNER_API, {**fields, "localStart":"2027-03-28T01:30"})[0], 400)
        status, result = owner.call(OWNER_API, fields)
        self.assertEqual(status, 200, result)
        event = result["event"]
        slug, room_code = event["slug"], event["roomCode"]
        self.assertEqual(event["startsAt"], "2027-06-12T18:00:00+00:00")
        self.assertEqual(event["status"], "waiting")
        self.assertRegex(room_code, r"^[A-Z2-9]{12}$")
        self.assertNotIn(room_code, slug)
        self.assertEqual(owner.call(OWNER_API, fields)[0], 400)
        lobby = visitor.call(PUBLIC_API)[1]["arena"]
        self.assertEqual(lobby["event"]["status"], "LIVE LOCAL DEMO")
        self.assertEqual(lobby["featuredEvent"]["slug"], slug)
        public_path = PUBLIC_API + "?" + urlencode({"event":slug})
        self.assertEqual(visitor.call(PUBLIC_API + "?event=fictional-unknown")[0], 404)
        public = visitor.call(public_path)[1]["arena"]
        self.assertEqual(public["event"]["score"], {"player":"Riley Snow", "opponent":"Jordan Lake"})
        self.assertNotIn(room_code, str(public))
        self.assertNotIn("roomCode", public["event"])
        self.assertEqual(visitor.call(SUMMARY_API + "?view=athlete&code=" + room_code)[0], 403)
        self.assertEqual(visitor.arena_join("Wrong room", room_code)[0], 403)
        self.assertEqual(visitor.call(JOIN_API, {"displayName":"Sample visitor", "roomCode":"K1ND23", "eventSlug":slug})[0], 403)
        self.assertEqual(visitor.arena_join("Sample visitor")[0], 201)

        join = {"displayName":"Hosted attendee", "roomCode":room_code, "eventSlug":slug}
        status, joined = attendee.call(JOIN_API, join)
        self.assertEqual(status, 201, joined)
        attendee.arena_csrf = joined["session"]["csrfToken"]
        self.assertNotIn(room_code, str(joined))
        self.assertEqual(joined["session"]["eventSlug"], slug)
        self.assertNotIn("roomCode", attendee.call("/api/audience-arena/session")[1]["session"])
        self.assertEqual(attendee.call(MESSAGE_API, {"text":"Great opening point"}, arena=True)[0], 403)

        status, result = owner.call(OWNER_API, {**fields, "phase":"live", "revision":event["revision"]})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["event"]["slug"], slug)
        self.assertEqual(visitor.call(public_path)[1]["arena"]["event"]["status"], "live")
        status, reaction = attendee.call(MESSAGE_API, {"text":"Great opening point"}, arena=True)
        self.assertEqual(status, 201, reaction)
        self.assertTrue(reaction["fanDecision"]["deliveredToAthlete"])
        sample = visitor.call(SUMMARY_API)[1]["arena"]
        self.assertNotIn("Great opening point", str(sample["roomStream"]))
        self.assertEqual(sample["event"]["status"], "LIVE LOCAL DEMO")

        status, finished = owner.call(OWNER_API, {**fields, "title":"Fictional winter final", "phase":"finished",
            "revision":result["event"]["revision"]})
        self.assertEqual(status, 200, finished)
        self.assertEqual(finished["event"]["slug"], slug)
        self.assertEqual(finished["event"]["roomCode"], room_code)
        self.assertIsNone(guest.call(PUBLIC_API)[1]["arena"]["featuredEvent"])
        self.assertEqual(guest.call(public_path)[1]["arena"]["event"]["status"], "finished")
        self.assertEqual(guest.call(JOIN_API, join)[0], 403)
        self.assertEqual(attendee.call(MESSAGE_API, {"text":"The match is over"}, arena=True)[0], 403)
        self.assertEqual(len(attendee.call(SUMMARY_API)[1]["arena"]["roomStream"]), 1)
