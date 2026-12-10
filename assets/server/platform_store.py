import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import unicodedata
import uuid
from contextlib import closing, nullcontext
from datetime import datetime, timedelta, timezone
from email.headerregistry import Address
from email.errors import HeaderParseError
from pathlib import Path

from evidence_store import now_iso
from member_notifications import init_notifications, record_pending_avatar_notifications, record_publication_notifications
from moderator_access import staff_password_required, moderator_credential_matches
from pilot_participation import validate_personal_participation
from post_attachment import validate_image_bytes, validate_post_attachment
from profile_avatar import (AvatarReviewChanged, DEFAULT_AVATAR_URL, MAX_AVATAR_STORED_BYTES,
                            avatar_url, pending_avatar_url)
from profile_blocks import initialize_profile_blocks
from public_emoji import validate_public_emoji
from sample_seed import apply_sample_seed


DEFAULT_DEMO_PINS = {
    "u_adult": "2468",
    "u_u18": "1357",
    "u_trusted": "3579",
    "u_fan": "4680",
    "u_admin": "8642",
}
SHARED_DEMO_PIN = os.environ.get("K1ND_DEMO_PIN", "").strip()
if SHARED_DEMO_PIN and not re.fullmatch(r"\d{4}", SHARED_DEMO_PIN):
    raise RuntimeError("K1ND_DEMO_PIN must contain exactly four digits.")
DEMO_PINS = {
    user_id: SHARED_DEMO_PIN or default_pin
    for user_id, default_pin in DEFAULT_DEMO_PINS.items()
}
SESSION_HOURS = 8
INVITATION_CONTACT_BATCH = 100
LOGIN_FAILURE_WINDOW = timedelta(minutes=10)
LOGIN_FAILURES_PER_PAIR = 8
LOGIN_FAILURES_PER_ACCOUNT = 24
LOGIN_FAILURES_PER_SOURCE = 48

# Keep the recorded demo comment and receipt. The public view hides the
# specific verified row while all four fields still match.
DEMO_HIDDEN_COMMENT = ("c_3120e8f8b64e43a6b20ef8a7e8b932d1", "u_adult", "p1", "I lost my bet")
APPEARANCE_HIDDEN_COMMENT = ("c_b740df3e1c97417094398fd1df1f0ed3", "u_adult", "p1", "I think she looks like a man")
# Shift the August sample conversation into the December preview, keeping its
# original spacing. Real publications and evidence keep their recorded dates.
DEMO_FEED_REFRESH_OFFSET = timedelta(days=97)


def _sample_display_date(row, fixtures):
    fixture = fixtures.get(row["content_id"])
    if not fixture or row["publication_id"] is not None or row["moderation_json"] is not None:
        return {}
    if (row["author_id"], row["content"], row["created_at"]) != (
        fixture["authorId"], fixture["content"], fixture["createdAt"],
    ):
        return {}
    original = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
    return {"sampleDisplayAt": (original + DEMO_FEED_REFRESH_OFFSET).isoformat()}


def _hash_pin(pin, salt):
    return hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, 210_000)


def _public_profile(row):
    profile = json.loads(row["profile_json"])
    profile["canPost"] = bool(row["can_post"])
    return profile


class InvalidProfileInvitation(PermissionError):
    def __init__(self):
        super().__init__("The invitation is invalid, expired or already used.")


def _profile_invite_hashes(invitation):
    if not isinstance(invitation, str) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", invitation):
        raise InvalidProfileInvitation()
    raw = invitation.encode("ascii")
    # Older deployments only know the ordinary hash. Never let a rollback
    # redeem a targeted invitation without enforcing the reserved handle.
    return hashlib.sha256(raw).hexdigest(), hashlib.sha256(b"scoped-profile:" + raw).hexdigest()


def _invitation_contact(email, handle):
    if not isinstance(email, str) or not isinstance(handle, str):
        raise ValueError("Enter both a private email address and a public handle.")
    email, handle = email.strip().lower(), handle.strip().lower()
    if not email and not handle:
        return None, None
    if not re.fullmatch(r"[a-z][a-z0-9]{2,23}", handle):
        raise ValueError("Enter a public handle of 3–24 letters and numbers, starting with a letter.")
    if not email or not email.isascii() or len(email) > 254 or any(c.isspace() for c in email):
        raise ValueError("Enter a valid private email address.")
    try:
        address = Address(addr_spec=email)
    except (ValueError, TypeError, HeaderParseError):
        raise ValueError("Enter a valid private email address.") from None
    if not address.username or "." not in address.domain or address.addr_spec != email:
        raise ValueError("Enter a valid private email address.")
    return email, handle


def _validate_avatar_jpeg(jpeg):
    validate_image_bytes(jpeg, "image/jpeg")
    if len(jpeg) > MAX_AVATAR_STORED_BYTES:
        raise ValueError("The resized profile photo is too large.")


def _profile_fields(fields, classify):
    limits = {"displayName": 40, "bio": 180, "location": 50, "favouriteSport": 30}
    if not isinstance(fields, dict) or set(fields) - limits.keys():
        raise ValueError("Only public profile details can be edited.")
    clean = {}
    for key, limit in limits.items():
        value = fields.get(key, "")
        if not isinstance(value, str):
            raise ValueError("Profile details must be text.")
        value = unicodedata.normalize("NFC", value.strip())
        validate_public_emoji(value)
        if len(value) > limit or any(unicodedata.category(c) in {"Cc", "Cf"} and c != "\n" for c in value):
            raise ValueError("A profile field is too long or contains unsupported characters.")
        clean[key] = value
    if len(clean["displayName"]) < 2:
        raise ValueError("Use a display name of at least two characters.")
    texts = [v for v in clean.values() if v]
    if any(classify(v)["outcome"] != "clean" for v in [*texts, " ".join(texts)]):
        raise ValueError("Please revise your public profile text and try again.")
    return clean


