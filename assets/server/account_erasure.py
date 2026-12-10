"""Apply an approved account erasure inside the platform's write transaction."""

from datetime import datetime
import json
import os

from safety_intake import SafetyIntake


ERASED_AUTHOR = "u_erased_author"
ERASED_NAME = "Deleted member"


class AccountErasureReviewRequired(PermissionError):
    """An open safety matter still depends on records the erasure would remove."""


def initialize_erasure_schema(db):
    """Add the shared-history archive flag on a new or offline restore database."""
    if "erasure_archive" not in {col[1] for col in db.execute("PRAGMA table_info(dm_conversations)")}:
        db.execute("""ALTER TABLE dm_conversations ADD COLUMN erasure_archive
            INTEGER NOT NULL DEFAULT 0 CHECK(erasure_archive IN (0,1))""")


def _owned_targets(db, user_id):
    sources = (
        ("post", "SELECT content_id FROM platform_posts WHERE author_id=?"),
        ("comment", "SELECT content_id FROM platform_comments WHERE author_id=?"),
        ("avatar", "SELECT version FROM profile_avatars WHERE user_id=?"),
        ("reaction", """SELECT m.message_id FROM arena_messages m JOIN arena_participants p
            ON p.participant_id=m.participant_id AND p.arena_id=m.arena_id WHERE p.member_id=?"""),
        ("direct-message", "SELECT id FROM dm_messages WHERE sender=?"),
    )
    return {(kind, row[0]) for kind, query in sources for row in db.execute(query, (user_id,))}


def _check_safety_review(db, user_id, targets, reviews_recorded):
    # Cleanup of a scheduled or held submission must not pre-empt a pending appeal
    # or remove a live copy that a safeguarding officer still needs to review.
    if db.execute("""SELECT 1 FROM appeals WHERE user_id=? AND status='pending'
        UNION ALL SELECT 1 FROM dm_reports r JOIN safety_intake c ON c.id=r.case_id
            JOIN dm_messages m ON m.id=r.message_id WHERE m.sender=? AND c.status<>'closed' LIMIT 1""",
                  (user_id, user_id)).fetchone():
        raise AccountErasureReviewRequired("An open safety case or appeal needs review before account erasure.")
    for row in db.execute("""SELECT c.link FROM safety_intake c WHERE c.link<>'' AND (
        c.status<>'closed' OR EXISTS (
            SELECT 1 FROM safety_intake_complaints l JOIN safety_intake complaint ON complaint.id=l.case_id
            WHERE l.original_case_id=c.id AND complaint.status<>'closed'
        ))"""):
        target = SafetyIntake._target(row[0])
        # A pending report on someone else's reply remains reviewable if the
        # reply survives beneath a neutral reply or post placeholder.
        if target and target[:2] in targets:
            raise AccountErasureReviewRequired("An open safety case needs review before account erasure.")
    if any((row[0], row[1]) in targets for row in db.execute(
            "SELECT target_type,target_id FROM safety_intake_holds")):
        raise AccountErasureReviewRequired("A safety hold needs review before account erasure.")
    for row in db.execute("SELECT link FROM safety_intake WHERE status='closed' AND link<>''"):
        target = SafetyIntake._target(row[0])
        if target and target[:2] in targets:
            reviews_recorded.add(target[1])


def _erase_access(db, user_id):
    db.execute("""DELETE FROM passkey_challenges WHERE session_hash IN (
        SELECT token_hash FROM auth_sessions WHERE user_id=?)""", (user_id,))
    for table in ("phone_session_grants", "owner_staff_grants", "auth_sessions", "passkey_users",
                  "phone_authentication", "phone_enrolments", "phone_recovery_codes", "home_screen_push",
                  "account_recovery_codes"):
        db.execute(f"DELETE FROM {table} WHERE user_id=?", (user_id,))
    db.execute("""DELETE FROM auth_failures WHERE user_id=? OR user_id IN (
        'password-change:'||?, 'phone-login:'||?, 'phone-settings:'||?, 'phone-enrol:'||?, 'passkey-settings:'||?,
        'account-deletion:'||?
    )""", (user_id,) * 7)


