"""Private, short-lived owner grants bound to an existing personal session."""
import hashlib
import hmac
import json
import os
import re
from datetime import datetime, timedelta, timezone


GRANT_MINUTES = 15
FAILURE_LIMIT = 8
FAILURE_MINUTES = 10
OWNER_PASSWORD_ROUNDS = 600_000


class OwnerAccess:
    def __init__(self, platform, environ=None):
        self.platform = platform
        self._mutex = platform.lock
        self.environ = os.environ if environ is None else environ
        with self._mutex, platform.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS owner_staff_grants (
                    token_hash TEXT PRIMARY KEY REFERENCES auth_sessions(token_hash) ON DELETE CASCADE,
                    user_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    credential_version TEXT NOT NULL, granted_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL, revoked_at TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_owner_staff_expiry ON owner_staff_grants(expires_at);
            """)
            owner, _, version = self._config()
            self._invalidate_rotated(db, owner, version, datetime.now(timezone.utc))

    def _credential(self):
        verifier = self.environ.get("K1ND_OWNER_PASSWORD_VERIFIER")
        if verifier is not None:
            if not isinstance(verifier, str) or not re.fullmatch(r"[0-9a-f]{32}:[0-9a-f]{64}", verifier):
                return None
            salt, digest = verifier.split(":")
            return bytes.fromhex(salt), bytes.fromhex(digest)

        password = self.environ.get("K1ND_MODERATOR_PASSWORD", "")
        if not isinstance(password, str) or len(password) < 16 or not password.strip():
            return None
        try:
            return None, password.encode("utf-8")
        except UnicodeError:
            return None

    def _config(self):
        owner = self.environ.get("K1ND_OWNER_PROFILE_ID", "")
        if not isinstance(owner, str) or not owner or len(owner) > 80:
            return None, None, None
        try:
            owner_key = owner.encode("utf-8")
        except UnicodeError:
            return None, None, None
        credential = self._credential()
        if credential is None:
            return owner, None, None
        salt, expected = credential
        if salt is None:
            message = b"k1nd-owner-access-v1\0" + owner_key + b"\0" + expected
        else:
            message = b"k1nd-owner-access-v2\0" + owner_key + b"\0" + salt + expected
        version = hmac.new(self.platform.evidence.secret, message, hashlib.sha256).hexdigest()
        return owner, credential, version

    @staticmethod
    def _matches(credential, password):
        salt, expected = credential
        if not isinstance(password, str):
            return False
        if salt is not None and (not 16 <= len(password) <= 128 or not password.strip()):
            return False
        try:
            candidate = password.encode("utf-8")
        except UnicodeError:
            return False
        if salt is not None:
            candidate = hashlib.pbkdf2_hmac("sha256", candidate, salt, OWNER_PASSWORD_ROUNDS)
        return hmac.compare_digest(candidate, expected)

    @staticmethod
    def _empty(eligible=False):
        return {"eligible": eligible, "unlocked": False, "expiresAt": None}

    @staticmethod
    def _date(value):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed.astimezone(timezone.utc) if parsed.tzinfo else None
        except (AttributeError, ValueError, TypeError):
            return None

    def _invalidate_rotated(self, db, owner, version, now):
        # Persist invalidation so restoring an older configuration cannot
        # resurrect a grant that was observed under a rotated secret/owner.
        if not owner or not version:
            db.execute("UPDATE owner_staff_grants SET revoked_at=? WHERE revoked_at IS NULL", (now.isoformat(),))
        else:
            db.execute("""UPDATE owner_staff_grants SET revoked_at=? WHERE revoked_at IS NULL
                AND (user_id<>? OR credential_version<>?)""", (now.isoformat(), owner, version))

    def _principal(self, db, session, owner, now):
        if not owner or not isinstance(session, dict) or not isinstance(session.get("user"), dict):
            return None
        token, user_id = session.get("tokenHash"), session["user"].get("id")
        if not token and isinstance(session.get("token"), str):
            try:
                token = hashlib.sha256(session["token"].encode("utf-8")).hexdigest()
            except UnicodeError:
                return None
        if not isinstance(token, str) or not token or user_id != owner:
            return None
        # Session, account and grant share one SQL snapshot. Caller-provided
        # role, personal-profile flags and expiry never authorize owner access.
        row = db.execute("""SELECT s.token_hash,s.user_id,s.expires_at AS session_expires,
                u.profile_json,g.credential_version,g.granted_at,g.expires_at AS grant_expires,g.revoked_at
            FROM auth_sessions s JOIN platform_users u ON u.user_id=s.user_id
            LEFT JOIN owner_staff_grants g ON g.token_hash=s.token_hash AND g.user_id=s.user_id
            WHERE s.token_hash=? AND s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.active=1""",
            (token, owner, now.isoformat())).fetchone()
        if not row:
            return None
        try:
            profile = json.loads(row["profile_json"])
        except (TypeError, ValueError):
            return None
        if not isinstance(profile, dict) or profile.get("personalProfile") is not True:
            return None
        session_expiry = self._date(row["session_expires"])
        return row if session_expiry and session_expiry > now else None

    def _status(self, row, version, now):
        if not row:
            return self._empty()
        if not version or row["credential_version"] != version or row["revoked_at"]:
            return self._empty(True)
        granted, expiry, session_expiry = (self._date(row[key]) for key in ("granted_at", "grant_expires", "session_expires"))
        if not granted or not expiry or not session_expiry or granted > now:
            return self._empty(True)
        expiry = min(expiry, granted + timedelta(minutes=GRANT_MINUTES), session_expiry)
        return {"eligible": True, "unlocked": True, "expiresAt": expiry.isoformat()} if expiry > now else self._empty(True)

    def status(self, session):
        with self._mutex, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            return self.status_in_transaction(db, session)

    def status_in_transaction(self, db, session, *, invalidate=True):
        """Recheck a grant in the caller's transaction; persist revocations when writable."""
        owner, _, version = self._config()
        now = datetime.now(timezone.utc)
        if invalidate:
            self._invalidate_rotated(db, owner, version, now)
        return self._status(self._principal(db, session, owner, now), version, now)

    def unlock(self, session, credential, remote_address="local"):
        address = str(remote_address or "local")[:120]
        with self._mutex, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            owner, configured_credential, version = self._config()
            now = datetime.now(timezone.utc)
            failure_key = "owner-access:" + str(owner or "")
            self._invalidate_rotated(db, owner, version, now)
            row = self._principal(db, session, owner, now)
            if not row:
                db.commit()
                raise PermissionError("This signed-in account does not have owner access.")
            if not configured_credential or not version:
                # Commit a configuration invalidation even though unlock fails.
                db.commit()
                raise PermissionError("The Owner password is not configured.")
            failures = db.execute("""SELECT COUNT(*) FROM auth_failures WHERE user_id=?
                AND remote_address=? AND created_at>=?""", (failure_key, address,
                (now - timedelta(minutes=FAILURE_MINUTES)).isoformat())).fetchone()[0]
            if failures >= FAILURE_LIMIT:
                db.commit()
                raise PermissionError("Too many unsuccessful owner-access attempts. Try again in ten minutes.")
            if not self._matches(configured_credential, credential):
                db.execute("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES (?,?,?)",
                           (failure_key, address, now.isoformat()))
                db.commit()
                raise PermissionError("The Owner password was not recognised.")
            now = datetime.now(timezone.utc)
            session_expiry = self._date(row["session_expires"])
            if session_expiry <= now:
                db.commit()
                raise PermissionError("Sign in again to unlock Owner controls.")
            expiry = min(now + timedelta(minutes=GRANT_MINUTES), session_expiry)
            db.execute("""INSERT INTO owner_staff_grants(token_hash,user_id,credential_version,granted_at,expires_at,revoked_at)
                VALUES (?,?,?,?,?,NULL) ON CONFLICT(token_hash) DO UPDATE SET
                user_id=excluded.user_id,credential_version=excluded.credential_version,
                granted_at=excluded.granted_at,expires_at=excluded.expires_at,revoked_at=NULL""",
                (row["token_hash"], owner, version, now.isoformat(), expiry.isoformat()))
            db.execute("DELETE FROM auth_failures WHERE user_id=? AND remote_address=?", (failure_key, address))
            return {"eligible": True, "unlocked": True, "expiresAt": expiry.isoformat()}

    def lock(self, session):
        with self._mutex, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            owner, _, version = self._config()
            now = datetime.now(timezone.utc)
            self._invalidate_rotated(db, owner, version, now)
            row = self._principal(db, session, owner, now)
            if not row:
                return self._empty()
            db.execute("UPDATE owner_staff_grants SET revoked_at=? WHERE token_hash=? AND user_id=?",
                       (now.isoformat(), row["token_hash"], owner))
            return self._empty(True)
