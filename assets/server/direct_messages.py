"""Authenticated, participant-scoped conversations for the text-only pilot."""

import json
import re
import unicodedata
import uuid
from contextlib import closing
from datetime import datetime, timedelta, timezone

from account_erasure import initialize_erasure_schema
from profile_blocks import block_exists
from public_emoji import validate_public_emoji

CHAT_ID = re.compile(r"dm_[0-9a-f]{32}")
MESSAGE_ID = re.compile(r"dm_msg_[0-9a-f]{32}")
HANDLE = re.compile(r"[a-z][a-z0-9]{2,23}")
REQUEST_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
REPORT_KINDS = {"community-standards", "illegal", "child-safety", "immediate-safety"}
TONE_RULES = {"server-core-directed-profanity", "server-core-personal-degradation"}
MAX_INBOX = 100
MESSAGE_PAGE_SIZE = 100

# The candidate sequence includes unseen removals so the device can advance
# past withdrawn or blocked activity without alerting later on the same row.
INBOUND_SEQUENCE = """SELECT MAX(m.seq) FROM dm_conversations c
    JOIN dm_messages m ON m.conversation_id=c.id
    WHERE (c.member_low={member} OR c.member_high={member}) AND m.sender<>{member}"""


class MessageUnavailable(ValueError):
    pass


class MessageConflict(ValueError):
    pass


class MessageRateLimited(ValueError):
    pass