def _erase_profile(db, user_id, handle, now):
    contact = db.execute("SELECT email FROM personal_profile_contacts WHERE user_id=?", (user_id,)).fetchone()
    email = contact[0] if contact else None
    # Keep invite lifecycle counts, but cancel an unused scoped invitation and
    # remove both of its identifiers so it cannot become an unscoped pass.
    db.execute("""UPDATE profile_invitations SET recipient_email=NULL,reserved_handle=NULL,
        revoked_at=CASE WHEN used_at IS NULL THEN COALESCE(revoked_at,?) ELSE revoked_at END
        WHERE lower(reserved_handle)=? OR lower(recipient_email)=lower(?)""", (now, handle, email))
    for table in ("profile_avatars", "profile_avatar_reviews"):
        # Their byte bindings below are removed from the ordinary media queue;
        # matching evidence already captured in a safety case is independent.
        db.execute(f"""DELETE FROM safety_image_copy_uploads WHERE media_type='avatar' AND item_id IN (
            SELECT version FROM {table} WHERE user_id=?)""", (user_id,))
    for table in ("personal_profile_contacts", "profile_avatars", "profile_avatar_reviews"):
        db.execute(f"DELETE FROM {table} WHERE user_id=?", (user_id,))
    db.execute("""UPDATE platform_users SET active=0,can_post=0,verification_status='unverified',
        pin_salt=NULL,pin_hash=NULL,profile_json=? WHERE user_id=?""",
               (json.dumps({"erasedAt": now}), user_id))


def _erase_dm(db, user_id, now):
    # Calculate archive eligibility before removing any block preferences.
    # Preserve the peer's own visible history only for previously accessible
    # conversations, keeping reports/holds on those messages intact.
    db.execute("""UPDATE dm_conversations AS c SET status='closed',
        erasure_archive=(NOT EXISTS (
            SELECT 1 FROM profile_block_pairs b WHERE b.viewer=c.member_low AND b.target=c.member_high
        ) AND EXISTS (
            SELECT 1 FROM dm_messages m WHERE m.conversation_id=c.id AND m.sender<>? AND m.visibility='visible'
        )),
        updated_at=COALESCE((SELECT MAX(m.created_at) FROM dm_messages m
            WHERE m.conversation_id=c.id AND m.sender<>? AND m.visibility='visible'),?),
        low_tone=CASE WHEN c.member_low=? THEN 1 ELSE c.low_tone END,
        high_tone=CASE WHEN c.member_high=? THEN 1 ELSE c.high_tone END
        WHERE c.member_low=? OR c.member_high=?""", (user_id, user_id, now, user_id, user_id, user_id, user_id))
    db.execute("DELETE FROM dm_read_through WHERE member=?", (user_id,))
    # Closed safety reports retain their separate restricted case record.
    db.execute("DELETE FROM dm_messages WHERE sender=?", (user_id,))


