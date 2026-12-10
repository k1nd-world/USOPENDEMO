// assets/js/pages/create.js

import { useCurrentUser, canPublish, canComment, addPost, getState, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { submitWithModeration } from "../lib/moderationFlow.js?v=4.24.1.brand1";
import { attachLiveSafetyGuard, getLiveGuardIncident } from "../lib/liveGuard.js?v=4.24.1.brand1";
import { toast, sealSvg } from "../lib/ui.js";
import { escapeHtml } from "../lib/util.js";
import { navigate, current } from "../lib/router.js";
import { createPostDraftRevision, savePostDraft, loadPostDraft, clearPostDraft } from "../lib/postDraftStore.js";
import { DEMO_PHOTOS, PHOTO_KEYS, PHOTO_LABELS, PHOTO_ALTS, analysePhoto } from "../lib/photos.js";
import { analyseUploadedMedia } from "../mediaIntelligence.js?v=4.24.1.brand1";
import { prepareUploadedPhoto, bindPublicationPhoto, PhotoAttachmentError } from "../lib/photoAttachment.js";
import { POST_PHOTO_ACCEPT, resizeSelectedPhoto } from "../lib/photoResize.js";
import { attachMentionSuggestions } from "../lib/mentions.js";
import { conversationHref } from "../lib/conversation.js";
import { dateForSchedule, mountScheduledPosts, scheduledPostsHtml } from "../lib/scheduledPosts.js";

let postDraft = "";
let postPhoto = null;
let postSport = "tennis";
let uploadedMedia = null;
let photoDescription = "";
let errors = {};
let invalidPhoto = false;
let pendingPhoto = null;
let draftOwner = null;
let draftRevision = null;
let draftLoad = null;
let draftLoaded = false;
let draftStatus = "empty";
let renderVersion = 0;
let composerView = null;
let composerFocus = null;
let navigationListener = false;
let publication = null;
let publicationStage = "";
const SPORTS = ["tennis", "football", "rugby", "cricket", "motorsport", "athletics", "basketball"];
const PREPARING_PHOTO = "Preparing photo… Your current photo stays until the replacement is ready.";
const EMPTY_DRAFT = "Write something or add a photo first.";
const ERROR_FIELDS = {
  caption: ["[data-caption-error]", "[data-post-input]", "post-caption-error", "post-mention-help"],
  photo: ["[data-upload-error]", "[data-photo-upload]", "post-upload-error", "post-photo-help"],
  description: ["[data-description-error]", "[data-photo-description]", "post-photo-description-error", "post-photo-description-help"],
  schedule: ["[data-schedule-error]", "[data-schedule-time]", "post-schedule-error", "post-schedule-help"],
  action: ["[data-post-error]", "[data-post-submit]", "post-action-error"],
};
const PUBLICATION_PROGRESS = {
  photo: "Checking photo…",
  caption: "Checking caption…",
  post: "Checking post…",
  publish: "Publishing post…",
  review: "Sending for review…",
};

function stopPreparingPhoto() {
  pendingPhoto?.abort();
  pendingPhoto = null;
}

function uploadPreviewHtml() {
  const src = uploadedMedia?.dataUrl || (postPhoto ? DEMO_PHOTOS[postPhoto] : "");
  if (!src) return "";
  const name = uploadedMedia?.name || PHOTO_LABELS[postPhoto];
  const alt = uploadedMedia ? `Selected image: ${name}` : PHOTO_ALTS[postPhoto];
  return `<figure class="composer-current-photo"><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">
    <figcaption>${escapeHtml(name)}</figcaption></figure>`;
}

function ownerMatches(owner = draftOwner) {
  return !!owner && isServerAuthenticated() && useCurrentUser().id === owner.id;
}
function draftSnapshot() {
  return { text:postDraft, sport:postSport, photoKey:postPhoto, photoDescription, upload:uploadedMedia ? {
    dataUrl:uploadedMedia.dataUrl, name:uploadedMedia.name, type:uploadedMedia.type || uploadedMedia.file?.type,
    size:uploadedMedia.size ?? uploadedMedia.file?.size, file:uploadedMedia.file,
  } : null };
}
function hasDraft() { return !!(postDraft || postPhoto || uploadedMedia || pendingPhoto || postSport !== "tennis"); }
function saveStatusCopy() {
  if (draftStatus === "saving") return "Saving draft…";
  if (draftStatus === "saved") return "Draft saved on this device.";
  if (draftStatus === "restored") return "Draft restored.";
  if (draftStatus === "partial") return uploadedMedia ? "Text and sport saved. This photo is kept in this tab only and may be lost on reload." : "Text and sport restored, but the saved photo could not be restored. Choose it again.";
  if (draftStatus === "unavailable") return "Draft kept in this tab only. It may be lost when you close or reload.";
  if (draftStatus === "load-unavailable") return "We couldn’t open your saved draft on this device. Retry before starting a new one.";
  if (draftStatus === "clear-unavailable") return "Draft cleared in this tab. Device storage could not be fully cleared; an older copy may return after reload.";
  if (draftStatus === "discarded") return "Draft discarded.";
  return "";
}
function syncDraftStatus(root = composerView?.root) {
  if (!root) return;
  const status = root.querySelector("[data-draft-status]");
  if (status) status.textContent = saveStatusCopy();
  syncPublishHint(root);
  const retry = root.querySelector("[data-draft-save-retry]");
  if (retry) { retry.hidden = !["partial", "unavailable", "load-unavailable", "clear-unavailable"].includes(draftStatus); retry.textContent = draftStatus === "clear-unavailable" ? "Retry clearing saved draft" : draftStatus === "load-unavailable" ? "Retry opening saved draft" : "Retry saving draft"; }
  const discard = root.querySelector("[data-draft-discard]");
  if (discard) { discard.disabled = !hasDraft(); discard.hidden = !hasDraft(); }
  const read = root.querySelector("[data-photo-read-status]");
  if (read) { read.textContent = pendingPhoto ? PREPARING_PHOTO : ""; read.hidden = !pendingPhoto; }
}
async function persistDraft(root, freshRevision = true) {
  if (!ownerMatches()) return;
  const owner = draftOwner;
  if (freshRevision || !draftRevision) draftRevision = createPostDraftRevision();
  const revision = draftRevision;
  draftStatus = "saving"; syncDraftStatus(root);
  let result;
  try { result = await savePostDraft(owner, draftSnapshot(), revision); }
  catch (_) { result = {status:"unavailable"}; }
  if (!ownerMatches(owner) || draftOwner?.id !== owner.id || draftRevision !== revision) return;
  draftStatus = result.status || (result.ok ? "saved" : "unavailable"); syncDraftStatus(composerView?.root || root);
}
function resetDraftMemory() {
  postDraft = ""; postPhoto = null; postSport = "tennis"; uploadedMedia = null; photoDescription = "";
  errors = {}; invalidPhoto = false;
  stopPreparingPhoto();
}
function restoreUploadFile(upload) {
  if (upload.file) return upload.file;
  const base64 = upload.dataUrl.split(",")[1];
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
  return new File([bytes], upload.name, {type:upload.type});
}
function installLoadedDraft(loaded) {
  const restored = loaded.draft || {};
  postDraft = restored.text || "";
  postSport = SPORTS.includes(restored.sport) ? restored.sport : "tennis";
  postPhoto = PHOTO_KEYS.includes(restored.photoKey) ? restored.photoKey : null;
  uploadedMedia = restored.upload || null;
  if (uploadedMedia) postPhoto = null;
  photoDescription = (uploadedMedia || postPhoto) && typeof restored.photoDescription === "string" ? restored.photoDescription : "";
  draftRevision = loaded.revision || null;
  draftStatus = loaded.ok === false && !loaded.draft ? "load-unavailable"
    : loaded.status === "saved" ? loaded.draft ? "restored" : "empty" : loaded.status || "empty";
}

function syncErrors(root) {
  for (const [field, [selector, control, errorId, helpId]] of Object.entries(ERROR_FIELDS)) {
    const message = errors[field] || "";
    const node = root.querySelector(selector), input = root.querySelector(control);
    if (node) { node.textContent = message; node.hidden = !message; }
    if (!input) continue;
    if (field !== "action") input.setAttribute("aria-invalid", String(field === "photo" ? invalidPhoto : !!message));
    const descriptions = [helpId, message && errorId].filter(Boolean).join(" ");
    if (descriptions) input.setAttribute("aria-describedby", descriptions);
    else input.removeAttribute("aria-describedby");
  }
}

function setError(root, field, message = "", invalid = true) {
  errors[field] = message;
  if (field === "photo") invalidPhoto = !!message && invalid;
  syncErrors(root);
  syncPublishHint(root);
}

function syncPublishHint(root) {
  const hint = root.querySelector("[data-publish-hint]");
  if (hint) hint.hidden = !!(publicationStage || saveStatusCopy() || errors.action);
}

function syncPublication(root) {
  const status = root.querySelector("[data-publish-progress]");
  const action = root.querySelector("[data-post-submit]");
  if (status && status.textContent !== publicationStage) status.textContent = publicationStage;
  syncPublishHint(root);
  if (action) action.disabled = !!publicationStage;
}

function syncComposerViewport() {
  const root = composerView?.root;
  const viewport = globalThis.window?.visualViewport;
  if (!root?.isConnected || !viewport) return;
  const covered = Math.round(window.innerHeight - viewport.height - viewport.offsetTop);
  root.style.setProperty("--composer-keyboard-inset", viewport.scale === 1 && covered > 80 ? `${covered + 8}px` : "0px");
  root.classList.toggle("composer-tight-viewport", viewport.height < 340 || viewport.scale !== 1);
}

async function readImage(file) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(new Error("We couldn’t read this image. Try choosing it again."));
    try { reader.readAsDataURL(file); }
    catch (_) { reject(new Error("We couldn’t read this image. Try choosing it again.")); }
  });
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/"))
    throw new Error("We couldn’t open this image. Choose a PNG, JPEG, WebP or GIF image.");
  await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = resolve;
    image.onerror = () => reject(new Error("We couldn’t open this image. Try another image file."));
    image.src = dataUrl;
  });
  return dataUrl;
}

