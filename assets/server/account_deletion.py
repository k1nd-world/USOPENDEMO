"""Verified deletion requests, private receipts and Owner-only fulfilment."""
import base64
from calendar import monthrange
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import logging
import os
import re
import uuid
from zoneinfo import ZoneInfo

from account_erasure import AccountErasureReviewRequired, erase_account
from account_erasure_checkpoint import decode_checkpoint, encode_checkpoint
from account_erasure_journal import append_record, configured_journal, subject_tag
from deletion_receipt_retention import receipt_expired
from platform_store import _hash_pin


REFERENCE = re.compile(r"del_[A-Za-z0-9_-]{43}")
REQUEST_ID = re.compile(r"acd_[0-9a-f]{32}")
UK_TIME = ZoneInfo("Europe/London")
LOG = logging.getLogger(__name__)
ERASURE_PAUSED = "Permanent deletion is paused while the independent backup archive is being set up."


def _response_due(now):
    local = now.astimezone(UK_TIME)
    year, month = (local.year + 1, 1) if local.month == 12 else (local.year, local.month + 1)
    return local.replace(year=year, month=month, day=min(local.day, monthrange(year, month)[1]),
                         hour=23, minute=59, second=59, microsecond=0).astimezone(timezone.utc)


def _reference(secret, request_id):
    value = hmac.digest(secret, b"account-deletion-reference\0" + request_id.encode(), "sha256")
    return "del_" + base64.urlsafe_b64encode(value).decode().rstrip("=")


def _reference_hash(reference):
    return hashlib.sha256(reference.encode()).hexdigest()


def record_completion(db, secret, record):
    reference_hash = _reference_hash(_reference(secret, record["id"]))
    return db.execute("""INSERT INTO account_deletion_requests
        (id,user_id,reference_hash,state,requested_at,due_at,resolved_at) VALUES (?,NULL,?,'completed',?,?,?)
        ON CONFLICT(id) DO UPDATE SET user_id=NULL,state='completed',resolved_at=excluded.resolved_at
        RETURNING *""", (record["id"], reference_hash, record["requestedAt"], record["dueAt"],
                         record["resolvedAt"])).fetchone()


class DeletionConflict(ValueError):
    pass


class DeletionLimited(ValueError):
    pass


class DeletionUnavailable(RuntimeError):
    pass


