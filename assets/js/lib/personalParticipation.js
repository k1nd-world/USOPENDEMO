import { safeConversationId, visibleConversationComments } from "./conversation.js";
import { isSafetyHiddenPost } from "./safetyVisibility.js";

let pilotPostIds = [];
let publishedReplies = false;
export const PERSONAL_MEMBER_ACCESS = "You can start posts and reply in the feed.";
export const PERSONAL_POSTING_PAUSED = "Posting is paused for this profile. You can still reply in the feed.";
export const PERSONAL_INVITATION_ACCESS = "Your invitation lets you create a profile, start posts, reply in the feed, like posts and follow people.";

// Only bootstrap data from the application service populates this UI hint.
// The server independently checks every personal-member publication.
export function setPersonalParticipation(config) {
  pilotPostIds = Array.isArray(config?.personalCommentPostIds)
    ? [...new Set(config.personalCommentPostIds.filter(safeConversationId))] : [];
  publishedReplies = config?.personalCommentPublications === true;
}

export function canCommentInPersonalPilot(user, postId, parentId = null, {
  authenticated = false, posts = [], comments = [], isAuthorHidden = () => false,
} = {}) {
  if (!authenticated || user?.personalProfile !== true || !safeConversationId(postId) || isSafetyHiddenPost(postId)) return false;
  const post = posts.find(item => item.id === postId && item.moderationStatus !== "removed" && !isAuthorHidden(item.authorId));
  if (!post) return false;
  const eligible = (publishedReplies && Boolean(post.publicationId))
    || (pilotPostIds.includes(postId) && post.sport?.toLowerCase() === "tennis");
  return Boolean(eligible) && (!parentId
    || visibleConversationComments({ posts, comments }, postId, isAuthorHidden).some(comment => comment.id === parentId));
}