class DirectMessages:
    def __init__(self, platform, safety, intake):
        self.platform, self.safety, self.intake = platform, safety, intake
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS dm_conversations (
                    id TEXT PRIMARY KEY,
                    member_low TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    member_high TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    requester TEXT NOT NULL, recipient TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('requested','open','declined','closed')),
                    low_tone INTEGER NOT NULL DEFAULT 1 CHECK(low_tone IN (0,1)),
                    high_tone INTEGER NOT NULL DEFAULT 1 CHECK(high_tone IN (0,1)),
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, accepted_at TEXT,
                    UNIQUE(member_low, member_high),
                    CHECK(member_low < member_high),
                    CHECK(requester <> recipient AND requester IN (member_low,member_high)
                          AND recipient IN (member_low,member_high))
                );
                CREATE INDEX IF NOT EXISTS dm_conversations_requester ON dm_conversations(requester, created_at);
                CREATE INDEX IF NOT EXISTS dm_conversations_recipient ON dm_conversations(recipient, status);
                CREATE INDEX IF NOT EXISTS dm_conversations_low ON dm_conversations(member_low,updated_at,id);
                CREATE INDEX IF NOT EXISTS dm_conversations_high ON dm_conversations(member_high,updated_at,id);
                CREATE TABLE IF NOT EXISTS dm_messages (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    id TEXT NOT NULL UNIQUE,
                    conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
                    sender TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    request_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL,
                    visibility TEXT NOT NULL DEFAULT 'visible' CHECK(visibility IN ('visible','held','removed')),
                    UNIQUE(sender,request_id)
                );
                CREATE INDEX IF NOT EXISTS dm_messages_conversation ON dm_messages(conversation_id,seq);
                CREATE INDEX IF NOT EXISTS dm_messages_sender ON dm_messages(sender,created_at);
                CREATE TABLE IF NOT EXISTS dm_read_through (
                    conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
                    member TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
                    past_seq INTEGER NOT NULL, PRIMARY KEY(conversation_id,member)
                );
            """)
            if "accepted_at" not in {col[1] for col in db.execute("PRAGMA table_info(dm_conversations)")}:
                db.execute("ALTER TABLE dm_conversations ADD COLUMN accepted_at TEXT")
                db.execute("UPDATE dm_conversations SET accepted_at=updated_at WHERE status='open'")
            initialize_erasure_schema(db)
            suppress_blocked_inbox = """INSERT INTO dm_read_through(conversation_id,member,past_seq)
                SELECT c.id, CASE WHEN m.sender=c.member_low THEN c.member_high ELSE c.member_low END, MAX(m.seq)
                FROM dm_conversations c JOIN dm_messages m ON m.conversation_id=c.id
                WHERE {pairs} GROUP BY c.id,m.sender
                ON CONFLICT(conversation_id,member) DO UPDATE SET past_seq=max(past_seq,excluded.past_seq)"""
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='suppress_blocked_dm_unread'").fetchone():
                db.execute(suppress_blocked_inbox.format(pairs="""EXISTS (
                    SELECT 1 FROM profile_block_pairs b WHERE b.viewer=c.member_low AND b.target=c.member_high)"""))
                on_block = suppress_blocked_inbox.format(pairs="c.member_low=min(NEW.actor,NEW.target) AND c.member_high=max(NEW.actor,NEW.target)")
                db.execute(f"CREATE TRIGGER suppress_blocked_dm_unread AFTER INSERT ON profile_blocks BEGIN {on_block}; END")

    @staticmethod
    def _personal(db, user):
        if not user.get("personalProfile") or not db.execute("""
            SELECT 1 FROM platform_users
            WHERE user_id=? AND active=1 AND json_extract(profile_json,'$.personalProfile')=1
        """, (user["id"],)).fetchone():
            raise PermissionError("Sign in with your personal profile to use Messages.")
        return user["id"]

    def _peer(self, db, member, *, handle=None, user_id=None):
        selector = "lower(json_extract(profile_json,'$.handle'))=?" if handle else "user_id=?"
        row = db.execute(f"""SELECT user_id,profile_json FROM platform_users
            WHERE {selector} AND active=1 AND json_extract(profile_json,'$.personalProfile')=1
        """, (handle or user_id,)).fetchone()
        if not row or row["user_id"] == member or block_exists(db, member, row["user_id"]):
            raise MessageUnavailable("This conversation is unavailable.")
        profile = json.loads(row["profile_json"])
        return row["user_id"], self._public_peer(profile, row["user_id"])

    @staticmethod
    def _public_peer(profile, user_id):
        return {"id":user_id, **{key:profile.get(key, "") for key in ("handle", "displayName", "avatarUrl")}}

    @staticmethod
    def _connected(db, member, peer):
        return db.execute("""SELECT COUNT(*) FROM social_follows
            WHERE active=1 AND ((actor=? AND target=?) OR (actor=? AND target=?))
        """, (member, peer, peer, member)).fetchone()[0] == 2

    def _require_connection(self, db, member, peer):
        if not self._connected(db, member, peer):
            raise PermissionError("You need to follow each other to message.")

    @staticmethod
    def _other(row, member):
        return row["member_high"] if member == row["member_low"] else row["member_low"]

    def _chat(self, db, member, value, *, read_erased=False):
        if not isinstance(value, str) or not CHAT_ID.fullmatch(value):
            raise MessageUnavailable("This conversation is unavailable.")
        row = db.execute("""SELECT * FROM dm_conversations WHERE id=? AND (member_low=? OR member_high=?)""",
                         (value, member, member)).fetchone()
        if not row:
            raise MessageUnavailable("This conversation is unavailable.")
        other = self._other(row, member)
        if read_erased and row["erasure_archive"] and row["status"] == "closed" and db.execute("""
            SELECT 1 FROM platform_users WHERE user_id=? AND active=0 AND json_extract(profile_json,'$.erasedAt') IS NOT NULL
        """, (other,)).fetchone() and not block_exists(db, member, other):
            return row, self._erased_peer()
        return row, self._peer(db, member, user_id=other)[1]

    @staticmethod
    def _erased_peer():
        return {"id":"", "handle":"", "displayName":"Deleted member", "avatarUrl":"", "deleted":True}

    @staticmethod
    def _visible_messages(db, chat, member, before, limit):
        return db.execute("""SELECT m.seq,m.id,m.text,m.sender,m.created_at
            FROM dm_messages m WHERE m.conversation_id=? AND (? IS NULL OR m.seq<?)
              AND m.visibility='visible'
              AND NOT EXISTS (SELECT 1 FROM dm_reports r WHERE r.message_id=m.id AND r.reporter=?)
            ORDER BY m.seq DESC LIMIT ?""", (chat, before, before, member, limit)).fetchall()

    def _summary(self, db, row, member, peer, *, thread=False, before=None):
        chat = row["id"]
        reveal = bool(row["accepted_at"]) or row["requester"] == member
        messages = self._visible_messages(db, chat, member, before, MESSAGE_PAGE_SIZE + 1 if thread else 1) if reveal else []
        unread = db.execute("""SELECT COUNT(*) FROM dm_messages m
            WHERE m.conversation_id=? AND m.sender<>? AND m.visibility='visible'
              AND (? IS NOT NULL OR ?='requested')
              AND m.seq>COALESCE((SELECT past_seq FROM dm_read_through r
                                 WHERE r.conversation_id=m.conversation_id AND r.member=?),0)
              AND NOT EXISTS (SELECT 1 FROM dm_reports r WHERE r.message_id=m.id AND r.reporter=?)
        """, (chat, member, row["accepted_at"], row["status"], member, member)).fetchone()[0]
        result = {"id":chat, "peer":peer, "status":row["status"], "incoming":row["recipient"] == member,
                  "unread":unread, "updatedAt":row["updated_at"],
                  "preview":messages[0]["text"][:120] if messages and before is None else ""}
        if thread:
            mine = row["low_tone"] if member == row["member_low"] else row["high_tone"]
            result.update(canMessage=self._connected(db, member, self._other(row, member)),
                          toneChecks=bool(row["low_tone"] or row["high_tone"]), myToneChecks=bool(mine),
                          messages=[{"id":m["id"], "text":m["text"], "sender":"me" if m["sender"] == member else "peer",
                                     "createdAt":m["created_at"]} for m in reversed(messages[:MESSAGE_PAGE_SIZE])],
                          hasOlder=len(messages) > MESSAGE_PAGE_SIZE)
        return result

    def view(self, user, *, chat=None, handle=None, before=None):
        if (chat is not None and handle is not None) or (before is not None and not chat):
            raise ValueError("Choose a conversation or a profile.")
        with closing(self.platform.connect()) as db, db:
            db.execute("BEGIN")
            member = self._personal(db, user)
            rows = db.execute("""SELECT c.*,u.user_id AS peer_id,u.profile_json AS peer_profile
                FROM dm_conversations c JOIN platform_users u ON u.user_id=CASE
                    WHEN c.member_low=? THEN c.member_high ELSE c.member_low END
                WHERE (c.member_low=? OR c.member_high=?) AND (
                    (u.active=1 AND json_extract(u.profile_json,'$.personalProfile')=1)
                    OR (c.erasure_archive=1 AND c.status='closed' AND u.active=0
                        AND json_extract(u.profile_json,'$.erasedAt') IS NOT NULL)
                  )
                  AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=u.user_id)
                ORDER BY c.updated_at DESC,c.id DESC LIMIT ?""", (member, member, member, member, MAX_INBOX))
            conversations = []
            for row in rows:
                profile = json.loads(row["peer_profile"])
                peer = self._erased_peer() if row["erasure_archive"] else self._public_peer(profile, row["peer_id"])
                conversations.append(self._summary(db, row, member, peer))
            result = {"conversations":conversations, "thread":None, "target":None}
            if chat is not None:
                row, peer = self._chat(db, member, chat, read_erased=True)
                before_seq = self._message(db, chat, before)["seq"] if before else None
                result["thread"] = self._summary(db, row, member, peer, thread=True, before=before_seq)
            elif handle is not None:
                target, peer = self._peer(db, member, handle=self._handle(handle))
                row = db.execute("SELECT * FROM dm_conversations WHERE member_low=? AND member_high=?",
                                 tuple(sorted((member, target)))).fetchone()
                if row:
                    result["thread"] = self._summary(db, row, member, peer, thread=True)
                else:
                    result["target"] = {**peer, "canMessage":self._connected(db, member, target)}
            return result

    def unread(self, user):
        with closing(self.platform.connect()) as db, db:
            db.execute("BEGIN")
            member = self._personal(db, user)
            return self.push_counts(db, member)[0]

    @staticmethod
    def push_counts(db, member):
        return db.execute("""SELECT COUNT(*), COALESCE(MAX(m.seq),0)
                FROM dm_conversations c
                JOIN dm_messages m ON m.conversation_id=c.id AND m.visibility='visible'
                JOIN platform_users peer ON peer.user_id=m.sender AND peer.active=1
                WHERE (c.member_low=? OR c.member_high=?) AND m.sender<>?
                    AND (c.accepted_at IS NOT NULL OR c.status='requested')
                    AND json_extract(peer.profile_json,'$.personalProfile')=1
                    AND m.seq>COALESCE((SELECT past_seq FROM dm_read_through r
                                       WHERE r.conversation_id=c.id AND r.member=?),0)
                    AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=peer.user_id)
                    AND NOT EXISTS (SELECT 1 FROM dm_reports r WHERE r.message_id=m.id AND r.reporter=?)
            """, (member, member, member, member, member, member)).fetchone()

    @staticmethod
    def _handle(value):
        handle = value.strip().lower() if isinstance(value, str) else ""
        if not HANDLE.fullmatch(handle):
            raise MessageUnavailable("This conversation is unavailable.")
        return handle

    @staticmethod
    def _text(value):
        if not isinstance(value, str):
            raise ValueError("Write a message first.")
        text = unicodedata.normalize("NFC", value.replace("\r\n", "\n")).strip()
        if not 1 <= len(text) <= 1000 or any(
            c not in "\n\t" and unicodedata.category(c) in {"Cc", "Cs"} for c in text
        ):
            raise ValueError("Write a message of 1–1,000 characters.")
        return text

    def _moderate(self, text, tone=True):
        validate_public_emoji(text)
        decision = self.safety.classify(text)
        outcome = decision.get("outcome")
        if outcome == "clean":
            return
        rules = set(decision.get("matchedRuleIds") or ())
        is_tone_warning = (outcome == "warning" and decision.get("category") == "personal_degradation"
                           and not decision.get("protectedSevereFamily") and bool(rules) and rules <= TONE_RULES)
        if is_tone_warning:
            if not tone:
                return
            raise ValueError("Tone checks paused this message. Edit the wording and try again.")
        raise ValueError("Safety checks stopped this message. Edit it before trying again.")

    @staticmethod
    def _message(db, chat, value):
        if not isinstance(value, str) or not MESSAGE_ID.fullmatch(value):
            raise MessageUnavailable("This message is unavailable.")
        row = db.execute("SELECT * FROM dm_messages WHERE conversation_id=? AND id=?", (chat, value)).fetchone()
        if not row:
            raise MessageUnavailable("This message is unavailable.")
        return row

    @staticmethod
    def _append(db, chat, member, request_id, text, now):
        db.execute("""INSERT INTO dm_messages (id,conversation_id,sender,request_id,text,created_at)
            VALUES(?,?,?,?,?,?)""", ("dm_msg_" + uuid.uuid4().hex, chat, member, request_id, text, now))
        db.execute("UPDATE dm_conversations SET updated_at=? WHERE id=?", (now, chat))

    def _new_chat(self, db, member, target, time):
        day_start = (time - timedelta(days=1)).isoformat()
        sent = db.execute("SELECT COUNT(*) FROM dm_conversations WHERE requester=? AND created_at>=?",
                          (member, day_start)).fetchone()[0]
        pending = db.execute("""SELECT COUNT(*) FROM dm_conversations c JOIN platform_users u
            ON u.user_id=c.requester AND u.active=1
            WHERE c.recipient=? AND c.status='requested'
            AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=c.requester)
        """, (target, target)).fetchone()[0]
        if sent >= 6:
            raise MessageRateLimited("You’ve sent several new requests today. Try again later.")
        if pending >= 20:
            raise MessageRateLimited("This member can’t receive more requests right now.")
        chat = "dm_" + uuid.uuid4().hex
        now = time.isoformat()
        db.execute("""INSERT INTO dm_conversations
            (id,member_low,member_high,requester,recipient,status,created_at,updated_at)
            VALUES(?,?,?,?,?,'requested',?,?)""", (chat, *sorted((member, target)), member, target, now, now))
        return db.execute("SELECT * FROM dm_conversations WHERE id=?", (chat,)).fetchone()

    def _send(self, db, row, member, payload, time, *, target=None):
        text = self._text(payload.get("text"))
        request_id = payload.get("requestId")
        if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
            raise ValueError("Refresh Messages, then try sending again.")
        existing = db.execute("SELECT * FROM dm_messages WHERE sender=? AND request_id=?",
                              (member, request_id)).fetchone()
        if existing:
            if not row or existing["conversation_id"] != row["id"] or existing["text"] != text:
                raise MessageConflict("That send already belongs to another message.")
            return row
        if target:
            self._require_connection(db, member, target)
            if row:
                raise MessageConflict("You already have a conversation with this member. Open it from Messages.")
            self._moderate(text)
            row = self._new_chat(db, member, target, time)
        else:
            if row["status"] != "open":
                raise MessageConflict("This conversation isn’t open for new messages.")
            self._require_connection(db, member, self._other(row, member))
            recent = (time - timedelta(minutes=1)).isoformat()
            if db.execute("SELECT COUNT(*) FROM dm_messages WHERE sender=? AND created_at>=?",
                          (member, recent)).fetchone()[0] >= 24:
                raise MessageRateLimited("You’re sending messages quickly. Wait a minute and try again.")
            self._moderate(text, bool(row["low_tone"] or row["high_tone"]))
        self._append(db, row["id"], member, request_id, text, time.isoformat())
        return db.execute("SELECT * FROM dm_conversations WHERE id=?", (row["id"],)).fetchone()

    def _report(self, db, row, member, payload, time):
        msg = self._message(db, row["id"], payload.get("messageId"))
        if not row["accepted_at"]:
            raise ValueError("This request has no message to report yet.")
        if msg["sender"] == member:
            raise ValueError("Choose a message from the other person.")
        reference = str(uuid.UUID(hex=self.intake.digest("dm-reference", member + "|" + msg["id"])[:32], version=4))
        if db.execute("SELECT 1 FROM dm_reports WHERE message_id=? AND reporter=?", (msg["id"], member)).fetchone():
            return {"reference":reference}
        if msg["visibility"] != "visible":
            raise MessageUnavailable("This message is unavailable.")
        kind, extra = payload.get("reason"), payload.get("details", "")
        if not isinstance(kind, str) or kind not in REPORT_KINDS:
            raise ValueError("Choose a reason for your report.")
        if not isinstance(extra, str) or len(extra.strip()) > 600:
            raise ValueError("Keep the extra details to 600 characters.")
        extra = self._text(extra) if extra.strip() else ""
        details = "Private message reported by a participant." + ("\n\n" + extra.strip() if extra.strip() else "")
        self.intake.check_abuse_controls(db, "member:" + member, time, kind, "", msg["id"], "")
        case_id = self.intake._save_case(db, self.intake.reference_hash(reference), (kind, "", details, "", "", 0), time)
        db.execute("INSERT INTO dm_reports (message_id,reporter,case_id) VALUES(?,?,?)", (msg["id"], member, case_id))
        return {"reference":reference}

    def act(self, user, payload):
        if not isinstance(payload, dict):
            raise ValueError("Choose a message action.")
        action = payload.get("action")
        time = datetime.now(timezone.utc)
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            member = self._personal(db, user)
            report = None
            if action == "request":
                target, peer = self._peer(db, member, handle=self._handle(payload.get("handle")))
                row = db.execute("SELECT * FROM dm_conversations WHERE member_low=? AND member_high=?",
                                 tuple(sorted((member, target)))).fetchone()
                row = self._send(db, row, member, payload, time, target=target)
            else:
                row, peer = self._chat(db, member, payload.get("chat"))
                chat, status = row["id"], row["status"]
                if action == "send":
                    row = self._send(db, row, member, payload, time)
                elif action in ("accept", "decline", "close"):
                    if action == "close":
                        if status not in ("open", "closed") and not (status == "requested" and row["requester"] == member):
                            raise MessageConflict("This conversation can’t be closed here.")
                        next_status = "closed"
                    else:
                        if row["recipient"] != member:
                            raise PermissionError("Only the recipient can respond to a request.")
                        next_status = "open" if action == "accept" else "declined"
                        if status not in ("requested", next_status):
                            raise MessageConflict("This request has already been answered.")
                    if status != next_status:
                        if action == "accept":
                            self._require_connection(db, member, self._other(row, member))
                        db.execute("""UPDATE dm_conversations SET status=?,updated_at=?,
                            accepted_at=CASE WHEN ?='open' THEN ? ELSE accepted_at END WHERE id=?""",
                                   (next_status, time.isoformat(), next_status, time.isoformat(), chat))
                        row = db.execute("SELECT * FROM dm_conversations WHERE id=?", (chat,)).fetchone()
                elif action == "read":
                    msg = self._message(db, chat, payload.get("messageId"))
                    db.execute("""INSERT INTO dm_read_through (conversation_id,member,past_seq) VALUES(?,?,?)
                        ON CONFLICT(conversation_id,member) DO UPDATE SET past_seq=max(past_seq,excluded.past_seq)""",
                               (chat, member, msg["seq"]))
                elif action == "tone":
                    if status != "open" or type(payload.get("enabled")) is not bool:
                        raise ValueError("Choose a tone setting in an open conversation.")
                    column = "low_tone" if member == row["member_low"] else "high_tone"
                    db.execute(f"UPDATE dm_conversations SET {column}=? WHERE id=?", (int(payload["enabled"]), chat))
                    row = db.execute("SELECT * FROM dm_conversations WHERE id=?", (chat,)).fetchone()
                elif action == "report":
                    report = self._report(db, row, member, payload, time)
                else:
                    raise ValueError("Choose a message action.")
            result = {"thread":self._summary(db, row, member, peer, thread=True)}
            if report:
                result["report"] = report
            return result
