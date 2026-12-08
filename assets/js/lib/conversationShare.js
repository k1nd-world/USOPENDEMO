import { conversationHref, safeConversationId } from "./conversation.js";
import { openModal } from "./modal.js";
import { toast } from "./ui.js";
import { escapeHtml } from "./util.js";

const SHARE_ACTION = '[data-action="share-conversation"]';
const LINK_ICON = '<path d="m10 13 4-4M8.5 15.5l-1 1a3 3 0 0 1-4.2-4.2l4-4a3 3 0 0 1 4.2 0m1 6.2a3 3 0 0 0 4.2 0l4-4a3 3 0 0 0-4.2-4.2l-1 1"/>';
const SHARE_ICON = '<path d="M12 15V3m-4 4 4-4 4 4m3 5v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/>';
const COPY_UNAVAILABLE = "Automatic copying is unavailable. Select and copy the link manually.";
let dialogNumber = 0;

export const conversationShareStatusHtml = '<span class="visually-hidden" data-share-announcement role="status" aria-atomic="true"></span>';

export function conversationShareButton(postId, replyId = null, kind = replyId === null ? "post" : "reply") {
  if (!safeConversationId(postId) || (replyId !== null && !safeConversationId(replyId))) return "";
  const native = typeof navigator.share === "function" && window.matchMedia?.("(pointer: coarse)").matches;
  const label = native ? "Share" : "Copy link";
  const name = native ? `Share ${kind}` : `Copy link to ${kind}`;
  return `<button type="button" class="act conversation-share-button" data-action="share-conversation" data-share-post="${escapeHtml(postId)}"${replyId === null ? "" : ` data-share-reply="${escapeHtml(replyId)}"`} data-share-kind="${escapeHtml(kind)}" data-share-mode="${native ? "native" : "copy"}" aria-label="${escapeHtml(name)}">
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${native ? SHARE_ICON : LINK_ICON}</svg><span>${label}</span>
  </button>`;
}

export async function shareConversation(button) {
  const { sharePost:postId, shareReply:replyId, shareKind, shareMode } = button.dataset;
  if (button.dataset.shareBusy || !safeConversationId(postId) || (replyId !== undefined && !safeConversationId(replyId))) return;
  const kind = replyId === undefined ? "post" : shareKind === "comment" ? "comment" : "reply";
  const url = new URL(conversationHref(postId, { replyId }), window.location.origin).href;
  const sourcePage = window.location.href;
  const isCurrentPage = () => window.location.href === sourcePage;
  const restoreFocus = () => isCurrentPage() && [...document.querySelectorAll(SHARE_ACTION)]
    .find(control => control.dataset.sharePost === postId && control.dataset.shareReply === replyId);
  const announceCopy = () => {
    if (!isCurrentPage()) return;
    const status = document.querySelector("[data-share-announcement]");
    if (status) status.textContent = "Link copied.";
    toast("Link copied.");
  };

  const status = document.querySelector("[data-share-announcement]");
  if (status) status.textContent = "";
  button.dataset.shareBusy = "true";
  try {
    if (shareMode === "native" && typeof navigator.share === "function") {
      try {
        const shareData = { url };
        if (!navigator.canShare || navigator.canShare(shareData)) {
          await navigator.share(shareData);
          return;
        }
      } catch (error) {
        if (error?.name !== "AbortError" && isCurrentPage()) openLinkDialog({ kind, url, restoreFocus, announceCopy });
        return;
      }
    }
    if (await copyLink(url)) announceCopy();
    else if (isCurrentPage()) openLinkDialog({ kind, url, restoreFocus, announceCopy, automaticCopyFailed:true });
  } finally {
    delete button.dataset.shareBusy;
  }
}

async function copyLink(url) {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(url);
    return true;
  } catch {
    return false;
  }
}

function openLinkDialog({ kind, url, restoreFocus, announceCopy, automaticCopyFailed = false }) {
  const inputId = `share-link-${++dialogNumber}`;
  const helpId = `${inputId}-help`;
  openModal({
    title:`Link to ${kind}`,
    bodyHtml:`<div class="conversation-share-dialog">
      <label>Public link<input id="${inputId}" type="text" readonly value="${escapeHtml(url)}" aria-describedby="${helpId}" data-share-link></label>
      <p id="${helpId}" role="status" data-share-copy-note>${automaticCopyFailed ? COPY_UNAVAILABLE : "Copy this link to share the conversation."}</p>
    </div>`,
    returnFocus:restoreFocus,
    buttons:[{
      label:"Copy link", class:"btn-teal",
      onClick:async button => {
        if (await copyLink(url)) { announceCopy(); return true; }
        const dialog = button.closest("[role=dialog]");
        dialog.querySelector("[data-share-copy-note]").textContent = COPY_UNAVAILABLE;
        selectManualLink(dialog.querySelector("[data-share-link]"));
        return false;
      },
    }],
  });
  if (automaticCopyFailed) selectManualLink(document.getElementById(inputId));
}

function selectManualLink(input) {
  input?.focus({ preventScroll:true });
  input?.select();
}
