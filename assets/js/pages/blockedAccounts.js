import { isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { saveProfileBlock } from "../lib/memberBlocks.js";
import { escapeHtml } from "../lib/util.js";

export function renderBlockedAccounts(outlet) {
  if (!isServerAuthenticated() || !useCurrentUser().personalProfile) {
    outlet.innerHTML = `<section class="product-access-card">
      <h1>Blocked accounts</h1>
      <p>Sign in with a personal profile to manage your blocked accounts.</p>
      <a class="btn btn-teal" data-link href="/sign-in?next=blocked-accounts">Sign in</a>
    </section>`;
    return;
  }

  const actor = useCurrentUser().id;
  outlet.innerHTML = `<section class="product-access-card muted-profiles-page" data-blocked-accounts>
    <a class="text-link" data-link href="/profile">Back to My profile</a>
    <h1 tabindex="-1" data-block-list-heading>Blocked accounts</h1>
    <p>This list is private. Unblocking an account won’t follow it again.</p>
    <p class="form-error" role="alert" data-block-list-error hidden></p>
    <p class="visually-hidden" role="status" data-block-list-status></p>
    <div data-block-list-content aria-busy="true"><p class="activity-empty">Loading blocked accounts…</p></div>
  </section>`;
  const root = outlet.querySelector("[data-blocked-accounts]");
  const content = root.querySelector("[data-block-list-content]");
  const error = root.querySelector("[data-block-list-error]");
  let accounts = [];

  function showAccounts() {
    content.innerHTML = accounts.length ? `<ul class="muted-profile-list">${accounts.map(account => {
      const name = account.displayName || "Unavailable account";
      return `<li><div class="blocked-account-name"><strong>${escapeHtml(name)}</strong>
        ${account.handle ? `<span> @${escapeHtml(account.handle)}</span>` : ""}</div>
        <button type="button" class="btn btn-ghost" aria-label="Unblock ${escapeHtml(name)}"
          data-unblock-profile="${escapeHtml(account.id)}">Unblock</button></li>`;
    }).join("")}</ul>` : '<p class="activity-empty">You haven’t blocked anyone.</p>';
  }

  async function loadAccounts() {
    error.hidden = true;
    content.setAttribute("aria-busy", "true");
    try {
      const result = await serverRequest("/api/profile/blocks");
      if (!root.isConnected || useCurrentUser().id !== actor) return;
      accounts = result.accounts;
      showAccounts();
    } catch {
      if (!root.isConnected) return;
      error.textContent = "We couldn’t load your blocked accounts.";
      error.hidden = false;
      content.innerHTML = '<button type="button" class="btn btn-ghost" data-block-list-retry>Try again</button>';
    } finally {
      content.removeAttribute("aria-busy");
    }
  }

  root.addEventListener("click", async event => {
    const retry = event.target.closest("[data-block-list-retry]");
    if (retry) {
      retry.disabled = true;
      await loadAccounts();
      if (!retry.isConnected && document.activeElement === document.body) root.querySelector("[data-block-list-heading]")?.focus();
      return;
    }
    const button = event.target.closest("[data-unblock-profile]");
    const index = button ? accounts.findIndex(account => account.id === button.dataset.unblockProfile) : -1;
    if (index < 0 || button.disabled) return;
    const account = accounts[index];
    const next = accounts[index + 1]?.id || accounts[index - 1]?.id;
    const focused = document.activeElement === button;
    const url = window.location.href;
    button.disabled = true;
    error.hidden = true;
    try {
      const result = await saveProfileBlock(account.id, false);
      if (!result || useCurrentUser().id !== actor || window.location.href !== url) return;
      if (root.isConnected) {
        accounts = accounts.filter(item => item.id !== account.id);
        showAccounts();
      }
      requestAnimationFrame(() => {
        if (window.location.href !== url || useCurrentUser().id !== actor) return;
        const section = outlet.isConnected ? outlet.querySelector("[data-blocked-accounts]") : document.querySelector("[data-blocked-accounts]");
        const status = section?.querySelector("[data-block-list-status]");
        if (status) status.textContent = `${account.displayName || "Account"} unblocked.`;
        if (!focused || document.activeElement !== document.body) return;
        const control = [...(section?.querySelectorAll("[data-unblock-profile]") || [])]
          .find(item => item.dataset.unblockProfile === next);
        (control || section?.querySelector("[data-block-list-heading]"))?.focus({preventScroll:true});
      });
    } catch {
      if (!root.isConnected) return;
      error.textContent = "We couldn’t confirm the unblock. Try again.";
      error.hidden = false;
    } finally {
      if (button.isConnected) {
        button.disabled = false;
        if (focused && document.activeElement === document.body) button.focus({preventScroll:true});
      }
    }
  });

  void loadAccounts();
}
