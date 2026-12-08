"""Add one declared fictional sample batch without replacing existing data."""
import json

from evidence_store import now_iso


BATCH_ID = "women-tennis-20261208"


def apply_sample_seed(db, seed):
    profiles = [profile for profile in seed["profiles"] if profile.get("sampleBatch") == BATCH_ID]
    if not profiles:
        return
    # Initial seeding and hosted PIN updates may already hold a write
    # transaction. Otherwise serialize the collision checks with registration.
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
    db.execute("""CREATE TABLE IF NOT EXISTS sample_seed_runs (
        batch_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL
    )""")
    if db.execute("SELECT 1 FROM sample_seed_runs WHERE batch_id=?", (BATCH_ID,)).fetchone():
        return
    authors, posts, comments = set(), set(), set()
    for profile in profiles:
        identifier, handle = profile["id"], profile["handle"]
        row = db.execute("SELECT * FROM platform_users WHERE user_id=?", (identifier,)).fetchone()
        if row is None and not db.execute("SELECT 1 FROM platform_users WHERE lower(json_extract(profile_json,'$.handle'))=?", (handle.lower(),)).fetchone():
            db.execute("""INSERT INTO platform_users
                (user_id,role,verification_status,can_post,pin_salt,pin_hash,profile_json)
                VALUES (?,'observer','unverified',0,NULL,NULL,?)""", (identifier, json.dumps(profile, ensure_ascii=False)))
            row = db.execute("SELECT * FROM platform_users WHERE user_id=?", (identifier,)).fetchone()
        if (row and row["active"] == 1 and row["role"] == "observer" and row["verification_status"] == "unverified"
                and row["can_post"] == 0 and row["pin_salt"] is None and row["pin_hash"] is None
                and json.loads(row["profile_json"]) == profile):
            authors.add(identifier)
    for post in seed["posts"]:
        if post.get("sampleBatch") != BATCH_ID or post["authorId"] not in authors:
            continue
        values = (post["authorId"], post["content"], post.get("sport", "tennis"),
                  post.get("imageUrl"), post.get("imageAlt"), post.get("photoKey"), "clean", post["createdAt"])
        db.execute("""INSERT OR IGNORE INTO platform_posts
            (content_id,publication_id,author_id,content,sport,image_url,image_alt,photo_key,moderation_status,moderation_json,created_at)
            VALUES (?,NULL,?,?,?,?,?,?,?,NULL,?)""", (post["id"], *values))
        row = db.execute("SELECT * FROM platform_posts WHERE content_id=?", (post["id"],)).fetchone()
        if (row and row["publication_id"] is None and row["moderation_json"] is None and
                tuple(row[key] for key in ("author_id", "content", "sport", "image_url", "image_alt", "photo_key", "moderation_status", "created_at")) == values):
            posts.add(post["id"])
    for comment in seed["comments"]:
        if (comment.get("sampleBatch") != BATCH_ID or comment["authorId"] not in authors
                or comment["postId"] not in posts or (comment.get("parentId") and comment["parentId"] not in comments)):
            continue
        values = (comment["postId"], comment.get("parentId"), comment["authorId"], comment["content"], "clean", comment["createdAt"])
        db.execute("""INSERT OR IGNORE INTO platform_comments
            (content_id,publication_id,post_id,parent_id,author_id,content,moderation_status,moderation_json,created_at)
            VALUES (?,NULL,?,?,?,?,?,NULL,?)""", (comment["id"], *values))
        row = db.execute("SELECT * FROM platform_comments WHERE content_id=?", (comment["id"],)).fetchone()
        if (row and row["publication_id"] is None and row["moderation_json"] is None and
                tuple(row[key] for key in ("post_id", "parent_id", "author_id", "content", "moderation_status", "created_at")) == values):
            comments.add(comment["id"])
    # A completed run is never replayed, even after an intentional deletion.
    db.execute("INSERT INTO sample_seed_runs(batch_id,applied_at) VALUES (?,?)", (BATCH_ID, now_iso()))
