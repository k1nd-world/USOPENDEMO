import { isAdmin, isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "./util.js";

const mountedPanels = new WeakMap();
const ENDPOINT = "/api/profile/invitations";
const TYPES = new Set(["member", "publisher"]);

function typeLabel(type) { return type === "publisher" ? "Publisher" : type === "member" ? "Personal profile" : "Unknown account type"; }
function dateLabel(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle:"medium", timeStyle:"short" }) : "Unavailable";
}
function invitationStatus(invitation) {
  if (invitation.usedAt) return "used";
  const expiry = new Date(invitation.expiresAt).getTime();
  return !Number.isFinite(expiry) ? "unavailable" : expiry <= Date.now() ? "expired" : "active";
}
function metadata(invitation) {
  return {
    id:invitation.id, accountType:invitation.accountType, createdAt:invitation.createdAt,
    expiresAt:invitation.expiresAt, usedAt:invitation.usedAt || null,
  };
}

// This component owns only its dedicated panel. Its one-time code never enters
// the public store, a URL, local storage, recent-history markup or a log.
export function mountInvitationAdmin(panel, hasAccess = () => isAdmin(useCurrentUser())) {
  if (!panel) return () => {};
  mountedPanels.get(panel)?.();
  const ownerId = useCurrentUser()?.id;
  let disposed = false, creating = false, loading = false, loadVersion = 0;
  let invitations = [], shownInvitationId = null;
  const authorized = () => !disposed && panel.isConnected && isServerAuthenticated()
    && useCurrentUser()?.id === ownerId && hasAccess();
  if (!authorized()) {
    panel.innerHTML = '<p class="muted">Invitation management is available to signed-in staff.</p>';
    return () => {};
  }

  panel.classList.add("invitation-admin");
  panel.innerHTML = `<div class="adm-head"><div><h3>Profile invitations</h3><p class="adm-intro">Create a single-use invitation. Each code expires after seven days.</p></div></div>
    <form class="invitation-admin-create" data-invitation-create-form>
      <label>Account type<select name="accountType" data-invitation-account-type aria-describedby="invitation-type-help">
        <option value="member">Personal profile</option><option value="publisher">Publisher</option>
      </select></label>
      <p class="muted" id="invitation-type-help" data-invitation-type-help>Personal profiles can join designated pilot conversations; they cannot start new posts.</p>
      <button class="btn btn-teal" type="submit" data-invitation-create>Create invitation</button>
      <p class="action-error" data-invitation-create-error role="alert" hidden></p>
    </form>
    <section class="invitation-admin-code" data-invitation-code-section aria-labelledby="invitation-code-title" hidden>
      <h4 id="invitation-code-title">Copy this one-time code now</h4>
      <p class="muted">The code is shown only here until you leave or create another invitation. Recent invitations never reveal it.</p>
      <label>Invitation code<input type="text" readonly autocomplete="off" autocapitalize="none" spellcheck="false" data-invitation-code></label>
      <div class="invitation-admin-code-actions"><button class="btn btn-ghost" type="button" data-invitation-copy>Copy code</button><span class="muted" data-invitation-code-expiry></span></div>
      <p role="status" data-invitation-copy-status></p>
    </section>
    <section class="invitation-admin-history" aria-labelledby="invitation-history-title">
      <div class="adm-head"><h4 id="invitation-history-title">Recent invitations</h4><button class="btn btn-quiet btn-sm" type="button" data-invitation-refresh>Refresh status</button></div>
      <p class="muted" role="status" data-invitation-loading>Loading invitations…</p>
      <p class="action-error" role="alert" data-invitation-load-error hidden></p>
      <div class="invitation-admin-list" data-invitation-list tabindex="0" role="region" aria-label="Recent invitation status table"></div>
    </section>`;
  const form = panel.querySelector("[data-invitation-create-form]");
  const select = panel.querySelector("[data-invitation-account-type]");
  const create = panel.querySelector("[data-invitation-create]");
  const createError = panel.querySelector("[data-invitation-create-error]");
  const loadError = panel.querySelector("[data-invitation-load-error]");
  const loadStatus = panel.querySelector("[data-invitation-loading]");
  const list = panel.querySelector("[data-invitation-list]");
  const refresh = panel.querySelector("[data-invitation-refresh]");
  const codeSection = panel.querySelector("[data-invitation-code-section]");
  const code = panel.querySelector("[data-invitation-code]");
  const copy = panel.querySelector("[data-invitation-copy]");
  const copyStatus = panel.querySelector("[data-invitation-copy-status]");
  const expiry = panel.querySelector("[data-invitation-code-expiry]");

  function clearCode() { code.value = ""; codeSection.hidden = true; shownInvitationId = null; copyStatus.textContent = ""; }
  function busy() {
    create.disabled = creating; select.disabled = creating; refresh.disabled = creating || loading;
    create.textContent = creating ? "Creating…" : "Create invitation";
    form.setAttribute("aria-busy", String(creating));
    loadStatus.hidden = !loading;
  }
  function renderList() {
    list.innerHTML = invitations.length ? `<table><caption class="sr-only">Recent invitation account types and usage status</caption><thead><tr><th scope="col">Account type</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Expires</th></tr></thead>
      <tbody>${invitations.map(invitation => {
        const status = invitationStatus(invitation);
        return `<tr><td>${escapeHtml(typeLabel(invitation.accountType))}</td><td><span class="badge ${status === "active" ? "badge-ok" : ""}">${status[0].toUpperCase() + status.slice(1)}</span>${invitation.usedAt ? `<small>Used ${escapeHtml(dateLabel(invitation.usedAt))}</small>` : ""}</td><td>${escapeHtml(dateLabel(invitation.createdAt))}</td><td>${escapeHtml(dateLabel(invitation.expiresAt))}</td></tr>`;
      }).join("")}</tbody></table>` : '<p class="muted">No invitations have been created yet.</p>';
    const shown = shownInvitationId && invitations.find(invitation => invitation.id === shownInvitationId);
    if (shown && invitationStatus(shown) !== "active") clearCode();
  }
  async function loadInvitations() {
    if (!authorized() || loading || creating) return;
    const version = ++loadVersion;
    loading = true; loadError.hidden = true; busy();
    try {
      const result = await serverRequest(ENDPOINT);
      if (!authorized() || version !== loadVersion) return;
      if (!Array.isArray(result.invitations)) throw new Error("Missing invitation list");
      invitations = result.invitations.filter(invitation => invitation && typeof invitation.id === "string").map(metadata)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      renderList();
    } catch (_) {
      if (!authorized() || version !== loadVersion) return;
      loadError.textContent = "Invitations could not be loaded. Use Refresh status to try again."; loadError.hidden = false;
    } finally {
      if (version === loadVersion) { loading = false; if (authorized()) busy(); }
    }
  }
  select.addEventListener("change", () => {
    panel.querySelector("[data-invitation-type-help]").textContent = select.value === "publisher"
      ? "Publisher profiles can start posts. Choose this only for an approved publishing account."
      : "Personal profiles can join designated pilot conversations; they cannot start new posts.";
    createError.textContent = ""; createError.hidden = true;
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!authorized() || creating) return;
    const accountType = select.value;
    if (!TYPES.has(accountType)) { createError.textContent = "Choose Personal profile or Publisher."; createError.hidden = false; return; }
    creating = true; createError.hidden = true; busy();
    try {
      const result = await serverRequest(ENDPOINT, { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ accountType }) });
      if (!authorized()) return;
      if (typeof result.code !== "string" || !result.code.trim() || typeof result.invitation?.id !== "string"
        || result.invitation.accountType !== accountType || typeof result.invitation.expiresAt !== "string"
        || invitationStatus(result.invitation) !== "active") throw new Error("Missing invitation receipt");
      const invitation = metadata(result.invitation);
      loadVersion++; loading = false;
      invitations = [invitation, ...invitations.filter(item => item.id !== invitation.id)];
      clearCode(); shownInvitationId = invitation.id; code.value = result.code; codeSection.hidden = false;
      expiry.textContent = `${typeLabel(invitation.accountType)} · Expires ${dateLabel(invitation.expiresAt)}`;
      renderList(); code.focus(); code.select();
    } catch (_) {
      if (!authorized()) return;
      createError.textContent = "We couldn’t confirm a new invitation. Check Recent invitations before trying again. A code not returned here cannot be recovered.";
      createError.hidden = false;
    } finally { creating = false; if (authorized()) busy(); }
  });
  copy.addEventListener("click", async () => {
    if (!authorized() || !code.value || copy.disabled) return;
    copy.disabled = true;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(code.value);
      if (authorized()) copyStatus.textContent = "Code copied. Share it privately with the intended account owner.";
    } catch (_) {
      if (authorized()) { code.focus(); code.select(); copyStatus.textContent = "Copy was unavailable. Select and copy the code manually."; }
    } finally { copy.disabled = false; }
  });
  refresh.addEventListener("click", loadInvitations);
  function cleanup() {
    disposed = true; loadVersion++; clearCode();
    if (typeof window !== "undefined") {
      window.removeEventListener?.("pagehide", clearCode);
      window.removeEventListener?.("k1nd:navigate", cleanup);
    }
    if (mountedPanels.get(panel) === cleanup) mountedPanels.delete(panel);
  }
  if (typeof window !== "undefined") {
    window.addEventListener?.("pagehide", clearCode);
    window.addEventListener?.("k1nd:navigate", cleanup);
  }
  mountedPanels.set(panel, cleanup);
  void loadInvitations();
  return cleanup;
}
