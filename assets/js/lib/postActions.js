import { commitSocialSnapshot, getState, hydrateServerPlatform, isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { conversationHref, safeConversationId } from "./conversation.js";
import { openModal } from "./modal.js";
import { navigate } from "./router.js";
import { toast } from "./ui.js";
import { escapeHtml } from "./util.js";

const TRIGGER = '[data-action="post-actions"]';
const AUTO_DESCRIPTION = /^(?:Uploaded image|User uploaded image: .*)$/u;
const isAuthor = (post, actorId) => !!actorId && post?.authorId === actorId && !!post.publicationId && post.moderationStatus !== "removed";
const activeAuthor = () => isServerAuthenticated() ? useCurrentUser()?.id : null;
const postRevision = post => post.revision ?? 0;

export const postActionStatusHtml = '<span class="visually-hidden" role="status" aria-atomic="true" data-post-action-status></span>';

export function postActionsButton(post, viewer, extraAction = false) {
  if (!safeConversationId(post?.id) || (!isAuthor(post, viewer?.id) && !extraAction)) return "";
  return `<button class="post-actions-trigger" type="button" data-action="post-actions" data-id="${escapeHtml(post.id)}" aria-label="Post actions" aria-haspopup="dialog">
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>
  </button>`;
}

export function openPostActions(button, viewOptions, extraActions = []) {
  const postId = button.dataset.id;
  const post = getState().posts.find(item => item.id === postId);
  const actorId = activeAuthor();
  const author = isAuthor(post, actorId);
  if (!safeConversationId(postId) || !post || (!author && !extraActions.length)) return;
  const url = window.location.href;
  const samePage = () => activeAuthor() === actorId && window.location.href === url;
  const position = [...document.querySelectorAll(TRIGGER)].indexOf(button);
  const returnFocus = () => {
    if (!samePage()) return null;
    const controls = [...document.querySelectorAll(TRIGGER)];
    return controls.find(control => control.dataset.id === postId)
      || controls[Math.min(Math.max(position, 0), controls.length - 1)]
      || document.querySelector('.conversation-back, [data-profile-tab][aria-pressed="true"], [data-action="feed-mode"][aria-pressed="true"]');
  };
  const context = { actorId, samePage, returnFocus };
  openPostDialog({
    title:"Post actions",
    returnFocus,
    bodyHtml:`<div class="post-actions-summary">${previewHtml(post)}</div>`,
    buttons:[
      {label:"View post", class:"btn-teal", onClick:() => { if (samePage()) navigate(conversationHref(postId, viewOptions)); }},
      ...(author ? [
        {label:"Edit post", class:"btn-ghost", onClick:() => { if (samePage()) openPostEdit(post, context); }},
        {label:"Remove post", class:"btn-ghost", onClick:() => { if (samePage()) openPostRemoval(post, context); }},
      ] : []),
      ...extraActions.map(action => ({...action, class:"btn-ghost", onClick:() => { if (samePage()) action.onClick(); }})),
    ],
  });
}

function previewHtml(post) {
  const identifier = `data-feed-post-preview="${escapeHtml(post.id)}"`;
  if (!post.content || post.imageUrl && post.content === "📷") return `<p class="post-action-preview" ${identifier}>Photo post</p>`;
  const characters = [...post.content];
  const excerpt = characters.length > 140 ? characters.slice(0, 140).join("") + "…" : post.content;
  return `<p class="post-action-preview" ${identifier}>${escapeHtml(excerpt)}</p>`;
}

function openPostDialog(options) {
  let open = true;
  const closeOnNavigation = () => close();
  const close = openModal({
    ...options,
    onClose:() => {
      open = false;
      window.removeEventListener("k1nd:navigate", closeOnNavigation);
    },
  });
  window.addEventListener("k1nd:navigate", closeOnNavigation, {once:true});
  return () => open;
}

function requestPostAction(path, values) {
  return serverRequest(`/api/posts/${path}`, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(values),
  });
}

function postActionError(dialog, message) {
  const alert = dialog.querySelector("[data-post-action-error]");
  alert.textContent = message;
  alert.hidden = !message;
}

function announcePostAction(message) {
  const status = document.querySelector("[data-post-action-status]");
  if (status) status.textContent = message;
  toast(message);
}

