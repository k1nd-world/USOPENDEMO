import { useCurrentUser, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { loginServerSession } from "../serverPlatform.js?v=4.24.1.brand1";
import { navigate } from "../lib/router.js";
import { escapeHtml } from "../lib/util.js";
import { toast } from "../lib/ui.js";
import { staffPasswordRequired } from "../lib/staffAccess.js";
import { recoveryHref, returnToPublicActivity, signupHref } from "../lib/recoveryNavigation.js";
import { privateCaseId, privateCaseHref } from "../lib/privateCase.js";
import { passkeyError, supportsPasskeys, usePasskey } from "../lib/passkeys.js";
import { messagesSelection, messagesHref } from "../lib/messageNavigation.js";

const PREVIEW_ACCOUNTS = [
  { id:"u_adult", name:"Priya Anand" },
  { id:"u_u18", name:"Noah Kim" },
  { id:"u_trusted", name:"Elena Duarte" },
  { id:"u_fan", name:"Amira Hassan" },
  { id:"u_admin", name:"Jordan Blake" },
];

export function signInDestination(search = window.location.search) {
  const params = new URLSearchParams(search);
  const next = params.get("next");
  if (["submissions", "appeals"].includes(next)) return privateCaseHref(next === "submissions" ? "submission" : "appeal",privateCaseId(search)) || "/" + next;
  if (next === "notifications") return "/notifications";
  if (next === "messages") return messagesHref(messagesSelection(search));
  if (next === "safety-drill") return "/safety-drill";
  if (next === "account-security") return "/account-security";
  if (next === "delete-account") return "/delete-account";
  if (next === "blocked-accounts") return "/blocked-accounts";
  return returnToPublicActivity(search)?.href || "/feed";
}

export function renderSignIn(outlet) {
  if (isServerAuthenticated()) {
    const user = useCurrentUser();
    const next = new URLSearchParams(window.location.search).get("next");
    const continueLabel = { conversation:"Return to conversation", "public-profile":"Return to profile", appeals:"View appeals", submissions:"View submissions", notifications:"View notifications", messages:"Open messages", "safety-drill":"Open the safety drill", "account-security":"Open account security", "delete-account":"Manage account deletion", "blocked-accounts":"View blocked accounts" }[next] || "Continue to feed";
    outlet.innerHTML = `<section class="auth-shell product-auth entry-sign-in entry-sign-in-complete"><div class="auth-card card card-pad stack">
      <span class="eyebrow">Your account</span><h1>Signed in as ${escapeHtml(user.displayName)}</h1>
      <p class="muted">Pick up where you left off.</p>
      <div class="entry-auth-actions"><a class="btn btn-teal" data-link href="${escapeHtml(signInDestination())}">${continueLabel}</a>
      <a class="btn btn-ghost" data-link href="/profile">${user.personalProfile ? "My profile" : "Create my profile"}</a></div>
    </div></section>`;
    return;
  }
  const search = window.location.search;
  const resume = returnToPublicActivity(search);
  outlet.innerHTML = `<section class="auth-shell product-auth entry-sign-in">
    <div class="auth-intro"><span class="eyebrow">Your account</span><h1>Sign in</h1>
      <p data-auth-intro-copy>Use your public handle and password.</p>
      ${resume ? `<p class="entry-return-note">You’ll return to ${resume.label} after signing in.</p>` : ""}
      ${new URLSearchParams(search).get("next") === "delete-account" ? '<p class="entry-return-note">After signing in, you’ll return to manage account deletion.</p>' : ""}
    </div>
    <form class="auth-card card card-pad stack" data-auth-form>
      <div id="preview-account-field" data-preview-account-field hidden>
        <p class="product-auth-note" data-preview-auth-help>Use the preview account and four-digit PIN supplied to you.</p>
        <label>Preview account<select name="userId" disabled>
          ${PREVIEW_ACCOUNTS.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}${a.id === "u_admin" ? " · Moderator" : ""}</option>`).join("")}
        </select></label>
      </div>
      <div data-handle-field><label>Public handle<input name="handle" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="24" required></label></div>
      <label><span data-secret-label>Password</span><input name="pin" type="password" inputmode="text" maxlength="128" autocomplete="current-password" required placeholder="Your password"></label>
      <label class="field" data-phone-code hidden><span>Authenticator or backup code</span><input name="phoneCode" autocomplete="one-time-code" inputmode="numeric" maxlength="40" disabled></label>
      <a class="text-link entry-auth-recovery" data-link href="${escapeHtml(recoveryHref(window.location.search))}" data-auth-recovery>Forgot your password?</a>
      <button class="btn btn-teal" type="submit">Sign in</button>
      <button class="btn btn-ghost" type="button" data-passkey-sign-in hidden>Use a passkey</button>
      <p class="form-error" data-auth-error role="alert" hidden></p>
      <button class="btn btn-quiet" type="button" data-auth-mode-toggle aria-expanded="false" aria-controls="preview-account-field">Use a supplied preview account</button>
    </form>
    <p class="product-auth-note entry-auth-invitation">Have an invitation code? <a data-link class="text-link" href="${escapeHtml(signupHref(search))}">Create a profile</a>.</p>
  </section>`;
  const form = outlet.querySelector("[data-auth-form]");
  const introCopy = outlet.querySelector("[data-auth-intro-copy]");
  const modeToggle = form.querySelector("[data-auth-mode-toggle]");
  const error = form.querySelector("[data-auth-error]");
  const recovery = form.querySelector("[data-auth-recovery]");
  const phoneField = form.querySelector("[data-phone-code]");
  const phoneCode = form.elements.phoneCode;
  const showPhone = show => {
    if (!phoneField || !phoneCode) return;
    phoneField.hidden = !show;
    phoneCode.disabled = !show;
    phoneCode.required = show;
    phoneCode.value = "";
    if (show) phoneCode.focus();
  };
  let previewMode = false;
  let signingIn = false;
  const passkey = form.querySelector("[data-passkey-sign-in]");
  const canUsePasskeys = supportsPasskeys();
  if (passkey && canUsePasskeys) passkey.hidden = false;
  const updateSecret = () => {
    const moderator = previewMode && form.elements.userId.value === "u_admin" && staffPasswordRequired();
    const pinMode = previewMode && !moderator;
    form.querySelector("[data-secret-label]").textContent = moderator ? "Moderator password" : pinMode ? "PIN" : "Password";
    form.querySelector("[data-preview-auth-help]").textContent = moderator
      ? "Moderators use a separate password supplied by the site owner. A preview PIN does not give moderator access."
      : "Use the preview account and four-digit PIN supplied to you.";
    const pin = form.elements.pin;
    pin.value = "";
    pin.placeholder = moderator ? "Moderator password" : pinMode ? "4-digit PIN" : "Your password";
    pin.maxLength = moderator ? 1024 : pinMode ? 4 : 128;
    pin.minLength = moderator ? 16 : 0;
    pin.inputMode = pinMode ? "numeric" : "text";
    if (pinMode) pin.pattern = "[0-9]{4}";
    else pin.removeAttribute("pattern");
  };
  const chooseMode = (preview, focus = false) => {
    previewMode = preview;
    showPhone(false);
    if (introCopy) introCopy.textContent = preview ? "Use the account details supplied to you." : "Use your public handle and password.";
    form.querySelector("[data-preview-account-field]").hidden = !preview;
    form.querySelector("[data-handle-field]").hidden = preview;
    recovery.hidden = preview;
    if (passkey) passkey.hidden = preview || !canUsePasskeys;
    form.elements.userId.disabled = !preview;
    form.elements.userId.required = preview;
    form.elements.handle.disabled = preview;
    form.elements.handle.required = !preview;
    updateSecret();
    modeToggle.textContent = preview ? "Use my personal profile instead" : "Use a supplied preview account";
    modeToggle.setAttribute("aria-expanded", String(preview));
    error.textContent = ""; error.hidden = true;
    if (focus) (preview ? form.elements.userId : form.elements.handle).focus();
  };
  modeToggle.addEventListener("click", () => { if (!signingIn) chooseMode(!previewMode, true); });
  recovery.addEventListener("click", event => { if (signingIn) event.preventDefault(); });
  form.elements.userId.addEventListener("change", () => {
    showPhone(false); updateSecret(); error.textContent = ""; error.hidden = true;
  });
  form.elements.handle.addEventListener("input", () => showPhone(false));
  chooseMode(false);
  passkey?.addEventListener("click", async () => {
    if (!canUsePasskeys || signingIn || previewMode) return;
    const submit = form.querySelector("button[type=submit]");
    const destination = signInDestination();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    window.addEventListener("pagehide", cancel, {once:true});
    window.addEventListener("k1nd:navigate", cancel, {once:true});
    signingIn = true;
    passkey.disabled = submit.disabled = modeToggle.disabled = true;
    passkey.textContent = "Waiting for your device…";
    error.hidden = true;
    form.setAttribute("aria-busy", "true");
    try {
      if (!form.isConnected) return;
      await usePasskey(controller.signal);
      if (form.isConnected) { toast("Signed in"); navigate(destination); }
    } catch (problem) {
      if (form.isConnected) {
        error.textContent = passkeyError(problem, "Couldn't sign in with your passkey.");
        error.hidden = false;
      }
    } finally {
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("k1nd:navigate", cancel);
      signingIn = false;
      passkey.disabled = submit.disabled = modeToggle.disabled = false;
      passkey.textContent = "Use a passkey";
      form.setAttribute("aria-busy", "false");
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (signingIn) return;
    signingIn = true;
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true; modeToggle.disabled = true; if (passkey) passkey.disabled = true; submit.textContent = "Signing in…"; error.hidden = true;
    recovery.setAttribute("aria-disabled", "true"); recovery.setAttribute("tabindex", "-1");
    form.setAttribute("aria-busy", "true");
    const destination = signInDestination();
    try {
      const account = previewMode ? form.elements.userId.value : "member_" + form.elements.handle.value.trim().toLowerCase();
      const values = [account, form.elements.pin.value];
      if (phoneCode && !phoneCode.disabled) values.push(phoneCode.value);
      await loginServerSession(...values);
      toast("Signed in");
      navigate(destination);
    } catch (problem) {
      if (["phone_code_required","phone_code_invalid"].includes(problem.code)) showPhone(true);
      error.textContent = problem.message || "Sign-in failed"; error.hidden = false;
    } finally {
      signingIn = false;
      submit.disabled = false; modeToggle.disabled = false; if (passkey) passkey.disabled = false; submit.textContent = "Sign in";
      recovery.removeAttribute("aria-disabled"); recovery.removeAttribute("tabindex");
      form.setAttribute("aria-busy", "false");
    }
  });
}
