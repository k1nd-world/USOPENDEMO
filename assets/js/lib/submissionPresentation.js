import { conversationHref, safeConversationId } from "./conversation.js";

export function submissionKind(item) {
  if (item.contentType !== "comment") return "post";
  return item.parentId || item.metadata?.parentId || item.kind === "reply" ? "reply" : "comment";
}
export function submissionTitle(item) {
  const kind = submissionKind(item);
  return kind[0].toUpperCase() + kind.slice(1);
}
export function submissionPublicationHref(item) {
  if (item.status !== "approved" || !safeConversationId(item.postId)) return null;
  if (submissionKind(item) === "post") return conversationHref(item.postId);
  const commentId = item.commentId || item.contentId;
  return safeConversationId(commentId) ? conversationHref(item.postId, { replyId:commentId }) : null;
}
export function submissionContextHref(item) {
  if (submissionKind(item) === "post") return null;
  const postId = item.postId || item.metadata?.postId;
  const parentId = item.parentId || item.metadata?.parentId;
  return safeConversationId(postId) ? conversationHref(postId, { replyId:parentId }) : null;
}
