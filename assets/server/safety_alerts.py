"""Durable, private SMTP alerts for the urgent safety rota."""

from contextlib import closing
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import format_datetime
import logging
import os
import re
import smtplib
import ssl
from threading import Event, Thread
from uuid import uuid4


LOG = logging.getLogger(__name__)
OWNER_INBOX = "https://mvp.k1nd.world/owner"
TIERS = ("primary", "backup")
BACKUP_AFTER = timedelta(minutes=10)
RETRY_DELAYS = (60, 300, 900, 3600, 10_800, 21_600)
DELIVERY_LEASE = timedelta(seconds=90)
SMTP_TIMEOUT = 8
POLL_SECONDS = 10
HOSTNAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9.-]{0,252}")


@dataclass(frozen=True)
class SMTPSettings:
    host: str
    port: int
    security: str
    sender: str = field(repr=False)
    username: str = field(repr=False)
    password: str = field(repr=False)


def _timestamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    if value.tzinfo is None:
        raise ValueError("Safety alert timestamps must include a time zone.")
    return value.astimezone(timezone.utc).isoformat()


def _email_state(value):
    if not value:
        return "unconfigured"
    if len(value) > 254 or not value.isascii() or any(c.isspace() for c in value):
        return "invalid"
    try:
        parsed = Address(addr_spec=value)
    except (TypeError, ValueError):
        return "invalid"
    return "ready" if parsed.username and "." in parsed.domain and parsed.addr_spec == value else "invalid"


def _smtp_settings(env):
    host = env.get("K1ND_SAFETY_SMTP_HOST", "").strip()
    sender = env.get("K1ND_SAFETY_ALERT_FROM", "").strip()
    username = env.get("K1ND_SAFETY_SMTP_USERNAME", "").strip()
    password = env.get("K1ND_SAFETY_SMTP_PASSWORD", "")
    security = env.get("K1ND_SAFETY_SMTP_SECURITY", "tls").strip().lower()
    if not all((host, sender, username, password)):
        return "unconfigured", None
    if security not in ("tls", "starttls") or not HOSTNAME.fullmatch(host) or _email_state(sender) != "ready":
        return "invalid", None
    try:
        port = int(env.get("K1ND_SAFETY_SMTP_PORT", "587" if security == "starttls" else "465"))
        if not 1 <= port <= 65_535:
            return "invalid", None
    except ValueError:
        return "invalid", None
    return "ready", SMTPSettings(host, port, security, sender, username, password)


def send_smtp(settings, message, recipient):
    context = ssl.create_default_context()
    if settings.security == "tls":
        client = smtplib.SMTP_SSL(settings.host, settings.port, timeout=SMTP_TIMEOUT, context=context)
    else:
        client = smtplib.SMTP(settings.host, settings.port, timeout=SMTP_TIMEOUT)
    try:
        if settings.security == "starttls":
            client.ehlo()
            client.starttls(context=context)
            client.ehlo()
        client.login(settings.username, settings.password)
        refused = client.send_message(message, from_addr=settings.sender, to_addrs=[recipient])
        if refused:
            raise smtplib.SMTPRecipientsRefused(refused)
    finally:
        # The provider has accepted the message after DATA returns. A failed
        # QUIT cannot turn that success into a retry.
        client.close()


