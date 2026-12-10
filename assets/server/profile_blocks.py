"""Private block preferences and the reciprocal enforcement relation."""

from evidence_store import now_iso


def initialize_profile_blocks(db):
    db.execute("""CREATE TABLE IF NOT EXISTS profile_blocks (
        actor TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
        target TEXT NOT NULL REFERENCES platform_users(user_id) ON DELETE CASCADE,
        created_at TEXT NOT NULL, PRIMARY KEY(actor,target), CHECK(actor<>target)
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS idx_profile_blocks_target ON profile_blocks(target,actor)")
    # Ownership remains directional even though each relationship hides in both directions.
    db.execute("""CREATE VIEW IF NOT EXISTS profile_block_pairs AS
        SELECT actor AS viewer,target FROM profile_blocks
        UNION ALL SELECT target AS viewer,actor AS target FROM profile_blocks
    """)


def set_profile_block(db, actor, target, active):
    if not active:
        return db.execute("DELETE FROM profile_blocks WHERE actor=? AND target=?", (actor, target)).rowcount
    changed = db.execute("INSERT INTO profile_blocks VALUES(?,?,?) ON CONFLICT DO NOTHING",
                         (actor, target, now_iso())).rowcount
    if changed:
        # Record explicit off states so old imports and later unblocking cannot revive follows.
        db.executemany("""INSERT INTO social_follows(actor,target,active) VALUES(?,?,0)
            ON CONFLICT(actor,target) DO UPDATE SET active=0 WHERE social_follows.active<>0""",
                       ((actor, target), (target, actor)))
    return changed


def block_exists(db, viewer, target):
    return db.execute("SELECT 1 FROM profile_block_pairs WHERE viewer=? AND target=?",
                      (viewer, target)).fetchone() is not None