export async function renderCreate(outlet) {
  const user = useCurrentUser();
  const visit = ++renderVersion;
  if (!navigationListener && typeof window !== "undefined") {
    window.addEventListener("k1nd:navigate", () => { composerFocus = null; });
    window.visualViewport?.addEventListener("resize", syncComposerViewport);
    window.visualViewport?.addEventListener("scroll", syncComposerViewport);
    document.addEventListener("focusin", event => {
      if (event.target === document.body || event.target === document.documentElement) return;
      if (composerView && !composerView.root.contains(event.target)) composerFocus = null;
    });
    navigationListener = true;
  }

  if (draftOwner?.id !== user.id || !isServerAuthenticated()) {
    draftOwner = isServerAuthenticated() ? {id:user.id, authenticated:true, canPost:canPublish(user)} : null;
    resetDraftMemory(); draftRevision = null; draftLoaded = false; draftLoad = null;
    composerView = null; composerFocus = null; draftStatus = "empty"; publication = null; publicationStage = "";
  }
  if (canPublish(user) && isServerAuthenticated()) {
    if (!draftLoaded) {
      const owner = draftOwner;
      outlet.innerHTML = '<div class="create-wrap"><h1>Create a post</h1><p role="status">Opening your saved draft…</p></div>';
      draftLoad ||= loadPostDraft(owner).catch(() => ({ok:false,status:"unavailable"}));
      const loaded = await draftLoad;
      if (visit !== renderVersion || !ownerMatches(owner) || current() !== "/create") return;
      installLoadedDraft(loaded);
      draftLoaded = true;
    }
    if (composerView?.ownerId === user.id && typeof outlet.replaceChildren === "function") {
      if (!outlet.contains(composerView.root)) outlet.replaceChildren(composerView.root);
      syncDraftStatus();
      syncPublication(composerView.root);
      syncComposerViewport();
      if (composerFocus?.ownerId === user.id && composerView.root.contains(composerFocus.node)) composerFocus.node.focus({preventScroll:true});
      return;
    }
  } else {
    composerView = null; composerFocus = null;
  }

  let inner;
  if (canPublish(user)) inner = fullComposer(user);
  else if (isServerAuthenticated() && user.personalProfile) inner = postingPausedState();
  else if (canComment(user)) inner = inviteOnlyState();   // verified, not approved to post
  else inner = observerState(isServerAuthenticated());                            // observer / unverified

  outlet.innerHTML = `
    <div class="create-wrap">
      <header class="page-head composer-page-head"><h1>Create a post</h1>
        ${isServerAuthenticated() ? '<a class="text-link" data-link href="/submissions">My submissions</a>' : ""}</header>
      ${inner}
      ${user.personalProfile && canPublish(user) ? scheduledPostsHtml() : ""}
    </div>`;

  if (canPublish(user)) {
    const root = outlet.querySelector(".create-wrap");
    composerView = {ownerId:user.id, root};
    attachComposer(root, user);
    syncComposerViewport();
  }

}

