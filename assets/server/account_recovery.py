"""Owner-assisted, single-use personal-account recovery without automatic sign-in."""
import hashlib
import hmac
import json
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from platform_store import DEFAULT_DEMO_PINS, _hash_pin


CODE_MINUTES = 20
PUBLIC_FAILURE = "We couldn’t reset this account. Check the handle and code, or ask the person who issued it for help."


class RecoveryInvalid(ValueError):
    pass


class RecoveryPasswordInvalid(ValueError):
    pass


class RecoveryRateLimited(Exception):
    def __init__(self, public=False, retry_after=900):
        self.retry_after = max(1, int(retry_after))
        super().__init__("We couldn’t reset this account. Wait before trying again, or ask the person who issued the code for help."
                         if public else "Too many recovery codes were issued. Try again later.")


class AccountRecovery:
    def __init__(self, platform, owner_access):
        self.platform, self.owner_access = platform, owner_access
        self.lock, self.secret = platform.lock, platform.evidence.secret
        with self.lock, platform.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS account_recovery_codes (
                    recovery_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    code_hash TEXT NOT NULL UNIQUE, password_version TEXT NOT NULL,
                    issued_by TEXT NOT NULL REFERENCES platform_users(user_id), issue_address_hash TEXT NOT NULL,
                    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, invalidated_at TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_recovery_target ON account_recovery_codes(user_id,created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_recovery_issuer ON account_recovery_codes(issued_by,created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_recovery_address ON account_recovery_codes(issue_address_hash,created_at DESC);
            """)

    def _digest(self, scope, value):
        return hmac.new(self.secret, scope.encode("ascii") + b"\0" + value.encode("utf-8"), hashlib.sha256).hexdigest()

    @staticmethod
    def _handle(value):
        if not isinstance(value, str):
            return None
        handle = value.strip().lower()
        if handle.startswith("@"):
            handle = handle[1:]
        return handle if re.fullmatch(r"[a-z][a-z0-9]{2,23}", handle) else None

    @staticmethod
    def _password_version(row):
        return hashlib.sha256(bytes(row["pin_salt"] or b"") + bytes(row["pin_hash"] or b"")).hexdigest()

    @staticmethod
    def _personal(row):
        if not row or not row["active"] or row["user_id"] in DEFAULT_DEMO_PINS:
            return False
        try:
            profile = json.loads(row["profile_json"])
        except (TypeError, ValueError):
            return False
        return isinstance(profile, dict) and profile.get("personalProfile") is True

    @staticmethod
    def _target(db, handle):
        return db.execute("""SELECT * FROM platform_users WHERE active=1
            AND lower(json_extract(profile_json,'$.handle'))=?""", (handle,)).fetchone() if handle else None

    def _actor(self, db, session, now):
        if not isinstance(session, dict) or not isinstance(session.get("user"), dict) or not isinstance(session.get("tokenHash"), str):
            raise PermissionError("Signed-in staff access is required to issue recovery codes.")
        row = db.execute("""SELECT u.* FROM platform_users u JOIN auth_sessions s ON s.user_id=u.user_id
            WHERE u.user_id=? AND s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.active=1""",
            (session["user"].get("id"), session["tokenHash"], now.isoformat())).fetchone()
        if not row:
            raise PermissionError("Signed-in staff access is required to issue recovery codes.")
        moderator = row["role"] == "admin"
        if not moderator and not self.owner_access.status_in_transaction(db, session)["unlocked"]:
            db.commit()
            raise PermissionError("Unlock Owner controls or sign in as a moderator to issue recovery codes.")
        return row["user_id"], moderator

    def issue(self, session, payload, remote_address="local"):
        if not isinstance(payload, dict) or set(payload) != {"handle", "verified"} or payload.get("verified") is not True:
            raise ValueError("Confirm that you have verified the recipient, and provide their exact personal handle.")
        handle = self._handle(payload.get("handle"))
        if not handle:
            raise ValueError("Enter the exact handle of an existing personal profile.")
        address_hash = self._digest("recovery-issuer-address", str(remote_address or "local")[:120])
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            now = datetime.now(timezone.utc)
            actor_id, moderator = self._actor(db, session, now)
            target = self._target(db, handle)
            if not self._personal(target):
                raise ValueError("No active personal profile has that exact handle.")
            if target["user_id"] == self.owner_access.environ.get("K1ND_OWNER_PROFILE_ID") and not moderator:
                raise PermissionError("A moderator must independently verify recovery for the designated Owner account.")
            since = (now - timedelta(hours=1)).isoformat()
            quota_queries = (
                ("issued_by", actor_id, 10), ("user_id", target["user_id"], 3),
                ("issue_address_hash", address_hash, 20),
            )
            for column, identity, maximum in quota_queries:
                count = db.execute("SELECT COUNT(*) FROM account_recovery_codes WHERE " + column + "=? AND created_at>=?", (identity, since)).fetchone()[0]
                if count >= maximum:
                    raise RecoveryRateLimited(retry_after=3600)
            code = secrets.token_urlsafe(32)
            identifier, created = "reset_" + uuid.uuid4().hex, now.isoformat()
            expiry = (now + timedelta(minutes=CODE_MINUTES)).isoformat()
            db.execute("UPDATE account_recovery_codes SET invalidated_at=? WHERE user_id=? AND used_at IS NULL AND invalidated_at IS NULL", (created, target["user_id"]))
            db.execute("""INSERT INTO account_recovery_codes
                (recovery_id,user_id,code_hash,password_version,issued_by,issue_address_hash,created_at,expires_at)
                VALUES (?,?,?,?,?,?,?,?)""", (identifier, target["user_id"], self._digest("recovery-code", code),
                    self._password_version(target), actor_id, address_hash, created, expiry))
            return {"code": code, "recovery": {"id": identifier, "handle": handle, "createdAt": created, "expiresAt": expiry}}

    def reset(self, payload, remote_address="local"):
        if not isinstance(payload, dict) or set(payload) != {"handle", "code", "newPassword"}:
            raise RecoveryInvalid(PUBLIC_FAILURE)
        password = payload.get("newPassword")
        if not isinstance(password, str) or not 12 <= len(password) <= 128:
            raise RecoveryPasswordInvalid("Choose a password of 12–128 characters.")
        try:
            password.encode("utf-8")
        except UnicodeError:
            raise RecoveryPasswordInvalid("Choose a password of 12–128 characters.") from None
        handle, code = self._handle(payload.get("handle")), payload.get("code")
        valid_code = isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_-]{43}", code)
        code_hash = self._digest("recovery-code", code if valid_code else "invalid-code")
        address = str(remote_address or "local")[:120]
        handle_key = "recovery-reset:" + self._digest("recovery-handle", handle or "invalid-handle")
        with self.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            now = datetime.now(timezone.utc)
            since = (now - timedelta(minutes=15)).isoformat()
            for scope, maximum in ((handle_key, 8), ("recovery-reset-ip", 30)):
                count = db.execute("SELECT COUNT(*) FROM auth_failures WHERE user_id=? AND remote_address=? AND created_at>=?", (scope, address, since)).fetchone()[0]
                if count >= maximum:
                    raise RecoveryRateLimited(public=True)
            for scope in (handle_key, "recovery-reset-ip"):
                db.execute("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES (?,?,?)", (scope, address, now.isoformat()))
            saved = db.execute("SELECT * FROM account_recovery_codes WHERE code_hash=?", (code_hash,)).fetchone()
            target = self._target(db, handle)
            if (not valid_code or not self._personal(target) or not saved or saved["user_id"] != target["user_id"]
                    or saved["used_at"] or saved["invalidated_at"] or saved["expires_at"] <= now.isoformat()
                    or not hmac.compare_digest(saved["password_version"], self._password_version(target))):
                db.commit()
                raise RecoveryInvalid(PUBLIC_FAILURE)
            salt = secrets.token_bytes(16)
            db.execute("UPDATE platform_users SET pin_salt=?,pin_hash=? WHERE user_id=?", (salt, _hash_pin(password, salt), target["user_id"]))
            db.execute("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", (now.isoformat(), target["user_id"]))
            # On a verified recovery reset, re-enrol passkeys on trusted devices.
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='passkey_users'").fetchone():
                db.execute("DELETE FROM passkey_users WHERE user_id=?", (target["user_id"],))
            db.execute("UPDATE owner_staff_grants SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", (now.isoformat(), target["user_id"]))
            db.execute("UPDATE account_recovery_codes SET used_at=? WHERE recovery_id=?", (now.isoformat(), saved["recovery_id"]))
            db.execute("UPDATE account_recovery_codes SET invalidated_at=? WHERE user_id=? AND recovery_id<>? AND used_at IS NULL AND invalidated_at IS NULL", (now.isoformat(), target["user_id"], saved["recovery_id"]))
            return {"passwordReset": True, "signInRequired": True}