function openPostEdit(post, context) {
  const description = AUTO_DESCRIPTION.test(post.imageAlt || "") ? "" : post.imageAlt || "";
  const isPhotoPost = Boolean(post.imageUrl);
  const caption = isPhotoPost && post.content === "📷" ? "" : post.content || "";
  const isOpen = openPostDialog({
    title:"Edit post",
    returnFocus:context.returnFocus,
    bodyHtml:`<div class="post-author-edit" data-feed-post-preview="${escapeHtml(post.id)}">
      <label class="field"><span>${isPhotoPost ? "Caption" : "Post text"}</span><textarea data-post-edit-caption rows="5" maxlength="5000">${escapeHtml(caption)}</textarea></label>
      ${isPhotoPost ? `<label class="field"><span>Photo description <small>(optional)</small></span>
        <textarea data-post-edit-description rows="2" maxlength="300" aria-describedby="post-edit-photo-help">${escapeHtml(description)}</textarea>
        <small id="post-edit-photo-help">Describe the photo for people who use a screen reader.</small>
      </label>` : ""}
      <p class="post-author-edit-help">Changes are checked before they appear. The post keeps its link and replies.</p>
      <p class="action-error" data-post-action-error role="alert" hidden></p>
    </div>`,
    buttons:[
      {label:"Save changes", class:"btn-teal", onClick:async button => {
        if (!isOpen() || !context.samePage()) return;
        const dialog = button.closest('[role="dialog"]');
        const input = dialog.querySelector("[data-post-edit-caption]");
        const photoDescription = dialog.querySelector("[data-post-edit-description]");
        const text = input.value.trim();
        const imageAlt = photoDescription?.value.trim() || "";
        if (!text && !isPhotoPost) {
          postActionError(dialog, "Write something before saving.");
          input.focus();
          return false;
        }
        postActionError(dialog, "");
        input.disabled = true;
        if (photoDescription) photoDescription.disabled = true;
        button.textContent = "Checking…";
        try {
          const { content } = await requestPostAction("edit", {postId:post.id, text, imageAlt, expectedRevision:postRevision(post)});
          if (content?.id !== post.id || content.authorId !== context.actorId
              || content.moderationStatus === "removed" || !Number.isSafeInteger(content.revision)) {
            throw new Error("The server did not confirm this change.");
          }
          if (activeAuthor() !== context.actorId) return;
          const { posts } = getState();
          hydrateServerPlatform({posts:posts.map(item => item.id === post.id && item.moderationStatus !== "removed"
            && postRevision(item) <= content.revision ? {...item, ...content} : item)});
          if (isOpen() && context.samePage()) announcePostAction("Post updated.");
        } catch (error) {
          if (!isOpen() || !context.samePage()) return;
          const message = error.status === 409
            ? "This post changed while you were editing. Copy your changes before refreshing the page."
            : error.status === 422 || error.code === "unsupported_emoji" ? `${error.message} Your changes are still here.`
              : "We couldn’t confirm the update. Your changes are still here. Try again.";
          postActionError(dialog, message);
          return false;
        } finally {
          input.disabled = false;
          if (photoDescription) photoDescription.disabled = false;
          button.textContent = "Save changes";
        }
      }},
      {label:"Cancel", class:"btn-ghost"},
    ],
  });
  document.querySelector(".modal-overlay:last-child [data-post-edit-caption]")?.focus({preventScroll:true});
}

function openPostRemoval(post, context) {
  const isOpen = openPostDialog({
    title:"Remove post?",
    returnFocus:context.returnFocus,
    bodyHtml:`${previewHtml(post)}<p>The post and its replies will disappear from the public feed and profile.</p>
      <p class="action-error" data-post-action-error role="alert" hidden></p>`,
    buttons:[
      {label:"Keep post", class:"btn-teal"},
      {label:"Remove post", class:"btn-danger", onClick:async button => {
        if (!isOpen() || !context.samePage()) return;
        const dialog = button.closest('[role="dialog"]');
        postActionError(dialog, "");
        button.textContent = "Removing…";
        try {
          const result = await requestPostAction("remove", {postId:post.id, expectedRevision:postRevision(post)});
          if (result.removedId !== post.id || !Number.isSafeInteger(result.revision)) throw new Error("The server did not confirm removal.");
          if (activeAuthor() !== context.actorId) return;
          commitSocialSnapshot(result.social, context.actorId, false);
          const { posts, comments } = getState();
          hydrateServerPlatform({
            posts:posts.map(item => item.id === post.id ? {id:item.id, authorId:item.authorId, moderationStatus:"removed", revision:result.revision} : item),
            comments:comments.filter(item => item.postId !== post.id),
          });
          if (isOpen() && context.samePage()) announcePostAction("Post removed.");
        } catch (error) {
          if (!isOpen() || !context.samePage()) return;
          postActionError(dialog, error.status === 409 ? "This post changed. Refresh the page before removing it."
            : "We couldn’t confirm removal. Try again, or check whether it is still in the feed.");
          return false;
        } finally {
          button.textContent = "Remove post";
        }
      }},
    ],
  });
}