function fullComposer(user) {
  const hasPhoto = !!(uploadedMedia || postPhoto);
  return `
    <div class="composer-card composer">
      <div class="composer-details">
        <div class="composer-id">
          <img class="avatar" src="${escapeHtml(user.avatarUrl)}" alt="">
          <div class="composer-byline">
            <b>${escapeHtml(user.displayName)}</b>
            ${["verified_adult", "verified_u18"].includes(user.verificationStatus) || user.role === "admin" ? `<span class="seal">${sealSvg(13)} Verified</span>` : ""}
            <span class="muted">Public feed</span>
          </div>
        </div>
        <div class="composer-meta-row"><label><span>Sport</span><select data-post-sport>${SPORTS.map((sp) => `<option value="${sp}" ${postSport === sp ? "selected" : ""}>${sp[0].toUpperCase()+sp.slice(1)}</option>`).join("")}</select></label></div>
      </div>
      <div class="composer-writing">
        <textarea class="composer-primary-input" data-post-input aria-label="Write your post" aria-describedby="post-mention-help" placeholder="What’s on your mind about sport?">${escapeHtml(postDraft)}</textarea>
        <p class="action-error" id="post-caption-error" data-caption-error role="alert" aria-atomic="true" hidden></p>
        <p class="mention-help" id="post-mention-help">Type @ to tag someone.</p>
      </div>
      <div class="composer-tools" role="group" aria-label="Post tools">
        <label class="composer-upload">${photoIcon()}<span data-photo-upload-label>${hasPhoto ? "Replace photo" : "Add photo"}</span><input type="file" accept="${POST_PHOTO_ACCEPT}" data-photo-upload aria-describedby="post-photo-help"></label>
        ${user.personalProfile ? '<button class="composer-tool" type="button" data-schedule-toggle aria-expanded="false" aria-controls="post-schedule-options">Schedule</button>' : ""}
        <button class="composer-tool" type="button" data-photo-rules-toggle aria-expanded="false" aria-controls="post-photo-rules">Photo rules</button>
      </div>
      <p class="composer-photo-read" data-photo-read-status role="status" aria-live="polite" ${pendingPhoto ? "" : "hidden"}>${pendingPhoto ? PREPARING_PHOTO : ""}</p>
      <p class="action-error" id="post-upload-error" data-upload-error role="alert" aria-atomic="true" hidden></p>
      <section class="composer-tool-panel" id="post-photo-rules" data-photo-rules hidden>
        <p class="composer-photo-help" id="post-photo-help">One photo per post. Large photos and iPhone HEIC files resize automatically. GIFs can be up to 1.5 MB. No pornography or sexually intimate images. <a class="text-link" data-link href="/about">Community standards</a></p>
        <details class="composer-samples"><summary>Sample photos</summary><div class="cp-thumbs">
          ${PHOTO_KEYS.map((k) => `<button type="button" class="cp-thumb ${postPhoto === k ? "sel" : ""}" data-photo="${k}" aria-pressed="${postPhoto === k}" aria-label="${PHOTO_LABELS[k]}"><img src="${DEMO_PHOTOS[k]}" alt="${PHOTO_ALTS[k]}"></button>`).join("")}
        </div></details>
      </section>
      ${user.personalProfile ? `<section class="composer-schedule composer-tool-panel" id="post-schedule-options" data-schedule-options hidden>
        <label class="field"><span>Publish time</span><input type="datetime-local" data-schedule-time aria-describedby="post-schedule-help"></label>
        <p id="post-schedule-help" class="muted">Uses your device’s time zone. Your post stays private until its publish time.</p>
        <p class="action-error" id="post-schedule-error" data-schedule-error role="alert" hidden></p>
      </section>` : ""}
      <section class="composer-photos" aria-label="Attached photo" data-photo-attachment ${hasPhoto ? "" : "hidden"}>
        <div class="composer-upload-preview" data-upload-preview>${uploadPreviewHtml()}</div>
        <button class="composer-tool composer-photo-remove" type="button" data-photo-remove ${hasPhoto ? "" : "hidden"}>Remove photo</button>
        <label class="field composer-photo-description" data-photo-description-panel ${hasPhoto ? "" : "hidden"}>
          <span>Photo description <small>(optional)</small></span>
          <textarea rows="2" maxlength="300" aria-describedby="post-photo-description-help" data-photo-description>${escapeHtml(photoDescription)}</textarea>
          <small id="post-photo-description-help">Describe the photo for screen readers. Review this description if you replace the photo.</small>
        </label>
        <p class="action-error" id="post-photo-description-error" data-description-error role="alert" aria-atomic="true" hidden></p>
      </section>
      <div class="composer-foot">
        <div class="composer-publish-feedback">
          <span class="hint" data-publish-hint>Checked before it appears.</span>
          <span data-publish-progress role="status" aria-atomic="true"></span>
          <p class="action-error" id="post-action-error" data-post-error role="alert" aria-atomic="true" hidden></p>
          <div class="composer-draft-state"><p data-draft-status role="status" aria-live="polite">${escapeHtml(saveStatusCopy())}</p>
            <button class="composer-tool" type="button" data-draft-save-retry ${["partial", "unavailable"].includes(draftStatus) ? "" : "hidden"}>Retry saving draft</button>
            <button class="composer-tool" type="button" data-draft-discard ${hasDraft() ? "" : "disabled hidden"}>Discard draft</button>
          </div>
        </div>
        <button class="btn btn-teal" data-post-submit type="button">Publish</button>
      </div>
    </div>`;
}

