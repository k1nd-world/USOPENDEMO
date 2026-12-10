"""Opt-in authenticator app sign-in for the owner and hosted moderator."""
import base64
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hmac
from io import BytesIO
import os
import re
import secrets
from urllib.parse import quote, urlencode

import qrcode

from moderator_access import moderator_credential_matches


class PhoneCodeRequired(PermissionError):
    pass


class PhoneCodeInvalid(PermissionError):
    pass


def _totp(secret, step):
    digest = hmac.digest(secret, step.to_bytes(8, "big"), "sha1")
    offset = digest[-1] & 15
    code = int.from_bytes(digest[offset:offset+4], "big") & 0x7fffffff
    return f"{code % 1000000:06d}"


class PhoneAuthentication:
    def __init__(self, platform, password_hash, owner_id, *, clock=None):
        self.platform, self.password_hash, self.owner_id = platform, password_hash, owner_id
        self.clock = clock if clock else lambda: datetime.now(timezone.utc)
        self.secret = platform.evidence.secret
        with platform.lock, closing(platform.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS phone_authentication (
                    user_id TEXT PRIMARY KEY REFERENCES platform_users(user_id),
                    nonce BLOB NOT NULL, last_step INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS phone_enrolments (
                    user_id TEXT PRIMARY KEY REFERENCES platform_users(user_id),
                    token_hash TEXT NOT NULL, nonce BLOB NOT NULL, expires_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS phone_recovery_codes (
                    user_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    digest BLOB NOT NULL, PRIMARY KEY(user_id,digest)
                );
                CREATE TABLE IF NOT EXISTS phone_session_grants (
                    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES platform_users(user_id)
                );
                CREATE TRIGGER IF NOT EXISTS require_phone_session_grant BEFORE INSERT ON auth_sessions
                WHEN EXISTS (SELECT 1 FROM phone_authentication WHERE user_id=NEW.user_id)
                     AND NOT EXISTS (SELECT 1 FROM phone_session_grants WHERE token_hash=NEW.token_hash AND user_id=NEW.user_id)
                BEGIN SELECT RAISE(ABORT, 'Phone verification is required for this account'); END;
                CREATE TRIGGER IF NOT EXISTS consume_phone_session_grant AFTER INSERT ON auth_sessions
                BEGIN DELETE FROM phone_session_grants WHERE token_hash=NEW.token_hash; END;
            """)

    def _key(self, user_id, nonce):
        return hmac.digest(self.secret, b"phone-authentication\0" + user_id.encode() + b"\0" + nonce, "sha256")[:20]

    def _backup_digest(self, user_id, code):
        return hmac.digest(self.secret, f"phone-backup\0{user_id}\0{code}".encode(), "sha256")

    def _eligible(self, session):
        user = session["user"]
        if user.get("personalProfile") is True and user.get("id") == self.owner_id:
            return True
        password = os.environ.get("K1ND_MODERATOR_PASSWORD", "")
        return user.get("id") == "u_admin" and user.get("role") == "admin" and len(password) >= 16 and bool(password.strip())

    def status(self, session):
        eligible = self._eligible(session)
        with self.platform.lock, closing(self.platform.connect()) as db:
            enabled = eligible and db.execute("SELECT 1 FROM phone_authentication WHERE user_id=?", (session["user"]["id"],)).fetchone() is not None
        return {"eligible":eligible, "enabled":enabled}

    def _session(self, db, session, now):
        if not self._eligible(session):
            raise PermissionError("This account cannot manage two-step verification.")
        user_id = session["user"]["id"]
        row = db.execute("""SELECT u.* FROM platform_users u JOIN auth_sessions s ON s.user_id=u.user_id
            WHERE u.user_id=? AND u.active=1 AND s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?""",
            (user_id, session["tokenHash"], now.isoformat())).fetchone()
        if not row or (user_id == "u_admin" and row["role"] != "admin"):
            raise PermissionError("Sign in again to manage phone verification.")
        return row

    @staticmethod
    def _limit(db, failure_key, now):
        threshold = (now - timedelta(minutes=10)).isoformat()
        db.execute("DELETE FROM auth_failures WHERE user_id=? AND created_at<?", (failure_key, threshold))
        total = db.execute("SELECT COUNT(*) FROM auth_failures WHERE user_id=? AND created_at>=?",
                           (failure_key, threshold)).fetchone()[0]
        if total >= 8:
            raise PhoneCodeInvalid("Too many attempts. Try again in ten minutes.")

    @staticmethod
    def _failure(db, failure_key, now, message):
        db.execute("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES(?,'phone',?)",
                   (failure_key, now.isoformat()))
        db.commit()
        raise PhoneCodeInvalid(message)

    def _confirm_password(self, db, row, password, now):
        failure_key = "phone-settings:" + row["user_id"]
        self._limit(db, failure_key, now)
        if row["user_id"] == "u_admin":
            valid = moderator_credential_matches(password)
        else:
            valid = (isinstance(password, str) and 12 <= len(password) <= 128 and row["pin_salt"] and row["pin_hash"]
                     and hmac.compare_digest(row["pin_hash"], self.password_hash(password, row["pin_salt"])))
        if not valid:
            self._failure(db, failure_key, now, "The current password wasn’t recognised.")

    def _match(self, key, code, now, last_step=-1):
        if not re.fullmatch(r"[0-9]{6}", code):
            return None
        now_step = int(now.timestamp()) // 30
        for step in (now_step, now_step-1, now_step+1):
            if step > last_step and hmac.compare_digest(_totp(key, step), code):
                return step
        return None

    @staticmethod
    def _code(value):
        return value.replace(" ", "").replace("-", "") if isinstance(value, str) and len(value) <= 40 else ""

    def _consume(self, db, row, value, now):
        user_id = row["user_id"]
        code = self._code(value)
        if re.fullmatch(r"[0-9]{20}", code):
            return bool(db.execute("DELETE FROM phone_recovery_codes WHERE user_id=? AND digest=?",
                                   (user_id, self._backup_digest(user_id, code))).rowcount)
        step = self._match(self._key(user_id, row["nonce"]), code, now, row["last_step"])
        if step is None:
            return False
        db.execute("UPDATE phone_authentication SET last_step=? WHERE user_id=?", (step, user_id))
        return True

    def check_login(self, db, user_id, code):
        """Require the second factor inside the password/session transaction."""
        row = db.execute("SELECT * FROM phone_authentication WHERE user_id=?", (user_id,)).fetchone()
        if not row:
            return False
        if code is None or code == "":
            raise PhoneCodeRequired("Enter a code from your authenticator app or a backup code.")
        now = self.clock()
        failure_key = "phone-login:" + user_id
        self._limit(db, failure_key, now)
        if not self._consume(db, row, code, now):
            self._failure(db, failure_key, now, "Use a fresh authenticator code or an unused backup code.")
        db.execute("DELETE FROM auth_failures WHERE user_id=?", (failure_key,))
        return True

    def begin(self, session, password):
        now = self.clock()
        nonce = secrets.token_bytes(24)
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = self._session(db, session, now)
            user_id = row["user_id"]
            self._confirm_password(db, row, password, now)
            if db.execute("SELECT 1 FROM phone_authentication WHERE user_id=?", (user_id,)).fetchone():
                raise ValueError("Phone verification is already enabled.")
            db.execute("""INSERT INTO phone_enrolments VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE
                SET token_hash=excluded.token_hash,nonce=excluded.nonce,expires_at=excluded.expires_at""",
                (user_id, session["tokenHash"], nonce, (now+timedelta(minutes=10)).isoformat()))
            db.execute("DELETE FROM auth_failures WHERE user_id=?", ("phone-settings:" + user_id,))
        key = base64.b32encode(self._key(user_id, nonce)).decode("ascii")
        label = quote("K1ND.WORLD:" + session["user"]["handle"], safe="")
        uri = "otpauth://totp/" + label + "?" + urlencode({"secret":key, "issuer":"K1ND.WORLD", "digits":6, "period":30})
        image = BytesIO()
        qrcode.make(uri).save(image, format="PNG")
        return {"key":key, "qr":"data:image/png;base64," + base64.b64encode(image.getvalue()).decode("ascii")}

    def confirm(self, session, value):
        now = self.clock()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            user_id = self._session(db, session, now)["user_id"]
            pending = db.execute("""SELECT nonce FROM phone_enrolments WHERE user_id=? AND token_hash=?
                                AND expires_at>?""", (user_id, session["tokenHash"], now.isoformat())).fetchone()
            if not pending:
                raise ValueError("This setup expired. Start again to get a fresh setup code.")
            failure_key = "phone-enrol:" + user_id
            self._limit(db, failure_key, now)
            step = self._match(self._key(user_id, pending["nonce"]), self._code(value), now)
            if step is None:
                self._failure(db, failure_key, now, "Enter the current six-digit code shown on your phone.")
            db.execute("INSERT INTO phone_authentication(user_id,nonce,last_step) VALUES (?,?,?)",
                       (user_id, pending["nonce"], step))
            db.execute("DELETE FROM phone_enrolments WHERE user_id=?", (user_id,))
            db.execute("DELETE FROM auth_failures WHERE user_id=?", (failure_key,))
            codes = set()
            while len(codes) < 8:
                codes.add(f"{secrets.randbelow(10**20):020d}")
            db.executemany("INSERT INTO phone_recovery_codes VALUES (?,?)",
                           [(user_id, self._backup_digest(user_id, code)) for code in codes])
            db.execute("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND token_hash<>? AND revoked_at IS NULL",
                       (now.isoformat(), user_id, session["tokenHash"]))
            return {"enabled":True, "backupCodes":[" ".join(code[start:start+4] for start in range(0, 20, 4)) for code in sorted(codes)]}

    def disable(self, session, password, code):
        now = self.clock()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            user = self._session(db, session, now)
            user_id = user["user_id"]
            self._confirm_password(db, user, password, now)
            row = db.execute("SELECT * FROM phone_authentication WHERE user_id=?", (user_id,)).fetchone()
            failure_key = "phone-settings:" + user_id
            if row and not self._consume(db, row, code, now):
                self._failure(db, failure_key, now, "Use a fresh authenticator code or an unused backup code.")
            db.execute("DELETE FROM phone_authentication WHERE user_id=?", (user_id,))
            db.execute("DELETE FROM phone_recovery_codes WHERE user_id=?", (user_id,))
            db.execute("DELETE FROM phone_enrolments WHERE user_id=?", (user_id,))
            db.execute("DELETE FROM auth_failures WHERE user_id=?", (failure_key,))
            return {"enabled":False}
