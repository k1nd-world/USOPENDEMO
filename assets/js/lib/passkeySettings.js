import {getServerSession, serverRequest} from "../serverPlatform.js?v=4.24.1.brand1";
import {addPasskey, passkeyError, passkeyRequest, supportsPasskeys} from "./passkeys.js";
import {escapeHtml} from "./util.js";

const currentPassword = '<label class="field"><span>Current password</span><input name="password" type="password" autocomplete="current-password" required maxlength="128"></label>';
const verificationCode = '<label class="field"><span>Authenticator or backup code</span><input name="phoneCode" autocomplete="one-time-code" inputmode="numeric" maxlength="40" required></label>';
const actions = {
  add:"Add a passkey",
  remove:"Remove passkey and sign out other devices",
  revoke:"Sign out other devices",
};

export function mountPasskeySettings(root) {
  if (!root) return;
  const auth = getServerSession();
  if (auth.user?.personalProfile !== true) return;
  const active = () => root.isConnected && getServerSession() === auth;
  root.hidden = false;
  root.innerHTML = '<h2>Passkeys and devices</h2><p role="status" data-access-status>Checking available sign-in options…</p><div class="account-security-panel" data-access-panel></div>';
  const status = root.querySelector("[data-access-status]");
  const panel = root.querySelector("[data-access-panel]");
  let settings;
  let change;

  function showOptions(focus = null) {
    const keys = settings.passkeys;
    const supported = settings.available && supportsPasskeys();
    panel.innerHTML = `<p>Use a passkey to sign in with Face ID, Touch ID or your device’s screen lock. Your device handles that check privately.</p>
      ${keys.length ? `<ul class="account-security-devices">${keys.map(key => `<li><span>${escapeHtml(key.name)}</span>
        <button type="button" class="btn btn-quiet" data-remove-passkey="${escapeHtml(key.id)}" aria-label="Remove passkey ${escapeHtml(key.name)}">Remove</button></li>`).join("")}</ul>`
        : "<p>No passkeys added yet.</p>"}
      <div class="account-security-actions">
        ${supported ? '<button class="btn btn-teal" type="button" data-add-passkey>Add a passkey</button>' : ""}
        <button class="btn btn-ghost" type="button" data-revoke-sessions>Sign out other devices</button>
      </div>
      ${supported ? "" : "<p>To add a passkey, open K1ND.WORLD in a browser that supports passkeys.</p>"}`;
    panel.querySelector("[data-add-passkey]")?.addEventListener("click", () => showForm("add"));
    panel.querySelector("[data-revoke-sessions]").addEventListener("click", () => showForm("revoke"));
    panel.querySelectorAll("[data-remove-passkey]").forEach(button => button.addEventListener("click",
      () => showForm("remove", keys.find(key => key.id === button.dataset.removePasskey))));
    if (focus) {
      const action = focus.kind === "remove" ? [...panel.querySelectorAll("[data-remove-passkey]")]
        .find(button => button.dataset.removePasskey === focus.id) : panel.querySelector(focus.kind === "revoke" ? "[data-revoke-sessions]" : "[data-add-passkey]");
      (action || panel.querySelector("[data-revoke-sessions]"))?.focus();
    }
  }

  function showForm(kind, key) {
    status.textContent = "";
    panel.innerHTML = `<form class="account-security-form">
      <h3 tabindex="-1">${kind === "remove" ? "Remove " + escapeHtml(key.name) : actions[kind]}</h3>
      ${kind === "add" ? '<label class="field"><span>Passkey name</span><input name="name" placeholder="e.g. My iPhone" required maxlength="40"></label>'
        : "<p>You’ll stay signed in here. Your other browsers and devices will need to sign in again.</p>"}
      ${currentPassword}${settings.phoneCodeRequired ? verificationCode : ""}
      <p class="action-error" role="alert" hidden data-access-error></p>
      <div class="account-security-actions"><button type="submit" class="btn btn-teal">${actions[kind]}</button>
        <button type="button" class="btn btn-ghost" data-access-cancel>Cancel</button></div>
    </form>`;
    const form = panel.querySelector("form");
    form.querySelector("h3").focus();
    form.querySelector("[data-access-cancel]").addEventListener("click", () => {
      change?.abort();
      change = null;
      showOptions({kind, id:key?.id});
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (change) return;
      const controller = new AbortController();
      change = controller;
      const cancel = () => controller.abort();
      window.addEventListener("k1nd:navigate", cancel, {once:true});
      window.addEventListener("pagehide", cancel, {once:true});
      const live = () => active() && form.isConnected && change === controller;
      const values = Object.fromEntries(new FormData(form));
      const submit = form.querySelector('button[type="submit"]');
      const error = form.querySelector("[data-access-error]");
      submit.disabled = true;
      error.hidden = true;
      form.setAttribute("aria-busy", "true");
      try {
        if (kind === "add") await addPasskey(values, controller.signal);
        else await passkeyRequest(kind === "remove" ? "/api/profile/passkeys/remove" : "/api/profile/sessions/revoke-others",
          {...values, ...(key ? {id:key.id} : {})}, controller.signal);
        if (!live()) return;
        const next = await serverRequest("/api/profile/passkeys", {signal:controller.signal});
        if (!live()) return;
        settings = next;
        status.textContent = {add:"Passkey added.", remove:"Passkey removed. Other devices signed out.",
          revoke:"Other devices signed out."}[kind];
        showOptions({kind});
      } catch (problem) {
        if (live()) {
          error.textContent = passkeyError(problem, "We couldn’t update your security settings.");
          error.hidden = false;
          if (settings.phoneCodeRequired) form.elements.phoneCode.value = "";
        }
      } finally {
        window.removeEventListener("k1nd:navigate", cancel);
        window.removeEventListener("pagehide", cancel);
        if (change === controller) change = null;
        if (form.isConnected) {
          submit.disabled = false;
          form.setAttribute("aria-busy", "false");
        }
      }
    });
  }

  void serverRequest("/api/profile/passkeys").then(result => {
    if (!active()) return;
    settings = result;
    status.textContent = "";
    showOptions();
  }).catch(() => {
    if (active()) status.textContent = "Couldn’t load passkeys and devices. Refresh to try again.";
  });
}
