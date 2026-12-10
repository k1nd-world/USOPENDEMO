"""Private requests, two-party settings and exact safety handling on loopback."""

import os
import runpy
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from issue_profile_invite import issue
from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client

ROOT = Path(__file__).resolve().parents[1]
STAFF_PASSWORD = "fictional moderator messaging fixture password"
DECISION = "Thank you for raising this with the safety team."


class DirectMessagesHTTPTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory(prefix="k1nd-messages-http-")
        cls.addClassCleanup(folder.cleanup)
        env = patch.dict(os.environ, {"K1ND_DATA_DIR":folder.name, "K1ND_SECURE_COOKIES":"0",
                                     "K1ND_MODERATOR_PASSWORD":STAFF_PASSWORD})
        env.start()
        cls.addClassCleanup(env.stop)
        cls.app = runpy.run_path(str(ROOT / "serve.py"), run_name="direct_messages_http_test")

        class QuietHandler(cls.app["SPAHandler"]):
            def log_message(self, *_args):
                pass

        http = cls.app["ThreadingHTTPServer"](("127.0.0.1", 0), QuietHandler)
        cls.base = f"http://127.0.0.1:{http.server_port}"
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(http.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(http.shutdown)

    def member(self, name):
        client = InviteForm(self.base)
        handle = name.lower() + uuid4().hex[:7]
        status, result = client.call("/api/profile/create", {
            "invitation":issue(self.app["EVIDENCE"].db_path),
            "handle":handle, "password":"fictional private message member password",
            "profile":{"displayName":name, "bio":"Tennis fan."}, "avatar":signup_photo(),
        })
        self.assertEqual(status, 201, result)
        client.csrf = result["csrfToken"]
        return client, result["user"]

    def act(self, client, action, expected=200, **fields):
        status, data = client.call("/api/messages", {"action":action, **fields})
        self.assertEqual(status, expected, data)
        return data

    def pair(self, *, accept=False):
        sender, first = self.member("PrivateSender")
        recipient, second = self.member("PrivateRecipient")
        fields = {"handle":second["handle"], "text":"Shall we discuss the final?", "requestId":str(uuid4())}
        self.assertFalse(sender.call("/api/messages?to=" + second["handle"])[1]["target"]["canMessage"])
        self.act(sender, "request", expected=403, **fields)
        self.follow(sender, second["id"])
        self.act(sender, "request", expected=403, **fields)
        self.follow(recipient, first["id"])
        thread = self.act(sender, "request", **fields)["thread"]
        if accept:
            self.act(recipient, "accept", chat=thread["id"])
        return sender, first, recipient, second, thread, fields

    def follow(self, client, target, active=True):
        status, data = client.call("/api/social/preferences", {"kind":"follow", "targetId":target, "active":active})
        self.assertEqual(status, 200, data)

    def test_request_consent_retry_unread_and_session_privacy(self):
        sender, first_user, recipient, second, thread, fields = self.pair()
        chat = thread["id"]
        self.assertEqual(thread["status"], "requested")
        self.assertFalse(thread["incoming"])
        self.assertEqual(thread["peer"]["id"], second["id"])
        self.assertEqual(self.act(sender, "request", **fields)["thread"]["id"], chat)
        self.act(sender, "request", expected=409, **{**fields, "text":"A different request."})
        self.act(sender, "accept", expected=403, chat=chat)
        self.act(sender, "send", expected=409, chat=chat, text="Second message.", requestId=str(uuid4()))
        inbox = recipient.call("/api/messages")[1]
        pending = recipient.call("/api/messages?chat=" + chat)[1]["thread"]
        self.assertEqual(pending["messages"], [])
        self.assertNotIn(fields["text"], str(inbox))
        self.assertTrue(inbox["conversations"][0]["incoming"])
        self.assertEqual(recipient.call("/api/messages/unread")[1]["unread"], 1)
        accepted = self.act(recipient, "accept", chat=chat)["thread"]
        alert = accepted["messages"][0]
        self.assertEqual(alert["sender"], "peer")
        self.act(recipient, "read", chat=chat, messageId=alert["id"])
        self.assertEqual(recipient.call("/api/messages/unread")[1]["unread"], 0)
        self.assertEqual(sender.call("/api/messages?to=" + second["handle"])[1]["thread"]["status"], "open")
        send_args = {"chat":chat, "text":"The last rally was brilliant.", "requestId":str(uuid4())}
        first = self.act(sender, "send", **send_args)
        second = self.act(sender, "send", **send_args)
        self.assertEqual(first["thread"]["messages"], second["thread"]["messages"])
        self.assertEqual(len(first["thread"]["messages"]), 2)
        # Reading an older page cannot mark a newly received message read.
        self.act(recipient, "read", chat=chat, messageId=alert["id"])
        self.assertEqual(recipient.call("/api/messages/unread")[1]["unread"], 1)
        guest = Client(self.base)
        self.assertEqual(guest.call("/api/messages?chat=" + chat)[0], 401)
        other, _ = self.member("UnrelatedMember")
        self.assertEqual(other.call("/api/messages?chat=" + chat)[0], 404)
        self.assertEqual(other.call("/api/messages")[1]["conversations"], [])
        staff = Client(self.base)
        self.assertEqual(staff.login("u_admin", STAFF_PASSWORD)[0], 200)
        self.assertEqual(staff.call("/api/messages?chat=" + chat)[0], 403)
        self.assertEqual(staff.call("/api/safety/inbox")[1]["rows"], [])
        saved_csrf, sender.csrf = sender.csrf, ""
        try:
            self.act(sender, "close", expected=403, chat=chat)
        finally:
            sender.csrf = saved_csrf
        self.follow(recipient, first_user["id"], False)
        self.act(sender, "send", expected=403, **{**send_args, "requestId":str(uuid4())})
        self.act(recipient, "close", chat=chat)
        self.act(sender, "send", expected=409, **{**send_args, "requestId":str(uuid4())})

    def test_tone_settings_are_mutual_and_risk_rules_stay_on(self):
        sender, _, recipient, _, thread, _ = self.pair(accept=True)
        chat = thread["id"]
        warning = "You are an idiot."
        classification = self.app["SAFETY"].classify(warning)
        self.assertEqual(classification["outcome"], "warning", classification)
        self.act(sender, "send", expected=400, chat=chat, text=warning, requestId=str(uuid4()))
        self.assertTrue(self.act(sender, "tone", chat=chat, enabled=False)["thread"]["toneChecks"])
        self.act(sender, "send", expected=400, chat=chat, text=warning, requestId=str(uuid4()))
        self.assertFalse(self.act(recipient, "tone", chat=chat, enabled=False)["thread"]["toneChecks"])
        self.act(sender, "send", chat=chat, text=warning, requestId=str(uuid4()))
        # The severe test fixture is fictional and exercises delivery policy only.
        with patch.object(self.app["SAFETY"], "classify", return_value={
            "outcome":"block", "category":"targeted_violence", "protectedSevereFamily":"targeted_violence",
        }):
            self.act(recipient, "send", expected=400, chat=chat, text="Severe safety policy fixture.", requestId=str(uuid4()))
        self.assertTrue(self.act(sender, "tone", chat=chat, enabled=True)["thread"]["toneChecks"])
        self.act(recipient, "send", expected=400, chat=chat, text=warning, requestId=str(uuid4()))

    def test_report_hides_exact_message_and_owner_can_hold_then_remove(self):
        sender, _, recipient, _, thread, _ = self.pair(accept=True)
        chat = thread["id"]
        private = "The fictional exact message selected for staff."
        first = self.act(sender, "send", chat=chat, text=private, requestId=str(uuid4()))["thread"]["messages"][-1]
        later = self.act(sender, "send", chat=chat, text="This adjacent message stays private.", requestId=str(uuid4()))
        self.assertEqual(len(later["thread"]["messages"]), 3)
        target = {"chat":chat, "messageId":first["id"], "reason":"immediate-safety"}
        self.act(sender, "report", expected=400, **target)
        report = self.act(recipient, "report", **target)
        self.assertNotIn(first["id"], [m["id"] for m in report["thread"]["messages"]])
        self.assertEqual(self.act(recipient, "report", **target)["report"], report["report"])
        self.assertIn(private, [m["text"] for m in sender.call("/api/messages?chat=" + chat)[1]["thread"]["messages"]])
        staff = Client(self.base)
        self.assertEqual(staff.login("u_admin", STAFF_PASSWORD)[0], 200)
        case, = staff.call("/api/safety/inbox")[1]["rows"]
        self.assertEqual(case["target"]["preview"], private)
        self.assertEqual(case["target"]["type"], "direct-message")
        self.assertNotIn("adjacent", str(case))
        self.assertTrue(case["canHold"])
        with closing(self.app["PLATFORM"].connect()) as db:
            tiers = db.execute("SELECT tier FROM safety_alert_outbox WHERE case_id=?", (case["id"],))
            self.assertEqual({row["tier"] for row in tiers}, {"primary", "backup"})
        base = {"id":case["id"], "reply":DECISION}
        self.assertEqual(staff.call("/api/safety/resolve", {**base, "status":"hold"})[0], 200)
        self.assertNotIn(private, [m["text"] for m in sender.call("/api/messages?chat=" + chat)[1]["thread"]["messages"]])
        self.assertEqual(staff.call("/api/safety/resolve", {**base, "status":"remove"})[0], 200)
        correction = staff.call("/api/safety/correct-removal", {"caseId":case["id"], "reason":DECISION})
        self.assertEqual(correction[0], 200, correction[1])
        self.assertIn(private, [m["text"] for m in sender.call("/api/messages?chat=" + chat)[1]["thread"]["messages"]])
        self.assertNotIn(private, [m["text"] for m in recipient.call("/api/messages?chat=" + chat)[1]["thread"]["messages"]])

    def test_block_and_decline_prevent_repeated_contact(self):
        sender, first, recipient, second, thread, fields = self.pair()
        chat = thread["id"]
        self.act(recipient, "decline", chat=chat)
        self.act(sender, "request", expected=409, **{**fields, "requestId":str(uuid4())})
        blocked = recipient.call("/api/social/preferences", {"kind":"block", "targetId":first["id"], "active":True})
        self.assertEqual(blocked[0], 200, blocked[1])
        for client, other in ((recipient, first), (sender, second)):
            self.assertEqual(client.call("/api/messages?chat=" + chat)[0], 404)
            self.assertEqual(client.call("/api/messages?to=" + other["handle"])[0], 404)
            self.assertEqual(client.call("/api/messages")[1]["conversations"], [])
            self.assertEqual(client.call("/api/messages/unread")[1]["unread"], 0)
            self.act(client, "send", expected=404, chat=chat, text="Try again.", requestId=str(uuid4()))


if __name__ == "__main__":
    unittest.main()
