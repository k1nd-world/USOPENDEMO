from evidence_store import now_iso
from profile_blocks import block_exists, set_profile_block


class SocialStore:
    def __init__(self, platform):
        self.platform = platform
        seed = platform.seed
        with platform.lock, platform.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS social_likes (
                    actor TEXT NOT NULL REFERENCES platform_users(user_id),
                    target TEXT NOT NULL REFERENCES platform_posts(content_id),
                    active INTEGER NOT NULL,
                    PRIMARY KEY(actor, target)
                );
                CREATE INDEX IF NOT EXISTS idx_social_likes_target ON social_likes(target, active);
                CREATE TABLE IF NOT EXISTS social_follows (
                    actor TEXT NOT NULL REFERENCES platform_users(user_id),
                    target TEXT NOT NULL REFERENCES platform_users(user_id),
                    active INTEGER NOT NULL,
                    PRIMARY KEY(actor, target)
                );
                CREATE INDEX IF NOT EXISTS idx_social_follows_target ON social_follows(target, active);
                CREATE TABLE IF NOT EXISTS social_state (
                    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, seeded_at TEXT NOT NULL
                );
            """)
            initial = db.execute("INSERT OR IGNORE INTO social_state VALUES (1, 0, ?)", (now_iso(),)).rowcount
            if initial:
                for actor, target in seed.get("sampleLikes", []):
                    self._write(db, "like", actor, target, True, import_only=True)
                for actor, target in seed.get("sampleFollows", []):
                    self._write(db, "follow", actor, target, True, import_only=True)

    @staticmethod
    def _target_exists(db, kind, actor, target):
        if not isinstance(target, str) or not target or len(target) > 160:
            return False
        if kind == "like":
            return db.execute("""SELECT 1 FROM platform_posts p JOIN platform_users u ON u.user_id=p.author_id
                WHERE p.content_id=? AND p.moderation_status<>'removed' AND u.active=1 AND NOT EXISTS (
                    SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=p.author_id
                )""", (target, actor)).fetchone() is not None
        return (actor != target and db.execute("SELECT 1 FROM platform_users WHERE user_id=? AND active=1",
                                              (target,)).fetchone() is not None
                and (kind != "follow" or not block_exists(db, actor, target)))

    @staticmethod
    def _write(db, kind, actor, target, active, *, import_only=False):
        table = {"like": "social_likes", "follow": "social_follows"}[kind]
        # Keep explicit off states so an older browser cannot restore them on import.
        update = "DO NOTHING" if import_only else f"DO UPDATE SET active=excluded.active WHERE {table}.active<>excluded.active"
        return db.execute(f"INSERT INTO {table} VALUES (?,?,?) ON CONFLICT(actor,target) {update}", (actor, target, int(active))).rowcount

    def snapshot(self, actor=None):
        with self.platform.lock, self.platform.connect() as db:
            return self._snapshot(db, actor)

    def blocked_accounts(self, actor):
        with self.platform.lock, self.platform.connect() as db:
            self._require_personal(db, actor)
            return [{
                "id": row["target"], "handle": row["handle"], "displayName": row["display_name"],
            } for row in db.execute("""SELECT b.target,
                    CASE WHEN u.active=1 THEN json_extract(u.profile_json,'$.handle') END AS handle,
                    CASE WHEN u.active=1 THEN json_extract(u.profile_json,'$.displayName') END AS display_name
                FROM profile_blocks b JOIN platform_users u ON u.user_id=b.target
                WHERE b.actor=? ORDER BY b.created_at DESC,b.target""", (actor,))]

    @staticmethod
    def _snapshot(db, actor):
        revision = db.execute("SELECT revision FROM social_state WHERE id=1").fetchone()[0]
        mutes = {}
        if actor:
            mute_revision = db.execute("SELECT revision FROM profile_mute_revisions WHERE actor=?", (actor,)).fetchone()
            mutes = {
                "muteRevision": mute_revision[0] if mute_revision else 0,
                "mutedProfileIds": [row[0] for row in db.execute("""
                    SELECT m.target FROM profile_mutes m JOIN platform_users u ON u.user_id=m.target
                    WHERE m.actor=? AND u.active=1 ORDER BY m.target
                """, (actor,))],
                "blockedProfileIds": [row[0] for row in db.execute(
                    "SELECT target FROM profile_blocks WHERE actor=? ORDER BY target", (actor,))],
            }
        return {
            "viewerId": actor,
            "revision": revision,
            **mutes,
            "likedPostIds": [row[0] for row in db.execute("""SELECT l.target FROM social_likes l
                JOIN platform_posts p ON p.content_id=l.target JOIN platform_users u ON u.user_id=p.author_id
                WHERE l.actor=? AND l.active=1 AND p.moderation_status<>'removed' AND u.active=1
                AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b WHERE b.viewer=? AND b.target=p.author_id)
                """, (actor, actor))] if actor else [],
            "likeCounts": dict(db.execute("""SELECT l.target, COUNT(*) FROM social_likes l
                JOIN platform_posts p ON p.content_id=l.target JOIN platform_users u ON u.user_id=l.actor
                WHERE l.active=1 AND p.moderation_status<>'removed' AND u.active=1
                AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b
                    WHERE b.viewer=? AND b.target IN (l.actor,p.author_id)) GROUP BY l.target""", (actor,)).fetchall()),
            "follows": [{"followerId": row[0], "targetId": row[1]} for row in db.execute("""SELECT f.actor, f.target FROM social_follows f
                JOIN platform_users source ON source.user_id=f.actor JOIN platform_users target ON target.user_id=f.target
                WHERE f.active=1 AND source.active=1 AND target.active=1
                AND NOT EXISTS (SELECT 1 FROM profile_block_pairs b
                    WHERE b.viewer=? AND b.target IN (f.actor,f.target))""", (actor,))],
        }

    @staticmethod
    def _require_personal(db, actor):
        if not db.execute("""SELECT 1 FROM platform_users WHERE user_id=? AND active=1
            AND json_extract(profile_json,'$.personalProfile')=1""", (actor,)).fetchone():
            raise PermissionError("Sign in with a personal profile to manage blocked or muted accounts.")

    def set_preference(self, actor, payload):
        if not isinstance(payload, dict):
            raise ValueError("Choose a valid social action.")
        kind, target, active = payload.get("kind"), payload.get("targetId"), payload.get("active")
        if kind not in ("like", "follow", "mute", "block") or type(active) is not bool:
            raise ValueError("Choose a valid social action.")
        with self.platform.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if kind in ("mute", "block"):
                self._require_personal(db, actor)
            if kind == "block" and not active:
                if not isinstance(target, str) or not target or len(target) > 160 or target == actor:
                    raise ValueError("Choose a valid account to unblock.")
                if set_profile_block(db, actor, target, False):
                    db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
                return self._snapshot(db, actor)
            if not self._target_exists(db, kind, actor, target):
                raise ValueError("This post or profile is no longer available for that action.")
            if kind == "block":
                if set_profile_block(db, actor, target, active):
                    db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
            elif kind == "mute":
                sql = ("INSERT INTO profile_mutes VALUES (?,?) ON CONFLICT DO NOTHING" if active
                       else "DELETE FROM profile_mutes WHERE actor=? AND target=?")
                if db.execute(sql, (actor, target)).rowcount:
                    db.execute("""INSERT INTO profile_mute_revisions VALUES (?,1)
                        ON CONFLICT(actor) DO UPDATE SET revision=revision+1""", (actor,))
            elif self._write(db, kind, actor, target, active):
                db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
            return self._snapshot(db, actor)

    def import_preferences(self, actor, payload):
        if not isinstance(payload, dict):
            raise ValueError("Choose valid saved preferences.")
        liked, followed = payload.get("likedPostIds"), payload.get("followedProfileIds")
        if not all(isinstance(ids, list) and len(ids) <= 1000 for ids in (liked, followed)):
            raise ValueError("Choose valid saved preferences.")
        with self.platform.lock, self.platform.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            changed = 0
            for kind, targets in (("like", liked), ("follow", followed)):
                for target in targets:
                    if self._target_exists(db, kind, actor, target):
                        changed += self._write(db, kind, actor, target, True, import_only=True)
            if changed:
                db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
            return self._snapshot(db, actor)
