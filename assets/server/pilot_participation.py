"""Server-owned posting and conversation scope for invited personal members."""

PILOT_POST_IDS = ("p1", "p2")
PERSONAL_PILOT_ONLY = "Choose a public post or a designated pilot conversation to comment."
PERSONAL_NO_POSTS = "Publishing is unavailable for this profile. You can still join conversations."


def pilot_participation_config():
    return {"personalCommentPostIds": list(PILOT_POST_IDS), "personalPosts": True,
            "personalCommentPublications": True}


def _record(value):
    return dict(value) if value is not None else None


def validate_personal_participation(user, content_type, post_id=None, parent_id=None,
                                    post_lookup=None, comment_lookup=None):
    """Validate a personal member against current public root/ancestor records.

    Lookups must use the public-visible catalog so removed/hidden content cannot
    become an alternate entry point. Ordinary preview roles remain unchanged.
    """
    if not user or user.get("personalProfile") is not True:
        return
    if content_type == "post" and user.get("canPost") is True:
        return
    if content_type != "comment":
        raise PermissionError(PERSONAL_NO_POSTS)
    if not isinstance(post_id, str) or not post_id or not callable(post_lookup):
        raise PermissionError(PERSONAL_PILOT_ONLY)
    post = _record(post_lookup(post_id))
    if (not post or (post.get("id") or post.get("content_id")) != post_id
            or post.get("moderationStatus", post.get("moderation_status")) == "removed"):
        raise PermissionError("This conversation is no longer available.")
    if not (post.get("publicationId") or post.get("publication_id")) and (
            post_id not in PILOT_POST_IDS or str(post.get("sport") or "").lower() != "tennis"):
        raise PermissionError(PERSONAL_PILOT_ONLY)
    seen = set()
    while parent_id:
        if not isinstance(parent_id, str) or parent_id in seen or not callable(comment_lookup):
            raise PermissionError("The reply must belong to this available conversation.")
        seen.add(parent_id)
        parent = _record(comment_lookup(parent_id))
        if (not parent or (parent.get("id") or parent.get("content_id")) != parent_id
                or (parent.get("postId") or parent.get("post_id")) != post_id
                or parent.get("moderationStatus", parent.get("moderation_status")) == "removed"):
            raise PermissionError("The reply must belong to this available conversation.")
        parent_id = parent.get("parentId", parent.get("parent_id"))
