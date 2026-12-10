import { escapeHtml } from "./util.js";

const ACCEPT = "image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif";
const pendingPath = value => typeof value === "string" && /^\/api\/profile\/avatars\/pending\/[a-f0-9]{32}\.jpg$/.test(value) ? value : "";
const dateLabel = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "";
let syncAvatar = () => {};
async function request(path, options) {
  const { serverRequest, syncCurrentAvatar } = await import("../serverPlatform.js?v=4.24.1.brand1");
  syncAvatar = syncCurrentAvatar;
  return serverRequest(path, options);
}
const postJson = data => ({ method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(data) });

export function mountProfilePhotoEditor(panel, { actor, isAllowed, onPublicPhoto = () => {}, onReviewStatus = () => {} }) {
  if (!panel?.querySelector) return () => {};
  let alive = true, busy = false, selectionVersion = 0, responseVersion = 0, controller = null;
  let snapshot = null, selected = null, selectedUrl = "", notice = "";
  panel.innerHTML = `<h2>Profile photo</h2>
    <p class="profile-section-help">Save a photo for owner review. It appears publicly after approval; until then, only you and the owner can see the replacement.</p>
    <div class="profile-photo-previews">
      <figure><img class="profile-photo-preview" src="${escapeHtml(actor.avatarUrl || "")}" alt="Current public profile photo" data-avatar-public><figcaption>Public now</figcaption></figure>
      <figure data-avatar-private-figure hidden><img class="profile-photo-preview" alt="Your private replacement profile photo" data-avatar-private><figcaption data-avatar-private-label></figcaption></figure>
    </div>
    <p role="status" aria-live="polite" data-avatar-status>Checking photo status…</p>
    <p class="action-error" id="profile-photo-error" role="alert" data-avatar-error hidden></p>
    <label class="field"><span>Choose a new photo</span><input type="file" accept="${ACCEPT}" aria-describedby="profile-photo-help profile-photo-error" data-avatar-file></label>
    <p class="profile-section-help" id="profile-photo-help">Use a photo up to 32 MB, including iPhone HEIC or HEIF. We resize it and crop it to a square. No pornography or sexually intimate images.</p>
    <div class="profile-photo-actions">
      <button class="btn btn-teal" type="button" data-avatar-save disabled>Save photo for review</button>
      <button class="btn btn-ghost" type="button" data-avatar-discard hidden>Discard selection</button>
      <button class="btn btn-ghost" type="button" data-avatar-refresh>Refresh photo status</button>
      <button class="btn btn-ghost" type="button" data-avatar-remove disabled>Remove photo</button>
    </div>
    <div class="profile-photo-remove-confirm" data-avatar-remove-confirm hidden>
      <p>Remove your public photo and any pending replacement? Your profile will use the default photo.</p>
      <div class="profile-photo-actions"><button class="btn btn-ghost" type="button" data-avatar-confirm-remove>Remove and use default</button><button class="btn btn-ghost" type="button" data-avatar-cancel-remove>Keep photo</button></div>
    </div>`;
  const find = name => panel.querySelector(`[data-avatar-${name}]`);
  const file = find("file"), status = find("status"), error = find("error");
  const current = () => alive && panel.isConnected && isAllowed();
  function clearSelection() {
    selectionVersion++; controller?.abort(); controller = null;
    selected = null;
    if (selectedUrl) URL.revokeObjectURL(selectedUrl);
    selectedUrl = ""; file.value = "";
  }
  function showError(message = "", invalid = false) {
    error.textContent = message; error.hidden = !message;
    file.setAttribute("aria-invalid", String(invalid));
  }
  function paint() {
    if (!current()) return;
    const review = snapshot?.avatarReview, pending = review?.status === "pending" ? pendingPath(review.previewUrl) : "";
    find("public").src = snapshot?.user?.avatarUrl || actor.avatarUrl || "";
    const preview = selectedUrl || pending;
    find("private-figure").hidden = !preview;
    if (preview) find("private").src = preview;
    else find("private").removeAttribute("src");
    find("private-label").textContent = selectedUrl ? "Selected · not saved" : "Saved · awaiting approval";
    file.disabled = busy;
    find("save").disabled = busy || !!controller || !selected || !snapshot;
    find("save").textContent = busy ? "Saving…" : "Save photo for review";
    find("discard").hidden = !selected; find("discard").disabled = busy;
    find("refresh").disabled = busy; find("remove").disabled = busy || !snapshot;
    find("confirm-remove").disabled = busy; find("cancel-remove").disabled = busy;
    panel.setAttribute("aria-busy", String(busy));
    if (busy) status.textContent = "Saving your photo change…";
    else if (controller) status.textContent = "Preparing your photo…";
    else if (selected) status.textContent = "Your selection is ready. Save the photo to send it for review.";
    else if (notice) status.textContent = notice;
    else if (!snapshot) status.textContent = "Photo status is not confirmed. Refresh photo status to try again.";
    else if (review?.status === "pending") status.textContent = "Photo saved and awaiting owner approval. Your public photo stays the same.";
    else if (review?.status === "rejected") status.textContent = "The replacement photo wasn’t approved. Your public photo has not changed. Choose another photo to try again.";
    else if (review?.status === "approved") status.textContent = "Your photo was approved and is now public.";
    else status.textContent = "Your current public photo is shown above. You can save a replacement for review.";
  }
  function apply(payload) {
    if (payload?.user?.id !== actor.id || !Object.hasOwn(payload, "avatarReview")) throw new Error("Photo status was not confirmed for this profile.");
    snapshot = payload;
    syncAvatar(actor.id, payload.user.avatarUrl);
    onPublicPhoto(payload.user.avatarUrl);
    onReviewStatus(payload.avatarReview);
  }
  async function refresh() {
    if (!current() || busy) return;
    const version = ++responseVersion;
    find("refresh").disabled = true; notice = ""; showError("");
    status.textContent = "Checking photo status…";
    try {
      const payload = await request("/api/profile/avatar");
      if (!current() || version !== responseVersion) return;
      apply(payload);
    } catch (_) { if (current() && version === responseVersion) showError("We couldn’t refresh your photo status. Your selected photo and profile details are still here. Try Refresh photo status again."); }
    finally { if (current() && version === responseVersion) paint(); }
  }
  file.addEventListener("change", async () => {
    if (!current() || busy) return;
    const original = file.files?.[0]; if (!original) return;
    controller?.abort(); controller = new AbortController();
    const version = ++selectionVersion, signal = controller.signal;
    notice = ""; showError(""); status.textContent = "Preparing your photo…"; find("save").disabled = true;
    try {
      const { resizeSelectedPhoto, AVATAR_PHOTO_ACCEPT } = await import("./photoResize.js");
      file.accept = AVATAR_PHOTO_ACCEPT;
      const prepared = await resizeSelectedPhoto(original, signal, { purpose:"avatar" });
      if (!current() || version !== selectionVersion || signal.aborted) return;
      if (selectedUrl) URL.revokeObjectURL(selectedUrl);
      selected = prepared; selectedUrl = URL.createObjectURL(prepared);
    } catch (failure) {
      if (!current() || version !== selectionVersion || signal.aborted) return;
      showError(failure.message || "We couldn’t prepare this photo. Choose another image.", true);
    } finally { if (current() && version === selectionVersion) { controller = null; file.value = ""; paint(); } }
  });
  find("discard").addEventListener("click", () => { if (!current() || busy) return; clearSelection(); showError(""); paint(); file.focus(); });
  find("refresh").addEventListener("click", refresh);
  find("save").addEventListener("click", async () => {
    if (!current() || busy || !selected || !snapshot || controller) return;
    responseVersion++; busy = true; showError(""); paint();
    try {
      const payload = await request("/api/profile/avatar", { method:"POST", headers:{ "Content-Type":selected.type }, body:selected });
      if (!current()) return;
      apply(payload); clearSelection();
    } catch (_) { if (current()) showError("We couldn’t confirm your photo was saved. Your selection is still here. Refresh photo status before trying to save again."); }
    finally { if (current()) { busy = false; paint(); } }
  });
  find("remove").addEventListener("click", () => {
    if (!current() || busy || !snapshot) return;
    find("remove-confirm").hidden = false; find("confirm-remove").focus();
  });
  find("cancel-remove").addEventListener("click", () => {
    if (!current() || busy) return;
    find("remove-confirm").hidden = true; find("remove").focus();
  });
  find("confirm-remove").addEventListener("click", async () => {
    if (!current() || busy || !snapshot) return;
    responseVersion++; selectionVersion++; controller?.abort(); controller = null; busy = true; showError(""); paint();
    try {
      const payload = await request("/api/profile/avatar", postJson({ remove:true }));
      if (!current()) return;
      apply(payload); clearSelection(); find("remove-confirm").hidden = true;
      notice = "Photo removed. Your profile now uses the default photo.";
    } catch (_) { if (current()) showError("We couldn’t confirm that your photo was removed. Refresh photo status to check before trying again."); }
    finally { if (current()) { busy = false; paint(); } }
  });
  function cleanup() {
    if (!alive) return;
    alive = false; responseVersion++; clearSelection();
    find("private").removeAttribute("src");
    window.removeEventListener("k1nd:navigate", cleanup); window.removeEventListener("pagehide", cleanup);
  }
  window.addEventListener("k1nd:navigate", cleanup); window.addEventListener("pagehide", cleanup);
  import("./photoResize.js").then(({ AVATAR_PHOTO_ACCEPT }) => { if (current()) file.accept = AVATAR_PHOTO_ACCEPT; }).catch(() => {});
  refresh();
  return cleanup;
}