class SafetyAlerts:
    def __init__(self, platform, *, env=None, send=send_smtp, clock=None):
        self.platform = platform
        self.send = send
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.stop_event = Event()
        self.thread = None
        env = env if env is not None else os.environ
        self.smtp_state, self.smtp = _smtp_settings(env)
        addresses = {tier: env.get(f"K1ND_SAFETY_ALERT_{tier.upper()}_EMAIL", "").strip() for tier in TIERS}
        self.address_states = {tier: _email_state(value) for tier, value in addresses.items()}
        if self.address_states["primary"] == "ready" and addresses["primary"].casefold() == addresses["backup"].casefold():
            self.address_states["backup"] = "same_as_primary"
        self.recipients = {tier: value for tier, value in addresses.items()
                           if self.smtp and self.address_states[tier] == "ready"}
        with platform.lock, closing(platform.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS safety_alert_outbox (
                    case_id TEXT NOT NULL REFERENCES safety_intake(id) ON DELETE CASCADE,
                    tier TEXT NOT NULL CHECK (tier IN ('primary','backup')),
                    created_at TEXT NOT NULL,
                    due_at TEXT,
                    next_attempt_at TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    lease_key TEXT,
                    lease_until TEXT,
                    sent_at TEXT,
                    exhausted_at TEXT,
                    acknowledged_at TEXT,
                    PRIMARY KEY (case_id, tier)
                );
                CREATE INDEX IF NOT EXISTS safety_alert_outbox_due
                  ON safety_alert_outbox(tier,next_attempt_at)
                  WHERE sent_at IS NULL AND exhausted_at IS NULL AND acknowledged_at IS NULL;
            """)

    def enqueue(self, db, case_id, now, due=None, *, send_together=False):
        """Queue alert deliveries in the same transaction as the case or drill."""
        created = _timestamp(now)
        backup_at = (_timestamp(datetime.fromisoformat(created) + BACKUP_AFTER)
                     if "primary" in self.recipients and not send_together else created)
        due_at = _timestamp(due) if due else None
        db.executemany("""INSERT INTO safety_alert_outbox(case_id,tier,created_at,due_at,next_attempt_at)
                          VALUES(?,?,?,?,?) ON CONFLICT(case_id,tier) DO NOTHING""",
                       ((case_id, "primary", created, due_at, created),
                        (case_id, "backup", created, due_at, backup_at)))

    @staticmethod
    def acknowledge(db, case_id, now):
        """Run inside a staff decision or explicit acknowledgement transaction."""
        db.execute("""UPDATE safety_alert_outbox SET acknowledged_at=?
                      WHERE case_id=? AND acknowledged_at IS NULL""", (_timestamp(now), case_id))

    def status(self):
        with self.platform.lock, closing(self.platform.connect()) as db:
            states = {
                tier: {"status": self.address_states[tier], "waiting": 0, "delivered": 0, "failed": 0}
                for tier in TIERS
            }
            for row in db.execute("""
                SELECT tier,
                       CASE WHEN sent_at IS NOT NULL THEN 'delivered'
                            WHEN exhausted_at IS NOT NULL THEN 'failed'
                            ELSE 'waiting' END AS state,
                       COUNT(*) AS total
                FROM safety_alert_outbox WHERE acknowledged_at IS NULL AND case_id NOT GLOB 'drill_*' GROUP BY tier,state
            """):
                states[row["tier"]][row["state"]] = row["total"]
        return {
            "ready": len(self.recipients) == len(TIERS),
            "workerRunning": bool(self.thread and self.thread.is_alive()),
            "smtp": self.smtp_state,
            **states,
        }

    def start(self):
        if not self.recipients or (self.thread and self.thread.is_alive()):
            return
        self.stop_event.clear()
        self.thread = Thread(target=self._work, name="safety-alerts", daemon=True)
        self.thread.start()

    def stop(self):
        self.stop_event.set()

    def _work(self):
        while not self.stop_event.is_set():
            try:
                self.run_pending()
            except Exception as error:
                # Exceptions from SMTP may contain addresses or credential details.
                LOG.error("Safety alert worker failed (%s)", type(error).__name__)
            self.stop_event.wait(POLL_SECONDS)

    def _claim(self):
        if not self.recipients:
            return None
        now = self.clock()
        now_text = _timestamp(now)
        tiers = tuple(tier for tier in TIERS if tier in self.recipients)
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            alert = db.execute("""
                SELECT case_id,tier,created_at,due_at,attempts FROM safety_alert_outbox
                WHERE tier IN (?,?) AND sent_at IS NULL AND exhausted_at IS NULL AND acknowledged_at IS NULL
                  AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?)
                  AND (case_id NOT GLOB 'drill_*' OR due_at>?)
                ORDER BY case_id GLOB 'drill_*',next_attempt_at,CASE tier WHEN 'primary' THEN 0 ELSE 1 END,case_id LIMIT 1
            """, (tiers[0], tiers[-1], now_text, now_text, now_text)).fetchone()
            if not alert:
                return None
            job = dict(alert)
            job["lease_key"] = uuid4().hex
            db.execute("""UPDATE safety_alert_outbox SET lease_key=?,lease_until=? WHERE case_id=? AND tier=?""",
                       (job["lease_key"], _timestamp(now + DELIVERY_LEASE), job["case_id"], job["tier"]))
            return job

    def _message(self, job):
        tier = job["tier"]
        message = EmailMessage()
        message["From"] = self.smtp.sender
        message["To"] = self.recipients[tier]
        message["Subject"] = ("K1ND.WORLD urgent safety request" if tier == "primary"
                              else "K1ND.WORLD urgent safety request needs backup")
        message["Date"] = format_datetime(self.clock())
        message["Message-ID"] = f'<{job["case_id"]}-{tier}@mvp.k1nd.world>'
        if job["case_id"].startswith("drill_"):
            message.replace_header("Subject", f"[DRILL ONLY] K1ND.WORLD safety rota ({tier})")
            message.set_content("This is a scheduled practice exercise. There is no safety incident.\n\n"
                                "Follow your agreed drill steps and use this private page to record acknowledgement.\n"
                                "https://mvp.k1nd.world/safety-drill\n")
            return message
        lines = [
            "An urgent safety request needs a responder.",
            f"Open Owner controls and acknowledge the case in the private safety inbox. {OWNER_INBOX}",
            f'Staff case {job["case_id"]}',
        ]
        if job["due_at"]:
            due = datetime.fromisoformat(job["due_at"])
            lines.append(f"Action deadline {due:%d %b %Y, %H:%M} UTC")
        message.set_content("\n\n".join(lines))
        return message

    def _finish(self, job, delivered):
        now = self.clock()
        finish_at = _timestamp(now)
        attempts = job["attempts"] + 1
        exhausted = not delivered and attempts > len(RETRY_DELAYS)
        retry_at = (_timestamp(now + timedelta(seconds=RETRY_DELAYS[attempts - 1]))
                    if not delivered and not exhausted else finish_at)
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            update = db.execute("""UPDATE safety_alert_outbox SET attempts=?,next_attempt_at=?,sent_at=?,
                                   exhausted_at=?,lease_key=NULL,lease_until=NULL
                                   WHERE case_id=? AND tier=? AND lease_key=?""",
                                (attempts, retry_at, finish_at if delivered else None,
                                 finish_at if exhausted else None,
                                 job["case_id"], job["tier"], job["lease_key"]))
            if update.rowcount and not delivered and job["tier"] == "primary" and attempts >= 2:
                db.execute("""UPDATE safety_alert_outbox SET next_attempt_at=MIN(next_attempt_at,?)
                              WHERE case_id=? AND tier='backup' AND attempts=0 AND acknowledged_at IS NULL""",
                           (finish_at, job["case_id"]))

    def run_pending(self, limit=6):
        processed = 0
        for _ in range(limit):
            if self.stop_event.is_set():
                break
            job = self._claim()
            if not job:
                break
            recipient = self.recipients[job["tier"]]
            try:
                self.send(self.smtp, self._message(job), recipient)
            except Exception as error:
                LOG.warning("Urgent safety alert delivery failed for the %s rota (%s)",
                            job["tier"], type(error).__name__)
                self._finish(job, delivered=False)
            else:
                self._finish(job, delivered=True)
            processed += 1
        return processed
