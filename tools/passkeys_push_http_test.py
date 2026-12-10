"""Exercise passkeys and private Push delivery with disposable accounts and keys."""
import base64
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import runpy
import secrets
import tempfile
from threading import Event, Thread
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request

import cbor2
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from personal_profile_test import InviteForm, signup_photo
from server_contract_test import Client


PASSWORD = "fictional security practice password"
MODERATOR = "fictional testing moderator credential"


def encode(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class FictionalAuthenticator:
    def __init__(self):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.id = secrets.token_bytes(32)
        self.count = 0

    def client_data(self, options, origin, kind, **extra):
        return json.dumps({"challenge": options["challenge"], "origin": origin, "type": kind,
                           "crossOrigin": False, **extra}, separators=(",", ":")).encode()

    def envelope(self, response):
        return {"type":"public-key", "id":encode(self.id), "rawId":encode(self.id), "response":response}

    def register(self, options, origin):
        self.user_handle = options["user"]["id"]
        rp = options["rp"]["id"]
        public = self.key.public_key().public_numbers()
        cose = {1:2, 3:-7, -1:1, -2:public.x.to_bytes(32, "big"), -3:public.y.to_bytes(32, "big")}
        flags = bytes([0x45])
        auth = (hashlib.sha256(rp.encode()).digest() + flags + bytes(20) + len(self.id).to_bytes(2, "big")
                + self.id + cbor2.dumps(cose))
        return self.envelope({"clientDataJSON":encode(self.client_data(options, origin, "webauthn.create")),
            "attestationObject":encode(cbor2.dumps({"fmt":"none", "attStmt":{}, "authData":auth}))})

    def assert_identity(self, options, origin, *, verify=True, handle=None, cross_origin=False):
        self.count += 1
        client = self.client_data(options, origin, "webauthn.get", crossOrigin=cross_origin)
        authenticator = hashlib.sha256(options["rpId"].encode()).digest() + bytes([0x05 if verify else 0x01]) + self.count.to_bytes(4, "big")
        signature = self.key.sign(authenticator + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
        return self.envelope({"clientDataJSON":encode(client), "authenticatorData":encode(authenticator),
            "signature":encode(signature), "userHandle":handle or self.user_handle})


class PasskeysPushHTTPTest(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory(prefix="k1nd-device-security-"))
        self.enterContext(patch.dict(os.environ, {"K1ND_DATA_DIR":folder, "K1ND_DEMO_PIN":"6253",
            "K1ND_SECURE_COOKIES":"0", "K1ND_TRUST_PROXY_HEADERS":"0",
            "K1ND_MODERATOR_PASSWORD":MODERATOR, "K1ND_OWNER_PROFILE_ID":"member_fictionalowner"}))
        root = Path(__file__).resolve().parents[1]
        self.app = runpy.run_path(str(root / "serve.py"), run_name="local_passkeys_test")

        class Quiet(self.app["SPAHandler"]):
            def log_message(self, *_):
                pass

        server = self.enterContext(self.app["ThreadingHTTPServer"](("127.0.0.1", 0), Quiet))
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://localhost:{server.server_port}"
        self.admin, self.guest = Client(self.base), Client(self.base)
        self.assertEqual(self.admin.login("u_admin", MODERATOR)[0], 200)
        self.owner = self.personal("fictionalowner")
        self.member = self.personal("fictionalmember")

    def personal(self, handle):
        status, invitation = self.admin.call("/api/profile/invitations", {"accountType":"publisher"})
        self.assertEqual(status, 201)
        client = InviteForm(self.base)
        status, profile = client.call("/api/profile/create", {"invitation":invitation["code"], "handle":handle,
            "password":PASSWORD, "profile":{"displayName":"Fictional Member"}, "avatar":signup_photo()})
        self.assertEqual(status, 201, profile)
        client.csrf = profile["csrfToken"]
        return client

    def protected(self, actor, path, payload, *, origin=True, csrf=True):
        headers = {"Content-Type":"application/json"}
        if origin:
            headers["Origin"] = self.base if origin is True else origin
        if csrf and actor.csrf:
            headers["X-K1ND-CSRF"] = actor.csrf
        request = Request(self.base + path, data=json.dumps(payload).encode(), headers=headers)
        try:
            with actor.opener.open(request, timeout=5) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            with error:
                return error.code, json.load(error)

    def enroll(self, actor, key, phone_code=None):
        status, request = self.protected(actor, "/api/profile/passkeys/start",
            {"password":PASSWORD, "phoneCode":phone_code})
        self.assertEqual(status, 200, request)
        options = request["options"]
        self.assertEqual(options["authenticatorSelection"]["residentKey"], "required")
        self.assertEqual(options["authenticatorSelection"]["userVerification"], "required")
        payload = {"request":request["request"], "name":"Fictional iPhone",
                   "credential":key.register(options, self.base)}
        return payload

    def test_passkey_registration_verified_login_remove_and_session_revoke(self):
        key = FictionalAuthenticator()
        payload = self.enroll(self.member, key)
        self.assertEqual(self.protected(self.owner, "/api/profile/passkeys/finish", payload)[0], 400)
        self.assertEqual(self.protected(self.member, "/api/profile/passkeys/finish", payload)[0], 200)
        self.assertEqual(self.protected(self.member, "/api/profile/passkeys/finish", payload)[0], 400)
        status, saved = self.member.call("/api/profile/passkeys")
        self.assertEqual(status, 200)
        self.assertEqual(saved["passkeys"][0]["name"], "Fictional iPhone")
        self.assertNotIn("public_key", json.dumps(saved))
        code, challenge = self.protected(self.guest, "/api/auth/passkeys/start", {})
        self.assertEqual(code, 200, challenge)
        assertion = {"credential":key.assert_identity(challenge["options"], self.base)}
        self.assertEqual(self.protected(Client(self.base), "/api/auth/passkeys/finish", assertion)[0], 400)
        status, result = self.protected(self.guest, "/api/auth/passkeys/finish", assertion)
        self.assertEqual(status, 200, result)
        self.assertEqual(result["user"]["handle"], "fictionalmember")
        self.assertEqual(self.guest.call("/api/safety/inbox")[0], 403)
        self.assertEqual(self.protected(self.owner, "/api/profile/passkeys/remove",
                                       {"id":encode(key.id), "password":PASSWORD})[0], 400)
        payload = {"id":encode(key.id), "password":PASSWORD}
        status, done = self.protected(self.member, "/api/profile/passkeys/remove", payload)
        self.assertEqual(status, 200, done)
        self.assertEqual(done["otherSessionsRevoked"], 1)
        self.assertFalse(self.guest.call("/api/auth/session")[1]["authenticated"])
        self.assertEqual(self.member.call("/api/profile/passkeys")[1]["passkeys"], [])

    def test_passkey_checks_origin_device_verification_and_challenge_lifetime(self):
        key = FictionalAuthenticator()
        payload = self.enroll(self.owner, key)
        self.assertEqual(self.protected(self.owner, "/api/profile/passkeys/finish", payload, csrf=False)[0], 403)
        self.assertEqual(self.protected(self.owner, "/api/profile/passkeys/finish", payload)[0], 200)
        self.assertEqual(self.protected(self.guest, "/api/auth/passkeys/start", {}, origin="https://example.org")[0], 403)
        scenarios = ({"verify":False}, {"cross_origin":True}, {"handle":encode(secrets.token_bytes(32))})
        for scenario in scenarios:
            status, challenge = self.protected(self.guest, "/api/auth/passkeys/start", {})
            self.assertEqual(status, 200)
            assertion = {"credential":key.assert_identity(challenge["options"], self.base, **scenario)}
            self.assertEqual(self.protected(self.guest, "/api/auth/passkeys/finish", assertion)[0], 403)
            valid = {"credential":key.assert_identity(challenge["options"], self.base)}
            self.assertEqual(self.protected(self.guest, "/api/auth/passkeys/finish", valid)[0], 400)
        status, challenge = self.protected(self.guest, "/api/auth/passkeys/start", {})
        self.assertEqual(status, 200)
        with self.app["PLATFORM"].connect() as db:
            db.execute("UPDATE passkey_challenges SET expires_at='2000-01-01T00:00:00+00:00'")
        valid = {"credential":key.assert_identity(challenge["options"], self.base)}
        self.assertEqual(self.protected(self.guest, "/api/auth/passkeys/finish", valid)[0], 400)

    def test_notification_push_opt_in_generic_delivery_and_sign_out(self):
        endpoint = "https://web.push.apple.com/fictional-notification-fixture"
        payload = self.push_payload(endpoint)
        self.assertEqual(self.guest.call("/api/notifications/push")[0], 401)
        self.assertEqual(self.member.call("/api/notifications/push/subscribe", payload, csrf=False)[0], 403)
        original = payload["subscription"]["endpoint"]
        payload["subscription"]["endpoint"] = "https://web.push.apple.com.example.org/fixture"
        self.assertEqual(self.member.call("/api/notifications/push/subscribe", payload)[0], 400)
        payload["subscription"]["endpoint"] = original
        status, keys = self.member.call("/api/notifications/push")
        self.assertEqual(status, 200)
        self.assertTrue(keys["available"])
        self.assertFalse(keys["subscribed"])
        self.assertEqual(self.member.call("/api/notifications/push/subscribe", payload)[0], 200)
        self.assertTrue(self.member.call("/api/notifications/push")[1]["subscribed"])
        self.assertFalse(self.owner.call("/api/notifications/push")[1]["subscribed"])
        sent = []
        worker = self.app["HOME_SCREEN_PUSH"]
        worker.sender = lambda row, data: sent.append((row["user_id"], data)) or 201
        self.record_notifications()
        worker.deliver_pending()
        worker.deliver_pending()
        self.assertEqual(sent, [("member_fictionalmember", {"kind":"notifications"})])
        self.assertEqual(self.member.call("/api/auth/logout", {})[0], 200)
        self.record_notifications()
        worker.deliver_pending()
        self.assertEqual(len(sent), 1)
        self.assertEqual(self.member.login("member_fictionalmember", PASSWORD)[0], 200)
        self.assertFalse(self.member.call("/api/notifications/push")[1]["subscribed"])

    def test_worker_expires_in_batches_without_a_delivery_key(self):
        from home_screen_push import EXPIRY_BATCH

        endpoint = "https://web.push.apple.com/fictional-active-retention-fixture"
        self.assertEqual(self.member.call("/api/notifications/push/subscribe", self.push_payload(endpoint))[0], 200)
        worker = self.app["HOME_SCREEN_PUSH"]
        now = datetime.now(timezone.utc).replace(microsecond=0)
        cutoff = now.isoformat()
        platform = self.app["PLATFORM"]
        with closing(platform.connect()) as db, db:
            db.executemany("""INSERT INTO home_screen_push
                (endpoint,user_id,device_hash,token_hash,p256dh,auth,expires_at,watermark)
                VALUES (?,'member_fictionalmember',?,'fictional-old-session','fictional-public','fictional-auth',?,0)""",
                [(f"https://web.push.apple.com/fictional-expiry-{number}", f"fictional-fixture-{number}",
                  (now - timedelta(days=1)).isoformat() if number < EXPIRY_BATCH + 2 else cutoff)
                 for number in range(EXPIRY_BATCH + 3)])
            db.execute("UPDATE home_screen_push SET expires_at=? WHERE endpoint=?",
                       ((now + timedelta(microseconds=1)).isoformat(), endpoint))
            sessions_before = db.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0]

        def registrations():
            with closing(platform.connect()) as db:
                return [row[0] for row in db.execute("SELECT endpoint FROM home_screen_push ORDER BY endpoint")]

        finished = Event()
        perform_expiry = worker.expire_registrations

        def observe_expiry():
            count = perform_expiry()
            finished.set()
            return count

        with patch.object(worker, "_now", return_value=now), patch.object(worker, "public_key", None), \
                patch.object(worker, "deliver_pending") as deliver:
            with patch.object(worker, "expire_registrations", side_effect=observe_expiry):
                worker.start()
                try:
                    self.assertTrue(finished.wait(3), "Worker failed to clear the expired registrations at startup")
                finally:
                    worker.stop()
            deliver.assert_not_called()
            self.assertEqual(len(registrations()), 4)
            self.assertEqual(worker.expire_registrations(), 3)
            self.assertEqual(registrations(), [endpoint])
            self.assertEqual(worker.expire_registrations(), 0)
            self.assertTrue(self.member.call("/api/notifications/push")[1]["subscribed"])
        with closing(platform.connect()) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM auth_sessions").fetchone()[0], sessions_before)
        self.assertTrue(self.member.call("/api/auth/session")[1]["authenticated"])

    def test_expired_registrations_do_not_consume_active_device_quota(self):
        platform = self.app["PLATFORM"]
        expired = "2000-01-01T00:00:00+00:00"
        target = "https://web.push.apple.com/fictional-quota-0"
        with closing(platform.connect()) as db, db:
            db.executemany("""INSERT INTO home_screen_push
                (endpoint,user_id,device_hash,token_hash,p256dh,auth,expires_at,watermark)
                VALUES (?,'member_fictionalmember',?,'fictional-old-session','fictional-public','fictional-auth',?,0)""",
                [(f"https://web.push.apple.com/fictional-quota-{number}", f"fictional-fixture-{number}", expired)
                 for number in range(10)])
        self.assertEqual(self.member.call("/api/notifications/push/subscribe", self.push_payload(target))[0], 200)
        self.assertTrue(self.member.call("/api/notifications/push")[1]["subscribed"])
        with closing(platform.connect()) as db, db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM home_screen_push WHERE expires_at=?", (expired,)).fetchone()[0], 9)
            self.assertNotEqual(db.execute("SELECT expires_at FROM home_screen_push WHERE endpoint=?", (target,)).fetchone()[0], expired)
            db.execute("UPDATE home_screen_push SET expires_at='2099-01-01T00:00:00+00:00'")
        another = self.push_payload("https://web.push.apple.com/fictional-over-quota")
        self.assertEqual(self.member.call("/api/notifications/push/subscribe", another)[0], 400)
        self.assertTrue(self.member.call("/api/notifications/push")[1]["subscribed"])

    @staticmethod
    def push_payload(endpoint):
        point = ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        return {"subscription": {"endpoint": endpoint, "keys": {"p256dh": encode(point), "auth": encode(secrets.token_bytes(16))}}}

    def record_notifications(self):
        from member_notifications import record_decision_notification
        for recipient in ("member_fictionalmember", "member_fictionalowner"):
            with self.app["PLATFORM"].connect() as db:
                record_decision_notification(db, recipient, "u_admin", "safety", "safety_" + secrets.token_hex(16),
                                             "removed", content_kind="avatar")


if __name__ == "__main__":
    unittest.main()
