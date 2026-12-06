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
const SPORTS = ["tennis", "football", "rugby", "cricket", "motorsport", "athletics", "basketball"];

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
      <textarea data-post-input aria-label="Write your post" placeholder="Share something about the match, athlete or moment…">${escapeHtml(postDraft)}</textarea>
      <div class="composer-photos">
        <span class="cp-label">${photoIcon()} Add a photo</span>
        <details class="composer-samples"><summary>Choose a sample photo</summary><div class="cp-thumbs">
          ${PHOTO_KEYS.map((k) => `<button type="button" class="cp-thumb ${postPhoto === k ? "sel" : ""}" data-photo="${k}" aria-pressed="${postPhoto === k}" aria-label="${PHOTO_LABELS[k]}"><img src="${DEMO_PHOTOS[k]}" alt="${PHOTO_ALTS[k]}"></button>`).join("")}
        </div></details>
        <label class="composer-upload">${photoIcon()} Upload your own image<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-photo-upload></label>
        <div class="composer-upload-preview" data-upload-preview></div>
      </div>
      <div class="composer-foot">
        <span class="hint">${sealSvg(13)} Checked before it appears in the feed.</span>
        <button class="btn btn-teal" data-post-submit>Publish</button>
      </div>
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
  if (sportSel) sportSel.addEventListener("change", () => { postSport = sportSel.value; });
  if (ta) {
    attachLiveSafetyGuard(ta, {
      onSafeInput: (value) => { postDraft = value; },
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
  uploadInput?.addEventListener("change", async () => {
    const file = uploadInput.files?.[0];
    if (!file) { uploadedMedia = null; uploadPreview.innerHTML = ""; return; }
    if (file.size > 1.5 * 1024 * 1024) { toast("Choose an image smaller than 1.5 MB."); uploadInput.value = ""; return; }
    postPhoto = null;
    showSelectedPhoto();
    const dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file); });
    uploadedMedia = { file, dataUrl, name:file.name };
    uploadPreview.innerHTML = `<img src="${dataUrl}" alt="Uploaded preview"><span><b>${escapeHtml(file.name)}</b><small>Ready to attach</small></span>`;
  });

  if (btn) btn.addEventListener("click", async () => {
    const text = ta ? ta.value : postDraft;
    if (!text.trim() && !postPhoto && !uploadedMedia) { toast("Write something or add a photo first"); return; }
    const selectedPhoto = postPhoto;
    const selectedSport = postSport;
    const caption = text.trim() || "📷";
    btn.disabled = true;
    btn.textContent = "Checking…";
    try {
      const selectedUpload = uploadedMedia;
      const imageAnalysis = selectedUpload ? await analyseUploadedMedia(selectedUpload.file, caption) : analysePhoto(selectedPhoto, caption);
      await submitWithModeration({
        user, contentType: "post", text: caption, sport:selectedSport,
        imageUrl: selectedUpload?.dataUrl || (selectedPhoto ? DEMO_PHOTOS[selectedPhoto] : undefined),
        imageAlt: selectedUpload ? `User uploaded image: ${selectedUpload.name}` : (selectedPhoto ? PHOTO_ALTS[selectedPhoto] : undefined),
        photoKey: selectedPhoto,
        imageAnalysis,
        guardIncident: getLiveGuardIncident(ta),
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
          if (!saved.ok) { toast(saved.error || "The post was not published"); return; }
          postDraft = ""; postPhoto = null; postSport = "tennis"; uploadedMedia = null;
          toast("Posted to the feed");
          navigate("/feed");
        },
        onEditRequest: () => { if (ta) ta.focus(); },
        onReviewSubmitted: (submission) => {
          if (useCurrentUser().id !== user.id) return;
          if (postDraft === text && postPhoto === selectedPhoto && postSport === selectedSport && uploadedMedia === selectedUpload) {
            postDraft = ""; postPhoto = null; postSport = "tennis"; uploadedMedia = null;
            if (root.isConnected) navigate(`/submissions?sent=${encodeURIComponent(submission.id)}`);
          } else {
            toast("Post sent for review. Track it in My submissions.");
          }
        },
      });
    } catch {
      toast("We couldn’t finish the check. Your draft is still here.");
    } finally {
      btn.disabled = false;
      btn.textContent = "Publish";
    }
  });
}
