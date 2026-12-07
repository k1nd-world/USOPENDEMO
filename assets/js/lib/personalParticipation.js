import { conversationHref, safeConversationId, visibleConversationComments } from "./conversation.js";

let pilotPostIds = [];
export const PERSONAL_PILOT_ACCESS = "You can browse, follow people, like posts, and comment or reply in designated pilot conversations. Starting new posts is not enabled.";
export const PERSONAL_PUBLISHER_ACCESS = "You can start posts, follow people, like posts and join designated pilot conversations.";
export const PERSONAL_INVITATION_ACCESS = "A personal invitation lets you browse, follow, like and join designated pilot conversations. A publisher invitation also lets you start new posts.";

// Only bootstrap data from the application service populates this UI hint.
// The server independently checks every personal-member publication.
export function setPersonalParticipation(config) {
  pilotPostIds = Array.isArray(config?.personalCommentPostIds)
    ? [...new Set(config.personalCommentPostIds.filter(safeConversationId))] : [];
}
export function getPersonalPilotPostIds() { return [...pilotPostIds]; }
export function personalPilotHref() { return pilotPostIds.length ? conversationHref(pilotPostIds[0]) : "/feed"; }
export function isPersonalPilotConversation(postId) { return pilotPostIds.includes(postId); }

export function canCommentInPersonalPilot(user, postId, parentId = null, { authenticated = false, posts = [], comments = [] } = {}) {
  if (!authenticated || user?.personalProfile !== true || !pilotPostIds.includes(postId)) return false;
  const post = posts.find(item => item.id === postId && item.moderationStatus !== "removed" && item.sport?.toLowerCase() === "tennis");
  if (!post) return false;
  return !parentId || visibleConversationComments({ posts, comments }, postId).some(comment => comment.id === parentId);
}
