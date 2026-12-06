// assets/js/pages/create.js

import { useCurrentUser, canPublish, canComment, addPost, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { submitWithModeration } from "../lib/moderationFlow.js?v=4.24.1.brand1";
import { attachLiveSafetyGuard, getLiveGuardIncident } from "../lib/liveGuard.js?v=4.24.1.brand1";
import { toast, sealSvg } from "../lib/ui.js";
import { escapeHtml } from "../lib/util.js";
import { navigate } from "../lib/router.js";
import { DEMO_PHOTOS, PHOTO_KEYS, PHOTO_LABELS, PHOTO_ALTS, analysePhoto } from "../lib/photos.js";
import { analyseUploadedMedia } from "../mediaIntelligence.js?v=4.24.1.brand1";

let postDraft = "";
let postPhoto = null;
let postSport = "tennis";
let uploadedMedia = null;
let uploadError = "";
let postError = "";
let postDraftInvalid = false;
let uploadVersion = 0;
const SPORTS = ["tennis", "football", "rugby", "cricket", "motorsport", "athletics", "basketball"];
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function uploadPreviewHtml() {
  return uploadedMedia ? `<img src="${escapeHtml(uploadedMedia.dataUrl)}" alt="Uploaded preview"><span><b>${escapeHtml(uploadedMedia.name)}</b><small>Ready to attach</small></span>` : "";
}

function syncErrors(root) {
  for (const [selector, message] of [["[data-upload-error]", uploadError], ["[data-post-error]", postError]]) {
    const node = root.querySelector(selector);
    if (node) { node.textContent = message; node.hidden = !message; }
  }
  const upload = root.querySelector("[data-photo-upload]");
  upload?.setAttribute("aria-invalid", String(!!uploadError));
  if (uploadError) upload?.setAttribute("aria-describedby", "post-upload-error");
  else upload?.removeAttribute("aria-describedby");
  const text = root.querySelector("[data-post-input]");
  text?.setAttribute("aria-invalid", String(postDraftInvalid));
  if (postDraftInvalid) text?.setAttribute("aria-describedby", "post-action-error");
  else text?.removeAttribute("aria-describedby");
  const action = root.querySelector("[data-post-submit]");
  if (postError) action?.setAttribute("aria-describedby", "post-action-error");
  else action?.removeAttribute("aria-describedby");
}

function setUploadError(root, message = "") { uploadError = message; syncErrors(root); }
function setPostError(root, message = "", invalidDraft = false) {
  postError = message; postDraftInvalid = !!message && invalidDraft; syncErrors(root);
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

export function renderCreate(outlet) {
  const user = useCurrentUser();

  let inner;
  if (canPublish(user)) inner = fullComposer(user);
  else if (canComment(user)) inner = inviteOnlyState();   // verified, not approved to post
  else if (isServerAuthenticated() && user.personalProfile) inner = personalBrowseState();
  else inner = observerState(isServerAuthenticated());                            // observer / unverified

  outlet.innerHTML = `
    <div class="create-wrap">
      <div class="page-head"><div><h1>Create a post</h1></div>
        ${isServerAuthenticated() ? '<a class="text-link" data-link href="/submissions">My submissions</a>' : ""}</div>
      ${inner}
    </div>`;

  if (canPublish(user)) attachComposer(outlet.querySelector(".create-wrap"), user);

}

function fullComposer(user) {
  return `
    <div class="composer-card composer">
      <div class="composer-id">
        <img class="avatar" src="${user.avatarUrl}" alt="">
        <div class="col">
          <div class="row gap-8"><b>${escapeHtml(user.displayName)}</b>
            <span class="seal">${sealSvg(13)} Verified</span>

          </div>
          <span class="muted" style="font-size:.82rem">Public sport feed</span>
        </div>
      </div>
      <div class="composer-meta-row"><label>Sport <select data-post-sport>${SPORTS.map((sp) => `<option value="${sp}" ${postSport === sp ? "selected" : ""}>${sp[0].toUpperCase()+sp.slice(1)}</option>`).join("")}</select></label></div>
      <textarea data-post-input aria-label="Write your post" aria-invalid="${postDraftInvalid}" ${postDraftInvalid ? 'aria-describedby="post-action-error"' : ""} placeholder="Share something about the match, athlete or moment…">${escapeHtml(postDraft)}</textarea>
      <div class="composer-photos">
        <span class="cp-label">${photoIcon()} Add a photo</span>
        <details class="composer-samples"><summary>Choose a sample photo</summary><div class="cp-thumbs">
          ${PHOTO_KEYS.map((k) => `<button type="button" class="cp-thumb ${postPhoto === k ? "sel" : ""}" data-photo="${k}" aria-pressed="${postPhoto === k}" aria-label="${PHOTO_LABELS[k]}"><img src="${DEMO_PHOTOS[k]}" alt="${PHOTO_ALTS[k]}"></button>`).join("")}
        </div></details>
        <label class="composer-upload">${photoIcon()} Upload your own image<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-photo-upload aria-invalid="${!!uploadError}" ${uploadError ? 'aria-describedby="post-upload-error"' : ""}></label>
        <p class="action-error" id="post-upload-error" data-upload-error role="alert" aria-atomic="true" ${uploadError ? "" : "hidden"}>${escapeHtml(uploadError)}</p>
        <div class="composer-upload-preview" data-upload-preview>${uploadPreviewHtml()}</div>
      </div>
      <div class="composer-foot">
        <span class="hint">${sealSvg(13)} Checked before it appears in the feed.</span>
        <button class="btn btn-teal" data-post-submit ${postError ? 'aria-describedby="post-action-error"' : ""}>Publish</button>
      </div>
      <p class="action-error" id="post-action-error" data-post-error role="alert" aria-atomic="true" ${postError ? "" : "hidden"}>${escapeHtml(postError)}</p>
    </div>`;
}

function photoIcon() {
  return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" style="vertical-align:-2px"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-9 8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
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

function personalBrowseState() {
  return `
    <div class="locked-state">
      <h2>Your profile has browsing access</h2>
      <p>You can browse the feed, follow people and like posts. Commenting and posting are limited to designated preview accounts.</p>
      <div class="row gap-12 wrap" style="margin-top:18px">
        <a class="btn btn-teal" data-link href="/feed">Browse the feed</a>
        <a class="btn btn-ghost" data-link href="/profile">View my profile</a>
      </div>
    </div>`;
}

function observerState(signedIn) {
  return `
    <div class="locked-state">
      <h2>${signedIn ? "Verification required" : "Sign in to post"}</h2>
      <p>${signedIn ? "This account can browse. Commenting and posting are limited to designated preview accounts." : "You can browse now. To start a post, sign in with a preview account that has posting access."}</p>
      <div class="row gap-12 wrap" style="margin-top:18px">
        <a class="btn btn-teal" data-link href="${signedIn ? "/verify" : "/sign-in"}">${signedIn ? "View verification" : "Sign in"}</a>
        <a class="btn btn-ghost" data-link href="/feed">Back to the feed</a>
      </div>
      ${signedIn ? "" : '<p>Have a personal profile invitation? <a class="text-link" data-link href="/profile">Create your profile</a> to browse, follow people and like posts.</p>'}
    </div>`;
}

function attachComposer(root, user) {
  if (!root) return;
  const ta = root.querySelector("[data-post-input]");
  const btn = root.querySelector("[data-post-submit]");
  const sportSel = root.querySelector("[data-post-sport]");
  if (sportSel) sportSel.addEventListener("change", () => { postSport = sportSel.value; setPostError(root); });
  if (ta) {
    attachLiveSafetyGuard(ta, {
      onSafeInput: (value) => { postDraft = value; setPostError(root); },
    });
  }

  function showSelectedPhoto() {
    root.querySelectorAll("[data-photo]").forEach((item) => {
      const selected = item.dataset.photo === postPhoto;
      item.classList.toggle("sel", selected);
      item.setAttribute("aria-pressed", String(selected));
    });
  }

  root.querySelectorAll("[data-photo]").forEach((th) => {
    th.addEventListener("click", () => {
      uploadVersion++;
      readingUpload = false;
      setUploadError(root);
      setPostError(root);
      const k = th.dataset.photo;
      if (postPhoto === k) { postPhoto = null; }
      else {
        postPhoto = k;
        uploadedMedia = null;
        const input = root.querySelector("[data-photo-upload]");
        if (input) input.value = "";
        const preview = root.querySelector("[data-upload-preview]");
        if (preview) preview.innerHTML = "";
      }
      showSelectedPhoto();
    });
  });

  const uploadInput = root.querySelector("[data-photo-upload]");
  const uploadPreview = root.querySelector("[data-upload-preview]");
  let readingUpload = false;
  uploadInput?.addEventListener("change", async () => {
    const version = ++uploadVersion;
    const file = uploadInput.files?.[0];
    readingUpload = false;
    if (!file) { uploadedMedia = null; uploadPreview.innerHTML = ""; setUploadError(root); setPostError(root); return; }
    if (!IMAGE_TYPES.has(file.type)) { setUploadError(root, "Choose a PNG, JPEG, WebP or GIF image."); uploadInput.value = ""; return; }
    if (file.size > 1.5 * 1024 * 1024) { setUploadError(root, "Choose an image smaller than 1.5 MB."); uploadInput.value = ""; return; }
    setUploadError(root);
    readingUpload = true;
    try {
      const dataUrl = await readImage(file);
      if (version !== uploadVersion) return;
      postPhoto = null;
      uploadedMedia = { file, dataUrl, name:file.name };
      showSelectedPhoto();
      uploadPreview.innerHTML = uploadPreviewHtml();
      setPostError(root);
    } catch (error) {
      if (version !== uploadVersion) return;
      uploadInput.value = "";
      setUploadError(root, error.message || "We couldn’t read this image. Try choosing it again.");
    } finally {
      if (version === uploadVersion) readingUpload = false;
    }
  });

  if (btn) btn.addEventListener("click", async () => {
    const text = ta ? ta.value : postDraft;
    if (readingUpload) { setPostError(root, "Wait for your image to finish opening, then try Publish again."); return; }
    if (!text.trim() && !postPhoto && !uploadedMedia) { setPostError(root, "Write something or add a photo first.", true); return; }
    setPostError(root);
    postDraft = text;
    const selectedPhoto = postPhoto;
    const selectedSport = postSport;
    const selectedUpload = uploadedMedia;
    const sameDraft = () => useCurrentUser().id === user.id && postDraft === text && postPhoto === selectedPhoto
      && postSport === selectedSport && uploadedMedia === selectedUpload;
    const caption = text.trim() || "📷";
    btn.disabled = true;
    btn.textContent = "Checking…";
    try {
      const imageAnalysis = selectedUpload ? await analyseUploadedMedia(selectedUpload.file, caption) : analysePhoto(selectedPhoto, caption);
      await submitWithModeration({
        user, contentType: "post", text: caption, sport:selectedSport,
        imageUrl: selectedUpload?.dataUrl || (selectedPhoto ? DEMO_PHOTOS[selectedPhoto] : undefined),
        imageAlt: selectedUpload ? `User uploaded image: ${selectedUpload.name}` : (selectedPhoto ? PHOTO_ALTS[selectedPhoto] : undefined),
        photoKey: selectedPhoto,
        imageAnalysis,
        guardIncident: getLiveGuardIncident(ta),
        onActionError: (message) => { if (sameDraft()) setPostError(root, message); },
        onPublish: (finalText, meta = {}) => {
          const saved = addPost(user, finalText, {
            sport: postSport,
            moderationStatus: meta.status || "clean",
            imageUrl: selectedUpload?.dataUrl || (selectedPhoto ? DEMO_PHOTOS[selectedPhoto] : undefined),
            imageAlt: selectedUpload ? `User uploaded image: ${selectedUpload.name}` : (selectedPhoto ? PHOTO_ALTS[selectedPhoto] : undefined),
            photoKey: selectedPhoto,
            imageAnalysis,
            intervention:meta.intervention,
            serverReceipt:meta.serverReceipt,
          });
          if (!saved.ok) { if (sameDraft()) setPostError(root, "We couldn’t confirm this post in the feed. Your draft is still here."); return; }
          postDraft = ""; postPhoto = null; postSport = "tennis"; uploadedMedia = null;
          setUploadError(root); setPostError(root);
          toast("Posted to the feed");
          navigate("/feed");
        },
        onEditRequest: () => { if (ta) ta.focus(); },
        onReviewSubmitted: (submission) => {
          if (useCurrentUser().id !== user.id) return;
          setPostError(root);
          if (postDraft === text && postPhoto === selectedPhoto && postSport === selectedSport && uploadedMedia === selectedUpload) {
            postDraft = ""; postPhoto = null; postSport = "tennis"; uploadedMedia = null;
            if (root.isConnected) navigate(`/submissions?sent=${encodeURIComponent(submission.id)}`);
          } else {
            toast("Post sent for review. Track it in My submissions.");
          }
        },
      });
    } catch {
      if (sameDraft()) setPostError(root, "We couldn’t finish the check. Your draft is still here. Try Publish again.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Publish";
    }
  });
}
