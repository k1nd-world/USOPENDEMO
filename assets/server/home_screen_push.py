"""Opt-in, generic Web Push delivery for the Home Screen badge."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
from threading import Event, Thread
from time import monotonic
from urllib.parse import urlsplit

from direct_messages import DirectMessages, INBOUND_SEQUENCE

try:
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    from py_vapid import Vapid
    from pywebpush import WebPushException, webpush
    from requests import RequestException, Session
except ImportError:
    Vapid = None
    Session = object


DEVICE_AGE = timedelta(days=90)
DELIVERY_POLL_SECONDS = 7
EXPIRY_BATCH = 100
EXPIRY_INTERVAL_SECONDS = 15 * 60
EXPIRY_RETRY_SECONDS = 60
DELIVERY_TTL = 90
PUSH_HOST = re.compile(r"(?:[a-z0-9-]+\.)+push\.apple\.com")
PROVIDERS = {"web.push.apple.com", "fcm.googleapis.com", "updates.push.services.mozilla.com"}
DEVICE = re.compile(r"[A-Za-z0-9_-]{43}")
ENCODED = re.compile(r"[A-Za-z0-9_-]+")
LOG = logging.getLogger(__name__)
DELIVERY_MATCH = """ WHERE endpoint=? AND device_hash=? AND token_hash=? AND user_id=?
    AND watermark=? AND message_watermark=?"""


def _base64(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def _key(value, length):
    if not isinstance(value, str) or not ENCODED.fullmatch(value) or len(value) > 90:
        raise ValueError("This browser did not return a valid notification key.")
    data = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if len(data) != length or _base64(data) != value:
        raise ValueError("This browser did not return a valid notification key.")
    return data


def _endpoint(value):
    if (not isinstance(value, str) or not 1 <= len(value) <= 2048 or not value.isascii()
            or re.search(r"[\x00-\x20\x7f\\]", value)):
        raise ValueError("This browser did not return a supported push address.")
    url = urlsplit(value)
    if (url.scheme != "https" or not url.hostname or url.netloc != url.hostname or url.fragment
            or not url.path.strip("/") or not (url.hostname in PROVIDERS or PUSH_HOST.fullmatch(url.hostname))):
        raise ValueError("This browser did not return a supported push address.")
    return value


def _device_hash(value):
    return hashlib.sha256(value.encode()).hexdigest() if isinstance(value, str) and DEVICE.fullmatch(value) else None


class _NoRedirects(Session):
    def request(self, *args, **kwargs):
        kwargs["allow_redirects"] = False
        return super().request(*args, **kwargs)


class HomeScreenPush:
    def __init__(self, platform, notifications, *, sender=None):
        self.platform, self.notifications = platform, notifications
        self.sender = sender or self._send
        self.key = None
        self.public_key = None
        self.stop_event = Event()
        self.worker = None
        with closing(platform.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS home_screen_push (
                    endpoint TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    device_hash TEXT NOT NULL UNIQUE, token_hash TEXT NOT NULL,
                    p256dh TEXT NOT NULL, auth TEXT NOT NULL, expires_at TEXT NOT NULL,
                    watermark INTEGER NOT NULL, next_attempt_at TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS home_screen_push_user ON home_screen_push(user_id);
                CREATE INDEX IF NOT EXISTS home_screen_push_session ON home_screen_push(token_hash);
                CREATE INDEX IF NOT EXISTS home_screen_push_expiry ON home_screen_push(expires_at, endpoint);
                CREATE TRIGGER IF NOT EXISTS detach_revoked_home_screen AFTER UPDATE OF revoked_at ON auth_sessions
                WHEN NEW.revoked_at IS NOT NULL
                BEGIN DELETE FROM home_screen_push WHERE token_hash=NEW.token_hash; END;
            """)
            if "message_watermark" not in {column[1] for column in db.execute("PRAGMA table_info(home_screen_push)")}:
                db.execute("ALTER TABLE home_screen_push ADD COLUMN message_watermark INTEGER NOT NULL DEFAULT 0")
                prior_inbound = INBOUND_SEQUENCE.format(member="home_screen_push.user_id")
                db.execute(f"UPDATE home_screen_push SET message_watermark=COALESCE(({prior_inbound}),0)")
        if Vapid is None:
            return
        try:
            private = platform.evidence.data_dir / ".k1nd_web_push_key"
            try:
                with os.fdopen(os.open(private, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as stream:
                    stream.write(ec.generate_private_key(ec.SECP256R1()).private_numbers().private_value.to_bytes(32, "big"))
            except FileExistsError:
                pass
            self.key = Vapid.from_raw(_base64(private.read_bytes()).encode("ascii"))
            self.public_key = _base64(self.key.public_key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint))
        except (OSError, ValueError):
            LOG.error("Home Screen push key is unavailable")

    @staticmethod
    def _now():
        return datetime.now(timezone.utc)

    def status(self, user_id, device):
        with closing(self.platform.connect()) as db:
            present = db.execute("""SELECT 1 FROM home_screen_push WHERE device_hash=? AND user_id=?
                AND expires_at>?""", (_device_hash(device), user_id, self._now().isoformat())).fetchone()
        return {"available":bool(self.public_key), "publicKey":self.public_key, "subscribed":bool(present)}

    def badge_status(self, device):
        """Read current counts for an opted-in installation, including after web login expiry."""
        notifications = messages = 0
        digest = _device_hash(device)
        if digest:
            with closing(self.platform.connect()) as db, db:
                db.execute("BEGIN")
                row = db.execute("""SELECT p.user_id FROM home_screen_push p
                    JOIN platform_users u ON u.user_id=p.user_id AND u.active=1
                    WHERE p.device_hash=? AND p.expires_at>? AND json_extract(u.profile_json,'$.personalProfile')=1""",
                    (digest, self._now().isoformat())).fetchone()
                if row:
                    notifications = self.notifications.push_counts(db, row["user_id"])[0]
                    messages = DirectMessages.push_counts(db, row["user_id"])[0]
        return {"unreadCount":notifications + messages, "messagesUnread":messages, "notificationsUnread":notifications}

    def subscribe(self, session, payload, device):
        if not self.public_key:
            raise ValueError("Home Screen notifications are unavailable right now.")
        subscription = payload.get("subscription")
        if not isinstance(subscription, dict) or not isinstance(subscription.get("keys"), dict):
            raise ValueError("This browser did not return its notification settings.")
        endpoint = _endpoint(subscription.get("endpoint"))
        keys = subscription["keys"]
        public = _key(keys.get("p256dh"), 65)
        _key(keys.get("auth"), 16)
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public)
        user = session["user"]["id"]
        device = device if _device_hash(device) else secrets.token_urlsafe(32)
        digest = _device_hash(device)
        now = self._now()
        cutoff = now.isoformat()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM auth_sessions WHERE token_hash=? AND user_id=? AND revoked_at IS NULL AND expires_at>?",
                              (session["tokenHash"], user, cutoff)).fetchone():
                raise PermissionError("Sign in again before changing notifications.")
            db.execute("DELETE FROM home_screen_push WHERE endpoint=? AND expires_at<=?", (endpoint, cutoff))
            existing = db.execute("SELECT * FROM home_screen_push WHERE endpoint=?", (endpoint,)).fetchone()
            if existing and existing["device_hash"] != digest and not hmac.compare_digest(existing["auth"], keys["auth"]):
                raise PermissionError("Start a new notification subscription on this device.")
            db.execute("DELETE FROM home_screen_push WHERE device_hash=? AND endpoint<>?", (digest, endpoint))
            count = db.execute("""SELECT COUNT(*) FROM home_screen_push WHERE user_id=?
                AND endpoint<>? AND expires_at>?""", (user, endpoint, cutoff)).fetchone()[0]
            if count >= 8:
                raise ValueError("Turn off notifications on an unused device before adding another.")
            watermark = db.execute("SELECT COALESCE(MAX(notification_id),0) FROM member_notifications WHERE recipient_id=?",
                                   (user,)).fetchone()[0]
            message_watermark = db.execute(INBOUND_SEQUENCE.format(member="?1"), (user,)).fetchone()[0] or 0
            db.execute("""INSERT INTO home_screen_push(endpoint,user_id,device_hash,token_hash,p256dh,auth,expires_at,watermark,message_watermark)
                VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET
                user_id=excluded.user_id,device_hash=excluded.device_hash,token_hash=excluded.token_hash,p256dh=excluded.p256dh,
                auth=excluded.auth,expires_at=excluded.expires_at,watermark=excluded.watermark,
                message_watermark=excluded.message_watermark,next_attempt_at='',attempts=0""",
                (endpoint, user, digest, session["tokenHash"], keys["p256dh"], keys["auth"],
                 (now + DEVICE_AGE).isoformat(), watermark, message_watermark))
        return device

    def unsubscribe(self, session, payload, device):
        endpoint = _endpoint(payload["endpoint"]) if "endpoint" in payload else None
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("DELETE FROM home_screen_push WHERE (endpoint=? OR ? IS NULL) AND user_id=? AND device_hash=?",
                       (endpoint, endpoint, session["user"]["id"], _device_hash(device)))

    def rebind(self, device, session):
        digest = _device_hash(device)
        if not digest:
            return
        user = session["user"]["id"]
        token_hash = hashlib.sha256(session["token"].encode()).hexdigest()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("DELETE FROM home_screen_push WHERE device_hash=? AND user_id<>?", (digest, user))
            db.execute("""UPDATE home_screen_push SET token_hash=?,expires_at=? WHERE device_hash=? AND user_id=?
                AND expires_at>?""", (token_hash, (self._now() + DEVICE_AGE).isoformat(), digest, user, self._now().isoformat()))

    def start(self):
        if not self.worker:
            self.stop_event.clear()
            self.worker = Thread(target=self._run, name="home-screen-push", daemon=True)
            self.worker.start()

    def stop(self):
        if self.worker:
            self.stop_event.set()
            self.worker.join(timeout=5)
            self.worker = None

    def _run(self):
        next_expiry = monotonic()
        while not self.stop_event.is_set():
            tick = monotonic()
            if tick >= next_expiry:
                try:
                    expired = self.expire_registrations()
                    next_expiry = tick + (DELIVERY_POLL_SECONDS if expired == EXPIRY_BATCH else EXPIRY_INTERVAL_SECONDS)
                except Exception:
                    next_expiry = tick + EXPIRY_RETRY_SECONDS
                    LOG.warning("Could not clear expired Home Screen registrations")
            delay = DELIVERY_POLL_SECONDS if self.public_key else max(0, next_expiry - monotonic())
            if self.stop_event.wait(delay):
                return
            if self.public_key:
                try:
                    self.deliver_pending()
                except Exception:
                    LOG.error("Could not poll Home Screen notifications")

    def expire_registrations(self):
        cutoff = self._now().isoformat()
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            return db.execute("""DELETE FROM home_screen_push WHERE endpoint IN (
                SELECT endpoint FROM home_screen_push WHERE expires_at<=?
                ORDER BY expires_at, endpoint LIMIT ?
            )""", (cutoff, EXPIRY_BATCH)).rowcount

    def deliver_pending(self):
        now = self._now()
        inbound = INBOUND_SEQUENCE.format(member="p.user_id") + " AND m.seq>p.message_watermark"
        with closing(self.platform.connect()) as db:
            rows = db.execute(f"""SELECT p.*,(
                SELECT MAX(n.notification_id) FROM member_notifications n
                WHERE n.recipient_id=p.user_id AND n.notification_id>p.watermark
                ) AS latest, ({inbound}) AS latest_message
                FROM home_screen_push p JOIN platform_users u ON u.user_id=p.user_id AND u.active=1
                WHERE p.expires_at>? AND p.next_attempt_at<=? AND (latest IS NOT NULL OR latest_message IS NOT NULL)
                ORDER BY p.next_attempt_at,p.endpoint LIMIT 8""", (now.isoformat(), now.isoformat())).fetchall()
        for row in rows:
            if self.stop_event.is_set():
                return
            with closing(self.platform.connect()) as db:
                db.execute("BEGIN")
                current = db.execute("SELECT 1 FROM home_screen_push" + DELIVERY_MATCH + " AND expires_at>?",
                                     (*self._delivery_key(row), now.isoformat())).fetchone()
                if not current:
                    continue
                _, latest_unread = self.notifications.push_counts(db, row["user_id"])
                _, latest_unread_message = DirectMessages.push_counts(db, row["user_id"])
            notification_pending = latest_unread > row["watermark"]
            message_pending = latest_unread_message > row["message_watermark"]
            marks = (max(row["watermark"], row["latest"] or 0, latest_unread),
                     max(row["message_watermark"], row["latest_message"] or 0, latest_unread_message))
            if not notification_pending and not message_pending:
                self._delivered(row, marks)
                continue
            try:
                code = self.sender(row, {"kind":"messages" if message_pending else "notifications"})
            except (WebPushException, RequestException, OSError, ValueError) as error:
                response = getattr(error, "response", None)
                code = response.status_code if response is not None else 503
            if 200 <= code < 300:
                self._delivered(row, marks)
            elif code in (404, 410):
                self._update(row, "DELETE FROM home_screen_push")
            elif row["attempts"] < 3:
                wait = (now + timedelta(seconds=30 * 2 ** row["attempts"])).isoformat()
                self._update(row, "UPDATE home_screen_push SET attempts=attempts+1,next_attempt_at=?", (wait,))
            else:
                self._delivered(row, marks)
                LOG.warning("A Home Screen notification delivery could not be confirmed")

    @staticmethod
    def _subscription(row):
        return {"endpoint":_endpoint(row["endpoint"]), "keys":{"p256dh":row["p256dh"], "auth":row["auth"]}}

    def _send(self, row, payload):
        with _NoRedirects() as session:
            session.trust_env = False
            result = webpush(subscription_info=self._subscription(row), data=json.dumps(payload),
                vapid_private_key=self.key, vapid_claims={"sub":"https://mvp.k1nd.world/safety"},
                ttl=DELIVERY_TTL, timeout=3, requests_session=session)
            return result.status_code

    def _delivered(self, row, marks):
        self._update(row, "UPDATE home_screen_push SET watermark=?,message_watermark=?,next_attempt_at='',attempts=0", marks)

    @staticmethod
    def _delivery_key(row):
        return tuple(row[key] for key in ("endpoint", "device_hash", "token_hash", "user_id", "watermark", "message_watermark"))

    def _update(self, row, sql, params=()):
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute(sql + DELIVERY_MATCH, (*params, *self._delivery_key(row)))
