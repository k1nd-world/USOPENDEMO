"""Private inbox for published activity and author-owned review decisions."""

import re
import unicodedata
from contextlib import closing
from urllib.parse import urlencode

from evidence_store import now_iso


MENTION = re.compile(r"@([A-Za-z][A-Za-z0-9]{2,23})")
LEFT_PUNCTUATION = "_@./\\+%=#-"
RIGHT_PUNCTUATION = "_@/\\"
PAGE_SIZE = 20
MAX_NOTIFICATION_ID = (1 << 63) - 1


def _is_word_character(char, categories="LMN"):
    return bool(char) and unicodedata.category(char)[0] in categories


def mentioned_handles(text):
    """Match the same ASCII handles and punctuation boundaries as the feed."""
    handles = set()
    for match in MENTION.finditer(text):
        left = text[match.start() - 1] if match.start() else ""
        right = text[match.end():match.end() + 2]
        following = right[:1]
        if left and (_is_word_character(left) or left in LEFT_PUNCTUATION):
            continue
        if following and (_is_word_character(following) or following in RIGHT_PUNCTUATION):
            continue
        if following in (".", "-") and _is_word_character(right[1:2], "LN"):
            continue
        handles.add(match[1].lower())
    return handles


def init_notifications(db):
    def create_table(name):
        db.execute(f"""CREATE TABLE {name} (
            notification_id INTEGER PRIMARY KEY AUTOINCREMENT,
            recipient_id TEXT NOT NULL REFERENCES platform_users(user_id),
            actor_id TEXT NOT NULL REFERENCES platform_users(user_id),
            post_id TEXT REFERENCES platform_posts(content_id),
            comment_id TEXT REFERENCES platform_comments(content_id),
            kind TEXT NOT NULL CHECK (kind IN ('mention','comment','reply',
                'submission_approved','submission_declined','appeal_upheld','appeal_overturned','appeal_corrected',
                'safety_reported','safety_held','safety_restored','safety_removed','avatar_pending')),
            case_type TEXT CHECK (case_type IN ('submission','appeal','safety','avatar')),
            case_id TEXT,
            content_kind TEXT CHECK (content_kind IN ('post','comment','reply','reaction','avatar')),
            created_at TEXT NOT NULL,
            read_at TEXT,
            CHECK ((case_type IS NULL AND case_id IS NULL AND post_id IS NOT NULL
                    AND kind IN ('mention','comment','reply'))
                OR (case_type IS NOT NULL AND case_type='submission' AND case_id IS NOT NULL AND post_id IS NULL AND comment_id IS NULL
                    AND content_kind IS NOT NULL AND kind IN ('submission_approved','submission_declined'))
                OR (case_type IS NOT NULL AND case_type='appeal' AND case_id IS NOT NULL AND post_id IS NULL AND comment_id IS NULL
                    AND kind IN ('appeal_upheld','appeal_overturned','appeal_corrected'))
                OR (case_type IS NOT NULL AND case_type='safety' AND case_id IS NOT NULL AND post_id IS NULL AND comment_id IS NULL
                    AND kind IN ('safety_reported','safety_held','safety_restored','safety_removed'))
                OR (case_type IS NOT NULL AND case_type='avatar' AND case_id IS NOT NULL AND post_id IS NULL AND comment_id IS NULL
                    AND content_kind IS NOT NULL AND content_kind='avatar' AND kind='avatar_pending'))
        )""")

    # A savepoint also works when initialization is inside another transaction.
    # Copy IDs, read markers and the AUTOINCREMENT high-water mark, including
    # deleted old rows. Old app versions can still write/read public activity.
    own_transaction = not db.in_transaction
    if own_transaction:
        db.execute("BEGIN IMMEDIATE")
    db.execute("SAVEPOINT member_notification_schema")
    try:
        columns = {row[1] for row in db.execute("PRAGMA table_info(member_notifications)")}
        if not columns:
            create_table("member_notifications")
        elif "'avatar_pending'" not in db.execute("SELECT sql FROM sqlite_master WHERE name='member_notifications'").fetchone()[0]:
            sequence = db.execute("SELECT seq FROM sqlite_sequence WHERE name='member_notifications'").fetchone()
            high_water = sequence[0] if sequence else 0
            create_table("member_notifications_upgrade")
            copy_columns = "notification_id,recipient_id,actor_id,post_id,comment_id,kind,created_at,read_at"
            if "case_type" in columns:
                copy_columns += ",case_type,case_id,content_kind"
            db.execute(f"INSERT INTO member_notifications_upgrade ({copy_columns}) SELECT {copy_columns} FROM member_notifications")
            db.execute("DROP TABLE member_notifications")
            db.execute("ALTER TABLE member_notifications_upgrade RENAME TO member_notifications")
            updated = db.execute("UPDATE sqlite_sequence SET seq=MAX(seq,?) WHERE name='member_notifications'", (high_water,))
            if not updated.rowcount:
                db.execute("INSERT INTO sqlite_sequence(name,seq) VALUES ('member_notifications',?)", (high_water,))
        db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS idx_member_notifications_source
            ON member_notifications(recipient_id,post_id,COALESCE(comment_id,'')) WHERE case_id IS NULL""")
        db.execute("""CREATE UNIQUE INDEX IF NOT EXISTS idx_member_notifications_case
            ON member_notifications(recipient_id,case_type,case_id) WHERE case_id IS NOT NULL""")
        db.execute("CREATE INDEX IF NOT EXISTS idx_member_notifications_recipient ON member_notifications(recipient_id,notification_id DESC)")
        db.execute("CREATE INDEX IF NOT EXISTS idx_member_notifications_unread ON member_notifications(recipient_id,notification_id) WHERE read_at IS NULL")
        db.execute("RELEASE member_notification_schema")
        if own_transaction:
            db.commit()
    except Exception:
        db.execute("ROLLBACK TO member_notification_schema")
        db.execute("RELEASE member_notification_schema")
        if own_transaction:
            db.rollback()
        raise


def record_decision_notification(db, recipient_id, actor_id, case_type, case_id, outcome, *, content_kind=None, created_at=None):
    """Write a minimal alert inside the caller's authoritative resolution transaction."""
    allowed = {"submission": {"approved", "declined"}, "appeal": {"upheld", "overturned", "corrected"},
               "safety": {"reported", "held", "restored", "removed"}}
    if case_type not in allowed or outcome not in allowed[case_type] or not isinstance(case_id, str) or not case_id:
        raise ValueError("Choose a valid private decision notification.")
    if case_type == "submission" and content_kind not in {"post", "comment", "reply"}:
        raise ValueError("Choose a valid submission kind.")
    recipient = db.execute("""SELECT 1 FROM platform_users WHERE user_id=? AND active=1
        AND json_extract(profile_json,'$.personalProfile')=1""", (recipient_id,)).fetchone()
    if not recipient:
        return False
    result = db.execute("""INSERT INTO member_notifications
        (recipient_id,actor_id,kind,case_type,case_id,content_kind,created_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING""",
        (recipient_id, actor_id, case_type + "_" + outcome, case_type, case_id, content_kind, created_at or now_iso()))
    return result.rowcount == 1