class AccountDeletion:
    def __init__(self, platform, owner_access, phone_auth, environ=None, clock=None, *, notify_arena=None):
        self.platform, self.owner_access, self.phone_auth = platform, owner_access, phone_auth
        self.environ = os.environ if environ is None else environ
        self.clock = clock if clock is not None else lambda: datetime.now(timezone.utc)
        self.notify_arena = notify_arena
        self.secret = platform.evidence.secret
        with platform.lock, closing(platform.connect()) as db, db:
            self.initialize(db)

    @staticmethod
    def initialize(db):
        db.execute("""CREATE TABLE IF NOT EXISTS account_deletion_requests (
            id TEXT PRIMARY KEY, user_id TEXT REFERENCES platform_users(user_id),
            reference_hash TEXT NOT NULL UNIQUE,
            state TEXT NOT NULL CHECK(state IN ('pending','cancelled','completed')),
            requested_at TEXT NOT NULL, due_at TEXT NOT NULL, resolved_at TEXT
        )""")
        db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_account_deletion
            ON account_deletion_requests(user_id) WHERE state='pending'""")
        db.execute("""CREATE INDEX IF NOT EXISTS idx_account_deletion_owner_queue
            ON account_deletion_requests(state, requested_at)""")
        db.execute("""CREATE TABLE IF NOT EXISTS account_erasure_checkpoints (
            request_id TEXT PRIMARY KEY REFERENCES account_deletion_requests(id) ON DELETE CASCADE,
            subject TEXT NOT NULL, prepared_at TEXT NOT NULL
        )""")

    @staticmethod
    def _projection(row):
        return {"state": row["state"], "requestedAt": row["requested_at"],
                "dueAt": row["due_at"], "resolvedAt": row["resolved_at"]} if row else None

    @staticmethod
    def _active_account(db, session, now):
        return db.execute("""SELECT u.* FROM platform_users u JOIN auth_sessions s USING (user_id)
            WHERE u.user_id=? AND u.active=1 AND s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?""",
            (session["user"]["id"], session["tokenHash"], now.isoformat())).fetchone()

    def _ineligible(self, row):
        if not row or row["role"] == "admin":
            return "personal_profile_required"
        if json.loads(row["profile_json"]).get("personalProfile") is not True:
            return "personal_profile_required"
        if row["user_id"] == self.owner_access.environ.get("K1ND_OWNER_PROFILE_ID"):
            return "owner_handoff"
        return None

    @staticmethod
    def _pending(db, user_id):
        return db.execute("SELECT * FROM account_deletion_requests WHERE user_id=? AND state='pending'",
                          (user_id,)).fetchone()

    def member_status(self, session):
        now = self.clock()
        with closing(self.platform.connect()) as db, db:
            db.execute("BEGIN")
            row = self._active_account(db, session, now)
            reason = self._ineligible(row)
            if reason:
                return {"eligible": False, "requiresCode": False, "reason": reason, "request": None}
            user_id = row["user_id"]
            code = db.execute("SELECT 1 FROM phone_authentication WHERE user_id=?", (user_id,)).fetchone()
            return {"eligible": True, "requiresCode": bool(code), "request": self._projection(self._pending(db, user_id))}

    def request(self, session, payload, *, reference_only=False):
        if (not isinstance(payload, dict) or payload.keys() - {"password", "code", "confirm"}
                or payload.get("confirm") is not True or not isinstance(payload.get("password"), str)
                or len(payload["password"]) > 128 or
                ("code" in payload and (not isinstance(payload["code"], str) or len(payload["code"]) > 40))):
            raise ValueError("Confirm the deletion request and enter your current sign-in details.")
        now = self.clock()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = self._active_account(db, session, now)
            if self._ineligible(row):
                raise PermissionError("This profile can’t use this form. Contact the privacy team for help.")
            user_id = row["user_id"]
            self._confirm(db, row, payload, now)
            current = self._pending(db, user_id)
            if current:
                return self._projection(current), _reference(self.secret, current["id"]), False
            if reference_only:
                raise DeletionConflict("There is no pending deletion request.")
            request_id = "acd_" + uuid.uuid4().hex
            reference = _reference(self.secret, request_id)
            db.execute("""INSERT INTO account_deletion_requests
                (id,user_id,reference_hash,state,requested_at,due_at) VALUES (?,?,?,'pending',?,?)""",
                (request_id, user_id, _reference_hash(reference), now.isoformat(), _response_due(now).isoformat()))
            return self._projection(self._pending(db, user_id)), reference, True

    def _confirm(self, db, row, payload, now):
        key = "account-deletion:" + row["user_id"]
        cutoff = (now - timedelta(minutes=10)).isoformat()
        db.execute("DELETE FROM auth_failures WHERE user_id=? AND created_at<?", (key, cutoff))
        if db.execute("SELECT COUNT(*) FROM auth_failures WHERE user_id=?", (key,)).fetchone()[0] >= 8:
            raise DeletionLimited("Too many attempts. Try again in ten minutes.")
        password = payload["password"]
        try:
            valid = (row["pin_salt"] and row["pin_hash"]
                     and hmac.compare_digest(row["pin_hash"], _hash_pin(password, row["pin_salt"])))
        except UnicodeError:
            valid = False
        if not valid:
            db.execute("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES (?,'account-deletion',?)",
                       (key, now.isoformat()))
            db.commit()
            raise PermissionError("The current password wasn’t recognised.")
        self.phone_auth.check_login(db, row["user_id"], payload.get("code"))
        db.execute("DELETE FROM auth_failures WHERE user_id=?", (key,))

    def cancel(self, session, payload):
        if payload != {}:
            raise ValueError("Use the Cancel request button.")
        now = self.clock()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = self._active_account(db, session, now)
            if not row:
                raise PermissionError("Sign in again to cancel the request.")
            request = self._pending(db, row["user_id"])
            if not request:
                return None
            updated = db.execute("""UPDATE account_deletion_requests SET state='cancelled',
                user_id=NULL,resolved_at=? WHERE id=? AND state='pending' RETURNING *""",
                (now.isoformat(), request["id"])).fetchone()
            return self._projection(updated)

    def public_status(self, payload):
        if (not isinstance(payload, dict) or set(payload) != {"reference"}
                or not isinstance(payload["reference"], str) or not REFERENCE.fullmatch(payload["reference"])):
            raise ValueError("Enter your full private deletion reference.")
        with closing(self.platform.connect()) as db:
            row = db.execute("SELECT * FROM account_deletion_requests WHERE reference_hash=?",
                             (_reference_hash(payload["reference"]),)).fetchone()
            if row and receipt_expired(row["state"], row["resolved_at"], self.clock()):
                return None
            return self._projection(row)

    def _owner_gate(self, db, session):
        if not self.owner_access.status_in_transaction(db, session)["unlocked"]:
            raise PermissionError("Unlock Owner controls to manage deletion requests.")

    def _checkpoint_enabled(self):
        return self.environ.get("K1ND_ACCOUNT_ERASURE_POLICY") == "checkpoint-v1"

    def owner_queue(self, session):
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._owner_gate(db, session)
            path = configured_journal(self.environ, self.platform.evidence.data_dir, self.secret)
            rows = db.execute("""SELECT r.*, json_extract(u.profile_json,'$.handle') AS handle,
                c.request_id IS NOT NULL AS has_checkpoint
                FROM account_deletion_requests r LEFT JOIN platform_users u
                ON r.user_id=u.user_id AND u.active=1
                LEFT JOIN account_erasure_checkpoints c ON c.request_id=r.id
                ORDER BY (r.state='pending') DESC,
                    CASE WHEN r.state='pending' THEN r.requested_at END ASC, r.resolved_at DESC, r.id LIMIT 100""").fetchall()
            return {"canFulfil": bool(path) or self._checkpoint_enabled(),
                    "backupMode": "journal" if path else "checkpoint",
                    "requests": [{"id": row["id"], "handle": row["handle"],
                                  "hasCheckpoint": bool(row["has_checkpoint"]), **self._projection(row)} for row in rows]}

    @staticmethod
    def _confirmed_id(payload, keys):
        if (not isinstance(payload, dict) or set(payload) not in keys or payload["confirm"] is not True
                or not isinstance(payload["id"], str) or not REQUEST_ID.fullmatch(payload["id"])):
            raise ValueError("Choose and confirm a verified deletion request.")
        return payload["id"]

    @staticmethod
    def _checkpoint_binding(db, request_id):
        return db.execute("SELECT * FROM account_erasure_checkpoints WHERE request_id=?", (request_id,)).fetchone()

    @staticmethod
    def _checkpoint_record(request, binding):
        return {"id": request["id"], "subject": binding["subject"], "requestedAt": request["requested_at"],
                "dueAt": request["due_at"], "preparedAt": binding["prepared_at"], "resolvedAt": request["resolved_at"]}

    def _review_member(self, db, request):
        member = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (request["user_id"],)).fetchone()
        if self._ineligible(member):
            raise DeletionConflict("The account needs privacy team review before deletion.")
        return member

    def checkpoint(self, session, payload):
        request_id = self._confirmed_id(payload, ({"id", "confirm"},))
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._owner_gate(db, session)
            request = db.execute("SELECT * FROM account_deletion_requests WHERE id=?", (request_id,)).fetchone()
            if not request:
                raise DeletionConflict("This deletion request is no longer available.")
            binding = self._checkpoint_binding(db, request_id)
            if request["state"] == "pending":
                if not self._checkpoint_enabled():
                    raise DeletionUnavailable(ERASURE_PAUSED)
                member = self._review_member(db, request)
                if not binding:
                    binding = db.execute("""INSERT INTO account_erasure_checkpoints (request_id,subject,prepared_at)
                        VALUES (?,?,?) RETURNING *""",
                        (request_id, subject_tag(self.secret, member), self.clock().isoformat())).fetchone()
            if not binding:
                raise DeletionConflict("There is no backup file for this request.")
            phase = "prepared" if request["state"] == "pending" else request["state"]
            record = self._checkpoint_record(request, binding)
            return {"checkpoint": encode_checkpoint(self.secret, record, phase),
                    "filename": f"k1nd-erasure-{request_id}-{phase}.json"}

    def fulfil(self, session, payload):
        request_id = self._confirmed_id(payload, ({"id", "confirm"}, {"id", "confirm", "checkpoint", "archived"}))
        manual = "checkpoint" in payload
        if manual and payload["archived"] is not True:
            raise ValueError("Confirm the backup file is saved in the independent company archive.")
        supplied = decode_checkpoint(self.secret, payload["checkpoint"]) if manual else None
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("BEGIN IMMEDIATE")
            self._owner_gate(db, session)
            request = db.execute("SELECT * FROM account_deletion_requests WHERE id=?", (request_id,)).fetchone()
            binding = self._checkpoint_binding(db, request_id)
            if manual and request and request["state"] == "pending" and not self._checkpoint_enabled():
                raise DeletionUnavailable(ERASURE_PAUSED)
            if manual:
                if not request or request["state"] == "cancelled":
                    raise DeletionConflict("This deletion request is no longer pending.")
                if (not binding or supplied["phase"] != "prepared"
                        or supplied["record"] != {**self._checkpoint_record(request, binding), "resolvedAt": None}):
                    raise ValueError("Choose the original signed backup file for this request.")
            if request and request["state"] == "completed":
                return {"id": request_id, "hasCheckpoint": bool(binding), **self._projection(request)}
            if not request or request["state"] != "pending":
                raise DeletionConflict("This deletion request is no longer pending.")
            path = configured_journal(self.environ, self.platform.evidence.data_dir, self.secret)
            if not (path or manual):
                message = ("Save and confirm the independent backup file before completing deletion."
                           if self._checkpoint_enabled() else
                           ERASURE_PAUSED)
                raise DeletionUnavailable(message)
            member = self._review_member(db, request)
            now = self.clock()
            subject = subject_tag(self.secret, member)
            if binding and not hmac.compare_digest(binding["subject"], subject):
                raise DeletionConflict("This backup file belongs to a different account record. Contact the privacy team.")
            record = {"id": request_id, "subject": subject,
                      "requestedAt": request["requested_at"], "dueAt": request["due_at"], "resolvedAt": now.isoformat()}
            try:
                erased = erase_account(db, request["user_id"], now=record["resolvedAt"])
            except AccountErasureReviewRequired as error:
                raise DeletionConflict(str(error)) from error
            updated = record_completion(db, self.secret, record)
            if path:
                try:
                    append_record(path, self.secret, record)
                except OSError as error:
                    raise DeletionUnavailable("The restore journal could not be saved. The account is still open.") from error
            # In checkpoint mode the independent prepared record prevents an
            # ambiguous recovery until an operator has archived the outcome.
            result = {"id": request_id, "hasCheckpoint": bool(binding), **self._projection(updated)}
            db.commit()
            # Keep the shared lock until the new revision is visible so
            # another room change cannot reuse it while live clients wait.
            if self.notify_arena and erased.get("arenaRevision") is not None:
                try:
                    self.notify_arena(erased["arenaRevision"])
                except Exception as error:
                    LOG.error("Matchday could not announce the committed account erasure (%s)", type(error).__name__)
            return result
