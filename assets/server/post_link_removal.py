"""Narrow own-post URL removal with immutable publication evidence and an audit."""
from datetime import datetime, timezone
import hashlib
import json
import re
from urllib.parse import urlsplit


def _domain(value):
    if not isinstance(value, str):
        raise ValueError("Provide the domain whose links should be removed.")
    host = value.strip().lower().rstrip(".")
    if host.startswith("www."):
        host = host[4:]
    if len(host) > 253 or any(character in host for character in "/:@?#\\"):
        raise ValueError("Provide a domain name without a URL, path or credentials.")
    try:
        host = host.encode("idna").decode("ascii")
    except UnicodeError:
        raise ValueError("Provide a valid domain name.") from None
    labels = host.split(".")
    if len(labels) < 2 or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels):
        raise ValueError("Provide a valid domain name.")
    return host


def _trim_url_punctuation(value):
    suffix = ""
    while value:
        last = value[-1]
        unmatched = last in ")]}" and value.count(last) > value.count({")": "(", "]": "[", "}": "{"}[last])
        if last in ".,;:!?\"'" or unmatched:
            suffix = last + suffix
            value = value[:-1]
        else:
            break
    return value, suffix


def _remove_urls(text, domain):
    # Capture other complete URLs too: an Instagram URL nested in a different
    # site's query string must not cause that unrelated link to be rewritten.
    tokens = re.compile(r"(?<![\w@./-])(?:(?:[a-z][a-z0-9+.-]*://|//|www\.)[^\s<>]+|"
                        + re.escape(domain) + r"[^\s<>]*)", re.IGNORECASE)
    count = 0

    def replace(match):
        nonlocal count
        candidate, suffix = _trim_url_punctuation(match.group())
        try:
            parsed = urlsplit(candidate if "://" in candidate or candidate.startswith("//") else "//" + candidate)
            host = (parsed.hostname or "").lower().rstrip(".")
            if host.startswith("www."):
                host = host[4:]
            host = host.encode("idna").decode("ascii")
        except (ValueError, UnicodeError):
            return match.group()
        if host != domain:
            return match.group()
        count += 1
        line_start = text.rfind("\n", 0, match.start()) + 1
        line_end = text.find("\n", match.end())
        line_end = len(text) if line_end < 0 else line_end
        if not text[line_start:match.start()].strip(" \t|•·/—–:;-") and not text[match.end():line_end].strip():
            return ""
        return suffix

    result = tokens.sub(replace, text)
    if count:
        result = result.rstrip()
        # A final URL may have followed a visual separator. Remove only that
        # now-empty ending, preserving the remaining wording and punctuation.
        result = re.sub(r"(?:[ \t]*[|•·/—–:;\-]+[ \t]*)+$", "", result).rstrip()
    return result, count


class PostLinkRemoval:
    def __init__(self, platform):
        self.platform = platform
        with platform.lock, platform.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS post_link_revisions (
                revision_id TEXT PRIMARY KEY, post_id TEXT NOT NULL, author_id TEXT NOT NULL,
                domain TEXT NOT NULL, before_hash TEXT NOT NULL, after_hash TEXT NOT NULL,
                removed_count INTEGER NOT NULL, created_at TEXT NOT NULL,
                UNIQUE(post_id,domain,before_hash,after_hash),
                FOREIGN KEY(post_id) REFERENCES platform_posts(content_id),
                FOREIGN KEY(author_id) REFERENCES platform_users(user_id)
            )""")

    def remove_for_author(self, user, post_id, domain, acceptance):
        """acceptance(text) must return True/None or raise; False rejects.

        The caller supplies its authenticated principal. This method rechecks
        active ownership under the write transaction; it never grants an admin
        override or changes an original receipt, image or publication record.
        """
        domain = _domain(domain)
        if not isinstance(user, dict) or not isinstance(user.get("id"), str):
            raise PermissionError("Sign in as the author of this post.")
        if not isinstance(post_id, str) or not post_id or len(post_id) > 200:
            raise ValueError("Provide the post to update.")
        if not callable(acceptance):
            raise ValueError("A publication policy check is required.")
        with self.platform.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("""SELECT p.* FROM platform_posts p JOIN platform_users u ON u.user_id=p.author_id
                WHERE p.content_id=? AND p.author_id=? AND p.moderation_status<>'removed' AND u.active=1""",
                (post_id, user["id"])).fetchone()
            if row is None:
                raise PermissionError("This visible post is not available to your account.")
            before = row["content"]
            if not isinstance(before, str):
                raise ValueError("The existing post text cannot be updated safely.")
            after, count = _remove_urls(before, domain)
            after_hash = hashlib.sha256(after.encode("utf-8")).hexdigest()
            if not count or after == before:
                existing = db.execute("""SELECT revision_id FROM post_link_revisions
                    WHERE post_id=? AND author_id=? AND domain=? AND after_hash=? ORDER BY created_at DESC LIMIT 1""",
                    (post_id, user["id"], domain, after_hash)).fetchone()
                return {"postId": post_id, "changed": False, "editId": existing["revision_id"] if existing else None}
            accepted = acceptance(after)
            if accepted is not None and accepted is not True:
                raise ValueError("The resulting post did not pass the publication policy check.")
            before_hash = hashlib.sha256(before.encode("utf-8")).hexdigest()
            identity = json.dumps([post_id, user["id"], domain, before_hash, after_hash], separators=(",", ":"))
            revision_id = "linkrev_" + hashlib.sha256(identity.encode("utf-8")).hexdigest()[:32]
            existing = db.execute("SELECT created_at FROM post_link_revisions WHERE revision_id=?", (revision_id,)).fetchone()
            created = existing["created_at"] if existing else datetime.now(timezone.utc).isoformat()
            try:
                evidence = json.loads(row["moderation_json"]) if row["moderation_json"] else {}
            except (ValueError, TypeError):
                raise ValueError("The existing publication evidence cannot be updated safely.") from None
            if not isinstance(evidence, dict) or not isinstance(evidence.get("linkOnlyRevisions", []), list):
                raise ValueError("The existing publication evidence cannot be updated safely.")
            revisions = evidence.setdefault("linkOnlyRevisions", [])
            if not any(isinstance(item, dict) and item.get("id") == revision_id for item in revisions):
                revisions.append({"id": revision_id, "kind": "link_removal", "domain": domain,
                                  "beforeHash": before_hash, "afterHash": after_hash, "removedCount": count,
                                  "createdAt": created, "note": "Link-only text revision; original moderation receipt retained."})
            updated = db.execute("""UPDATE platform_posts SET content=?,moderation_json=?
                WHERE content_id=? AND author_id=? AND content=? AND moderation_status<>'removed'""",
                (after, json.dumps(evidence, ensure_ascii=False), post_id, user["id"], before))
            if updated.rowcount != 1:
                raise ValueError("The post changed before the link removal could be saved.")
            db.execute("""INSERT OR IGNORE INTO post_link_revisions
                (revision_id,post_id,author_id,domain,before_hash,after_hash,removed_count,created_at)
                VALUES (?,?,?,?,?,?,?,?)""", (revision_id, post_id, user["id"], domain, before_hash, after_hash, count, created))
            return {"postId": post_id, "changed": True, "editId": revision_id}
