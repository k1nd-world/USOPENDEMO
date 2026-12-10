import { useCurrentUser, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";
import { mountAvatarReview } from "../lib/profilePhoto.js";
import { mountHostedMatchdayOwner } from "../lib/hostedMatchdayOwner.js";
import { mountPublishingAccess } from "../lib/publishingAccess.js";
import { mountAccountDeletionOwner } from "../lib/accountDeletionOwner.js";
import { mountOwnerWeeklyReport } from "../lib/ownerWeeklyReport.js";
import { memberIcon } from "../lib/memberIcons.js";
import {
  isOwnerActor, getOwnerAccess, subscribeOwnerAccess,
  refreshOwnerAccess, unlockOwnerAccess, lockOwnerAccess,
} from "../lib/ownerAccess.js";

// Each workflow owns its dedicated panel. The page only mounts/unmounts the
// group when access changes, so one queue can refresh without replacing others.
export function renderOwnerControls(outlet, mountWorkflows) {
  const actor = useCurrentUser();
  if (!isServerAuthenticated() || !isOwnerActor(actor)) {
    outlet.innerHTML = `<section class="product-access-card owner-controls-page"><span class="eyebrow">Private account tools</span><h1>Owner controls</h1>
      <p>Owner controls are unavailable to this account.</p><a class="btn btn-ghost" data-link href="/profile">Back to my profile</a></section>`;
    return () => {};
  }
  const linkedAvatars = new URLSearchParams(window.location.search).getAll("avatar");
  const focusedAvatar = linkedAvatars.length === 1 && /^[a-f0-9]{32}$/.test(linkedAvatars[0]) ? linkedAvatars[0] : null;
  let alive = true, verified = false, busy = false, workflowCleanup = null, avatarCleanup = null,
    matchdayCleanup = null, publishingCleanup = null, deletionCleanup = null, weeklyCleanup = null, mounted = false;
  outlet.innerHTML = `<div class="owner-controls-page" data-owner-controls>
    <header class="owner-controls-heading">
      <div><p>Private workspace · @${escapeHtml(actor.handle)}</p><h1>Owner controls</h1></div>
      <nav class="owner-controls-nav" aria-label="Owner shortcuts">
        <a data-link href="/safety-drill">${memberIcon("report")}<span>Safety drill</span></a>
        <a data-link href="/account-security">${memberIcon("security")}<span>Account security</span></a>
        <a data-link href="/profile">${memberIcon("account")}<span>Back to profile</span></a>
      </nav>
    </header>
    <section class="info-card owner-controls-access" aria-labelledby="owner-access-heading" data-owner-access data-owner-access-state="checking">
      <div class="owner-access-overview">
        <span class="owner-access-icon">${memberIcon("security")}</span>
        <div>
          <h2 id="owner-access-heading" data-owner-access-heading tabindex="-1">Checking access</h2>
          <p class="muted" role="status" data-owner-status>Checking your owner session…</p>
        </div>
        <button class="btn btn-ghost" type="button" data-owner-lock aria-label="Lock owner controls" hidden>Lock</button>
      </div>
      <p class="action-error" id="owner-access-error" role="alert" data-owner-error hidden></p>
      <form data-owner-unlock-form hidden>
        <label class="field"><span>Owner password</span><input type="password" name="ownerPassword" autocomplete="current-password" required maxlength="128" aria-describedby="owner-password-help owner-access-error" data-owner-password></label>
        <p class="muted" id="owner-password-help">Your Owner password is separate from your personal sign-in password. Access locks automatically when the owner session expires.</p>
        <button class="btn btn-teal" type="submit" data-owner-unlock>Unlock owner controls</button>
      </form>
      <button class="btn btn-ghost" type="button" data-owner-refresh hidden>Check access again</button>
    </section>
    <div class="owner-controls-workflows" data-owner-workflows hidden></div>
  </div>`;
  const page = outlet.querySelector("[data-owner-controls]");
  const accessPanel = page.querySelector("[data-owner-access]");
  const heading = page.querySelector("[data-owner-access-heading]");
  const status = page.querySelector("[data-owner-status]");
  const error = page.querySelector("[data-owner-error]");
  const form = page.querySelector("[data-owner-unlock-form]");
  const password = page.querySelector("[data-owner-password]");
  const unlock = page.querySelector("[data-owner-unlock]");
  const refresh = page.querySelector("[data-owner-refresh]");
  const lock = page.querySelector("[data-owner-lock]");
  const workflows = page.querySelector("[data-owner-workflows]");
  function current() {
    return alive && page.isConnected && outlet.contains(page) && isServerAuthenticated()
      && useCurrentUser()?.id === actor.id && isOwnerActor(useCurrentUser());
  }
  function allowed() { return current() && verified && !busy && getOwnerAccess(actor).unlocked; }
  function unmount() {
    if (mounted) {
      mounted = false; workflowCleanup?.(); avatarCleanup?.(); matchdayCleanup?.(); publishingCleanup?.(); deletionCleanup?.(); weeklyCleanup?.();
      workflowCleanup = avatarCleanup = matchdayCleanup = publishingCleanup = deletionCleanup = weeklyCleanup = null;
    }
    workflows.hidden = true;
    workflows.innerHTML = "";
  }
  function showError(message, invalidPassword = false) {
    error.textContent = message;
    error.hidden = !message;
    password.setAttribute("aria-invalid", String(invalidPassword));
  }
  function paint() {
    if (!current()) return;
    const access = getOwnerAccess(actor), open = allowed();
    accessPanel.setAttribute("data-owner-access-state", open ? "unlocked" : verified ? "locked" : "checking");
    form.hidden = !verified || !access.eligible || open;
    unlock.disabled = busy;
    password.disabled = busy;
    form.setAttribute("aria-busy", String(busy));
    unlock.textContent = busy ? "Unlocking…" : "Unlock owner controls";
    refresh.hidden = busy || verified;
    lock.hidden = !access.unlocked;
    lock.disabled = busy;
    heading.textContent = open ? "Unlocked" : verified ? "Owner controls locked" : "Confirm owner access";
    status.textContent = busy ? "Confirming owner access…" : open
      ? `Locks at ${new Date(access.expiresAt).toLocaleTimeString([], { hour:"2-digit", minute:"2-digit" })}`
      : !verified ? "Private tools stay hidden until the server confirms access."
      : !access.eligible ? "This account does not have owner access."
      : "Your personal profile stays signed in.";
    if (!open) { unmount(); return; }
    if (!mounted) {
      workflows.innerHTML = `<section class="adm-section owner-weekly-report" aria-label="Reporting" data-owner-weekly-report></section>
        <section class="adm-section" data-safety-inbox></section>
        <section class="adm-section" data-hosted-matchday-owner aria-labelledby="hosted-match-title"></section>
        <section class="adm-section" data-profile-invitations></section>
        <section class="adm-section" data-publishing-access></section>
        <section class="adm-section" data-account-deletion-owner></section>
        <section class="adm-section" data-account-recovery-issue></section>
        <section class="adm-section" data-avatar-review></section>
        <section class="adm-section" data-post-submissions-review></section>
        <section class="adm-section" data-server-reports></section>
        <section class="adm-section" data-server-appeals></section>`;
      workflows.hidden = false;
      mounted = true;
      workflowCleanup = mountWorkflows?.(workflows, allowed) || null;
      const initialFocus = document.activeElement;
      avatarCleanup = mountAvatarReview(workflows.querySelector?.("[data-avatar-review]"), allowed, {
        focusedId:focusedAvatar,
        mayFocus:() => [initialFocus, heading, page.querySelector("h1")].includes(document.activeElement),
      });
      publishingCleanup = mountPublishingAccess(workflows.querySelector?.("[data-publishing-access]"), allowed);
      deletionCleanup = mountAccountDeletionOwner(workflows.querySelector?.("[data-account-deletion-owner]"), allowed);
      weeklyCleanup = mountOwnerWeeklyReport(workflows.querySelector?.("[data-owner-weekly-report]"), allowed);
      matchdayCleanup = mountHostedMatchdayOwner(workflows.querySelector?.("[data-hosted-matchday-owner]"), allowed);
    }
  }
  async function check() {
    if (!current() || busy) return;
    busy = true; verified = false; showError(""); paint();
    try { await refreshOwnerAccess(actor); if (current()) verified = true; }
    catch (_) { if (current()) showError("We couldn’t confirm owner access. Check access again to retry."); }
    finally { if (current()) { busy = false; paint(); } }
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!current() || busy || !verified || !getOwnerAccess(actor).eligible) return;
    const secret = password.value;
    password.value = "";
    if (!secret) { showError("Enter your Owner password.", true); password.focus(); return; }
    busy = true; showError(""); paint();
    try {
      const access = await unlockOwnerAccess(actor, secret);
      if (!current()) return;
      verified = true;
      if (!access.unlocked) showError("The server did not unlock owner controls. Enter your Owner password to try again.", true);
    } catch (failure) {
      if (current()) showError(failure?.code === "owner_access_changed"
        ? "Your session changed. Check owner access again."
        : "We couldn’t unlock owner controls. Check your Owner password and try again.", true);
    } finally {
      if (current()) { busy = false; paint(); (allowed() ? heading : password).focus(); }
    }
  });
  password.addEventListener("input", () => { if (current()) showError(""); });
  refresh.addEventListener("click", check);
  lock.addEventListener("click", async () => {
    if (!current() || busy) return;
    busy = true; verified = false; password.value = ""; showError(""); paint();
    try {
      const access = await lockOwnerAccess(actor);
      if (!current()) return;
      verified = !access.unlocked;
      if (access.unlocked) showError("We couldn’t confirm the lock. Lock owner controls again or check access.");
    } catch (_) { if (current()) showError("We couldn’t confirm the lock. Private tools are hidden here. Lock owner controls again or check access."); }
    finally { if (current()) { busy = false; paint(); (verified ? password : refresh).focus(); } }
  });
  const unsubscribe = subscribeOwnerAccess(() => {
    if (!current()) { cleanup(); return; }
    paint();
  });
  function cleanup() {
    if (!alive) return;
    alive = false; password.value = ""; unmount(); unsubscribe();
    window.removeEventListener("k1nd:navigate", cleanup);
    window.removeEventListener("pagehide", cleanup);
  }
  window.addEventListener("k1nd:navigate", cleanup);
  window.addEventListener("pagehide", cleanup);
  check();
  return cleanup;
}