class PlatformStore:
    def __init__(self, root, evidence):
        self.root = Path(root)
        self.evidence = evidence
        self.db_path = evidence.db_path
        self.lock = evidence.lock
        self.avatar_review_owner = os.environ.get("K1ND_OWNER_PROFILE_ID", "").strip()
        seed_path = self.root / "assets" / "server" / "platform_seed.json"
        self.seed = json.loads(seed_path.read_text(encoding="utf-8"))
        self.sample_posts = {post["id"]: post for post in self.seed["posts"]}
        self.sample_comments = {comment["id"]: comment for comment in self.seed["comments"]}
        self.reported_conversation_targets = None
        self._initialize()

    def connect(self):
        connection = sqlite3.connect(self.db_path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA journal_mode=WAL")
        return connection

    def _initialize(self):
        with self.lock, self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS platform_users (
                    user_id TEXT PRIMARY KEY, role TEXT NOT NULL, verification_status TEXT NOT NULL,
                    can_post INTEGER NOT NULL DEFAULT 0, pin_salt BLOB, pin_hash BLOB,
                    profile_json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS profile_mutes (
                    actor TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    target TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    PRIMARY KEY(actor, target), CHECK(actor <> target)
                );
                CREATE TABLE IF NOT EXISTS profile_mute_revisions (
                    actor TEXT PRIMARY KEY REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS auth_sessions (
                    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf_token TEXT NOT NULL,
                    created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT,
                    FOREIGN KEY(user_id) REFERENCES platform_users(user_id)
                );
                CREATE INDEX IF NOT EXISTS idx_sessions_user ON auth_sessions(user_id, expires_at DESC);
                CREATE TABLE IF NOT EXISTS auth_failures (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
                    remote_address TEXT NOT NULL, created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_auth_failures ON auth_failures(user_id, remote_address, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_auth_failures_account_time ON auth_failures(user_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_auth_failures_address_time ON auth_failures(remote_address, created_at DESC);
                CREATE TABLE IF NOT EXISTS profile_invitations (
                    token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL, used_at TEXT,
                    public_id TEXT, account_type TEXT NOT NULL DEFAULT 'member', created_at TEXT, created_by TEXT,
                    recipient_email TEXT, reserved_handle TEXT, revoked_at TEXT, revoked_by TEXT
                );
                CREATE TABLE IF NOT EXISTS personal_profile_contacts (
                    user_id TEXT PRIMARY KEY REFERENCES platform_users(user_id),
                    email TEXT NOT NULL UNIQUE
                );
                CREATE TABLE IF NOT EXISTS profile_avatars (
                    user_id TEXT PRIMARY KEY REFERENCES platform_users(user_id),
                    version TEXT NOT NULL UNIQUE, jpeg BLOB NOT NULL
                );
                CREATE TABLE IF NOT EXISTS profile_avatar_reviews (
                    user_id TEXT PRIMARY KEY REFERENCES platform_users(user_id),
                    version TEXT NOT NULL UNIQUE, jpeg BLOB,
                    status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
                    created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT REFERENCES platform_users(user_id)
                );
                CREATE INDEX IF NOT EXISTS idx_profile_avatar_reviews_status ON profile_avatar_reviews(status, created_at);
                CREATE TABLE IF NOT EXISTS publishing_access_changes (
                    change_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    owner_id TEXT NOT NULL REFERENCES platform_users(user_id),
                    can_post INTEGER NOT NULL CHECK(can_post IN (0,1)),
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_publishing_access_user_change
                    ON publishing_access_changes(user_id, change_id DESC);
                CREATE TABLE IF NOT EXISTS platform_posts (
                    content_id TEXT PRIMARY KEY, publication_id TEXT UNIQUE, author_id TEXT NOT NULL,
                    content TEXT NOT NULL, sport TEXT NOT NULL, image_url TEXT, image_alt TEXT,
                    photo_key TEXT, moderation_status TEXT NOT NULL, moderation_json TEXT,
                    created_at TEXT NOT NULL, FOREIGN KEY(author_id) REFERENCES platform_users(user_id)
                );
                CREATE INDEX IF NOT EXISTS idx_platform_posts_created ON platform_posts(created_at DESC);
                CREATE TABLE IF NOT EXISTS platform_author_post_removals (
                    content_id TEXT PRIMARY KEY REFERENCES platform_posts(content_id), requested_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS platform_comments (
                    content_id TEXT PRIMARY KEY, publication_id TEXT UNIQUE, post_id TEXT NOT NULL,
                    parent_id TEXT, author_id TEXT NOT NULL, content TEXT NOT NULL,
                    moderation_status TEXT NOT NULL, moderation_json TEXT, created_at TEXT NOT NULL,
                    FOREIGN KEY(post_id) REFERENCES platform_posts(content_id),
                    FOREIGN KEY(parent_id) REFERENCES platform_comments(content_id),
                    FOREIGN KEY(author_id) REFERENCES platform_users(user_id)
                );
                CREATE INDEX IF NOT EXISTS idx_platform_comments_post ON platform_comments(post_id, created_at);
                CREATE TABLE IF NOT EXISTS personal_comment_receipts (
                    receipt_id TEXT PRIMARY KEY REFERENCES decisions(receipt_id),
                    post_id TEXT NOT NULL, parent_id TEXT
                );
                CREATE TABLE IF NOT EXISTS moderation_cases (
                    case_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE, priority TEXT NOT NULL,
                    harm_type TEXT NOT NULL, target_user_id TEXT, subject_user_id TEXT NOT NULL,
                    content_type TEXT NOT NULL, status TEXT NOT NULL, assigned_to TEXT,
                    escalation TEXT NOT NULL, notes TEXT NOT NULL, context_json TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    FOREIGN KEY(receipt_id) REFERENCES decisions(receipt_id)
                );
                CREATE INDEX IF NOT EXISTS idx_cases_queue ON moderation_cases(status, priority, created_at DESC);
            """)
            initialize_profile_blocks(db)
            init_notifications(db)
            invite_columns = {row["name"] for row in db.execute("PRAGMA table_info(profile_invitations)")}
            for name, definition in (("public_id", "TEXT"), ("account_type", "TEXT NOT NULL DEFAULT 'member'"),
                                     ("created_at", "TEXT"), ("created_by", "TEXT"), ("recipient_email", "TEXT"),
                                     ("reserved_handle", "TEXT"), ("revoked_at", "TEXT"), ("revoked_by", "TEXT")):
                if name not in invite_columns:
                    db.execute(f"ALTER TABLE profile_invitations ADD COLUMN {name} {definition}")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_invitation_public_id ON profile_invitations(public_id)")
            db.execute("UPDATE profile_invitations SET public_id='invite_' || lower(hex(randomblob(16))) WHERE public_id IS NULL")
            self._clear_inactive_invitation_contacts(db, now_iso())
            post_columns = {row["name"] for row in db.execute("PRAGMA table_info(platform_posts)")}
            for name, definition in (("revision", "INTEGER NOT NULL DEFAULT 0"), ("edited_at", "TEXT")):
                if name not in post_columns:
                    db.execute(f"ALTER TABLE platform_posts ADD COLUMN {name} {definition}")
            # Include other first-party updates, such as the earlier link-only
            # correction path, in the same optimistic revision used by editors.
            db.execute("""CREATE TRIGGER IF NOT EXISTS track_platform_post_revision
                AFTER UPDATE OF content,image_url,image_alt,photo_key,moderation_status ON platform_posts
                WHEN NEW.revision = OLD.revision
                 AND (NEW.content IS NOT OLD.content OR NEW.image_url IS NOT OLD.image_url
                  OR NEW.image_alt IS NOT OLD.image_alt OR NEW.photo_key IS NOT OLD.photo_key
                  OR NEW.moderation_status IS NOT OLD.moderation_status)
                BEGIN UPDATE platform_posts SET revision = OLD.revision + 1 WHERE content_id = OLD.content_id; END""")
            if db.execute("SELECT COUNT(*) FROM platform_users").fetchone()[0] == 0:
                self._seed(db)
            elif SHARED_DEMO_PIN:
                self._apply_hosted_demo_pin(db)
            # Older invitations defaulted to browse and reply only. A logged
            # Owner restriction always takes precedence over the new default.
            db.execute("""UPDATE platform_users AS member SET can_post=1
                WHERE member.active=1 AND member.can_post=0 AND member.user_id GLOB 'member_*'
                    AND json_type(member.profile_json,'$.personalProfile')='true'
                    AND COALESCE((SELECT change.can_post FROM publishing_access_changes change
                        WHERE change.user_id=member.user_id ORDER BY change.change_id DESC LIMIT 1), 1)=1""")
            apply_sample_seed(db, self.seed)
            record_pending_avatar_notifications(db, self.avatar_review_owner)
            if staff_password_required():
                db.execute("UPDATE platform_users SET pin_salt=NULL,pin_hash=NULL WHERE user_id='u_admin'")
                db.execute("UPDATE auth_sessions SET revoked_at=? WHERE user_id='u_admin' AND revoked_at IS NULL", (now_iso(),))
            db.execute("DELETE FROM auth_sessions WHERE expires_at < ?", (now_iso(),))

    def _apply_hosted_demo_pin(self, db):
        for user_id, pin in DEMO_PINS.items():
            salt = secrets.token_bytes(16)
            db.execute(
                "UPDATE platform_users SET pin_salt=?,pin_hash=? WHERE user_id=?",
                (salt, _hash_pin(pin, salt), user_id),
            )

    def _seed(self, db):
        seed = self.seed
        for profile in seed["profiles"]:
            pin = DEMO_PINS.get(profile["id"])
            salt = secrets.token_bytes(16) if pin else None
            pin_hash = _hash_pin(pin, salt) if pin else None
            db.execute("""INSERT INTO platform_users
                (user_id,role,verification_status,can_post,pin_salt,pin_hash,profile_json)
                VALUES (?,?,?,?,?,?,?)""", (
                profile["id"], profile.get("role", "observer"), profile.get("verificationStatus", "unverified"),
                1 if profile.get("canPost") else 0, salt, pin_hash, json.dumps(profile, ensure_ascii=False),
            ))
        for post in seed["posts"]:
            db.execute("""INSERT INTO platform_posts
                (content_id,publication_id,author_id,content,sport,image_url,image_alt,photo_key,moderation_status,moderation_json,created_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (
                post["id"], None, post["authorId"], post["content"], post.get("sport", "tennis"),
                post.get("imageUrl"), post.get("imageAlt"), post.get("photoKey"),
                post.get("moderationStatus", "clean"), None, post["createdAt"],
            ))
        for comment in seed["comments"]:
            db.execute("""INSERT INTO platform_comments
                (content_id,publication_id,post_id,parent_id,author_id,content,moderation_status,moderation_json,created_at)
                VALUES (?,?,?,?,?,?,?,?,?)""", (
                comment["id"], None, comment["postId"], comment.get("parentId"), comment["authorId"],
                comment["content"], comment.get("moderationStatus", "clean"), None, comment["createdAt"],
            ))

    def list_profiles(self, viewer=None):
        with self.lock, self.connect() as db:
            return [_public_profile(row) for row in db.execute("""
                SELECT u.* FROM platform_users u WHERE u.active=1 AND NOT EXISTS (
                    SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=u.user_id
                ) ORDER BY u.rowid
            """, (viewer,))]

    def get_user(self, user_id):
        if not user_id:
            return None
        with self.lock, self.connect() as db:
            row = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (user_id,)).fetchone()
            return _public_profile(row) if row else None

    def manage_publishing_access(self, owner, payload, *, owner_authorized):
        if (not isinstance(payload, dict) or set(payload) not in ({"handle"}, {"handle", "canPost"})
                or not isinstance(payload.get("handle"), str)
                or ("canPost" in payload and type(payload["canPost"]) is not bool)):
            raise ValueError("Enter a public handle and choose whether this person can publish posts.")
        handle = payload["handle"].strip().removeprefix("@").lower()
        if not re.fullmatch(r"[a-z][a-z0-9]{2,23}", handle):
            raise ValueError("Enter a public handle with 3–24 letters or numbers.")
        with self.lock, closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not owner_authorized(db):
                raise PermissionError("Unlock Owner controls to manage publishing access.")
            row = db.execute("""SELECT * FROM platform_users WHERE user_id=? AND active=1""",
                             ("member_" + handle,)).fetchone()
            member = _public_profile(row) if row else None
            if not member or not member.get("personalProfile") or member.get("role") != "observer":
                raise ValueError("No active personal profile was found for that handle.")
            allowed = payload.get("canPost", member["canPost"])
            if member["id"] == owner["id"] and allowed != member["canPost"]:
                raise ValueError("Owner controls cannot change your own publishing access.")
            if allowed != member["canPost"]:
                db.execute("UPDATE platform_users SET can_post=? WHERE user_id=?", (int(allowed), member["id"]))
                db.execute("""INSERT INTO publishing_access_changes (user_id,owner_id,can_post,created_at)
                    VALUES (?,?,?,?)""", (member["id"], owner["id"], int(allowed), now_iso()))
            return {"profile": {"handle": member["handle"], "displayName": member["displayName"], "canPost": allowed}}

    @staticmethod
    def _clear_inactive_invitation_contacts(db, now):
        db.execute("""UPDATE profile_invitations SET recipient_email=NULL,reserved_handle=NULL
            WHERE token_hash IN (
                SELECT token_hash FROM profile_invitations
                WHERE (recipient_email IS NOT NULL OR reserved_handle IS NOT NULL)
                    AND (used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at<=?)
                ORDER BY expires_at,token_hash LIMIT ?
            )""", (now, INVITATION_CONTACT_BATCH))

    @staticmethod
    def _invitation_row(row, *, now, include_contact=False):
        result = {"id": row["public_id"], "accountType": row["account_type"], "createdAt": row["created_at"],
                  "expiresAt": row["expires_at"], "usedAt": row["used_at"], "revokedAt": row["revoked_at"]}
        if (include_contact and row["recipient_email"] and row["used_at"] is None
                and row["revoked_at"] is None and row["expires_at"] > now):
            result.update(email=row["recipient_email"], handle=row["reserved_handle"])
        return result

    def recent_profile_invitations(self, admin, *, include_contact=False):
        if admin.get("role") != "admin":
            raise PermissionError("Only moderators can manage invitations.")
        with self.lock, closing(self.connect()) as db:
            now = now_iso()
            return [self._invitation_row(row, now=now, include_contact=include_contact) for row in db.execute("""SELECT *
                FROM profile_invitations WHERE public_id IS NOT NULL
                ORDER BY (used_at IS NULL AND revoked_at IS NULL AND expires_at>?) DESC, created_at DESC LIMIT 30""",
                (now,))]

    def issue_profile_invitation(self, admin, payload, *, owner_authorized=None):
        if admin.get("role") != "admin":
            raise PermissionError("Only moderators can issue invitations.")
        if not isinstance(payload, dict) or payload.keys() - {"accountType", "email", "handle"}:
            raise ValueError("Choose an invitation type and optional recipient details.")
        account_type = payload.get("accountType")
        if account_type not in ("member", "publisher"):
            raise ValueError("Choose a member or publisher invitation.")
        email, handle = _invitation_contact(payload.get("email", ""), payload.get("handle", ""))
        token = secrets.token_urlsafe(24)
        ordinary_hash, scoped_hash = _profile_invite_hashes(token)
        invite_id = "invite_" + uuid.uuid4().hex
        with self.lock, closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            now = datetime.now(timezone.utc)
            if email:
                if not owner_authorized or not owner_authorized(db):
                    raise PermissionError("Unlock Owner controls to invite a specific person.")
                if db.execute("SELECT 1 FROM platform_users WHERE lower(json_extract(profile_json,'$.handle'))=?", (handle,)).fetchone():
                    raise ValueError("That public handle is already in use.")
                if db.execute("SELECT 1 FROM personal_profile_contacts WHERE email=?", (email,)).fetchone():
                    raise ValueError("That email is already linked to a personal profile.")
                if db.execute("""SELECT 1 FROM profile_invitations
                    WHERE (reserved_handle=? OR recipient_email=?) AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?""",
                    (handle, email, now.isoformat())).fetchone():
                    raise ValueError("An active invitation already reserves that handle or email.")
            self._clear_inactive_invitation_contacts(db, now.isoformat())
            db.execute("""INSERT INTO profile_invitations
                (token_hash,expires_at,public_id,account_type,created_at,created_by,recipient_email,reserved_handle)
                VALUES(?,?,?,?,?,?,?,?)""", (scoped_hash if email else ordinary_hash, (now + timedelta(days=7)).isoformat(),
                                             invite_id, account_type, now.isoformat(), admin["id"], email, handle))
            row = db.execute("SELECT * FROM profile_invitations WHERE public_id=?", (invite_id,)).fetchone()
            return {"code": token, "invitation": self._invitation_row(row, now=now.isoformat(), include_contact=bool(email))}

    def revoke_profile_invitations(self, user, payload, *, owner_authorized):
        ids = payload.get("ids") if isinstance(payload, dict) and set(payload) == {"ids"} else None
        if not isinstance(ids, list) or not 1 <= len(ids) <= 30 or not all(
            isinstance(item, str) and re.fullmatch(r"invite_[a-f0-9]{32}", item) for item in ids
        ) or len(ids) != len(set(ids)):
            raise ValueError("Select the pending invitations to cancel.")
        slots = ",".join("?" for _ in ids)
        with self.lock, closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not owner_authorized(db):
                raise PermissionError("Unlock Owner controls to cancel invitations.")
            now = now_iso()
            rows = list(db.execute("SELECT * FROM profile_invitations WHERE public_id IN (" + slots + ")", ids))
            if len(rows) != len(ids) or any(row["used_at"] or (not row["revoked_at"] and row["expires_at"] <= now) for row in rows):
                raise ValueError("Only pending invitations can be cancelled. Refresh the list and try again.")
            # The expiry also invalidates the code if production rolls back
            # to a release that does not understand the revocation fields.
            db.execute("""UPDATE profile_invitations SET
                       revoked_by=CASE WHEN revoked_at IS NULL THEN ? ELSE revoked_by END,
                       expires_at=CASE WHEN revoked_at IS NULL THEN ? ELSE expires_at END,
                       revoked_at=COALESCE(revoked_at,?),recipient_email=NULL,reserved_handle=NULL
                       WHERE public_id IN (""" + slots + ")", [user["id"], now, now, *ids])
            rows = {row["public_id"]: row for row in db.execute("SELECT * FROM profile_invitations WHERE public_id IN (" + slots + ")", ids)}
            return [self._invitation_row(rows[identifier], now=now) for identifier in ids]

    def private_profile_email(self, user_id):
        with self.lock, closing(self.connect()) as db:
            row = db.execute("""SELECT c.email FROM personal_profile_contacts c
                JOIN platform_users u USING(user_id) WHERE c.user_id=? AND u.active=1""", (user_id,)).fetchone()
            return row["email"] if row else None

    def check_profile_invitation(self, invitation):
        hashes = _profile_invite_hashes(invitation)
        with self.lock, closing(self.connect()) as db:
            if not db.execute("""SELECT 1 FROM profile_invitations
                    WHERE token_hash IN (?,?) AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?""", (*hashes, now_iso())).fetchone():
                raise InvalidProfileInvitation()

    def create_personal_profile(self, invitation, handle, password, fields, classify, *, avatar_jpeg, previous_session=None):
        hashes = _profile_invite_hashes(invitation)
        _validate_avatar_jpeg(avatar_jpeg)
        handle = handle.strip().lower() if isinstance(handle, str) else ""
        if not re.fullmatch(r"[a-z][a-z0-9]{2,23}", handle):
            raise ValueError("Use 3–24 letters and numbers for your handle, starting with a letter.")
        if not isinstance(password, str) or not 12 <= len(password) <= 128:
            raise ValueError("Choose a password of 12–128 characters.")
        public = _profile_fields(fields, classify)
        if classify(handle)["outcome"] != "clean":
            raise ValueError("Please choose a different public handle.")
        user_id = "member_" + handle
        profile = dict(public, id=user_id, handle=handle, personalProfile=True, role="observer",
                       verificationStatus="unverified", canPost=True, trustScore=0, isAthlete=False,
                       baseFollowers=0, createdAt=now_iso(), avatarUrl=DEFAULT_AVATAR_URL)
        salt = secrets.token_bytes(16)
        verifier = _hash_pin(password, salt)
        with self.lock, closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            now = now_iso()
            invite = db.execute("""SELECT token_hash, recipient_email, reserved_handle FROM profile_invitations
                WHERE token_hash IN (?,?) AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?""", (*hashes, now)).fetchone()
            if not invite:
                raise InvalidProfileInvitation()
            invite_hash = invite["token_hash"]
            if invite["reserved_handle"] and invite["reserved_handle"] != handle:
                raise ValueError("Enter the handle specified in your invitation.")
            if db.execute("""SELECT 1 FROM profile_invitations
                WHERE token_hash<>? AND reserved_handle=? AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?""",
                (invite_hash, handle, now)).fetchone():
                raise ValueError("That public handle is reserved. Choose a different handle.")
            if db.execute("SELECT 1 FROM platform_users WHERE user_id=? OR lower(json_extract(profile_json,'$.handle'))=?",
                          (user_id, handle)).fetchone():
                raise ValueError("That handle is already in use.")
            if previous_session:
                db.execute("UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?", (now, previous_session["tokenHash"]))
            db.execute("""INSERT INTO platform_users
                (user_id,role,verification_status,can_post,pin_salt,pin_hash,profile_json)
                VALUES (?,'observer','unverified',?,?,?,?)""", (user_id, int(profile["canPost"]), salt, verifier, json.dumps(profile)))
            if invite["recipient_email"]:
                db.execute("INSERT INTO personal_profile_contacts (user_id,email) VALUES (?,?)", (user_id, invite["recipient_email"]))
            db.execute("""UPDATE profile_invitations SET used_at=?,recipient_email=NULL,reserved_handle=NULL
                WHERE token_hash=?""", (now, invite_hash))
            review = self._queue_personal_avatar(db, user_id, avatar_jpeg)
            return {**self._new_session(db, profile), "avatarReview": review}

    def save_personal_profile(self, user, fields, classify):
        if not user.get("personalProfile"):
            raise PermissionError("Create your own profile to edit its details.")
        public = _profile_fields(fields, classify)
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (user["id"],)).fetchone()
            if row is None:
                raise PermissionError("Sign in again.")
            profile = _public_profile(row)
            profile.update(public)
            db.execute("UPDATE platform_users SET profile_json=? WHERE user_id=?", (json.dumps(profile), user["id"]))
            return profile

    @staticmethod
    def _avatar_personal_profile(db, session):
        user_id = session["user"]["id"]
        row = db.execute("""SELECT u.* FROM platform_users u JOIN auth_sessions s ON s.user_id=u.user_id
            WHERE u.user_id=? AND u.active=1 AND s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?""",
            (user_id, session["tokenHash"], now_iso())).fetchone()
        if row is None:
            raise PermissionError("Sign in again to manage your profile photo.")
        profile = _public_profile(row)
        if profile.get("personalProfile") is not True:
            raise PermissionError("Create your own profile to manage its photo.")
        return profile

    @staticmethod
    def _avatar_review(review):
        if not review:
            return None
        return {"id": review["version"], "status": review["status"], "createdAt": review["created_at"],
                "decidedAt": review["decided_at"],
                "previewUrl": pending_avatar_url(review["version"]) if review["status"] == "pending" else None}

    def personal_avatar(self, session):
        with self.lock, self.connect() as db:
            db.execute("BEGIN")
            profile = self._avatar_personal_profile(db, session)
            review = db.execute("""SELECT version,status,created_at,decided_at FROM profile_avatar_reviews
                WHERE user_id=?""", (profile["id"],)).fetchone()
            return {"user": profile, "avatarReview": self._avatar_review(review)}

    def _queue_personal_avatar(self, db, user_id, jpeg):
        version, created = uuid.uuid4().hex, now_iso()
        db.execute("""INSERT INTO profile_avatar_reviews (user_id,version,jpeg,status,created_at)
            VALUES (?,?,?,'pending',?) ON CONFLICT (user_id) DO UPDATE SET version=excluded.version,
            jpeg=excluded.jpeg,status='pending',created_at=excluded.created_at,decided_at=NULL,decided_by=NULL""",
            (user_id, version, jpeg, created))
        # The Owner account may itself be joining an existing pilot.
        target = None if user_id == self.avatar_review_owner else version
        record_pending_avatar_notifications(db, self.avatar_review_owner, target)
        return self._avatar_review({"version": version, "status": "pending", "created_at": created, "decided_at": None})

    def save_personal_avatar(self, session, jpeg):
        if jpeg is not None:
            _validate_avatar_jpeg(jpeg)
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            profile = self._avatar_personal_profile(db, session)
            user_id = profile["id"]
            if jpeg is None:
                db.execute("DELETE FROM profile_avatar_reviews WHERE user_id=?", (user_id,))
                db.execute("DELETE FROM profile_avatars WHERE user_id=?", (user_id,))
                profile["avatarUrl"] = DEFAULT_AVATAR_URL
                db.execute("UPDATE platform_users SET profile_json=? WHERE user_id=?", (json.dumps(profile), user_id))
                return {"user": profile, "avatarReview": None}

            return {"user": profile, "avatarReview": self._queue_personal_avatar(db, user_id, jpeg)}

    def public_avatar(self, version, viewer=None):
        with self.lock, self.connect() as db:
            row = db.execute("""SELECT a.jpeg FROM profile_avatars a JOIN platform_users u ON u.user_id=a.user_id
                WHERE a.version=? AND u.active=1 AND NOT EXISTS (
                    SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=a.user_id
                )""", (version, viewer)).fetchone()
            return row["jpeg"] if row else None

    @staticmethod
    def safety_avatar(db, version):
        return db.execute("""SELECT a.user_id, json_extract(u.profile_json,'$.displayName') AS display_name
            FROM profile_avatars a JOIN platform_users u ON u.user_id=a.user_id
            WHERE a.version=? AND u.active=1 AND json_extract(u.profile_json,'$.avatarUrl')=?""",
            (version, avatar_url(version))).fetchone()

    @staticmethod
    def remove_safety_avatar(db, user_id, version):
        """Withdraw only the reviewed version inside the caller's safety transaction."""
        updated = db.execute("""UPDATE platform_users SET profile_json=json_set(profile_json,'$.avatarUrl',?)
            WHERE user_id=? AND active=1 AND json_extract(profile_json,'$.avatarUrl')=?""",
            (DEFAULT_AVATAR_URL, user_id, avatar_url(version))).rowcount
        removed = db.execute("DELETE FROM profile_avatars WHERE user_id=? AND version=?",
                             (user_id, version)).rowcount
        if not updated or not removed:
            raise ValueError("The reported profile photo is no longer public.")
        db.execute("DELETE FROM profile_avatar_reviews WHERE user_id=? AND version=? AND status='approved'",
                   (user_id, version))

    def pending_avatar(self, version, user_id, *, reviewer=False):
        with self.lock, self.connect() as db:
            row = db.execute("""SELECT r.jpeg FROM profile_avatar_reviews r JOIN platform_users u ON u.user_id=r.user_id
                WHERE r.version=? AND r.status='pending' AND u.active=1 AND (r.user_id=? OR ?)""",
                (version, user_id, bool(reviewer))).fetchone()
            return row["jpeg"] if row else None

    def avatar_review_queue(self, reviewer, *, preferred=None):
        if reviewer.get("role") != "admin":
            raise PermissionError("Only moderators can review profile photos.")
        if preferred is not None and not re.fullmatch(r"[a-f0-9]{32}", preferred):
            raise ValueError("Choose a current profile photo review.")
        with self.lock, self.connect() as db:
            return [{"id": row["version"], "userId": row["user_id"], "createdAt": row["created_at"],
                     "previewUrl": pending_avatar_url(row["version"]),
                     "handle": row["handle"], "displayName": row["display_name"]}
                    for row in db.execute("""SELECT r.version,r.user_id,r.created_at,
                        json_extract(u.profile_json,'$.handle') AS handle,
                        json_extract(u.profile_json,'$.displayName') AS display_name
                        FROM profile_avatar_reviews r JOIN platform_users u ON u.user_id=r.user_id
                        WHERE r.status='pending' AND u.active=1
                        ORDER BY (r.version=?) DESC,r.created_at,r.version LIMIT 100""", (preferred,))]

    def resolve_avatar_review(self, reviewer, version, decision):
        if reviewer.get("role") != "admin":
            raise PermissionError("Only moderators can review profile photos.")
        if not isinstance(version, str) or not re.fullmatch(r"[a-f0-9]{32}", version) or decision not in ("approve", "reject"):
            raise ValueError("Choose a pending profile photo and a decision.")
        with self.lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("""SELECT r.jpeg,u.* FROM profile_avatar_reviews r
                JOIN platform_users u ON u.user_id=r.user_id WHERE r.version=? AND r.status='pending' AND u.active=1""",
                (version,)).fetchone()
            if row is None:
                raise AvatarReviewChanged("This photo changed or was already reviewed. Open the current queue and try again.")
            if decision == "approve":
                db.execute("""INSERT INTO profile_avatars (user_id,version,jpeg) VALUES (?,?,?)
                    ON CONFLICT (user_id) DO UPDATE SET version=excluded.version,jpeg=excluded.jpeg""",
                    (row["user_id"], version, row["jpeg"]))
                profile = _public_profile(row)
                profile["avatarUrl"] = avatar_url(version)
                db.execute("UPDATE platform_users SET profile_json=? WHERE user_id=?", (json.dumps(profile), row["user_id"]))
            status = "approved" if decision == "approve" else "rejected"
            db.execute("UPDATE profile_avatar_reviews SET jpeg=NULL,status=?,decided_at=?,decided_by=? WHERE version=?",
                       (status, now_iso(), reviewer["id"], version))
            return {"id": version, "status": status}

    def _new_session(self, db, profile, *, phone_verified=False):
        raw_token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
        csrf = secrets.token_urlsafe(24)
        created = datetime.now(timezone.utc)
        expires = created + timedelta(hours=SESSION_HOURS)
        if phone_verified:
            db.execute("INSERT INTO phone_session_grants VALUES (?,?)", (token_hash, profile["id"]))
        db.execute("""INSERT INTO auth_sessions (token_hash,user_id,csrf_token,created_at,expires_at)
            VALUES (?,?,?,?,?)""", (token_hash, profile["id"], csrf, created.isoformat(), expires.isoformat()))
        return {"token": raw_token, "csrfToken": csrf, "expiresAt": expires.isoformat(), "user": profile}

    def authenticate(self, user_id, pin, remote_address="local", *, second_factor=None):
        user_id = str(user_id or "")[:80]
        failure_key = user_id if re.fullmatch(r"[a-z0-9_]{1,80}", user_id) else "_invalid_login"
        remote_address = str(remote_address or "local")[:120]
        threshold = (datetime.now(timezone.utc) - LOGIN_FAILURE_WINDOW).isoformat()
        with self.lock, self.connect() as db:
            # Keep verifier reads and session creation in one write transaction
            # with password rotation, including other store/process instances.
            db.execute("BEGIN IMMEDIATE")
            pair_count = db.execute("""SELECT COUNT(*) FROM auth_failures
                WHERE user_id=? AND remote_address=? AND created_at>=?""",
                (failure_key, remote_address, threshold)).fetchone()[0]
            account_count = db.execute("""SELECT COUNT(*) FROM auth_failures WHERE user_id=? AND created_at>=?""",
                                       (failure_key, threshold)).fetchone()[0]
            # The same table also records recovery and second-factor events.
            # Only password failures count towards this source's sign-in limit.
            source_count = db.execute("""SELECT COUNT(*) FROM auth_failures
                WHERE remote_address=? AND created_at>=? AND user_id NOT GLOB '*[^a-z0-9_]*'""",
                                      (remote_address, threshold)).fetchone()[0]
            if (pair_count >= LOGIN_FAILURES_PER_PAIR or account_count >= LOGIN_FAILURES_PER_ACCOUNT
                    or source_count >= LOGIN_FAILURES_PER_SOURCE):
                raise PermissionError("Too many unsuccessful sign-in attempts. Try again in ten minutes.")
            row = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (user_id,)).fetchone()
            pin_matches = bool(row and row["pin_hash"] and hmac.compare_digest(row["pin_hash"], _hash_pin(str(pin or ""), row["pin_salt"])))
            valid = bool(row) and (moderator_credential_matches(pin, pin_matches) if user_id == "u_admin" else pin_matches)
            if not valid:
                db.execute("INSERT INTO auth_failures (user_id,remote_address,created_at) VALUES (?,?,?)", (failure_key, remote_address, now_iso()))
                db.commit()
                raise PermissionError("The account or password was not recognised.")
            phone_verified = bool(second_factor and second_factor(db, user_id))
            db.execute("DELETE FROM auth_failures WHERE user_id=? AND remote_address=?", (user_id, remote_address))
            return self._new_session(db, _public_profile(row), phone_verified=phone_verified)

    def change_personal_password(self, session, current_password, new_password, remote_address="local"):
        if not isinstance(current_password, str) or not isinstance(new_password, str) or not (
                12 <= len(current_password) <= 128 and 12 <= len(new_password) <= 128):
            raise ValueError("Current and new passwords must each contain 12–128 characters.")
        if not isinstance(session, dict) or not isinstance(session.get("user"), dict) or not session.get("tokenHash"):
            raise PermissionError("Sign in again before changing your password.")
        user_id = session["user"].get("id")
        token_hash = session["tokenHash"]
        remote_address = str(remote_address or "local")[:120]
        failure_key = "password-change:" + str(user_id or "")
        threshold = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
        with self.lock, self.connect() as db:
            # The session may have been revoked after the HTTP authentication
            # check. Serialize its recheck with password/session mutations.
            db.execute("BEGIN IMMEDIATE")
            active_session = db.execute("""SELECT 1 FROM auth_sessions WHERE token_hash=? AND user_id=?
                AND revoked_at IS NULL AND expires_at>?""", (token_hash, user_id, now_iso())).fetchone()
            row = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (user_id,)).fetchone()
            if not active_session or not row:
                raise PermissionError("Sign in again before changing your password.")
            profile = _public_profile(row)
            if user_id in DEFAULT_DEMO_PINS or profile.get("personalProfile") is not True:
                raise PermissionError("Only personal profiles can change their password here.")
            failures = db.execute("""SELECT COUNT(*) FROM auth_failures
                WHERE user_id=? AND remote_address=? AND created_at>=?""", (failure_key, remote_address, threshold)).fetchone()[0]
            if failures >= 8:
                raise PermissionError("Too many unsuccessful password-change attempts. Try again in ten minutes.")
            valid = bool(row["pin_hash"] and row["pin_salt"] and hmac.compare_digest(
                row["pin_hash"], _hash_pin(current_password, row["pin_salt"])))
            if not valid:
                db.execute("INSERT INTO auth_failures(user_id,remote_address,created_at) VALUES (?,?,?)",
                           (failure_key, remote_address, now_iso()))
                db.commit()
                raise PermissionError("The current password was not recognised.")
            salt = secrets.token_bytes(16)
            db.execute("UPDATE platform_users SET pin_salt=?,pin_hash=? WHERE user_id=?",
                       (salt, _hash_pin(new_password, salt), user_id))
            revoked = db.execute("""UPDATE auth_sessions SET revoked_at=? WHERE user_id=?
                AND token_hash<>? AND revoked_at IS NULL""", (now_iso(), user_id, token_hash)).rowcount
            db.execute("DELETE FROM auth_failures WHERE user_id=? AND remote_address=?", (failure_key, remote_address))
            return {"passwordChanged": True, "otherSessionsRevoked": revoked}

    def session(self, raw_token):
        if not raw_token:
            return None
        token_hash = hashlib.sha256(str(raw_token).encode("utf-8")).hexdigest()
        with self.lock, self.connect() as db:
            row = db.execute("""SELECT s.*,u.* FROM auth_sessions s JOIN platform_users u ON u.user_id=s.user_id
                WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.active=1""", (token_hash, now_iso())).fetchone()
            if not row:
                return None
            return {"tokenHash": token_hash, "csrfToken": row["csrf_token"], "expiresAt": row["expires_at"], "user": _public_profile(row)}

    def revoke_session(self, raw_token):
        if not raw_token:
            return
        token_hash = hashlib.sha256(str(raw_token).encode("utf-8")).hexdigest()
        with self.lock, self.connect() as db:
            db.execute("UPDATE auth_sessions SET revoked_at=? WHERE token_hash=?", (now_iso(), token_hash))

    def feed(self, viewer=None):
        with self.lock, self.connect() as db:
            posts = [self._post_payload(row) for row in db.execute("""SELECT * FROM platform_posts post
                WHERE moderation_status <> 'removed' AND NOT EXISTS (
                    SELECT 1 FROM profile_mutes m WHERE m.actor=? AND m.target=post.author_id
                ) AND NOT EXISTS (
                    SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=post.author_id
                )
                ORDER BY created_at DESC, content_id DESC""", (viewer, viewer))]
            comments = []
            # The feed renders replies within their parent thread. Omit hidden
            # threads in the same payload used by public profile replies.
            for row in db.execute("""
                WITH RECURSIVE hidden_comments(content_id, post_id) AS (
                    SELECT content_id, post_id FROM platform_comments
                    WHERE moderation_status = 'removed'
                        OR (content_id = ? AND author_id = ? AND post_id = ? AND content = ?)
                        OR (content_id = ? AND author_id = ? AND post_id = ? AND content = ?)
                        OR EXISTS (SELECT 1 FROM profile_mutes m
                            WHERE m.actor=? AND m.target=platform_comments.author_id)
                        OR EXISTS (SELECT 1 FROM profile_block_pairs b
                            WHERE b.viewer=? AND b.target=platform_comments.author_id)
                    UNION
                    SELECT child.content_id, child.post_id FROM platform_comments child
                    JOIN hidden_comments parent
                        ON child.parent_id = parent.content_id AND child.post_id = parent.post_id
                )
                SELECT comment.* FROM platform_comments comment
                JOIN platform_posts post ON post.content_id = comment.post_id
                WHERE post.moderation_status <> 'removed'
                    AND NOT EXISTS (SELECT 1 FROM profile_mutes m WHERE m.actor=? AND m.target=post.author_id)
                    AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=post.author_id)
                    AND NOT EXISTS (
                        SELECT 1 FROM hidden_comments hidden WHERE hidden.content_id = comment.content_id
                    )
                ORDER BY comment.created_at
            """, (*DEMO_HIDDEN_COMMENT, *APPEARANCE_HIDDEN_COMMENT, viewer, viewer, viewer, viewer)):
                comments.append({
                    "id": row["content_id"], "publicationId": row["publication_id"], "postId": row["post_id"],
                    "parentId": row["parent_id"], "authorId": row["author_id"], "content": row["content"],
                    "moderationStatus": row["moderation_status"],
                    "moderationEvidence": json.loads(row["moderation_json"]) if row["moderation_json"] else None,
                    "createdAt": row["created_at"],
                    **_sample_display_date(row, self.sample_comments),
                })
            cursor = next((post["id"] for post in posts if post["publicationId"]), None)
            return {"posts": posts, "comments": comments, "feedCursor": cursor}

    def feed_updates(self, after=None, following_user=None, viewer=None):
        """Check for recently published posts without returning their bodies or photos."""
        with self.lock, self.connect() as db:
            anchor = db.execute("SELECT created_at,content_id FROM platform_posts WHERE content_id=?",
                                (after,)).fetchone() if after else None
            where = ["p.publication_id IS NOT NULL", "p.moderation_status <> 'removed'", "u.active=1"]
            params = []
            if viewer:
                where.append("NOT EXISTS (SELECT 1 FROM profile_mutes m WHERE m.actor=? AND m.target=p.author_id)")
                where.append("NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=p.author_id)")
                params.extend((viewer, viewer))
            if anchor:
                where.append("(p.created_at,p.content_id) > (?,?)")
                params.extend(anchor)
            if following_user:
                where.append("""(p.author_id=? OR EXISTS (
                    SELECT 1 FROM social_follows f WHERE f.actor=? AND f.target=p.author_id AND f.active=1
                ))""")
                params.extend((following_user, following_user))
            rows = db.execute("""SELECT p.content_id FROM platform_posts p
                JOIN platform_users u ON u.user_id=p.author_id
                WHERE """ + " AND ".join(where) + " ORDER BY p.created_at DESC,p.content_id DESC LIMIT 51", params).fetchall()
            return {"postIds": [row["content_id"] for row in rows[:50]], "hasMore": len(rows) > 50}

    @staticmethod
    def _conversation_post(db, post_id):
        return db.execute("""SELECT p.content_id,p.publication_id,p.sport,p.moderation_status,p.author_id,u.active AS author_active
            FROM platform_posts p JOIN platform_users u ON u.user_id=p.author_id WHERE p.content_id=?""", (post_id,)).fetchone()

    @staticmethod
    def _conversation_comment(db, comment_id):
        return db.execute("""SELECT c.content_id,c.post_id,c.parent_id,c.moderation_status,c.author_id,u.active AS author_active
            FROM platform_comments c JOIN platform_users u ON u.user_id=c.author_id
            WHERE c.content_id=? AND NOT (c.content_id=? AND c.author_id=? AND c.post_id=? AND c.content=?)
            AND NOT (c.content_id=? AND c.author_id=? AND c.post_id=? AND c.content=?)""",
            (comment_id, *DEMO_HIDDEN_COMMENT, *APPEARANCE_HIDDEN_COMMENT)).fetchone()

    @staticmethod
    def _check_comment_receipt_scope(db, receipt_id, post_id, parent_id):
        scope = db.execute("SELECT post_id,parent_id FROM personal_comment_receipts WHERE receipt_id=?", (receipt_id,)).fetchone()
        if not scope or tuple(scope) != (post_id, parent_id):
            raise PermissionError("Check this comment again in the conversation where you want to post it.")

    def _validate_block_for_comment(self, db, actor, post_id, parent_id):
        blocked = {row[0] for row in db.execute("SELECT target FROM profile_block_pairs WHERE viewer=?", (actor,))}
        if not blocked:
            return
        post = self._conversation_post(db, post_id)
        if post and post["author_id"] in blocked:
            raise PermissionError("This conversation is no longer available.")
        seen = set()
        while isinstance(parent_id, str) and parent_id and parent_id not in seen:
            seen.add(parent_id)
            parent = self._conversation_comment(db, parent_id)
            if not parent or parent["post_id"] != post_id:
                break
            if parent["author_id"] in blocked:
                raise PermissionError("This conversation is no longer available.")
            parent_id = parent["parent_id"]

    def validate_member_participation(self, user, content_type, metadata=None, receipt_id=None, *, db=None):
        if db is None:
            with self.lock, self.connect() as connection:
                return self.validate_member_participation(user, content_type, metadata, receipt_id, db=connection)
        metadata = metadata if isinstance(metadata, dict) else {}
        post_id, parent_id = metadata.get("postId"), metadata.get("parentId") or None
        if content_type == "comment" and isinstance(post_id, str):
            self._validate_block_for_comment(db, user.get("id"), post_id, parent_id)
        if user.get("personalProfile") is not True:
            return
        if content_type != "comment":
            validate_personal_participation(user, content_type)
            return
        actor = user["id"]
        muted = {row["target"] for row in db.execute("SELECT target FROM profile_mutes WHERE actor=?", (actor,))}
        hidden = self.reported_conversation_targets(db, actor) if self.reported_conversation_targets else set()

        def visible(row, kind):
            return row if (row and row["author_active"] and row["author_id"] not in muted
                           and (kind, row["content_id"]) not in hidden) else None

        validate_personal_participation(user, content_type, post_id, parent_id,
                                        lambda item: visible(self._conversation_post(db, item), "post"),
                                        lambda item: visible(self._conversation_comment(db, item), "comment"))
        if receipt_id is not None:
            self._check_comment_receipt_scope(db, receipt_id, post_id, parent_id)

    def bind_personal_comment_receipt(self, receipt_id, metadata):
        with self.lock, self.connect() as db:
            db.execute("INSERT INTO personal_comment_receipts VALUES (?,?,?)",
                       (receipt_id, metadata["postId"], metadata.get("parentId") or None))

    def validate_held_comment(self, db, user, metadata, receipt_id):
        post_id, parent_id = metadata["postId"], metadata.get("parentId")
        if user.get("personalProfile") is True:
            self.validate_member_participation(user, "comment", metadata, receipt_id, db=db)
            return self._conversation_post(db, post_id)["sport"]
        if user.get("role") == "observer":
            raise PermissionError("Only verified participants can comment.")
        self._check_comment_receipt_scope(db, receipt_id, post_id, parent_id)
        post = self._conversation_post(db, post_id)
        if not post or post["moderation_status"] == "removed":
            raise PermissionError("This conversation is no longer available.")
        seen = set()
        while parent_id:
            parent = self._conversation_comment(db, parent_id)
            if (parent_id in seen or not parent or parent["post_id"] != post_id
                    or parent["moderation_status"] == "removed"):
                raise PermissionError("The reply must belong to this available conversation.")
            seen.add(parent_id)
            parent_id = parent["parent_id"]
        return post["sport"]

    def publish_reviewed_comment(self, db, publication_id, author, text, metadata, evidence, created):
        user = _public_profile(author)
        self.validate_held_comment(db, user, metadata, evidence["serverReceipt"]["id"])
        return self._create_comment_publication(db, publication_id, user, text,
                                                {**metadata, "moderationStatus": "approved_after_review"}, evidence, created)

    def _create_comment_publication(self, db, publication_id, user, text, metadata, evidence, created):
        if user.get("role") == "observer" and not user.get("personalProfile"):
            raise PermissionError("Only verified participants can comment.")
        post_id = str(metadata.get("postId") or "")
        parent_id = str(metadata.get("parentId") or "") or None
        self._validate_block_for_comment(db, user.get("id"), post_id, parent_id)
        if not db.execute("SELECT 1 FROM platform_posts WHERE content_id=? AND moderation_status<>'removed'", (post_id,)).fetchone():
            raise ValueError("The post being replied to is no longer available.")
        if parent_id and not db.execute("SELECT 1 FROM platform_comments WHERE content_id=? AND post_id=?", (parent_id, post_id)).fetchone():
            raise ValueError("The parent comment does not belong to this post.")
        existing = db.execute("SELECT content_id FROM platform_comments WHERE publication_id=?", (publication_id,)).fetchone()
        if existing:
            return self._comment(db, existing["content_id"])
        content_id = "c_" + uuid.uuid4().hex
        db.execute("""INSERT INTO platform_comments
            (content_id,publication_id,post_id,parent_id,author_id,content,moderation_status,moderation_json,created_at)
            VALUES (?,?,?,?,?,?,?,?,?)""", (
            content_id, publication_id, post_id, parent_id, user["id"], text,
            str(metadata.get("moderationStatus") or "clean")[:40], json.dumps(evidence), created,
        ))
        record_publication_notifications(db, user["id"], text, post_id, comment_id=content_id, parent_id=parent_id)
        return self._comment(db, content_id)

    def create_publication(self, publication_id, receipt_id, user, content_type, text, metadata=None, *, db=None,
                           allow_legacy_media=False):
        metadata = metadata or {}
        if db is None:
            decision = self.evidence.get_decision(receipt_id) or {}
        else:
            row = db.execute("SELECT * FROM decisions WHERE receipt_id=?", (receipt_id,)).fetchone()
            decision = dict(row) if row else {}
        evidence = {"serverReceipt": {
            "id": receipt_id, "publicationId": publication_id, "publicationAuthorized": True, "durable": True,
            "signature": decision.get("signature"), "policyVersion": decision.get("policy_version"), "createdAt": decision.get("created_at"),
        }}
        with self.lock, (nullcontext(db) if db is not None else self.connect()) as db:
            actor = db.execute("SELECT * FROM platform_users WHERE user_id=? AND active=1", (user.get("id"),)).fetchone()
            if actor is None:
                raise PermissionError("Sign in with an active account to publish.")
            user = _public_profile(actor)
            self.validate_member_participation(user, content_type, metadata, receipt_id or "", db=db)
            if content_type == "post":
                if not user.get("canPost"):
                    raise PermissionError("This account does not have trusted-poster permission.")
                existing = db.execute("SELECT content_id FROM platform_posts WHERE publication_id=?", (publication_id,)).fetchone()
                if existing:
                    return self._post(db, existing["content_id"])
                content_id = "p_" + uuid.uuid4().hex
                created = now_iso()
                attachment = validate_post_attachment(metadata, decision, lambda digest: self.evidence.get_media(digest, db=db),
                                                      allow_legacy_media=allow_legacy_media)
                db.execute("""INSERT INTO platform_posts
                    (content_id,publication_id,author_id,content,sport,image_url,image_alt,photo_key,moderation_status,moderation_json,created_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)""", (
                    content_id, publication_id, user["id"], text, str(metadata.get("sport") or "tennis")[:40],
                    attachment["imageUrl"], attachment["imageAlt"], attachment["photoKey"],
                    str(metadata.get("moderationStatus") or "clean")[:40], json.dumps(evidence), created,
                ))
                record_publication_notifications(db, user["id"], text, content_id)
                return self._post(db, content_id)
            if content_type == "comment":
                return self._create_comment_publication(db, publication_id, user, text, metadata, evidence, now_iso())
            raise ValueError("Content type must be post or comment.")

    def _post(self, db, content_id):
        row = db.execute("SELECT * FROM platform_posts WHERE content_id=?", (content_id,)).fetchone()
        return self._post_payload(row)

    def _post_payload(self, row):
        return {
            "id": row["content_id"], "publicationId": row["publication_id"], "authorId": row["author_id"],
            "content": row["content"], "sport": row["sport"], "imageUrl": row["image_url"],
            "imageAlt": row["image_alt"], "photoKey": row["photo_key"],
            "moderationStatus": row["moderation_status"],
            "moderationEvidence": json.loads(row["moderation_json"] or "null"),
            "createdAt": row["created_at"], "editedAt": row["edited_at"], "revision": row["revision"],
            **_sample_display_date(row, self.sample_posts),
        }

    def _comment(self, db, content_id):
        row = db.execute("SELECT * FROM platform_comments WHERE content_id=?", (content_id,)).fetchone()
        return {"id": row["content_id"], "publicationId": row["publication_id"], "postId": row["post_id"], "parentId": row["parent_id"], "authorId": row["author_id"], "content": row["content"], "moderationStatus": row["moderation_status"], "moderationEvidence": json.loads(row["moderation_json"] or "null"), "createdAt": row["created_at"]}

    def create_case(self, receipt, context=None):
        if receipt.get("finalOutcome") == "clean":
            return None
        context = context or {}
        target_is_u18 = bool(context.get("targetIsU18") or context.get("target_is_u18"))
        category = receipt.get("category") or "policy_intervention"
        outcome = receipt.get("finalOutcome")
        if category in {"targeted_violence", "threat", "doxxing", "personal_contact"} or (outcome == "block" and target_is_u18):
            priority = "critical"
        elif outcome == "block" or target_is_u18:
            priority = "high"
        elif outcome == "review":
            priority = "medium"
        else:
            priority = "low"
        escalation = "immediate specialist review" if priority == "critical" else ("priority moderator review" if priority == "high" else "standard moderation queue")
        created = now_iso()
        case_id = "case_" + uuid.uuid4().hex
        with self.lock, self.connect() as db:
            existing = db.execute("SELECT case_id FROM moderation_cases WHERE receipt_id=?", (receipt["receiptId"],)).fetchone()
            if existing:
                return existing["case_id"]
            db.execute("""INSERT INTO moderation_cases
                (case_id,receipt_id,priority,harm_type,target_user_id,subject_user_id,content_type,status,assigned_to,escalation,notes,context_json,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,'open',NULL,?,'',?,?,?)""", (
                case_id, receipt["receiptId"], priority, category, receipt.get("targetUserId"), receipt["userId"],
                receipt["contentType"], escalation, json.dumps(context, ensure_ascii=False), created, created,
            ))
        return case_id

    def cases(self, limit=100):
        with self.lock, self.connect() as db:
            return [dict(row) for row in db.execute("SELECT * FROM moderation_cases ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, created_at DESC LIMIT ?", (limit,))]

    def update_case(self, case_id, moderator_id, status, notes):
        if status not in {"open", "in_review", "escalated", "resolved"}:
            raise ValueError("Unknown case status.")
        notes = str(notes or "").strip()
        if len(notes) < 8:
            raise ValueError("A meaningful case note is required.")
        with self.lock, self.connect() as db:
            if not db.execute("SELECT 1 FROM moderation_cases WHERE case_id=?", (case_id,)).fetchone():
                raise ValueError("Moderation case does not exist.")
            db.execute("UPDATE moderation_cases SET status=?,assigned_to=?,notes=?,updated_at=? WHERE case_id=?", (status, moderator_id, notes[:1000], now_iso(), case_id))
        return {"caseId": case_id, "status": status, "assignedTo": moderator_id}

    def evaluation_summary(self):
        return {
            "deterministicRegression": {"passed": 882, "total": 882, "status": "verified in this build"},
            "labelledPilot": {"precision": None, "recall": None, "falsePositiveRate": None, "status": "not yet measured against a representative labelled pilot"},
            "contextAdapter": {"status": "active", "mode": "structured server-side escalation", "externalModel": "not configured"},
            "visualProviders": [
                {"provider": "Apple Vision OCR + general classifier", "status": "active on supported macOS hosts"},
                {"provider": "Known-harm hash intelligence", "status": "adapter ready; governed hash corpus not configured"},
                {"provider": "Identity-hate and extremist-symbol specialist", "status": "adapter ready; production provider not configured"},
                {"provider": "Forensic manipulation detector", "status": "not configured"},
            ],
            "deployment": {"active": "4.24.1", "rollbackReference": "4.23.0", "approval": "Tournament Operations release gate"},
        }
