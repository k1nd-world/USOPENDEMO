import { isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";

const API = "/api/account/deletion";
const SIGN_IN = "/sign-in?next=delete-account";
const RECOVERY = "/recover-account?next=delete-account";
const CONTACT = '<a class="text-link" href="mailto:info@k1nd.world?subject=K1ND.WORLD%20privacy%20request">Email info@k1nd.world</a>';
const REFERENCE_FORMAT = /^del_[A-Za-z0-9_-]{43}$/;
const DATE = new Intl.DateTimeFormat("en-GB", { day:"numeric", month:"long", year:"numeric", timeZone:"Europe/London" });
const STATES = new Set(["pending", "cancelled", "completed"]);
const STATUS_ERROR = "We couldn’t check the request. Try again.";
const REQUEST_ERROR = "We couldn’t confirm the request. Reload this page to check its status before trying again.";
const CANCEL_ERROR = "We couldn’t confirm the cancellation. Reload this page to see the current status.";

let closeMountedPage;

function requestStatus(request) {
  return STATES.has(request?.state) ? request.state : null;
}

function localDate(value) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? DATE.format(time) : "";
}

function statusCopy(request) {
  const state = requestStatus(request);
  const due = localDate(request?.dueAt);
  const resolved = localDate(request?.resolvedAt);
  if (state === "pending") return {
    heading:"Request pending",
    detail:due ? `Your request is with our team. We usually respond by ${due}.` : "Your request is with our team. We usually respond within one calendar month.",
  };
  if (state === "cancelled") return { heading:"Request cancelled", detail:resolved ? `The request was cancelled on ${resolved}.` : "You can submit a new request at any time." };
  if (state === "completed") return { heading:"Request completed", detail:resolved ? `The request was completed on ${resolved}.` : "Our team has completed the request." };
  return null;
}

function showError(target, message, focus = true) {
  target.textContent = message;
  target.hidden = !message;
  if (message && focus) target.focus();
}

function problemCopy(problem, fallback) {
  if (problem.status === 429) {
    const minutes = Math.max(1, Math.ceil((Number(problem.retryAfter) || 60) / 60));
    return `Too many attempts. Wait ${minutes} minute${minutes === 1 ? "" : "s"} before trying again.`;
  }
  if (["phone_code_required", "phone_code_invalid"].includes(problem.code))
    return "Enter a fresh authenticator code or an unused backup code.";
  if (problem.status === 401 || problem.status === 403)
    return "Check your sign-in password and any required code, or sign in again and retry.";
  return fallback;
}

