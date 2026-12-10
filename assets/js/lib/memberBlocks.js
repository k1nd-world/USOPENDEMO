import { commitSocialSnapshot, hydrateServerPlatform } from "../store.js?v=4.24.1.brand1";
import { getServerSession, serverRequest, updateSocialPreference } from "../serverPlatform.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { applyNotificationCount } from "./notificationBadge.js";
import { toast } from "./ui.js";
import { escapeHtml } from "./util.js";

export function canBlockProfile(viewer, profile) {
  return Boolean(viewer?.personalProfile && profile?.id && viewer.id !== profile.id);
}

export async function saveProfileBlock(targetId, active) {
  const auth = getServerSession();
  if (!auth.authenticated || !auth.user?.personalProfile || auth.user.id === targetId) return null;
  const actor = auth.user.id;
  const { social } = await updateSocialPreference("block", targetId, active);
  if (getServerSession() !== auth) return null;
  if (social?.viewerId !== actor || !Array.isArray(social.blockedProfileIds)
      || social.blockedProfileIds.includes(targetId) !== active) {
    throw new Error("The server could not confirm this change.");
  }

  commitSocialSnapshot(social, actor, false);
  const [bootstrap, inbox] = await Promise.allSettled([
    serverRequest("/api/platform/bootstrap", {signal:globalThis.AbortSignal?.timeout?.(5000)}),
    serverRequest("/api/notifications/unread", {signal:globalThis.AbortSignal?.timeout?.(5000)}),
  ]);
  if (getServerSession() !== auth) return null;
  const payload = bootstrap.status === "fulfilled" ? bootstrap.value : null;
  const refreshed = payload?.session?.user?.id === actor && payload.social?.revision >= social.revision;
  if (refreshed) hydrateServerPlatform(payload);
  else commitSocialSnapshot(social, actor);
  if (inbox.status === "fulfilled") applyNotificationCount(auth, inbox.value.unread);
  window.dispatchEvent?.(new Event("k1nd:messages-activity"));
  return { refreshed };
}

export function confirmBlockProfile(profile, { returnFocus, onBlocked } = {}) {
  const auth = getServerSession();
  if (!auth.authenticated || !canBlockProfile(auth.user, profile)) return;
  const url = window.location.href;
  let open = true;
  const closeOnNavigation = () => close();
  const close = openModal({
    title: "Block account?",
    tone: "warn",
    returnFocus,
    onClose: () => {
      open = false;
      window.removeEventListener("k1nd:navigate", closeOnNavigation);
    },
    bodyHtml: `<p>While you’re both signed in, you and <strong>${escapeHtml(profile.displayName)}</strong> will no longer see each other’s profiles or Feed activity or be able to message each other. You’ll both stop following each other.</p>
      <p>You can undo this in My profile → Blocked accounts. Public content is still visible to guests.</p>
      <p class="form-error" data-block-error role="alert" hidden></p>`,
    buttons: [
      { label: "Cancel", class: "btn-teal" },
      { label: "Block account", class: "btn-danger", onClick: async button => {
        if (getServerSession() !== auth || window.location.href !== url) return;
        const error = button.closest('[role="dialog"]').querySelector("[data-block-error]");
        error.hidden = true;
        button.textContent = "Blocking…";
        try {
          const result = await saveProfileBlock(profile.id, true);
          if (!result || !open || window.location.href !== url) return;
          toast(profile.displayName + " blocked.");
          onBlocked?.();
        } catch {
          if (!open) return;
          error.textContent = "We couldn’t confirm the block. Try again.";
          error.hidden = false;
          return false;
        } finally {
          button.textContent = "Block account";
        }
      }},
    ],
  });
  window.addEventListener("k1nd:navigate", closeOnNavigation, {once:true});
}
