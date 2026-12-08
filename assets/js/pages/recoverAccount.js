import { isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest, clearRecoveredSession } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";
import { recoverySignInHref } from "../lib/recoveryNavigation.js";

const mounts = new WeakMap();
let completed = null;
const normalized = value => String(value || "").trim().replace(/^@/, "").toLowerCase();
const here = () => window.location.pathname + window.location.search;

export function renderRecoverAccount(outlet) {
  mounts.get(outlet)?.();
  const destination = recoverySignInHref(window.location.search), url = here();
  if (completed?.url === url) {
    const otherSession = isServerAuthenticated() && normalized(useCurrentUser()?.handle) !== completed.handle;
    outlet.innerHTML = `<section class="auth-shell product-auth entry-sign-in account-recovery"><div class="auth-card stack">
      <span class="eyebrow">Account recovery</span><h1 tabindex="-1" data-recovery-success>Password reset</h1>
      <p>Your personal profile password has changed. Sign in with your handle and new password. Previous sessions for this profile have been signed out.</p>
      ${otherSession ? '<p class="recovery-note">Your other signed-in profile stays active. Sign out when you’re ready to use the recovered profile.</p>' : ""}
      <a class="btn btn-teal" data-link href="${escapeHtml(destination)}">Back to sign-in</a>
      <button class="btn btn-ghost" type="button" data-recovery-another>Recover another profile</button>
    </div></section>`;
    outlet.querySelector("[data-recovery-success]").focus({preventScroll:true});
    outlet.querySelector("[data-recovery-another]").addEventListener("click", () => { completed = null; renderRecoverAccount(outlet); outlet.querySelector('[name="handle"]').focus(); });
    return;
  }
  completed = null;
  let alive = true, saving = false, retryUntil = 0, retryTimer = null;
  outlet.innerHTML = `<section class="auth-shell product-auth entry-sign-in account-recovery" data-account-recovery>
    <div class="auth-intro"><span class="eyebrow">Account recovery</span><h1>Reset password</h1>
      <p>Ask your host or verified staff for a code after confirming your profile. The code expires in 20 minutes.</p></div>
    <form class="auth-card stack" data-recovery-form>
      <label>Public handle<input name="handle" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="25" required aria-describedby="recovery-handle-help recovery-error"><small id="recovery-handle-help">With or without @.</small></label>
      <label>Recovery code<input name="code" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="80" required aria-describedby="recovery-error"></label>
      <label>New password<input name="newPassword" type="password" autocomplete="new-password" minlength="12" maxlength="128" required aria-describedby="recovery-password-help recovery-error"><small id="recovery-password-help">12–128 characters.</small></label>
      <label>Confirm new password<input name="confirmation" type="password" autocomplete="new-password" minlength="12" maxlength="128" required aria-describedby="recovery-error"></label>
      <p class="action-error" id="recovery-error" role="alert" tabindex="-1" data-recovery-error hidden></p>
      <button class="btn btn-teal" type="submit" data-recovery-submit>Reset password</button>
      <p role="status" data-recovery-status hidden></p>
      <p class="recovery-small">This changes only the personal profile password. For a supplied preview account or Owner controls password, contact the site owner.</p>
      <a class="text-link" data-link href="${escapeHtml(destination)}">Back to sign-in</a>
    </form>
  </section>`;
  const page = outlet.querySelector("[data-account-recovery]"), form = page.querySelector("[data-recovery-form]");
  const fields = form.elements, error = form.querySelector("[data-recovery-error]"), submit = form.querySelector("[data-recovery-submit]");
  const current = () => alive && page.isConnected && here() === url;
  function showError(message = "", field = null) {
    error.textContent = message; error.hidden = !message;
    ["handle", "code", "newPassword", "confirmation"].forEach(name => fields[name].setAttribute("aria-invalid", String(fields[name] === field)));
    field?.focus();
  }
  ["handle", "code", "newPassword", "confirmation"].forEach(name => fields[name].addEventListener("input", () => { if (!saving && Date.now() >= retryUntil) showError(); }));
  form.addEventListener("submit", async event => {
    event.preventDefault(); if (!current() || saving || Date.now() < retryUntil) return;
    const handle = normalized(fields.handle.value), code = fields.code.value.trim(), newPassword = fields.newPassword.value;
    if (!/^[a-z][a-z0-9]{2,23}$/.test(handle)) { showError("Enter the exact public handle for your personal profile.", fields.handle); return; }
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) { showError("Paste the full recovery code from your host or verified staff.", fields.code); return; }
    if (newPassword.length < 12 || newPassword.length > 128) { showError("Choose a new password with 12–128 characters.", fields.newPassword); return; }
    if (newPassword !== fields.confirmation.value) { showError("The new passwords do not match.", fields.confirmation); return; }
    saving = true; showError(); submit.disabled = true; submit.textContent = "Resetting password…"; form.setAttribute("aria-busy", "true");
    ["handle", "code", "newPassword", "confirmation"].forEach(name => {fields[name].disabled = true;});
    try {
      const result = await serverRequest("/api/account-recovery/reset", {method:"POST",headers:{"Content-Type":"application/json","X-K1ND-Recovery-Form":"account-recovery"},body:JSON.stringify({handle,code,newPassword})});
      if (!current()) return;
      if (result.passwordReset !== true || result.signInRequired !== true) throw new Error("Recovery was not confirmed");
      fields.code.value = fields.newPassword.value = fields.confirmation.value = "";
      completed = {url,handle};
      clearRecoveredSession(handle);
      if (outlet.isConnected) renderRecoverAccount(outlet);
    } catch (problem) {
      if (!current()) return;
      if (problem.code === "recovery_rate_limited" || problem.status === 429) {
        const seconds = Math.min(86400, Math.max(1, Number(problem.retryAfter) || 900)), minutes = Math.ceil(seconds / 60);
        retryUntil = Date.now() + seconds * 1000;
        showError(`Too many recovery attempts. Wait ${minutes} minute${minutes === 1 ? "" : "s"} before trying again. If the code expires, ask your host or verified staff for a new one after the wait.`);
        retryTimer = setTimeout(() => {
          if (!current()) return;
          retryUntil = 0; submit.disabled = false; submit.textContent = "Reset password"; showError();
          const status = form.querySelector("[data-recovery-status]"); status.hidden = false; status.textContent = "You can try again now. Ask for a new code if yours has expired.";
        }, seconds * 1000); retryTimer?.unref?.();
      } else if (problem.code === "recovery_password_invalid") showError("Choose a valid new password with 12–128 characters.", fields.newPassword);
      else if (problem.code === "recovery_invalid" || problem.status === 400) showError("The recovery code could not be used. Check the exact handle and full code, or ask your host or verified staff for a new code.");
      else if (problem.status >= 400 && problem.status < 500) showError("The recovery request was not accepted. Reopen this form or ask your host or verified staff for help.");
      else showError("We couldn’t confirm the password reset because the connection or service was interrupted. Try signing in with the new password first. If that does not work, return here or ask your host or verified staff for help.");
      error.focus({preventScroll:true});
    } finally {
      if (current()) {
        saving = false; submit.disabled = Date.now() < retryUntil; submit.textContent = submit.disabled ? "Please wait before trying again" : "Reset password"; form.setAttribute("aria-busy", "false");
        ["handle", "code", "newPassword", "confirmation"].forEach(name => {fields[name].disabled = false;});
      }
    }
  });
  function cleanup() {
    if (!alive) return;
    alive = false; fields.code.value = fields.newPassword.value = fields.confirmation.value = "";
    if (retryTimer !== null) clearTimeout(retryTimer);
    window.removeEventListener("k1nd:navigate", cleanup); window.removeEventListener("pagehide", cleanup);
  }
  mounts.set(outlet, cleanup); window.addEventListener("k1nd:navigate", cleanup); window.addEventListener("pagehide", cleanup);
  return cleanup;
}