def record_pending_avatar_notifications(db, owner_id, version=None):
    """Notify the configured personal Owner once per active pending photo."""
    if not owner_id:
        return
    db.execute("""
        INSERT INTO member_notifications (recipient_id,actor_id,kind,case_type,case_id,content_kind,created_at)
        SELECT owner.user_id,review.user_id,'avatar_pending','avatar',review.version,'avatar',review.created_at
        FROM platform_users owner
        JOIN profile_avatar_reviews review ON review.user_id<>owner.user_id
        JOIN platform_users member ON member.user_id=review.user_id AND member.active=1
        WHERE owner.user_id=? AND owner.active=1 AND json_extract(owner.profile_json,'$.personalProfile')=1
            AND review.status='pending' AND (? IS NULL OR review.version=?)
        ON CONFLICT DO NOTHING
    """, (owner_id, version, version))


def record_publication_notifications(db, author_id, text, post_id, *, comment_id=None, parent_id=None):
    """Create at most one alert per recipient inside the publication transaction."""
    handles = mentioned_handles(text) if "@" in text else set()
    direct_recipient = None
    if comment_id:
        if parent_id:
            row = db.execute("SELECT author_id FROM platform_comments WHERE post_id=? AND content_id=?",
                             (post_id, parent_id)).fetchone()
        else:
            row = db.execute("SELECT author_id FROM platform_posts WHERE content_id=?", (post_id,)).fetchone()
        direct_recipient = row["author_id"] if row else None

    if not handles and (not direct_recipient or direct_recipient == author_id):
        return
    # Supplied preview accounts can be shared. Only personal accounts receive
    # durable notifications, even when a preview account made the contribution.
    recipients = {}
    for row in db.execute("""
        SELECT user_id, lower(json_extract(profile_json, '$.handle')) AS handle
        FROM platform_users member
        WHERE active=1 AND user_id<>? AND json_extract(profile_json, '$.personalProfile')=1
            AND NOT EXISTS (SELECT 1 FROM profile_mutes m WHERE m.actor=member.user_id AND m.target=?)
            AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=member.user_id AND b.target=?)
    """, (author_id, author_id, author_id)):
        if row["user_id"] == direct_recipient:
            recipients[row["user_id"]] = "reply" if parent_id else "comment"
        elif row["handle"] in handles:
            recipients[row["user_id"]] = "mention"

    created_at = now_iso()
    db.executemany("""
        INSERT INTO member_notifications (recipient_id,actor_id,post_id,comment_id,kind,created_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING
    """, ((recipient_id, author_id, post_id, comment_id, kind, created_at)
          for recipient_id, kind in recipients.items()))