export function mountAvatarReview(panel, isAllowed, {focusedId = null, mayFocus = () => true} = {}) {
  if (!panel?.querySelector) return () => {};
  let alive = true, loading = false, busy = false, version = 0, rows = [];
  let focusOnLoad = !!focusedId;
  panel.innerHTML = `<div class="adm-head"><div><h2 tabindex="-1" data-avatar-review-heading>Profile photos awaiting review</h2><p class="muted">Approve a photo to make it public, or reject it to keep the member’s current public photo.</p></div><button class="btn btn-ghost" type="button" data-avatar-review-refresh>Refresh photos</button></div>
    <p class="action-error" role="alert" data-avatar-review-error hidden></p><p role="status" aria-live="polite" data-avatar-review-status></p><div class="avatar-review-list" data-avatar-review-list></div>`;
  const find = name => panel.querySelector(`[data-avatar-review-${name}]`);
  const current = () => alive && panel.isConnected && isAllowed();
  function showError(message = "") { find("error").textContent = message; find("error").hidden = !message; }
  function paint() {
    if (!current()) return;
    find("refresh").disabled = busy || loading;
    find("list").innerHTML = rows.map(row => `<article class="avatar-review-item" data-avatar-review-id="${escapeHtml(row.id)}">
      <img class="profile-photo-preview" src="${escapeHtml(pendingPath(row.previewUrl))}" alt="Proposed profile photo for @${escapeHtml(row.handle)}">
      <div><h3 tabindex="-1">${escapeHtml(row.displayName)} <span>@${escapeHtml(row.handle)}</span></h3><p class="muted">Submitted ${escapeHtml(dateLabel(row.createdAt))}</p>
        <div class="profile-photo-actions"><button class="btn btn-teal" type="button" data-avatar-decision="approve" data-avatar-review-id="${escapeHtml(row.id)}" ${busy ? "disabled" : ""}>Approve photo</button><button class="btn btn-ghost" type="button" data-avatar-decision="reject" data-avatar-review-id="${escapeHtml(row.id)}" ${busy ? "disabled" : ""}>Reject photo</button></div></div></article>`).join("");
    panel.setAttribute("aria-busy", String(loading || busy));
  }
  async function load() {
    if (!current() || loading || busy) return;
    const ticket = ++version; loading = true; showError(""); paint(); find("status").textContent = "Loading profile photos…";
    let focusAfterLoad = false;
    try {
      const suffix = focusOnLoad ? "?" + new URLSearchParams({avatar:focusedId}) : "";
      const payload = await request("/api/profile/avatars/review" + suffix);
      if (!current() || ticket !== version) return;
      if (!Array.isArray(payload.avatars)) throw new Error("Invalid review list");
      rows = payload.avatars.filter(row => typeof row.id === "string" && pendingPath(row.previewUrl));
      const noLongerPending = focusOnLoad && !rows.some(row => row.id === focusedId);
      find("status").textContent = noLongerPending ? "That photo is no longer awaiting review."
        : rows.length ? `${rows.length} profile photo${rows.length === 1 ? "" : "s"} awaiting review.` : "No profile photos are awaiting review.";
      focusAfterLoad = focusOnLoad;
      focusOnLoad = false;
    } catch (_) { if (current() && ticket === version) showError("Profile photos could not be loaded. Refresh photos to retry."); }
    finally {
      if (current() && ticket === version) {
        loading = false;
        paint();
        if (focusAfterLoad && mayFocus()) {
          const target = panel.querySelector(`article[data-avatar-review-id="${focusedId}"] h3`) || find("heading");
          target.focus();
        }
      }
    }
  }
  panel.addEventListener("click", async event => {
    const button = event.target.closest?.("[data-avatar-decision]");
    if (!button || !panel.contains(button) || !current() || busy || loading) return;
    const id = button.dataset.avatarReviewId, decision = button.dataset.avatarDecision;
    if (!["approve", "reject"].includes(decision) || !rows.some(row => row.id === id)) return;
    busy = true; showError(""); paint(); find("status").textContent = "Saving photo decision…";
    try {
      const payload = await request("/api/profile/avatars/review", postJson({ id, decision }));
      if (!current()) return;
      if (payload.decision?.id !== id || payload.decision.status !== (decision === "approve" ? "approved" : "rejected")) throw new Error("The server did not confirm this photo decision.");
      rows = rows.filter(row => row.id !== id);
      find("status").textContent = decision === "approve" ? "Photo approved. It is now public." : "Photo rejected. The member’s public photo stays the same.";
    } catch (failure) {
      if (!current()) return;
      showError(failure.code === "stale_avatar_review" || /changed|already|pending|stale/i.test(failure.message || "")
        ? "This photo request changed or was already reviewed. Refresh photos before making another decision."
        : "We couldn’t confirm the photo decision. Refresh photos to check its status before trying again.");
    } finally { if (current()) { busy = false; paint(); find("refresh").focus(); } }
  });
  find("refresh").addEventListener("click", load);
  load();
  return () => { alive = false; version++; rows = []; find("list").innerHTML = ""; };
}
