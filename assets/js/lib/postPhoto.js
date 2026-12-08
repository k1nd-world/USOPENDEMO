import { openModal } from "./modal.js";
import { escapeHtml } from "./util.js";

export function postPhotoHtml(post) {
  if (!post.imageUrl) return "";
  const description = post.imageAlt || "Photo attached to this post";
  return `<div class="post-image">
    <button class="post-photo-open" type="button" data-action="view-photo" aria-haspopup="dialog">
      <img src="${escapeHtml(post.imageUrl)}" alt="${escapeHtml(description)}" loading="lazy" decoding="async">
      <span class="post-photo-expand">Expand photo</span>
    </button>
  </div>`;
}

export function openPostPhoto(button) {
  const image = button.querySelector("img");
  if (!image) return;
  openModal({
    title: "Post photo",
    bodyHtml: `<img class="post-photo-expanded" src="${escapeHtml(image.getAttribute("src"))}" alt="${escapeHtml(image.alt)}">`,
    returnFocus: () => button,
  });
}
