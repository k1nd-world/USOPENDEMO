import { isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";
import { mountPasskeySettings } from "../lib/passkeySettings.js";

function phoneRequest(action, values) {
  return serverRequest("/api/profile/phone-auth/" + action, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(values),
  });
}

const passwordField = '<label class="field"><span>Current sign-in password</span><input name="password" type="password" autocomplete="current-password" required maxlength="1024"></label>';
const codeField = '<label class="field"><span>Authenticator or backup code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" required maxlength="40"></label>';

export function renderAccountSecurity(outlet) {
  const personal = isServerAuthenticated() && useCurrentUser()?.personalProfile === true;
  outlet.innerHTML = `<section class="auth-shell account-security"><div class="card account-security-card">
    <h1>Account security</h1>
    ${isServerAuthenticated() ? '<section class="account-security-section" data-passkey-settings hidden></section><section class="account-security-section"><h2>Authenticator app</h2><p data-phone-status role="status">Checking two-step verification…</p><div class="account-security-panel" data-phone-settings></div></section>'
      : '<p>Sign in to manage two-step verification.</p><a class="btn btn-teal" data-link href="/sign-in?next=account-security">Sign in</a>'}
    ${personal ? '<section class="account-security-section"><h2>Manage account</h2><p>Make or check a request to delete your personal profile.</p><div><a class="text-link" data-link href="/delete-account">Delete my account</a></div></section>' : ""}
    <nav class="safety-links" aria-label="Account links">
      <a class="text-link" data-link href="/safety#privacy-requests">Privacy requests</a>
      <a class="text-link" data-link href="/profile">Back to my profile</a>
    </nav>
  </div></section>`;
  const status = outlet.querySelector("[data-phone-status]"), settings = outlet.querySelector("[data-phone-settings]");
  if (!settings) return;
  mountPasskeySettings(outlet.querySelector("[data-passkey-settings]"));

  function form(action, label, body) {
    settings.innerHTML = `<form class="account-security-form" data-phone-form>${body}
      <p class="action-error" data-phone-error role="alert" hidden></p>
      <div class="account-security-actions"><button class="btn btn-teal" type="submit">${label}</button></div>
    </form>`;
    const current = settings.querySelector("form");
    current.addEventListener("submit", async event => {
      event.preventDefault();
      const submit = current.querySelector('button[type="submit"]'), error = current.querySelector("[data-phone-error]");
      if (submit.disabled) return;
      submit.disabled = true; error.hidden = true;
      try {
        const data = await phoneRequest(action, Object.fromEntries(new FormData(current)));
        if (!current.isConnected) return;
        if (action === "start") showSetup(data);
        else if (action === "confirm") showBackup(data);
        else showStatus(false);
      } catch (problem) {
        if (current.isConnected) { error.textContent = problem.message || "We couldn’t save the change. Try again."; error.hidden = false; }
      } finally { submit.disabled = false; }
    });
  }

  function showStatus(enabled) {
    status.textContent = enabled ? "Two-step verification is on." : "Two-step verification is off.";
    if (enabled) {
      form("disable", "Turn off two-step verification", `<p>To disconnect your phone, confirm your platform password and enter a fresh code.</p>${passwordField}${codeField}`);
    } else {
      form("start", "Set up an authenticator app", `<p>Use a phone app to generate a six-digit code at sign-in. Have the phone ready before you begin.</p>${passwordField}`);
    }
  }

  function showSetup(data) {
    if (!/^[A-Z2-7]{32}$/.test(data.key) || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(data.qr)) {
      throw new Error("The setup could not be loaded. Try again.");
    }
    status.textContent = "Add K1ND.WORLD to your authenticator app.";
    form("confirm", "Turn on two-step verification", `<p>Scan the QR code with your authenticator app. If you’re using the same phone, enter the setup key manually in the app.</p>
      <img width="180" height="180" alt="Authenticator app setup QR code" src="${escapeHtml(data.qr)}">
      <label class="field"><span>Setup key</span><input readonly value="${escapeHtml(data.key)}" autocapitalize="none" spellcheck="false"></label>
      <label class="field"><span>Six-digit code from the app</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" required maxlength="6"></label>`);
    settings.querySelector('[name="code"]').focus();
  }

  function showBackup(data) {
    status.textContent = "Two-step verification is on.";
    const codes = data.backupCodes || [];
    settings.innerHTML = `<h2 tabindex="-1">Save your backup codes</h2>
      <p>Store these in your password manager or somewhere secure. Each code works once if you lose access to your phone. This is the only time they’re displayed.</p>
      <ul>${codes.map(code => `<li><code>${escapeHtml(code)}</code></li>`).join("")}</ul>
      <div class="account-security-actions"><button class="btn btn-teal" type="button" data-phone-done>I’ve saved the codes</button></div>`;
    settings.querySelector("h2").focus();
    settings.querySelector("[data-phone-done]").addEventListener("click", () => showStatus(true));
  }

  void serverRequest("/api/profile/phone-auth").then(result => {
    if (!settings.isConnected) return;
    if (!result.eligible) { status.parentElement.hidden = true; return; }
    showStatus(result.enabled);
  }).catch(() => {
    if (!settings.isConnected) return;
    status.textContent = "Couldn’t check your account security. Reload to try again.";
  });
}
