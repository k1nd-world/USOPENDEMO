import { AVATAR_PHOTO_ACCEPT, resizeSelectedPhoto } from "./photoResize.js";

export function signupPhotoFields() {
  return `<div class="signup-photo">
    <label class="field">
      <span>Profile photo <small>(required)</small></span>
      <input type="file" name="profilePhoto" accept="${AVATAR_PHOTO_ACCEPT}" required
        aria-describedby="signup-photo-help signup-photo-error" data-signup-photo-file>
    </label>
    <p class="profile-section-help" id="signup-photo-help">Choose a photo up to 32 MB, including iPhone photos. We’ll resize it. Your photo stays private until approval. No pornography or sexually intimate images.</p>
    <div class="signup-photo-selection" data-signup-photo-selection hidden>
      <img alt="Selected profile photo preview" data-signup-photo-preview hidden>
      <button type="button" class="btn btn-ghost" data-signup-photo-clear>Remove photo</button>
    </div>
    <p role="status" data-signup-photo-status></p>
    <p class="form-error" id="signup-photo-error" role="alert" data-signup-photo-error hidden></p>
  </div>`;
}

export function mountSignupPhoto(form, onInvitationProblem) {
  const file = form.querySelector("[data-signup-photo-file]");
  const invitation = form.querySelector('[name="invitation"]');
  const preview = form.querySelector("[data-signup-photo-preview]");
  const selection = form.querySelector("[data-signup-photo-selection]");
  const clear = form.querySelector("[data-signup-photo-clear]");
  const status = form.querySelector("[data-signup-photo-status]");
  const error = form.querySelector("[data-signup-photo-error]");
  const submit = form.querySelector('button[type="submit"]');
  let preparing = null, prepared = null, previewUrl = "", saving = false, waitingForInvitation = false;

  function showError(message, focus = false) {
    error.hidden = !message;
    error.textContent = message;
    file.setAttribute("aria-invalid", String(!!message));
    if (focus) file.focus();
  }
  function paint() {
    selection.hidden = !prepared && !preparing && !waitingForInvitation;
    preview.hidden = !prepared;
    file.disabled = clear.disabled = saving;
    submit.disabled = saving || !!preparing;
    status.textContent = saving ? "Creating your profile…"
      : preparing ? "Preparing your photo…" : prepared ? "Photo ready to send for review."
      : waitingForInvitation ? "Your photo stays selected while you correct your invitation code." : "";
  }
  function releasePhoto() {
    preparing?.abort();
    preparing = prepared = null;
    waitingForInvitation = false;
    preview.removeAttribute("src");
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = "";
  }
  function cleanup() {
    releasePhoto();
    window.removeEventListener("k1nd:navigate", cleanup);
    window.removeEventListener("pagehide", cleanup);
  }
  window.addEventListener("k1nd:navigate", cleanup);
  window.addEventListener("pagehide", cleanup);

  file.addEventListener("invalid", () => showError("Add a profile photo to continue."));
  async function prepareSelected() {
    releasePhoto();
    showError("");
    const selected = file.files?.[0];
    if (!selected) { paint(); return; }
    const code = invitation.value.trim();
    const controller = new AbortController();
    preparing = controller;
    paint();
    try {
      const photo = await resizeSelectedPhoto(selected, controller.signal, {purpose:"avatar", invitation:code});
      if (preparing !== controller || !form.isConnected) return;
      previewUrl = URL.createObjectURL(photo);
      preview.src = previewUrl;
      prepared = photo;
      return photo;
    } catch (problem) {
      if (preparing !== controller || !form.isConnected) return;
      if (problem.code === "signup_invitation") {
        waitingForInvitation = true;
        if (code === invitation.value.trim()) onInvitationProblem();
      } else {
        file.value = "";
        showError(problem.message || "We couldn’t prepare that photo. Try another image.");
      }
    } finally {
      if (preparing === controller && form.isConnected) { preparing = null; paint(); }
    }
  }
  file.addEventListener("change", () => { if (!saving) return prepareSelected(); });
  clear.addEventListener("click", () => {
    releasePhoto();
    file.value = "";
    showError("");
    paint();
    file.focus();
  });
  return {
    getPhoto:() => prepared,
    needsInvitation:() => waitingForInvitation,
    prepareSelected,
    showError,
    setSaving(value) { saving = value; if (form.isConnected) paint(); },
    cleanup,
  };
}
