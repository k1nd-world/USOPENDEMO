import { getServerSession, serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";

const POLL_INTERVAL = 30_000;
let current = null;

function badgeState() {
  const session = getServerSession();
  if (current?.session !== session) {
    const priorUser = current?.session.user?.id;
    if (!session.authenticated || (priorUser && priorUser !== session.user?.id)) {
      paintAppBadge(0);
      try { globalThis.navigator?.serviceWorker?.controller?.postMessage({type:"clear-account-notifications"}); }
      catch { /* The service worker may have shut down between checks. */ }
    }
    current = {session, unread:0, requestedAt:0, revision:0, pending:false};
  }
  return current;
}

async function paintAppBadge(unread) {
  try {
    if (unread) await globalThis.navigator?.setAppBadge?.(Math.min(unread, 99));
    else await globalThis.navigator?.clearAppBadge?.();
  } catch {
    // Browser and OS badge support do not affect notifications inside the app.
  }
}

function paintBadge(state) {
  const link = document.querySelector("[data-notifications-link]");
  const count = link?.querySelector("[data-notifications-count]");
  if (!count) return;
  const unread = state.unread;
  count.hidden = unread === 0;
  count.textContent = unread > 99 ? "99+" : String(unread);
  link.setAttribute("aria-label", unread ? `Notifications, ${unread} unread` : "Notifications");
}

export function applyNotificationCount(session, unread) {
  const state = badgeState();
  if (state.session !== session || !Number.isSafeInteger(unread) || unread < 0) return;
  state.unread = unread;
  state.revision += 1;
  paintBadge(state);
  if (session.authenticated) void paintAppBadge(unread);
}

export async function refreshNotificationBadge() {
  const state = badgeState();
  paintBadge(state);
  if (!state.session.authenticated || !state.session.user?.personalProfile || state.pending || document.hidden ||
      Date.now() - state.requestedAt < POLL_INTERVAL) return;
  state.pending = true;
  state.requestedAt = Date.now();
  const revision = state.revision;
  try {
    const result = await serverRequest("/api/notifications/unread");
    if (state.revision === revision) applyNotificationCount(state.session, result.unread);
  } catch {
    // An interrupted badge refresh should never affect the page or its focus.
  } finally {
    state.pending = false;
  }
}

export function startNotificationBadge() {
  window.setInterval(refreshNotificationBadge, POLL_INTERVAL);
  window.addEventListener("focus", refreshNotificationBadge);
  document.addEventListener("visibilitychange", refreshNotificationBadge);
}
