import { getProfile, isServerAuthenticated, mutedProfileIds, profilePath, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { muteStatusHtml, profileMuteButton, updateProfileMute } from "../lib/memberMutes.js";
import { escapeHtml } from "../lib/util.js";

export function renderMutedProfiles(outlet) {
  if (!isServerAuthenticated() || !useCurrentUser().personalProfile) {
    outlet.innerHTML = `<section class="product-access-card">
      <h1>Muted profiles</h1>
      <p>Sign in with a personal profile to manage your muted profiles.</p>
      <a class="btn btn-teal" data-link href="/sign-in">Sign in</a>
    </section>`;
    return;
  }
  const profiles = mutedProfileIds().map(getProfile).filter(Boolean)
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  outlet.innerHTML = `<section class="product-access-card muted-profiles-page">
    <a class="text-link" data-link href="/profile">Back to My profile</a>
    <h1 tabindex="-1" data-mute-heading>Muted profiles</h1>
    <p>Muted profiles’ posts and replies are hidden for you in Feed, Following and profile activity. You won’t see their interaction alerts. Your list is private.</p>
    ${muteStatusHtml}
    <p class="form-error social-action-error" data-social-error role="alert" hidden></p>
    ${profiles.length ? `<ul class="muted-profile-list">${profiles.map(profile => `<li>
      <a class="text-link" data-link href="${escapeHtml(profilePath(profile))}">
        <strong>${escapeHtml(profile.displayName)}</strong> <span>@${escapeHtml(profile.handle || profile.id)}</span>
      </a>
      ${profileMuteButton(profile, true, "btn btn-ghost")}
    </li>`).join("")}</ul>` : `<p class="activity-empty">You haven’t muted anyone. Find “Mute profile” on someone’s profile.</p>`}
  </section>`;
  const root = outlet.querySelector(".muted-profiles-page");
  root.addEventListener("click", event => {
    const button = event.target.closest("[data-mute-profile]");
    const profile = button && getProfile(button.dataset.muteProfile);
    if (profile) updateProfileMute(root, button, profile);
  });
}