# Read only notifications with public destinations. An ancestor being removed
# hides its replies as well. UNION terminates even for invalid cyclic data.
_VISIBLE = """
    FROM member_notifications n
    LEFT JOIN platform_users actor ON actor.user_id=n.actor_id
    LEFT JOIN platform_posts post ON post.content_id=n.post_id
    WHERE n.recipient_id=? AND (n.case_type IN ('submission','appeal','safety') OR (
        n.case_type='avatar' AND actor.active=1 AND EXISTS (
            SELECT 1 FROM profile_avatar_reviews r
            WHERE r.version=n.case_id AND r.user_id=n.actor_id AND r.status='pending'
        )
    ) OR (n.case_type IS NULL AND (
        actor.active=1 AND post.moderation_status<>'removed'
        AND NOT EXISTS (SELECT 1 FROM profile_mutes m WHERE m.actor=n.recipient_id AND m.target IN (n.actor_id,post.author_id))
        AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b
            WHERE b.viewer=n.recipient_id AND b.target IN (n.actor_id,post.author_id))
        AND (n.comment_id IS NULL OR EXISTS (
        WITH RECURSIVE parents(content_id, parent_id) AS (
            SELECT content_id, parent_id FROM platform_comments comment
            WHERE content_id=n.comment_id AND post_id=n.post_id AND moderation_status<>'removed'
                AND NOT EXISTS (SELECT 1 FROM profile_mutes m WHERE m.actor=n.recipient_id AND m.target=comment.author_id)
                AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=n.recipient_id AND b.target=comment.author_id)
            UNION
            SELECT c.content_id, c.parent_id FROM platform_comments c
            JOIN parents p ON c.content_id=p.parent_id
            WHERE c.post_id=n.post_id AND c.moderation_status<>'removed'
                AND NOT EXISTS (SELECT 1 FROM profile_mutes m WHERE m.actor=n.recipient_id AND m.target=c.author_id)
                AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=n.recipient_id AND b.target=c.author_id)
        )
        SELECT 1 FROM parents WHERE parent_id IS NULL
    )))))
"""


