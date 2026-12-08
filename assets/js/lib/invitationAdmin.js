import { isAdmin, isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "./util.js";

const mountedPanels = new WeakMap();
const ENDPOINT = "/api/profile/invitations";
const TYPES = new Set(["member", "publisher"]);

function typeLabel(type) { return type === "publisher" ? "Publisher" : type === "member" ? "Personal profile" : "Unknown account type"; }
function dateLabel(value) {
  if (!value) return "Unavailable";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle:"medium", timeStyle:"short" }) : "Unavailable";
}
function invitationStatus(invitation) {
  if (invitation.usedAt) return "used";
  if (invitation.revokedAt) return "cancelled";
  const expiry = new Date(invitation.expiresAt).getTime();
  return !Number.isFinite(expiry) ? "unavailable" : expiry <= Date.now() ? "expired" : "active";
}
function metadata(invitation) {
  return {
    id:invitation.id, accountType:invitation.accountType, createdAt:invitation.createdAt,
    expiresAt:invitation.expiresAt, usedAt:invitation.usedAt || null, revokedAt:invitation.revokedAt || null,
    email:invitation.email || "", handle:invitation.handle || "",
  };
}

// This component owns only its dedicated panel. Its one-time code never enters
// the public store, a URL, local storage, recent-history markup or a log.
export function mountInvitationAdmin(panel, hasAccess = () => isAdmin(useCurrentUser())) {
  if (!panel) return () => {};
  mountedPanels.get(panel)?.();
  const ownerId = useCurrentUser()?.id;
  let disposed = false, creating = false, loading = false, revoking = false, confirming = false, loadVersion = 0;
  let canManagePrivate = false;
  let invitations = [], shownInvitationId = null;
  const selected = new Set();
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
      <details data-invitation-target hidden>
        <summary>Invite a specific person</summary>
        <p class="muted">Set both fields to reserve this handle and link a private email when they create their profile.</p>
        <label>Public handle<input name="handle" data-invitation-handle pattern="[A-Za-z][A-Za-z0-9]{2,23}" maxlength="24" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
        <label>Private email<input name="email" data-invitation-email type="email" maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
      </details>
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
      <div data-invitation-revoke-tools hidden>
        <button class="btn btn-quiet btn-sm" type="button" data-invitation-revoke-start disabled>Cancel selected invitations</button>
        <div data-invitation-revoke-confirmation hidden>
          <p data-invitation-revoke-message></p>
          <button class="btn btn-teal btn-sm" type="button" data-invitation-revoke-confirm>Confirm cancellation</button>
          <button class="btn btn-quiet btn-sm" type="button" data-invitation-revoke-back>Keep invitations</button>
        </div>
        <p class="action-error" role="alert" data-invitation-revoke-error hidden></p>
        <p role="status" tabindex="-1" data-invitation-revoke-status></p>
      </div>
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
  const target = panel.querySelector("[data-invitation-target]");
  const email = panel.querySelector("[data-invitation-email]");
  const handle = panel.querySelector("[data-invitation-handle]");
  const revokeTools = panel.querySelector("[data-invitation-revoke-tools]");
  const revokeStart = panel.querySelector("[data-invitation-revoke-start]");
  const revokeConfirm = panel.querySelector("[data-invitation-revoke-confirm]");
  const revokeBack = panel.querySelector("[data-invitation-revoke-back]");
  const revokeConfirmation = panel.querySelector("[data-invitation-revoke-confirmation]");
  const revokeMessage = panel.querySelector("[data-invitation-revoke-message]");
  const revokeError = panel.querySelector("[data-invitation-revoke-error]");
  const revokeStatus = panel.querySelector("[data-invitation-revoke-status]");

  function clearCode() { code.value = ""; codeSection.hidden = true; shownInvitationId = null; copyStatus.textContent = ""; }
  function busy() {
    const saving = creating || revoking;
    create.disabled = saving || confirming; select.disabled = saving; refresh.disabled = saving || loading || confirming;
    email.disabled = saving || !canManagePrivate; handle.disabled = saving || !canManagePrivate;
    create.textContent = creating ? "Creating…" : "Create invitation";
    form.setAttribute("aria-busy", String(creating));
    loadStatus.hidden = !loading;
    target.hidden = !canManagePrivate;
    revokeTools.hidden = !canManagePrivate;
    revokeConfirmation.hidden = !confirming;
    revokeStart.hidden = confirming;
    revokeStart.disabled = saving || loading || selected.size === 0;
    revokeConfirm.disabled = revoking;
    revokeBack.disabled = revoking;
  }
  function renderList() {
    list.innerHTML = invitations.length ? `<table><caption class="sr-only">Recent invitation account types and usage status</caption><thead><tr>${canManagePrivate ? '<th scope="col">Select</th>' : ''}<th scope="col">Account type</th><th scope="col">Status</th><th scope="col">Created</th><th scope="col">Expires</th></tr></thead>
      <tbody>${invitations.map(invitation => {
        const status = invitationStatus(invitation);
        const contact = canManagePrivate && invitation.email ? `<small>@${escapeHtml(invitation.handle)} · ${escapeHtml(invitation.email)}</small>` : "";
        const checkbox = status === "active" ? `<label class="invitation-checkbox"><input type="checkbox" data-invitation-select="${escapeHtml(invitation.id)}"
          aria-label="Select ${escapeHtml(invitation.handle ? "@" + invitation.handle : typeLabel(invitation.accountType) + " invitation created " + dateLabel(invitation.createdAt))}" ${selected.has(invitation.id) ? "checked" : ""}></label>` : "";
        return `<tr>${canManagePrivate ? `<td>${checkbox}</td>` : ""}<td>${escapeHtml(typeLabel(invitation.accountType))}${contact}</td><td><span class="badge ${status === "active" ? "badge-ok" : ""}">${status[0].toUpperCase() + status.slice(1)}</span>${invitation.usedAt ? `<small>Used ${escapeHtml(dateLabel(invitation.usedAt))}</small>` : ""}</td><td>${escapeHtml(dateLabel(invitation.createdAt))}</td><td>${escapeHtml(dateLabel(invitation.expiresAt))}</td></tr>`;
      }).join("")}</tbody></table>` : '<p class="muted">No invitations have been created yet.</p>';
    const shown = shownInvitationId && invitations.find(invitation => invitation.id === shownInvitationId);
    if (shown && invitationStatus(shown) !== "active") clearCode();
  }
  async function loadInvitations() {
    if (!authorized() || loading || creating || revoking || confirming) return;
    const version = ++loadVersion;
    loading = true; loadError.hidden = true; busy();
    try {
      const result = await serverRequest(ENDPOINT);
      if (!authorized() || version !== loadVersion) return;
      if (!Array.isArray(result.invitations)) throw new Error("Missing invitation list");
      canManagePrivate = result.canManagePrivate === true;
      invitations = result.invitations.filter(invitation => invitation && typeof invitation.id === "string").map(metadata)
        .sort((a, b) => Number(invitationStatus(b) === "active") - Number(invitationStatus(a) === "active")
          || new Date(b.createdAt) - new Date(a.createdAt));
      selected.clear();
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
    if (!authorized() || creating || revoking || confirming) return;
    const accountType = select.value;
    if (!TYPES.has(accountType)) { createError.textContent = "Choose Personal profile or Publisher."; createError.hidden = false; return; }
    creating = true; createError.hidden = true; busy();
    try {
      const payload = { accountType };
      if (canManagePrivate && (email.value.trim() || handle.value.trim())) {
        payload.email = email.value.trim();
        payload.handle = handle.value.trim();
      }
      const result = await serverRequest(ENDPOINT, { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
      if (!authorized()) return;
      if (typeof result.code !== "string" || !result.code.trim() || typeof result.invitation?.id !== "string"
        || result.invitation.accountType !== accountType || typeof result.invitation.expiresAt !== "string"
        || invitationStatus(result.invitation) !== "active") throw new Error("Missing invitation receipt");
      const invitation = metadata(result.invitation);
      loadVersion++; loading = false;
      invitations = [invitation, ...invitations.filter(item => item.id !== invitation.id)];
      clearCode(); shownInvitationId = invitation.id; code.value = result.code; codeSection.hidden = false;
      expiry.textContent = `${typeLabel(invitation.accountType)} · Expires ${dateLabel(invitation.expiresAt)}`;
      email.value = ""; handle.value = "";
      renderList(); code.focus(); code.select();
    } catch (error) {
      if (!authorized()) return;
      createError.textContent = error?.status === 400 || error?.status === 403 ? error.message
        : "We couldn’t confirm a new invitation. Check Recent invitations before trying again. A code not returned here cannot be recovered.";
      createError.hidden = false;
    } finally { creating = false; if (authorized()) busy(); }
  });
  list.addEventListener("change", event => {
    const id = event.target?.dataset?.invitationSelect;
    if (!id || !authorized() || !canManagePrivate || revoking) return;
    if (event.target.checked) selected.add(id);
    else selected.delete(id);
    confirming = false; revokeError.hidden = true; revokeStatus.textContent = ""; busy();
  });
  revokeStart.addEventListener("click", () => {
    if (!authorized() || !canManagePrivate || revokeStart.disabled) return;
    confirming = true;
    revokeMessage.textContent = `Cancel ${selected.size === 1 ? "this invitation" : `these ${selected.size} invitations`}? The original codes will stop working.`;
    busy(); revokeConfirm.focus();
  });
  revokeBack.addEventListener("click", () => {
    if (!authorized() || revoking) return;
    confirming = false; busy(); revokeStart.focus();
  });
  revokeConfirm.addEventListener("click", async () => {
    if (!authorized() || !canManagePrivate || !confirming || revoking || !selected.size) return;
    const ids = [...selected];
    revoking = true; revokeError.hidden = true; busy();
    try {
      const result = await serverRequest(`${ENDPOINT}/revoke`, { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ ids }) });
      if (!authorized()) return;
      const rows = Array.isArray(result.invitations) ? result.invitations : [];
      if (rows.length !== ids.length || ids.some(id => !rows.some(row => row.id === id && row.revokedAt))) throw new Error("Missing cancellation receipt");
      const changed = new Map(rows.map(row => [row.id, metadata(row)]));
      invitations = invitations.map(row => changed.get(row.id) || row);
      selected.clear(); confirming = false; renderList();
      revokeStatus.textContent = ids.length === 1 ? "Invitation cancelled." : `${ids.length} invitations cancelled.`;
      revokeStatus.focus();
    } catch (error) {
      if (!authorized()) return;
      revokeError.textContent = error?.status === 400 || error?.status === 403 ? error.message
        : "We couldn’t confirm cancellation. Refresh Recent invitations to check which codes are still active.";
      revokeError.hidden = false;
      confirming = false;
    } finally { revoking = false; if (authorized()) busy(); }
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
