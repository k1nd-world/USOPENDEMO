"""WebAuthn sign-in with short-lived, single-use challenges and device verification."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import re
import secrets
import sqlite3

from platform_store import _hash_pin, _public_profile

try:
    from webauthn import (
        generate_authentication_options, generate_registration_options, options_to_json,
        verify_authentication_response, verify_registration_response,
    )
    from webauthn.helpers import bytes_to_base64url, parse_authentication_credential_json, parse_client_data_json
    from webauthn.helpers.exceptions import WebAuthnException
    from webauthn.helpers.structs import (
        AuthenticatorSelectionCriteria, PublicKeyCredentialDescriptor, ResidentKeyRequirement,
        UserVerificationRequirement,
    )
except ImportError:
    generate_authentication_options = None


CHALLENGE_SECONDS = 120
MAX_KEYS = 10
CHALLENGE_ID = re.compile(r"[A-Za-z0-9_-]{43}")
KEY_ID = re.compile(r"[A-Za-z0-9_-]{1,1400}")


class PasskeyLimited(PermissionError):
    pass


def available():
    return generate_authentication_options is not None


def relying_party(origin, port, *, hosted):
    if origin == "https://mvp.k1nd.world":
        return "mvp.k1nd.world"
    if not hosted and origin in (f"http://localhost:{port}", f"http://127.0.0.1:{port}"):
        return origin.removeprefix("http://").rsplit(":", 1)[0]
    raise PermissionError("Open K1ND.WORLD directly to use passkeys.")


class Passkeys:
    def __init__(self, platform, phone_auth):
        self.platform = platform
        self.phone_auth = phone_auth
        with closing(platform.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS passkey_users (
                    user_id TEXT PRIMARY KEY REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    handle BLOB NOT NULL UNIQUE
                );
                CREATE TABLE IF NOT EXISTS passkeys (
                    credential_id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES passkey_users(user_id) ON DELETE CASCADE,
                    public_key BLOB NOT NULL, sign_count INTEGER NOT NULL,
                    name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT
                );
                CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys(user_id, created_at);
                CREATE TABLE IF NOT EXISTS passkey_challenges (
                    reference TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge BLOB NOT NULL,
                    session_hash TEXT, origin TEXT NOT NULL, rp_id TEXT NOT NULL, expires_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS passkey_challenge_expiry ON passkey_challenges(expires_at);
            """)

    @staticmethod
    def _now():
        return datetime.now(timezone.utc)

    @staticmethod
    def _personal_session(db, session, now):
        row = db.execute("""SELECT u.* FROM platform_users u JOIN auth_sessions s ON s.user_id=u.user_id
            WHERE u.user_id=? AND u.active=1 AND s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?""",
            (session["user"]["id"], session["tokenHash"], now.isoformat())).fetchone()
        if not row or _public_profile(row).get("personalProfile") is not True:
            raise PermissionError("Sign in with a personal profile to manage passkeys.")
        return row

    def _reauthenticate(self, db, row, payload, now):
        password = payload.get("password")
        key = "passkey-settings:" + row["user_id"]
        self._limit(db, key, "", now, maximum=8, count=False)
        if (not isinstance(password, str) or not 12 <= len(password) <= 128 or not row["pin_hash"]
                or not hmac.compare_digest(row["pin_hash"], _hash_pin(password, row["pin_salt"]))):
            self._record_attempt(db, key, "", now)
            db.commit()
            raise PermissionError("The current password wasn’t recognised.")
        self.phone_auth.check_login(db, row["user_id"], payload.get("phoneCode"))
        db.execute("DELETE FROM auth_failures WHERE user_id=?", (key,))

    @staticmethod
    def _record_attempt(db, key, address, now):
        db.execute("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES(?,?,?)",
                   (key, address, now.isoformat()))

    @staticmethod
    def _limit(db, key, address, now, *, maximum, count=True):
        threshold = (now - timedelta(minutes=5)).isoformat()
        db.execute("DELETE FROM auth_failures WHERE user_id=? AND created_at<?", (key, threshold))
        attempts = db.execute("""SELECT COUNT(*) FROM auth_failures
            WHERE user_id=? AND remote_address=? AND created_at>=?""", (key, address, threshold)).fetchone()[0]
        if attempts >= maximum:
            raise PasskeyLimited("Too many passkey attempts. Wait a few minutes and try again.")
        if count:
            Passkeys._record_attempt(db, key, address, now)

    @staticmethod
    def _new_challenge(db, kind, origin, rp_id, now, session_hash=None):
        db.execute("DELETE FROM passkey_challenges WHERE expires_at<=?", (now.isoformat(),))
        reference, challenge = secrets.token_urlsafe(32), secrets.token_bytes(32)
        db.execute("INSERT INTO passkey_challenges VALUES(?,?,?,?,?,?,?)",
                   (hashlib.sha256(reference.encode()).hexdigest(), kind, challenge, session_hash,
                    origin, rp_id, (now + timedelta(seconds=CHALLENGE_SECONDS)).isoformat()))
        return reference, challenge

    @staticmethod
    def _take_challenge(db, reference, kind, origin, now, session_hash=None):
        if not isinstance(reference, str) or not CHALLENGE_ID.fullmatch(reference):
            raise ValueError("The passkey request expired. Start again.")
        row = db.execute("""DELETE FROM passkey_challenges WHERE reference=? AND kind=? AND origin=?
            AND session_hash IS ? AND expires_at>? RETURNING challenge,rp_id""",
            (hashlib.sha256(reference.encode()).hexdigest(), kind, origin, session_hash, now.isoformat())).fetchone()
        if not row:
            raise ValueError("The passkey request expired. Start again.")
        return row

    def settings(self, session):
        now = self._now()
        with closing(self.platform.connect()) as db:
            row = self._personal_session(db, session, now)
            keys = db.execute("""SELECT credential_id,name,created_at,last_used_at FROM passkeys
                WHERE user_id=? ORDER BY created_at DESC""", (row["user_id"],)).fetchall()
            phone_enabled = bool(db.execute("SELECT 1 FROM phone_authentication WHERE user_id=?",
                                            (row["user_id"],)).fetchone())
            return {"available": available(), "phoneCodeRequired": phone_enabled,
                    "passkeys": [{"id": k["credential_id"], "name": k["name"], "createdAt": k["created_at"],
                                  "lastUsedAt": k["last_used_at"]} for k in keys]}

    def start_registration(self, session, payload, origin, rp_id):
        now = self._now()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = self._personal_session(db, session, now)
            user_id = row["user_id"]
            keys = db.execute("SELECT credential_id FROM passkeys WHERE user_id=?", (user_id,)).fetchall()
            if len(keys) >= MAX_KEYS:
                raise ValueError("Remove an unused passkey before adding another.")
            self._reauthenticate(db, row, payload, now)
            db.execute("INSERT INTO passkey_users VALUES(?,?) ON CONFLICT(user_id) DO NOTHING",
                       (user_id, secrets.token_bytes(32)))
            handle = db.execute("SELECT handle FROM passkey_users WHERE user_id=?", (user_id,)).fetchone()[0]
            db.execute("DELETE FROM passkey_challenges WHERE kind='register' AND session_hash=?", (session["tokenHash"],))
            reference, challenge = self._new_challenge(db, "register", origin, rp_id, now, session["tokenHash"])
            profile = _public_profile(row)
            options = generate_registration_options(
                rp_id=rp_id, rp_name="K1ND.WORLD", user_name=profile["handle"], user_display_name=profile["displayName"],
                user_id=handle, challenge=challenge,
                authenticator_selection=AuthenticatorSelectionCriteria(resident_key=ResidentKeyRequirement.REQUIRED,
                    require_resident_key=True, user_verification=UserVerificationRequirement.REQUIRED),
                exclude_credentials=[PublicKeyCredentialDescriptor(id=_decode_id(key["credential_id"])) for key in keys],
            )
            return {"request": reference, "options": json.loads(options_to_json(options))}

    def finish_registration(self, session, payload, origin):
        now = self._now()
        name = payload.get("name")
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 40 or not name.isprintable():
            raise ValueError("Give this passkey a name of up to 40 characters.")
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            user_id = self._personal_session(db, session, now)["user_id"]
            challenge = self._take_challenge(db, payload.get("request"), "register", origin, now, session["tokenHash"])
            try:
                credential = payload.get("credential")
                self._first_party(credential)
                checked = verify_registration_response(credential=credential, expected_challenge=challenge["challenge"],
                    expected_rp_id=challenge["rp_id"], expected_origin=origin, require_user_verification=True)
                total = db.execute("SELECT COUNT(*) FROM passkeys WHERE user_id=?", (user_id,)).fetchone()[0]
                if total >= MAX_KEYS:
                    raise ValueError("Too many passkeys")
                db.execute("""INSERT INTO passkeys(credential_id,user_id,public_key,sign_count,name,created_at)
                    VALUES(?,?,?,?,?,?)""", (bytes_to_base64url(checked.credential_id), user_id,
                        checked.credential_public_key, checked.sign_count, name.strip(), now.isoformat()))
            except (WebAuthnException, ValueError, TypeError, KeyError, sqlite3.IntegrityError):
                db.commit()
                raise ValueError("We couldn’t verify this passkey. Start again or use another device.") from None
            return {"added": True}

    def start_login(self, origin, rp_id, address):
        now = self._now()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._limit(db, "passkey-start", address, now, maximum=40)
            reference, challenge = self._new_challenge(db, "login", origin, rp_id, now)
        options = generate_authentication_options(rp_id=rp_id, challenge=challenge,
                                                  user_verification=UserVerificationRequirement.REQUIRED)
        return reference, {"options": json.loads(options_to_json(options))}

    def finish_login(self, reference, credential, origin):
        now = self._now()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            challenge = self._take_challenge(db, reference, "login", origin, now)
            try:
                self._first_party(credential)
                parsed = parse_authentication_credential_json(credential)
                stored = db.execute("""SELECT p.*,h.handle FROM passkeys p JOIN passkey_users h ON h.user_id=p.user_id
                    WHERE credential_id=?""", (bytes_to_base64url(parsed.raw_id),)).fetchone()
                if (not stored or not parsed.response.user_handle
                        or not hmac.compare_digest(stored["handle"], parsed.response.user_handle)):
                    raise ValueError("Wrong passkey")
                user = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1",
                                  (stored["user_id"],)).fetchone()
                profile = _public_profile(user) if user else None
                if not profile or profile.get("personalProfile") is not True:
                    raise ValueError("No profile")
                checked = verify_authentication_response(credential=parsed, expected_challenge=challenge["challenge"],
                    expected_rp_id=challenge["rp_id"], expected_origin=origin,
                    credential_public_key=stored["public_key"], credential_current_sign_count=stored["sign_count"],
                    require_user_verification=True)
            except (WebAuthnException, ValueError, TypeError, KeyError):
                db.commit()
                raise PermissionError("This passkey couldn’t sign you in. Try again or use your password.") from None
            db.execute("UPDATE passkeys SET sign_count=?,last_used_at=? WHERE credential_id=?",
                       (checked.new_sign_count, now.isoformat(), stored["credential_id"]))
            # User verification on a registered authenticator supplies the second factor.
            return self.platform._new_session(db, profile, phone_verified=True)

    @staticmethod
    def _first_party(credential):
        if not isinstance(credential, dict) or not isinstance(credential.get("response"), dict):
            raise ValueError("Missing passkey response")
        raw = credential["response"].get("clientDataJSON")
        if not isinstance(raw, str):
            raise ValueError("Missing passkey context")
        raw_data = _decode_id(raw)
        parsed = json.loads(raw_data)
        if not isinstance(parsed, dict) or parsed.get("crossOrigin", False) is not False or "topOrigin" in parsed:
            raise ValueError("Passkeys cannot be used across origins")
        parse_client_data_json(raw_data)

    def remove(self, session, payload):
        key = payload.get("id")
        if not isinstance(key, str) or not KEY_ID.fullmatch(key):
            raise ValueError("Choose a passkey to remove.")
        return self._manage_access(session, payload, key)

    def revoke_other_sessions(self, session, payload):
        return self._manage_access(session, payload, None)

    def _manage_access(self, session, payload, credential_id):
        now = self._now()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = self._personal_session(db, session, now)
            user_id = row["user_id"]
            self._reauthenticate(db, row, payload, now)
            if credential_id:
                removed = db.execute("DELETE FROM passkeys WHERE credential_id=? AND user_id=?",
                                     (credential_id, user_id)).rowcount
                if not removed:
                    raise ValueError("This passkey is no longer on your account.")
            revoked = db.execute("""UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND token_hash<>?
                AND revoked_at IS NULL AND expires_at>?""", (now.isoformat(), user_id,
                    session["tokenHash"], now.isoformat())).rowcount
            return {"removed": bool(credential_id), "otherSessionsRevoked": revoked}


def _decode_id(value):
    try:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
            raise ValueError
        from webauthn import base64url_to_bytes
        return base64url_to_bytes(value)
    except (TypeError, ValueError):
        raise ValueError("Invalid passkey response") from None