export function renderDeleteAccount(outlet) {
  closeMountedPage?.();
  const signedIn = isServerAuthenticated(), personal = signedIn && useCurrentUser()?.personalProfile === true;
  outlet.innerHTML = `<section class="auth-shell account-security account-deletion" data-account-deletion>
    <div class="card account-security-card">
      <header class="account-security-panel">
        <span class="eyebrow">Privacy</span>
        <h1>Delete your account</h1>
        <p>Request deletion of your K1ND.WORLD profile and the personal information linked to it. Our team reviews requests and usually responds within one calendar month.</p>
        <p class="muted">We may keep limited information for safety or legal obligations. We take backups containing deleted information out of use and reapply verified deletions before a restore goes live.</p>
      </header>
      <section class="account-security-section" aria-label="Manage your deletion request" data-deletion-member>
        ${personal ? '<p role="status">Checking your account…</p>' : `<h2>Request account deletion</h2>
          <p>${signedIn ? "This supplied preview account cannot request deletion. Use your personal profile to manage a request." : "Sign in to the personal profile you want to delete."}</p>
          <div class="account-security-actions">${signedIn ? '<a class="btn btn-ghost" data-link href="/profile">Back to profile</a>' : `<a class="btn btn-teal" data-link href="${SIGN_IN}">Sign in</a>`}
          <a class="text-link" data-link href="${RECOVERY}">Recover access</a></div>`}
      </section>
      <section class="account-security-section" aria-labelledby="deletion-lookup-title">
        <h2 id="deletion-lookup-title">Check a request with a private reference</h2>
        <p id="deletion-lookup-help">Paste your private reference to check status after signing out. Completed requests stay available for 120 days and cancelled requests for 30 days.</p>
        <form class="account-security-form" method="post" data-deletion-lookup>
          <label><span>Private reference</span><input name="reference" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="80" aria-describedby="deletion-lookup-help" required></label>
          <p class="action-error" role="alert" tabindex="-1" data-deletion-lookup-error hidden></p>
          <div class="account-security-actions"><button class="btn btn-ghost" type="submit">Check status</button></div>
        </form>
        <p role="status" data-deletion-lookup-result></p>
      </section>
      <section class="account-security-section">
        <h2>Need help?</h2>
        <p>If you can’t sign in or want to make a privacy request another way, email us. Include your handle if you have one. Keep passwords, codes and private references out of your first message.</p>
        <div class="account-security-actions">${CONTACT}<a class="text-link" data-link href="/safety#privacy-requests">Privacy requests</a>
        ${personal ? '<a class="text-link" data-link href="/account-security">Back to account security</a>' : ""}</div>
      </section>
    </div>
  </section>`;
  const page = outlet.querySelector("[data-account-deletion]");
  const member = page.querySelector("[data-deletion-member]");
  const lookup = page.querySelector("[data-deletion-lookup]");
  const result = page.querySelector("[data-deletion-lookup-result]");
  const controller = new AbortController();
  const current = () => page.isConnected && !controller.signal.aborted;

  function clearPrivateFields() {
    page.querySelectorAll("input[type=password], input[name=code], input[name=reference], [data-deletion-receipt]").forEach(input => { input.value = ""; });
    const receipt = page.querySelector("[data-deletion-issued]");
    if (receipt) receipt.hidden = true;
    result.textContent = "";
  }

  function close() {
    clearPrivateFields();
    controller.abort();
    window.removeEventListener("k1nd:navigate", close);
    window.removeEventListener("pagehide", clearPrivateFields);
    window.removeEventListener("pageshow", restorePage);
    if (closeMountedPage === close) closeMountedPage = null;
  }

  function restorePage(event) {
    if (event.persisted && current()) renderDeleteAccount(outlet);
  }

  closeMountedPage = close;
  window.addEventListener("k1nd:navigate", close);
  window.addEventListener("pagehide", clearPrivateFields);
  window.addEventListener("pageshow", restorePage);

  function send(action, payload, headers = {}) {
    return serverRequest(API + action, {
      method:"POST", headers:{ "Content-Type":"application/json", ...headers }, body:JSON.stringify(payload), signal:controller.signal,
    });
  }

  function bindForm(form, wait, action) {
    const submit = form.querySelector("button[type=submit]");
    const label = submit.textContent;
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!current() || submit.disabled) return;
      submit.disabled = true;
      submit.textContent = wait;
      form.setAttribute("aria-busy", "true");
      try { await action(); }
      finally {
        if (current() && form.isConnected) {
          submit.disabled = false;
          submit.textContent = label;
          form.setAttribute("aria-busy", "false");
        }
      }
    });
  }

  bindForm(lookup, "Checking…", async () => {
    const input = lookup.elements.reference;
    const error = lookup.querySelector("[data-deletion-lookup-error]");
    const reference = input.value.trim();
    result.textContent = "";
    showError(error, "");
    if (!REFERENCE_FORMAT.test(reference)) {
      input.setAttribute("aria-invalid", "true");
      showError(error, "Paste the full private reference you saved.", false);
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    input.value = "";
    try {
      const response = await send("/status", { reference }, { "X-K1ND-Deletion-Form":"public" });
      if (!current()) return;
      const status = statusCopy(response.request);
      result.textContent = status ? `${status.heading}. ${status.detail}` : "We couldn’t find a request with that reference. Check that you copied the full reference.";
    } catch (problem) {
      if (current()) showError(error, problem.status === 429 ? problemCopy(problem, STATUS_ERROR) : STATUS_ERROR);
    }
  });

  function showForm(account, restoreReference) {
    member.innerHTML = `<h2 tabindex="-1">${restoreReference ? "Get your private reference again" : "Confirm your deletion request"}</h2>
      <p>${restoreReference ? "Confirm your identity to view the private reference for this pending request." : "Confirm your identity to make a request. You can cancel it while it’s pending."}</p>
      <form class="account-security-form" method="post" data-deletion-confirm>
        <label><span>Current sign-in password</span><input name="password" type="password" autocomplete="current-password" required maxlength="128"></label>
        ${account.requiresCode ? '<label><span>Authenticator or backup code</span><input name="code" autocomplete="one-time-code" autocapitalize="none" spellcheck="false" required maxlength="40"></label>' : ""}
        <label class="account-deletion-consent"><input type="checkbox" name="confirm" required>
          <span>${restoreReference ? "I confirm this is my account and I want to retrieve the reference." : "I understand my account will be deleted when this request is completed."}</span></label>
        <p class="action-error" role="alert" tabindex="-1" data-deletion-member-error hidden></p>
        <div class="account-security-actions"><button class="btn btn-teal" type="submit">${restoreReference ? "Show private reference" : "Send deletion request"}</button>
        ${restoreReference ? '<button class="btn btn-ghost" type="button" data-deletion-back>Back to my request</button>' : `<a class="text-link" data-link href="${RECOVERY}">Forgot your password?</a>`}</div>
      </form>`;
    member.querySelector("[data-deletion-back]")?.addEventListener("click", () => showAccount(account, true));
    const form = member.querySelector("[data-deletion-confirm]");
    bindForm(form, restoreReference ? "Checking…" : "Sending…", async () => {
      const {password, code, confirm} = form.elements;
      const error = form.querySelector("[data-deletion-member-error]");
      showError(error, "");
      if (!confirm.checked || !password.value || (account.requiresCode && !code?.value.trim())) return;
      const values = {password:password.value, confirm:true};
      if (account.requiresCode) values.code = code.value.trim();
      password.value = "";
      if (code) code.value = "";
      try {
        const response = await send(restoreReference ? "/reference" : "/request", values);
        if (!current()) return;
        if (requestStatus(response.request) !== "pending") throw new Error("Request not confirmed");
        showAccount({ ...account, request:response.request }, true, response.reference);
      } catch (problem) {
        if (!current()) return;
        if (problem.status === 409) { await loadAccount(true); return; }
        showError(error, problemCopy(problem, restoreReference ? "We couldn’t retrieve the private reference. Try again." : REQUEST_ERROR));
      }
    });
  }

  function showAccount(account, focus = false, reference = "") {
    const status = statusCopy(account.request);
    if (!account.eligible) {
      const owner = account.reason === "owner_handoff";
      member.innerHTML = `<h2 tabindex="-1">${owner ? "Arrange an Owner handover first" : "Deletion requests for personal profiles"}</h2>
        <p>${owner ? "This profile runs Owner controls. Email the privacy team so we can arrange a safe handover and help with your deletion request." : "Use your personal profile to make a deletion request, or email the privacy team for help."}</p><div>${CONTACT}</div>`;
    } else if (requestStatus(account.request) === "pending") {
      const showReceipt = REFERENCE_FORMAT.test(reference);
      member.innerHTML = `<h2 tabindex="-1">${status.heading}</h2><p>${status.detail}</p>
        ${showReceipt ? `<section class="account-security-panel" data-deletion-issued>
          <h3 tabindex="-1">Save your private reference</h3>
          <p id="deletion-receipt-help">Keep it somewhere secure. Anyone who has it can check the request status.</p>
          <div class="account-security-form"><label><span>Private reference</span><input readonly autocomplete="off" spellcheck="false" aria-describedby="deletion-receipt-help" data-deletion-receipt></label></div>
          <div class="account-security-actions"><button class="btn btn-ghost" type="button" data-deletion-copy>Copy private reference</button></div>
          <p role="status" data-deletion-copy-result></p>
        </section>` : '<div><button class="btn btn-ghost" type="button" data-deletion-get-reference>Get private reference again</button></div>'}
        <form class="account-security-form" method="post" data-deletion-cancel>
          <p class="action-error" role="alert" tabindex="-1" data-deletion-member-error hidden></p>
          <div class="account-security-actions"><button class="btn btn-ghost" type="submit">Cancel deletion request</button></div>
        </form>`;
      const receipt = member.querySelector("[data-deletion-receipt]");
      if (receipt) {
        receipt.value = reference;
        member.querySelector("[data-deletion-copy]").addEventListener("click", async () => {
          const copied = member.querySelector("[data-deletion-copy-result]");
          if (!current() || !receipt.value) return;
          try {
            await navigator.clipboard.writeText(receipt.value);
            if (current() && copied.isConnected) copied.textContent = "Private reference copied.";
          } catch {
            if (!current() || !receipt.isConnected) return;
            receipt.focus();
            receipt.select();
            copied.textContent = "Select Copy to save the highlighted reference.";
          }
        });
      }
      member.querySelector("[data-deletion-get-reference]")?.addEventListener("click", () => {
        showForm(account, true);
        member.querySelector("h2").focus();
      });
      const cancel = member.querySelector("[data-deletion-cancel]");
      bindForm(cancel, "Cancelling…", async () => {
        const error = cancel.querySelector("[data-deletion-member-error]");
        showError(error, "");
        try {
          const response = await send("/cancel", {});
          if (!current()) return;
          if (requestStatus(response.request) !== "cancelled") throw new Error("Cancellation not confirmed");
          if (receipt) receipt.value = "";
          showAccount({ ...account, request:response.request }, true);
        } catch (problem) {
          if (!current()) return;
          if (problem.status === 409) { await loadAccount(true); return; }
          showError(error, problemCopy(problem, CANCEL_ERROR));
        }
      });
      if (focus && receipt) { member.querySelector("h3").focus(); return; }
    } else if (status) {
      member.innerHTML = `<h2 tabindex="-1">${status.heading}</h2><p>${status.detail}</p>
        ${requestStatus(account.request) === "cancelled" ? '<div><button class="btn btn-ghost" type="button" data-deletion-again>Start a new request</button></div>' : ""}`;
      member.querySelector("[data-deletion-again]")?.addEventListener("click", () => {
        showForm(account, false);
        member.querySelector("h2").focus();
      });
    } else {
      showForm(account, false);
    }
    if (focus) member.querySelector("h2")?.focus();
  }

  async function loadAccount(focus = false) {
    member.innerHTML = '<p role="status">Checking your account…</p>';
    try {
      const account = await serverRequest(API, { signal:controller.signal });
      if (current()) showAccount(account, focus);
    } catch {
      if (!current()) return;
      member.innerHTML = '<p class="action-error" role="alert" tabindex="-1">We couldn’t check your account. Try again to manage your request.</p><div><button class="btn btn-ghost" type="button" data-deletion-retry>Try again</button></div>';
      member.querySelector("[data-deletion-retry]").addEventListener("click", () => { void loadAccount(true); });
      if (focus) member.querySelector("[role=alert]").focus();
    }
  }

  if (personal) void loadAccount();
}