def _positive_id(value):
    return type(value) is int and 0 < value <= MAX_NOTIFICATION_ID


class MemberNotifications:
    def __init__(self, platform):
        self.platform = platform

    @staticmethod
    def _unread(db, recipient_id):
        return db.execute("SELECT COUNT(*) " + _VISIBLE + " AND n.read_at IS NULL", (recipient_id,)).fetchone()[0]

    @staticmethod
    def push_counts(db, recipient_id):
        return db.execute("SELECT COUNT(*),COALESCE(MAX(n.notification_id),0) " + _VISIBLE +
                          " AND n.read_at IS NULL", (recipient_id,)).fetchone()

    def unread(self, recipient_id):
        with self.platform.lock, closing(self.platform.connect()) as db:
            return self._unread(db, recipient_id)

    def list_for_member(self, recipient_id, before=None):
        if before is not None and not _positive_id(before):
            raise ValueError("Choose a valid notifications page.")
        boundary = " AND n.notification_id < ?" if before is not None else ""
        params = (recipient_id, before) if before is not None else (recipient_id,)
        with self.platform.lock, closing(self.platform.connect()) as db:
            db.execute("BEGIN")
            rows = db.execute("""
                SELECT n.*, json_extract(actor.profile_json, '$.displayName') AS actor_name
            """ + _VISIBLE + boundary + " ORDER BY n.notification_id DESC LIMIT ?", (*params, PAGE_SIZE + 1)).fetchall()
            page = rows[:PAGE_SIZE]
            return {
                "notifications": [self._item(row) for row in page],
                "unread": self._unread(db, recipient_id),
                "nextCursor": page[-1]["notification_id"] if len(rows) > PAGE_SIZE else None,
            }

    @staticmethod
    def _item(row):
        item = {"id": row["notification_id"], "kind": row["kind"], "createdAt": row["created_at"], "readAt": row["read_at"]}
        if row["case_type"]:
            if row["case_type"] == "avatar":
                return {**item, "actorName": row["actor_name"] or "A community member", "caseType": "avatar",
                        "caseId": row["case_id"], "contentKind": "avatar",
                        "url": "/owner?" + urlencode({"avatar": row["case_id"]})}
            if row["case_type"] == "safety":
                link = "/owner?" + urlencode({"safety": row["case_id"]}) if row["kind"] == "safety_reported" else "/safety#moderation-actions"
                return {**item, "actorName": "Safety team", "caseType": "safety", "caseId": row["case_id"],
                        "contentKind": row["content_kind"], "url": link}
            page = "submissions" if row["case_type"] == "submission" else "appeals"
            return {**item, "actorName": "Moderation team", "caseType": row["case_type"], "caseId": row["case_id"],
                    "contentKind": row["content_kind"], "url": "/" + page + "?" + urlencode({"case": row["case_id"]})}
        return {**item, "actorName": row["actor_name"] or "A community member", "postId": row["post_id"], "replyId": row["comment_id"]}

    def mark_read(self, recipient_id, payload):
        if not isinstance(payload, dict):
            raise ValueError("Choose which notifications to mark as read.")
        if set(payload) == {"id"} and _positive_id(payload["id"]):
            comparison = "notification_id=?"
            target = payload["id"]
        elif set(payload) == {"through"} and _positive_id(payload["through"]):
            comparison = "notification_id<=?"
            target = payload["through"]
        else:
            raise ValueError("Choose which notifications to mark as read.")
        with self.platform.lock, closing(self.platform.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            read_at = now_iso()
            db.execute("UPDATE member_notifications SET read_at=? WHERE recipient_id=? AND read_at IS NULL AND " + comparison,
                       (read_at, recipient_id, target))
            return {"unread": self._unread(db, recipient_id), "readAt": read_at}