def _erase_contributions(db, user_id, now):
    db.execute("""INSERT OR IGNORE INTO platform_users
        (user_id,role,verification_status,can_post,profile_json,active)
        VALUES (?,'observer','unverified',0,?,0)""", (ERASED_AUTHOR, json.dumps({"displayName": ERASED_NAME})))
    db.execute("""DELETE FROM member_notifications WHERE recipient_id=? OR actor_id=?
        OR post_id IN (SELECT content_id FROM platform_posts WHERE author_id=?)
        OR comment_id IN (SELECT content_id FROM platform_comments WHERE author_id=?)""", (user_id,) * 4)
    db.execute("""DELETE FROM social_likes WHERE actor=? OR target IN (
        SELECT content_id FROM platform_posts WHERE author_id=?)""", (user_id, user_id))
    db.execute("""DELETE FROM safety_image_copy_uploads WHERE media_type='post' AND item_id IN (
        SELECT content_id FROM platform_posts WHERE author_id=?)""", (user_id,))
    # Protect any previously hidden branch. For a visible contribution keep a
    # text-only placeholder just when there is surviving visible shared history.
    db.execute("""WITH RECURSIVE visible_nodes(post_id,content_id,parent_id,author_id) AS (
        SELECT p.content_id,c.content_id,c.parent_id,c.author_id
        FROM platform_posts p JOIN platform_comments c ON c.post_id=p.content_id
        WHERE p.moderation_status<>'removed' AND c.moderation_status<>'removed' AND c.parent_id IS NULL
        UNION
        SELECT c.post_id,c.content_id,c.parent_id,c.author_id FROM platform_comments c JOIN visible_nodes v
            ON c.parent_id=v.content_id AND c.post_id=v.post_id WHERE c.moderation_status<>'removed'
    ), live_ancestry(post_id,parent_id) AS (
        SELECT post_id,parent_id FROM visible_nodes WHERE author_id NOT IN (?,?)
        UNION
        SELECT c.post_id,c.parent_id FROM visible_nodes c JOIN live_ancestry a
            ON a.parent_id=c.content_id AND a.post_id=c.post_id
    )
    UPDATE platform_comments SET author_id=?, publication_id=NULL, content='Comment deleted',
        moderation_json=NULL,
        moderation_status=CASE WHEN content_id NOT IN (SELECT parent_id FROM live_ancestry WHERE parent_id IS NOT NULL)
            THEN 'removed' ELSE 'account_erased' END
    WHERE author_id=? OR (author_id=? AND moderation_status='account_erased')""",
               (user_id, ERASED_AUTHOR, ERASED_AUTHOR, user_id, ERASED_AUTHOR))
    db.execute("""INSERT OR IGNORE INTO platform_author_post_removals (content_id,requested_at)
        SELECT content_id,? FROM platform_posts WHERE author_id=?""", (now, user_id))
    db.execute("""WITH RECURSIVE visible_replies(post_id,content_id,author_id) AS (
        SELECT p.content_id,c.content_id,c.author_id FROM platform_posts p
            JOIN platform_comments c ON c.post_id=p.content_id
            WHERE p.author_id IN (?,?) AND p.moderation_status<>'removed'
                AND c.parent_id IS NULL AND c.moderation_status<>'removed'
        UNION
        SELECT c.post_id,c.content_id,c.author_id FROM platform_comments c JOIN visible_replies v
            ON c.parent_id=v.content_id AND c.post_id=v.post_id WHERE c.moderation_status<>'removed'
    ), affected(post_id,next_status) AS (
        SELECT p.content_id, CASE WHEN EXISTS (
            SELECT 1 FROM visible_replies v WHERE v.post_id=p.content_id AND v.author_id<>?
        ) THEN 'account_erased' ELSE 'removed' END FROM platform_posts p
        WHERE p.author_id=? OR (p.author_id=? AND p.moderation_status='account_erased')
    )
    UPDATE platform_posts AS p SET author_id=?, publication_id=NULL, content='Post deleted',
        sport='tennis',image_url=NULL,image_alt=NULL,photo_key=NULL,moderation_json=NULL,revision=revision+1,edited_at=NULL,
        moderation_status=(SELECT next_status FROM affected WHERE post_id=p.content_id)
        WHERE author_id=? OR (moderation_status='account_erased' AND (
            SELECT next_status FROM affected WHERE post_id=p.content_id)='removed')""",
               (user_id, ERASED_AUTHOR, ERASED_AUTHOR, user_id, ERASED_AUTHOR, ERASED_AUTHOR, user_id))


def _erase_linked_activity(db, user_id, now):
    revision = db.execute("SELECT COALESCE(MAX(revision),0)+1 FROM arena_state").fetchone()[0]
    room_changed = db.execute("""UPDATE arena_state SET revision=?,updated_at=? WHERE arena_id IN (
        SELECT arena_id FROM arena_participants WHERE member_id=?)""", (revision, now, user_id)).rowcount
    db.execute("""UPDATE arena_events AS e SET actor_label=? WHERE event_type IN (
        'participant_joined','participant_left','message_decision')
        AND EXISTS (SELECT 1 FROM arena_participants p
            WHERE p.member_id=? AND p.arena_id=e.arena_id AND p.display_name=e.actor_label
              AND julianday(e.created_at)>=julianday(p.joined_at)
              AND (julianday(e.created_at)-2440587.5)*86400 <= p.last_seen+1)""", (ERASED_NAME, user_id))
    db.execute("""DELETE FROM arena_messages AS m WHERE EXISTS (
        SELECT 1 FROM arena_participants p WHERE p.member_id=?
            AND p.participant_id=m.participant_id AND p.arena_id=m.arena_id)""", (user_id,))
    db.execute("DELETE FROM arena_participants WHERE member_id=?", (user_id,))
    db.execute("DELETE FROM live_match_messages WHERE author_id=?", (user_id,))
    db.execute("DELETE FROM safety_intake_hidden WHERE user_id=?", (user_id,))
    db.execute("DELETE FROM post_link_revisions WHERE author_id=?", (user_id,))
    db.execute("DELETE FROM publishing_access_changes WHERE user_id=?", (user_id,))
    db.execute("DELETE FROM profile_mute_revisions WHERE actor=?", (user_id,))
    for table in ("social_follows", "profile_mutes", "profile_blocks"):
        db.execute(f"DELETE FROM {table} WHERE actor=? OR target=?", (user_id, user_id))
    db.execute("UPDATE social_state SET revision=revision+1 WHERE id=1")
    return revision if room_changed else None


