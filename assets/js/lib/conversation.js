import { isSafetyHiddenComment, isSafetyHiddenPost } from "./safetyVisibility.js";

const SAFE_ID = /^[A-Za-z0-9_.-]{1,160}$/;
export function safeConversationId(value) { return typeof value === "string" && SAFE_ID.test(value); }

export function conversationRequest(search) {
  const params = new URLSearchParams(search);
  return {
    requested:params.has("post"), postId:safeConversationId(params.get("post")) ? params.get("post") : null,
    replyRequested:params.has("reply"), replyId:safeConversationId(params.get("reply")) ? params.get("reply") : null,
    from:safeConversationId(params.get("from")) ? params.get("from") : null,
    tab:params.get("tab") === "replies" ? "replies" : "posts",
  };
}

export function conversationHref(postId, { replyId, from, tab } = {}) {
  if (!safeConversationId(postId)) return "/feed";
  const params = new URLSearchParams({ post:postId });
  if (safeConversationId(replyId)) params.set("reply", replyId);
  if (safeConversationId(from)) params.set("from", from);
  if (tab === "posts" || tab === "replies") params.set("tab", tab);
  return "/feed?" + params;
}

export function conversationSignInHref(search) {
  const request = conversationRequest(search);
  if (!request.postId) return "/sign-in";
  return "/sign-in?next=conversation&" + conversationHref(request.postId, request).split("?")[1];
}

// A removed/missing ancestor makes its descendants unavailable too. This also
// keeps stale browser fixtures and cyclic/orphan records out of public views.
export function visibleConversationComments(state, postId, isAuthorMuted = () => false) {
  if (isSafetyHiddenPost(postId) || !state.posts.some(post => post.id === postId
      && post.moderationStatus !== "removed" && !isAuthorMuted(post.authorId))) return [];
  const comments = state.comments.filter(comment => comment.postId === postId && comment.moderationStatus !== "removed"
    && !isSafetyHiddenComment(comment.id) && !isAuthorMuted(comment.authorId));
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  return comments.filter(comment => {
    const seen = new Set([comment.id]);
    let parentId = comment.parentId;
    while (parentId) {
      if (seen.has(parentId) || !byId.has(parentId)) return false;
      seen.add(parentId); parentId = byId.get(parentId).parentId;
    }
    return true;
  }).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}
