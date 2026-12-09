import {
  commitSocialSnapshot, currentMuteRevision, hydrateServerPlatform, isProfileMuted,
} from "../store.js?v=4.24.1.brand1";
import { getServerSession, serverRequest, updateSocialPreference } from "../serverPlatform.js?v=4.24.1.brand1";
import { applyNotificationCount } from "./notificationBadge.js";
import { showSocialError } from "./socialPresentation.js";
import { escapeHtml } from "./util.js";

export const muteStatusHtml = '<p class="visually-hidden" data-mute-status role="status" aria-atomic="true"></p>';

export function profileMuteButton(profile, muted, classes) {
  const action = muted ? "Unmute" : "Mute";
  return `<button type="button" class="${classes}" data-mute-profile="${escapeHtml(profile.id)}"
    aria-label="${action} profile for ${escapeHtml(profile.displayName)}">${action} profile</button>`;
}

export async function updateProfileMute(root, button, profile) {
  const auth = getServerSession();
  if (!auth.authenticated || !auth.user?.personalProfile || auth.user.id === profile.id || button.dataset.pending) return;
  const muted = !isProfileMuted(profile.id);
  const url = window.location.href;
  const onPage = () => window.location.href === url && getServerSession() === auth;
  const controls = [...root.querySelectorAll("[data-mute-profile]")];
  const nearby = controls[controls.indexOf(button) + 1]?.dataset.muteProfile
    || controls[controls.indexOf(button) - 1]?.dataset.muteProfile;
  showSocialError(root, "");
  button.dataset.pending = "true";
  button.setAttribute("aria-busy", "true");
  try {
    const {social} = await updateSocialPreference("mute", profile.id, muted);
    if (getServerSession() !== auth) return;
    commitSocialSnapshot(social, auth.user.id, false);

    // A signed-in bootstrap omits muted activity. Fetch it again after unmuting.
    let restored = true;
    let payload;
    if (!muted) {
      try {
        payload = await serverRequest("/api/platform/bootstrap");
        restored = payload.session?.user?.id === auth.user.id && payload.social?.muteRevision === currentMuteRevision();
      } catch {
        restored = false;
      }
    }
    if (getServerSession() !== auth) return;
    const restoreFocus = root.isConnected && document.activeElement === button;
    if (payload && restored) hydrateServerPlatform(payload);
    else commitSocialSnapshot(social, auth.user.id);
    const revision = currentMuteRevision();
    void serverRequest("/api/notifications/unread").then(result => {
      if (getServerSession() === auth && revision === currentMuteRevision()) applyNotificationCount(auth, result.unread);
    }).catch(() => {});
    if (!onPage() || isProfileMuted(profile.id) !== muted) return;
    const announce = () => {
      if (!onPage() || revision !== currentMuteRevision()) return;
      const status = document.querySelector("[data-mute-status]");
      if (status) status.textContent = muted ? `${profile.displayName} muted.`
        : `${profile.displayName} unmuted.${restored ? "" : " Refresh the page to see their activity."}`;
      if (!restoreFocus || document.activeElement !== document.body) return;
      const buttons = [...document.querySelectorAll("[data-mute-profile]")];
      const next = buttons.find(item => item.dataset.muteProfile === profile.id)
        || buttons.find(item => item.dataset.muteProfile === nearby)
        || document.querySelector("[data-mute-heading]");
      next?.focus({preventScroll:true});
    };
    if (document.hidden) setTimeout(announce, 0);
    else requestAnimationFrame(announce);
  } catch (error) {
    if (root.isConnected && onPage()) showSocialError(root, error.message || "Couldn’t save your mute settings. Try again.");
  } finally {
    delete button.dataset.pending;
    button.removeAttribute("aria-busy");
  }
}