def _erase_unused_receipts(db, user_id, reviews_recorded):
    protected = {row[0] for row in db.execute("""SELECT id FROM (
        SELECT receipt_id AS id FROM appeals UNION SELECT receipt_id FROM moderation_cases
        UNION SELECT receipt_id FROM campaign_signals UNION SELECT receipt_id FROM threat_assessments
    ) WHERE id IS NOT NULL""")}
    if reviews_recorded:
        protected.update(row["receipt_id"] for row in db.execute("""SELECT p.receipt_id, c.content_id
            FROM publications p JOIN platform_posts c ON c.publication_id=p.publication_id WHERE p.user_id=?
            UNION ALL SELECT p.receipt_id,c.content_id
            FROM publications p JOIN platform_comments c ON c.publication_id=p.publication_id WHERE p.user_id=?
            UNION ALL SELECT e.receipt_id,e.post_id
            FROM post_edit_receipts e JOIN platform_posts p ON p.content_id=e.post_id WHERE p.author_id=?""",
                                                                (user_id,) * 3)
                         if row["content_id"] in reviews_recorded)
    # No queue may later retry a publication or resurrect attachment bytes.
    for table in ("scheduled_posts", "post_submissions", "comment_submissions"):
        db.execute(f"DELETE FROM {table} WHERE user_id=?", (user_id,))
    unused = [(row["receipt_id"], row["media_sha256"]) for row in db.execute(
        "SELECT receipt_id,media_sha256 FROM decisions WHERE user_id=?", (user_id,))
              if row["receipt_id"] not in protected]
    for receipt, media in unused:
        for table in ("decision_contexts", "personal_comment_receipts", "post_edit_receipts", "publications", "decisions"):
            db.execute(f"DELETE FROM {table} WHERE receipt_id=?", (receipt,))
        if media:
            # A digest can be shared by other people or retained safety evidence.
            # Delete it only once no signed decision refers to the same bytes.
            db.execute("""DELETE FROM post_media_privacy WHERE sha256=?
                AND NOT EXISTS (SELECT 1 FROM decisions WHERE media_sha256=?)""", (media, media))
            db.execute("""DELETE FROM media_evidence WHERE sha256=?
                AND NOT EXISTS (SELECT 1 FROM decisions WHERE media_sha256=?)""", (media, media))


def erase_account(db, user_id, *, now):
    """Erase one personal account, or identify a replay, without committing."""
    if not db.in_transaction:
        raise RuntimeError("Account erasure requires a locked write transaction.")
    if not isinstance(now, str) or datetime.fromisoformat(now).tzinfo is None:
        raise ValueError("Account erasure requires an ISO timestamp with a time zone.")
    member = db.execute("SELECT role,active,profile_json FROM platform_users WHERE user_id=?", (user_id,)).fetchone()
    if member:
        profile = json.loads(member["profile_json"])
        if not member["active"] and profile.get("erasedAt"):
            return {"erased": False}
        if (member["active"] and member["role"] == "observer" and profile.get("personalProfile") is True
                and user_id != os.environ.get("K1ND_OWNER_PROFILE_ID", "").strip()):
            reviews_recorded = set()
            _check_safety_review(db, user_id, _owned_targets(db, user_id), reviews_recorded)
            _erase_access(db, user_id)
            _erase_unused_receipts(db, user_id, reviews_recorded)
            _erase_profile(db, user_id, profile.get("handle"), now)
            _erase_dm(db, user_id, now)
            _erase_contributions(db, user_id, now)
            arena_revision = _erase_linked_activity(db, user_id, now)
            if arena_revision is not None:
                return {"erased": True, "arenaRevision": arena_revision}
            return {"erased": True}
    raise PermissionError("Only an active personal account can be erased.")
