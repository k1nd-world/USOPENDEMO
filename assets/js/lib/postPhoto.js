import { openModal } from "./modal.js";
import { escapeHtml } from "./util.js";
import { safeConversationId } from "./conversation.js";

export function postPhotoHtml(post) {
  if (!post.imageUrl) return "";
  const description = post.imageAlt || "Photo attached to this post";
  return `<div class="post-image">
    <button class="post-photo-open" type="button" data-action="view-photo" aria-haspopup="dialog" aria-label="Expand photo: ${escapeHtml(description)}"${safeConversationId(post.id) ? ` data-photo-post="${escapeHtml(post.id)}"` : ""}>
      <img src="${escapeHtml(post.imageUrl)}" alt="${escapeHtml(description)}" loading="lazy" decoding="async">
      <span class="post-photo-expand" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" focusable="false">
          <path d="M14 4h6v6m0-6-6 6M10 20H4v-6m0 6 6-6"/>
        </svg>
      </span>
    </button>
  </div>`;
}

export function openPostPhoto(button) {
  const image = button.querySelector("img");
  if (!image) return;
  const postId = button.dataset?.photoPost;
  openModal({
    title: "Post photo",
    bodyHtml: `<img class="post-photo-expanded" src="${escapeHtml(image.getAttribute("src"))}" alt="${escapeHtml(image.alt)}"${safeConversationId(postId) ? ` data-open-photo-post="${escapeHtml(postId)}"` : ""}>`,
    returnFocus: () => button,
  });
}
