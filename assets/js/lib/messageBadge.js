import { getServerSession, serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { applyHomeScreenCount, observeBadgeAccount } from "./homeScreenBadge.js";

const INTERVAL_MS = 30_000;
let current;

function paint() {
  const link = document.querySelector("[data-messages-link]");
  const count = link?.querySelector("[data-messages-count]");
  if (!count) return;
  const unread = current?.unread || 0;
  count.hidden = !unread;
  count.textContent = unread > 99 ? "99+" : String(unread);
  link.setAttribute("aria-label", unread ? `Messages, ${unread} unread` : "Messages");
}

export async function refreshMessageBadge(force = false) {
  const session = getServerSession();
  if (current?.session !== session) {
    observeBadgeAccount(session);
    current = {session, unread:0, requestedAt:0, request:null};
  }
  const state = current;
  paint();
  if (!session.authenticated || !session.user?.personalProfile || document.hidden ||
      (!force && Date.now() - state.requestedAt < INTERVAL_MS)) return;
  if (state.request) {
    if (!force) return;
    state.request.abort();
  }
  const request = new AbortController();
  state.request = request;
  state.requestedAt = Date.now();
  try {
    const {unread} = await serverRequest("/api/messages/unread", {signal:request.signal});
    if (current === state && state.request === request && getServerSession() === session &&
        Number.isSafeInteger(unread) && unread >= 0) {
      state.unread = unread;
      paint();
      applyHomeScreenCount(session, "messages", unread);
    }
  } catch { /* The inbox remains usable if a badge refresh is interrupted. */ }
  finally {
    if (state.request === request) state.request = null;
  }
}

export function startMessageBadge() {
  const refresh = () => void refreshMessageBadge();
  window.setInterval(refresh, INTERVAL_MS);
  window.addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("k1nd:messages-activity", () => void refreshMessageBadge(true));
}