function photoIcon() {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-9 8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function inviteOnlyState() {
  return `
    <div class="locked-state">
      <span class="lock-badge">Commenting access</span>
      <h2>Posting access</h2>
      <p>You can comment in the feed with this account. Only designated preview accounts can start posts.</p>
      <div class="row gap-12 wrap" style="margin-top:18px">
        <a class="btn btn-teal" data-link href="/feed">Go to the feed</a>
      </div>
    </div>`;
}

function postingPausedState() {
  return `
    <div class="locked-state">
      <h2>Posting is paused</h2>
      <p>You can still reply in the feed.</p>
      <div class="row gap-12 wrap" style="margin-top:18px">
        <a class="btn btn-teal" data-link href="/feed">Go to the feed</a>
        <a class="btn btn-ghost" data-link href="/profile">View my profile</a>
      </div>
    </div>`;
}

function observerState(signedIn) {
  return `
    <div class="locked-state">
      <h2>${signedIn ? "Verification required" : "Sign in to post"}</h2>
      <p>${signedIn ? "This account can browse. Commenting and posting are limited to designated preview accounts." : "Sign in with your personal profile to start a post."}</p>
      <div class="row gap-12 wrap" style="margin-top:18px">
        <a class="btn btn-teal" data-link href="${signedIn ? "/verify" : "/sign-in"}">${signedIn ? "View verification" : "Sign in"}</a>
        <a class="btn btn-ghost" data-link href="/feed">Back to the feed</a>
      </div>
      ${signedIn ? "" : '<p>Have an invitation? <a class="text-link" data-link href="/profile">Create your profile</a> to post and reply.</p>'}
    </div>`;
}

function attachComposer(root, user) {
  if (!root) return;
  const owner = draftOwner;
  const sameOwner = () => ownerMatches(owner) && draftOwner?.id === owner.id;
  const activeRoot = () => composerView?.ownerId === user.id ? composerView.root : root;
  const ta = root.querySelector("[data-post-input]");
  const btn = root.querySelector("[data-post-submit]");
  const sportSel = root.querySelector("[data-post-sport]");
  const uploadInput = root.querySelector("[data-photo-upload]");
  const schedulePanel = user.personalProfile ? root.querySelector("[data-schedule-options]") : null;
  const scheduleToggle = user.personalProfile ? root.querySelector("[data-schedule-toggle]") : null;
  const scheduleTime = schedulePanel ? root.querySelector("[data-schedule-time]") : null;
  const photoRules = root.querySelector("[data-photo-rules]");
  const photoRulesToggle = root.querySelector("[data-photo-rules-toggle]");
  const scheduledPosts = user.personalProfile ? mountScheduledPosts(root.querySelector("[data-scheduled-posts]"),
    () => root.isConnected && sameOwner()) : null;
  let ephemeralRequest;
  function showSchedule(open) {
    if (!schedulePanel || !scheduleToggle) return;
    schedulePanel.hidden = !open;
    scheduleToggle.setAttribute("aria-expanded", String(open));
    btn.textContent = open ? "Schedule post" : "Publish";
    if (!open) { delete errors.schedule; syncErrors(activeRoot()); }
  }
  function showPhotoRules(open) {
    if (!photoRules || !photoRulesToggle) return;
    photoRules.hidden = !open;
    photoRulesToggle.setAttribute("aria-expanded", String(open));
  }
  scheduleToggle?.addEventListener("click", () => showSchedule(schedulePanel.hidden));
  photoRulesToggle?.addEventListener("click", () => showPhotoRules(photoRules.hidden));
  scheduleTime?.addEventListener("input", () => { delete errors.schedule; syncErrors(activeRoot()); });
  root.querySelector("[data-photo-description]")?.addEventListener("input", event => {
    photoDescription = event.target.value;
    edited("description");
  });
  root.addEventListener("focusin", event => { composerFocus = {ownerId:user.id, node:event.target}; });

  function showSelectedPhoto(target = root) {
    const hasPhoto = !!(uploadedMedia || postPhoto);
    target.querySelectorAll("[data-photo]").forEach(item => {
      const selected = item.dataset.photo === postPhoto;
      item.classList.toggle("sel", selected);
      item.setAttribute("aria-pressed", String(selected));
    });
    target.querySelector("[data-upload-preview]").innerHTML = uploadPreviewHtml();
    const attachment = target.querySelector("[data-photo-attachment]");
    if (attachment) attachment.hidden = !hasPhoto;
    const uploadLabel = target.querySelector("[data-photo-upload-label]");
    if (uploadLabel) uploadLabel.textContent = hasPhoto ? "Replace photo" : "Add photo";
    const remove = target.querySelector("[data-photo-remove]");
    if (remove) remove.hidden = !hasPhoto;
    const description = target.querySelector("[data-photo-description]");
    const panel = target.querySelector("[data-photo-description-panel]");
    if (description) description.value = photoDescription;
    if (panel) panel.hidden = !hasPhoto;
    syncDraftStatus(target);
  }
  function showDraft() {
    const target = activeRoot();
    target.querySelector("[data-post-input]").value = postDraft;
    target.querySelector("[data-post-sport]").value = postSport;
    target.querySelector("[data-photo-upload]").value = "";
    showSelectedPhoto(target); syncErrors(target);
  }
  function focusCorrection(field = "caption") {
    const target = activeRoot();
    if (!target.isConnected || current() !== "/create") return;
    target.querySelector((ERROR_FIELDS[field] || ERROR_FIELDS.caption)[1])?.focus();
  }
  function edited(field) {
    if (field) errors[field] = "";
    if (field === "photo") invalidPhoto = false;
    if ((postPhoto || uploadedMedia) && errors.caption === EMPTY_DRAFT) errors.caption = "";
    setError(root, "action");
    void persistDraft(root);
  }
  if (sportSel) sportSel.addEventListener("change", () => { postSport = sportSel.value; edited(); });
  if (ta) attachLiveSafetyGuard(ta, {
    onSafeInput:value => { postDraft = value; edited("caption"); },
  });
  attachMentionSuggestions(ta, () => getState().profiles);

  async function discardDraft() {
    if (!sameOwner()) return;
    const expected = draftRevision;
    stopPreparingPhoto(); syncDraftStatus(root);
    let result;
    try { result = await clearPostDraft(owner, expected || undefined); }
    catch (_) { result = {ok:false,cleared:false}; }
    if (!sameOwner() || draftRevision !== expected) return;
    if (result.cleared) {
      resetDraftMemory(); draftRevision = result.revision || null;
      draftStatus = result.ok ? "discarded" : "clear-unavailable";
      showDraft();
      ta?.focus({preventScroll:true});
    } else {
      draftStatus = "unavailable";
      setError(root, "action", "We couldn’t discard the saved draft. Your current draft is still here. Try again.");
    }
    syncDraftStatus(root);
  }
  root.querySelector("[data-draft-discard]")?.addEventListener("click", discardDraft);
  root.querySelector("[data-draft-save-retry]")?.addEventListener("click", async () => {
    if (draftStatus === "clear-unavailable") return discardDraft();
    if (draftStatus !== "load-unavailable") return persistDraft(root);
    const expected = draftRevision;
    let loaded;
    try { loaded = await loadPostDraft(owner); }
    catch (_) { loaded = {ok:false,status:"unavailable"}; }
    if (!sameOwner() || draftRevision !== expected || hasDraft()) return;
    installLoadedDraft(loaded); showDraft();
  });

  root.querySelectorAll("[data-photo]").forEach(th => {
    th.addEventListener("click", () => {
      if (!sameOwner()) return;
      stopPreparingPhoto();
      postPhoto = postPhoto === th.dataset.photo ? null : th.dataset.photo;
      uploadedMedia = null;
      if (!postPhoto) { photoDescription = ""; errors.description = ""; }
      uploadInput.value = "";
      showSelectedPhoto();
      edited("photo");
      showPhotoRules(false);
      uploadInput.focus({preventScroll:true});
    });
  });
  function removeSelectedPhoto() {
    const target = activeRoot();
    const input = target.querySelector("[data-photo-upload]");
    stopPreparingPhoto();
    postPhoto = null;
    uploadedMedia = null;
    photoDescription = "";
    input.value = "";
    errors.description = "";
    showSelectedPhoto(target);
    edited("photo");
    return input;
  }
  root.querySelector("[data-photo-remove]")?.addEventListener("click", () => {
    if (sameOwner()) removeSelectedPhoto().focus({preventScroll:true});
  });
  uploadInput?.addEventListener("change", async () => {
    if (!sameOwner()) return;
    // A cancelled chooser is not a request to remove the current photo.
    const original = uploadInput.files?.[0];
    if (!original) return;
    uploadInput.value = "";
    stopPreparingPhoto();
    const preparation = new AbortController();
    pendingPhoto = preparation;
    const stillPreparing = () => sameOwner() && pendingPhoto === preparation;
    setError(root, "photo"); syncDraftStatus(root);
    try {
      const file = await resizeSelectedPhoto(original, preparation.signal);
      if (!stillPreparing()) return;
      const dataUrl = await readImage(file);
      if (!stillPreparing()) return;
      postPhoto = null;
      uploadedMedia = {file, dataUrl, name:original.name, type:file.type, size:file.size};
      showSelectedPhoto(activeRoot()); edited("photo");
    } catch (error) {
      if (!stillPreparing()) return;
      setError(activeRoot(), "photo", error.message || "We couldn’t read this image. Try choosing it again.");
    } finally {
      if (stillPreparing()) { pendingPhoto = null; syncDraftStatus(activeRoot()); }
    }
  });

  async function completed(revision, destination, message) {
    if (!sameOwner()) return;
    let result;
    try { result = await clearPostDraft(owner, revision); }
    catch (_) { result = {ok:false,cleared:false}; }
    if (!sameOwner()) return;
    if (result.cleared && draftRevision === revision) {
      resetDraftMemory(); draftRevision = result.revision || null;
      draftStatus = result.ok ? "empty" : "clear-unavailable";
      showDraft();
      if (!result.ok) {
        setError(activeRoot(), "action", `${message} We couldn’t fully clear its saved copy. Retry clearing the saved draft before reloading.`);
        return;
      }
      toast(message);
      if (destination && activeRoot().isConnected && current() === "/create") navigate(destination);
    } else if (draftRevision === revision) {
      draftStatus = "unavailable";
      setError(activeRoot(), "action", `${message} We couldn’t clear its saved draft. Discard it before starting another post.`);
      syncDraftStatus(activeRoot());
    } else {
      toast(`${message} Your newer draft is still here.`);
    }
  }

  btn?.addEventListener("click", async () => {
    if (!sameOwner() || publicationStage) return;
    const text = ta ? ta.value : postDraft;
    if (pendingPhoto) {
      setError(root, "photo", "Wait for your photo to finish preparing, then try Publish again.", false);
      return;
    }
    if (!text.trim() && !postPhoto && !uploadedMedia) {
      setError(root, "caption", EMPTY_DRAFT);
      focusCorrection("caption");
      return;
    }
    let scheduleAt;
    if (schedulePanel && !schedulePanel.hidden) {
      try { scheduleAt = dateForSchedule(scheduleTime.value); }
      catch (problem) { setError(root, "schedule", problem.message); scheduleTime.focus(); return; }
    }
    errors = {}; invalidPhoto = false; syncErrors(root);
    postDraft = text;
    const selectedPhoto = postPhoto, selectedSport = postSport, selectedUpload = uploadedMedia;
    const selectedDescription = photoDescription.trim();
    const initialSave = !draftRevision && persistDraft(root);
    const selectedRevision = draftRevision;
    const sameDraft = () => sameOwner() && draftRevision === selectedRevision;
    const caption = text.trim() || "📷";
    const schedule = scheduleAt ? {at:scheduleAt, requestId:selectedRevision || (ephemeralRequest ||= createPostDraftRevision())} : undefined;
    const attempt = {};
    let completion;
    publication = attempt;
    const changeStage = stage => {
      if (!sameOwner() || publication !== attempt) return;
      const displayStage = stage === "caption" && !text.trim() ? "post" : stage;
      publicationStage = schedule && displayStage === "publish" ? "Scheduling post…" : PUBLICATION_PROGRESS[displayStage] || "";
      syncPublication(activeRoot());
    };
    changeStage(selectedPhoto || selectedUpload ? "photo" : "caption");
    try {
      if (initialSave) await initialSave;
      if (!sameOwner()) return;
      const file = selectedUpload ? restoreUploadFile(selectedUpload) : null;
      const preparedPhoto = file ? await prepareUploadedPhoto({...selectedUpload, file}) : null;
      if (!sameOwner()) return;
      const upload = preparedPhoto ? await bindPublicationPhoto(preparedPhoto, await analyseUploadedMedia(preparedPhoto.file, caption)) : null;
      const imageAnalysis = upload?.analysis || analysePhoto(selectedPhoto, caption);
      const publicationImage = upload?.imageUrl || (selectedPhoto ? DEMO_PHOTOS[selectedPhoto] : undefined);
      const publicationAlt = publicationImage
        ? selectedDescription || (selectedPhoto ? PHOTO_ALTS[selectedPhoto] : "Photo attached to this post") : undefined;
      if (!sameOwner()) return;
      await submitWithModeration({
        user, contentType:"post", text:caption, sport:selectedSport,
        imageUrl:publicationImage,
        imageAlt:publicationAlt,
        photoKey:selectedPhoto, imageAnalysis, guardIncident:getLiveGuardIncident(ta),
        ...(schedule ? {schedule, onScheduled:async post => {
          if (!sameOwner()) return;
          await completed(selectedRevision, null, post.status === "scheduled" ? "Post scheduled." : "Schedule already recorded.");
          if (draftRevision !== selectedRevision && scheduleTime) {
            scheduleTime.value = "";
            showSchedule(false);
            ephemeralRequest = undefined;
          }
          scheduledPosts?.reveal(post);
        }} : {}),
        onProgress:changeStage,
        onActionError:(message, {field = "action", invalid, focus} = {}) => {
          if (!sameDraft()) return;
          setError(activeRoot(), Object.hasOwn(ERROR_FIELDS, field) ? field : "action", message, invalid);
          if (focus && (typeof document === "undefined" || [btn, document.body, document.documentElement].includes(document.activeElement))) {
            focusCorrection(field);
          }
        },
        onCorrection:(message, field) => {
          if (sameDraft()) setError(activeRoot(), field, message);
        },
        onPublish:(finalText, meta = {}) => {
          if (!sameOwner()) return;
          const saved = addPost(user, finalText, {
            sport:selectedSport, moderationStatus:meta.status || "clean",
            imageUrl:publicationImage,
            imageAlt:publicationAlt,
            photoKey:selectedPhoto, imageAnalysis, intervention:meta.intervention, serverReceipt:meta.serverReceipt,
          });
          if (!saved.ok) { if (sameDraft()) setError(activeRoot(), "action", "We couldn’t confirm this post in the feed. Your draft is still here."); return; }
          completion = completed(selectedRevision, conversationHref(saved.post?.id), "Posted to the feed.");
          return completion;
        },
        onEditRequest:field => { if (sameDraft()) focusCorrection(field); },
        onRemovePhoto:preparedPhoto ? () => { if (sameDraft()) removeSelectedPhoto(); } : undefined,
        onReviewSubmitted:submission => {
          completion = completed(selectedRevision, `/submissions?sent=${encodeURIComponent(submission.id)}`, "Post sent for review.");
          return completion;
        },
      });
      if (completion) await completion;
    } catch (error) {
      if (sameDraft()) {
        if (error instanceof PhotoAttachmentError) setError(activeRoot(), "photo", error.message);
        else setError(activeRoot(), "action", "We couldn’t finish the check. Your draft is still here. Try Publish again.");
      }
    } finally {
      changeStage(null);
    }
  });
  showSelectedPhoto(); syncDraftStatus(root); syncErrors(root); syncPublication(root);
}
