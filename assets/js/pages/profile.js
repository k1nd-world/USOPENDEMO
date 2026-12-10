// assets/js/pages/profile.js

import {
  useCurrentUser, getState, canComment, canPublish, isAdmin, profilePath, isServerAuthenticated,
} from "../store.js?v=4.24.1.brand1";
import { createPersonalProfile, savePersonalProfile, serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo, fmtDate } from "../lib/util.js";
import { sealSvg, authorBadges, toast } from "../lib/ui.js";
import { isPublicExperience } from "../lib/publicExperience.js?v=4.24.1.brand1";
import { attachLiveSafetyGuard } from "../lib/liveGuard.js?v=4.24.1.brand1";
import { hasUnsupportedEmoji, UNSUPPORTED_EMOJI_MESSAGE } from "../lib/unsupportedEmoji.js";
import { PERSONAL_POSTING_PAUSED, PERSONAL_INVITATION_ACCESS } from "../lib/personalParticipation.js";
import { getOwnerAccess } from "../lib/ownerAccess.js";
import { mountProfilePhotoEditor } from "../lib/profilePhoto.js";
import { mountSignupPhoto, signupPhotoFields } from "../lib/signupPhoto.js";
import { conversationHref, visibleConversationComments } from "../lib/conversation.js";
import { returnToPublicActivity, signupSignInHref } from "../lib/recoveryNavigation.js";
import { navigate } from "../lib/router.js";
import { memberIcon } from "../lib/memberIcons.js";
import { openModal } from "../lib/modal.js";

const photoEditors = new WeakMap();
let profileNavigationVersion = 0;
let profileNavigationReady = false;
function watchProfileNavigation() {
  if (profileNavigationReady || typeof window === "undefined" || !window.addEventListener) return;
  profileNavigationReady = true;
  window.addEventListener("k1nd:navigate", () => { profileNavigationVersion++; });
}
function profileUrl() { return window.location.pathname + window.location.search + window.location.hash; }
function focusSavedProfile(userId, url, navigationVersion, originalForm) {
  requestAnimationFrame(() => {
    if (url !== profileUrl() || navigationVersion !== profileNavigationVersion || !isServerAuthenticated() || useCurrentUser().id !== userId) return;
    const main = document.getElementById("outlet");
    const profile = main?.querySelector("[data-member-profile-id]");
    if (!profile?.isConnected || profile.dataset.memberProfileId !== userId || !main.contains(profile)) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && !originalForm.contains(active)) return;
    profile.querySelector("[data-profile-edit-toggle]")?.focus();
  });
}

function userMetrics(userId, s) {
  const ev = s.moderationEvents.filter((m) => m.userId === userId);
  return {
    posts: s.posts.filter((p) => p.authorId === userId && p.moderationStatus !== "removed").length,
    comments: s.comments.filter((c) => c.authorId === userId && c.moderationStatus !== "removed").length,
    likesGiven: s.likes.filter((l) => l.userId === userId).length,
    clean: ev.filter((m) => m.eventType === "clean").length,
    warnings: ev.filter((m) => m.eventType === "warning").length,
    rewrites: ev.filter((m) => m.eventType === "rewrite_accepted").length,
    blocks: ev.filter((m) => m.eventType === "block").length,
    reportsMade: s.reports.filter((r) => r.reporterId === userId && /^r_/.test(r.id) && r.source !== "fixture").length,
  };
}

function trustRing(score, size = 108) {
  const r = (size - 14) / 2;
  const c = 2 * Math.PI * r;
  const off = c * (1 - Math.max(0, Math.min(100, score)) / 100);
  const cx = size / 2;
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-label="Trust score ${score}">
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="var(--line)" stroke-width="10"/>
    <circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="var(--teal)" stroke-width="10" stroke-linecap="round"
      stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}"
      transform="rotate(-90 ${cx} ${cx})"/>
    <text x="50%" y="47%" text-anchor="middle" font-family="var(--font-mono)" font-size="${size * 0.26}" font-weight="700" fill="var(--ink)">${score}</text>
    <text x="50%" y="63%" text-anchor="middle" font-size="10" fill="var(--muted)">/ 100</text>
  </svg>`;
}

function statusPill(status) {
  const map = {
    verified_adult: ["ok", "Verified Adult"],
    verified_u18: ["warn", "Verified U18"],
    pending: ["warn", "Needs manual review"],
    rejected: ["bad", "Rejected"],
    unverified: ["", "Unverified"],
  };
  const [cls, label] = map[status] || ["", status];
  return `<span class="status-pill ${cls}">${cls === "ok" ? sealSvg(14) : ""} ${label}</span>`;
}

function accessNote(user) {
  if (user.personalProfile) return canPublish(user) ? "You can also follow people and like posts." : PERSONAL_POSTING_PAUSED;
  if (isAdmin(user)) {
    const actions = [canPublish(user) ? "post" : "", canComment(user) ? "comment" : ""].filter(Boolean);
    return actions.length ? `This staff preview account can ${actions.join(", ")} and use the moderation workspace.` : "This staff preview account has browsing and moderation workspace access.";
  }
  if (canPublish(user) && canComment(user)) return "This preview account can post and comment. Identity checks are simulated.";
  if (canPublish(user)) return "This preview account can start posts. Commenting is not enabled for this account.";
  if (canComment(user)) return "This preview account can comment. Starting posts is limited to designated accounts.";
  return "This preview account can browse, follow people and like posts; posting and commenting are not enabled.";
}

function accountActivity(user) {
  return `<section class="info-card profile-account-activity" aria-labelledby="profile-account-activity-title" data-profile-account-activity>
    <h2 id="profile-account-activity-title">${user.personalProfile ? "Activity and safety" : "Submissions and appeals"}</h2>
    <div class="profile-account-links">
      <a class="profile-account-link" data-link href="/submissions" data-profile-submissions>${memberIcon("inbox")}<strong>My submissions</strong><span>Track posts and replies sent for review.</span></a>
      <a class="profile-account-link" data-link href="/appeals" data-profile-appeals>${memberIcon("security")}<strong>Appeal decisions</strong><span>Request a review or check an appeal.</span></a>
      ${user.personalProfile ? `<a class="profile-account-link" data-link href="/muted-profiles">${memberIcon("account")}<strong>Muted profiles</strong><span>Manage whose posts and replies you hide.</span></a>` : ""}
      ${user.personalProfile ? `<a class="profile-account-link" data-link href="/blocked-accounts">${memberIcon("block")}<strong>Blocked accounts</strong><span>Manage who can interact with you in Feed.</span></a>` : ""}
      ${user.personalProfile ? `<a class="profile-account-link" data-link href="/your-data">${memberIcon("security")}<strong>Your data</strong><span>Ask for a copy, correct information or request deletion.</span></a>` : ""}
    </div>
    ${user.personalProfile ? "" : `<div class="profile-account-tools"><a class="text-link" data-link href="/verify">Verification details</a>${isAdmin(user) ? '<a class="text-link" data-link href="/admin">Moderation workspace</a>' : ""}</div>`}
  </section>`;
}

function ownerTools(user) {
  if (!getOwnerAccess(user).eligible) return "";
  return `<section class="info-card profile-owner-card" aria-labelledby="profile-owner-title" data-profile-owner-tools>
    <div><span class="eyebrow">Site management</span><h2 id="profile-owner-title">Owner controls</h2>
      <p>Manage invitations, profile photos and the moderation queues.</p>
      <p class="profile-section-help">Unlock with your separate Owner password. You stay signed in with this personal profile.</p></div>
    <a class="btn btn-teal" data-link href="/owner" data-owner-controls-link>Open owner controls</a>
  </section>`;
}

function participationHome(user) {
  const publishing = canPublish(user);
  return `<section class="info-card profile-participation-home" aria-labelledby="profile-participation-title" ${publishing ? "data-profile-publishing" : "data-profile-member-access"}>
    <div><h2 id="profile-participation-title">${publishing ? "Publishing" : "Your access"}</h2>
      ${publishing ? `<p class="profile-capability" data-profile-publishing-capability>${user.personalProfile ? "Post and reply in the feed as" : "You can publish posts as"} @${escapeHtml(user.handle || user.id)}.</p>` : ""}
      <p class="profile-access-note" data-profile-access>${escapeHtml(accessNote(user))}</p></div>
    ${publishing ? '<a class="btn btn-teal" data-link href="/create" data-profile-create-post>Create a post</a>'
      : user.personalProfile ? '<a class="btn btn-ghost" data-link href="/feed">Browse the feed</a>' : ""}
  </section>`;
}

function participationMetrics(metrics, publicMode) {
  const values = [[metrics.posts, "Posts published"], [metrics.comments, "Comments made"], [metrics.likesGiven, "Likes given"], [metrics.reportsMade, "Reports made"]];
  if (!publicMode) values.push([metrics.clean, "Clean messages"], [metrics.warnings, "Warnings received"], [metrics.rewrites, "Safer rewrites accepted"], [metrics.blocks, "Hard-blocked attempts"]);
  const visible = publicMode ? values.filter(([count]) => count > 0) : values;
  if (!visible.length) return "";
  return `<section class="info-card profile-participation" data-profile-participation><h2>Participation</h2><div class="metric-grid">${visible.map(([count, label]) => `<div class="metric"><b>${count}</b><span>${label}</span></div>`).join("")}</div></section>`;
}

export function renderProfile(outlet) {
  photoEditors.get(outlet)?.(); photoEditors.delete(outlet);
  watchProfileNavigation();
  if (!isServerAuthenticated()) {
    const search = window.location.search;
    const resume = returnToPublicActivity(search);
    outlet.innerHTML = `<div class="profile-wrap member-profile-page signup-page member-entry">
      <header class="member-entry-head">
        <div class="member-entry-title"><h1 id="signup-page-title">Create a profile</h1>
          <a class="text-link" data-link href="${escapeHtml(signupSignInHref(search))}">Sign in</a></div>
        <p data-profile-access>Use your invitation to post, reply, like and follow.</p>
      </header>
      ${createProfileSection()}
      <div class="member-entry-return"><a class="text-link" data-link href="${escapeHtml(resume?.href || "/feed")}">${resume ? "Back to " + resume.label : "Browse the feed"}</a></div>
    </div>`;
    attachProfileEdit(outlet);
    return;
  }
  const user = useCurrentUser();
  const s = getState();
  const publicMode = isPublicExperience();
  const m = userMetrics(user.id, s);
  const lastV = [...s.verificationEvents].reverse().find((v) => v.userId === user.id);

  const myPosts = s.posts.filter((p) => p.authorId === user.id && p.moderationStatus !== "removed")
    .map((p) => ({ type: "Post", text: p.content, at: p.createdAt, postId: p.id }));
  const myComments = s.comments.filter((c) => c.authorId === user.id && c.moderationStatus !== "removed")
    .map((c) => ({ type: c.parentId ? "Reply" : "Comment", text: c.content, at: c.createdAt, postId: c.postId, replyId: c.id }));
  const activity = [...myPosts, ...myComments].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 6);

  outlet.innerHTML = `
    <div class="profile-wrap member-profile-page" data-member-profile-id="${escapeHtml(user.id)}">
      <section class="profile-header member-profile-card" aria-labelledby="member-profile-name" data-profile-summary>
        <img class="avatar avatar-lg" src="${escapeHtml(user.avatarUrl)}" alt="" data-profile-current-avatar>
        <div class="who">
          <h1 id="member-profile-name">${escapeHtml(user.displayName)}</h1>
          <span class="member-handle">@${escapeHtml(user.handle || user.id)}</span>
          ${user.bio ? `<p class="member-profile-bio" aria-label="Public bio">${escapeHtml(user.bio)}</p>` : user.personalProfile ? '<p class="member-profile-bio muted" aria-label="Public bio">Add a short bio to introduce yourself.</p>' : ""}
          <p class="member-profile-meta">Member since ${fmtDate(user.createdAt)}</p>
          ${publicMode ? "" : `<div class="row gap-8 wrap">${statusPill(user.verificationStatus)}${authorBadges(user)}<span class="badge">${escapeHtml(user.role)}</span></div>`}
          ${publicMode ? "" : `<div class="profile-demo-note">🔒 Demo verification status — no real identity is stored.</div>`}
        </div>
        <div class="member-profile-actions">
          ${user.personalProfile ? '<button class="btn btn-teal" type="button" data-profile-edit-toggle aria-expanded="false" aria-controls="profile-fields">Edit profile</button>' : ""}
          ${user.personalProfile || user.role === "admin" ? `<a class="profile-security-shortcut" data-link href="/account-security">${memberIcon("security")}<span>Account security</span></a>` : ""}
          <a class="btn btn-ghost" data-link href="${profilePath(user)}" data-public-profile-preview aria-describedby="profile-public-preview-help">${memberIcon("preview")}<span>Public profile</span></a>
          <span id="profile-public-preview-help" class="visually-hidden">See your name, bio and contributions as other people see them.</span>
          ${user.personalProfile ? '<p class="profile-public-preview-help" role="status" data-profile-photo-review-summary hidden></p>' : ""}
        </div>
      </section>

      ${user.personalProfile ? `<form class="info-card profile-edit-card profile-edit-form" id="profile-fields" data-profile-edit-form hidden>
          <h2>Edit profile</h2>
          <p class="muted">These details appear on your public K1ND.WORLD profile. Photo changes are saved separately for owner review below.</p>
          <div class="form-grid two-col">
            <label class="field"><span>Display name</span><input name="displayName" maxlength="40" required value="${escapeHtml(user.displayName)}"></label>
            <label class="field"><span>Public handle</span><input value="@${escapeHtml(user.handle || user.id)}" disabled aria-label="Public handle"></label>
          </div>
          <label class="field"><span>Bio</span><textarea name="bio" maxlength="180" rows="3" placeholder="Tell the community about yourself">${escapeHtml(user.bio || "")}</textarea><small><span data-bio-count>${(user.bio || "").length}</span>/180</small></label>
          <div class="form-grid two-col">
            <label class="field"><span>Location</span><input name="location" maxlength="50" value="${escapeHtml(user.location || "")}"></label>
            <label class="field"><span>Favourite sport</span><input name="favouriteSport" maxlength="30" value="${escapeHtml(user.favouriteSport || "")}"></label>
          </div>
          <div class="profile-edit-actions">
            <span class="muted">Profile text is checked before it is saved.</span>
            <button class="btn btn-teal" type="submit">Save profile</button>
          </div>
          <p class="form-error" role="alert" data-profile-error tabindex="-1" hidden></p>
          <section class="profile-photo-editor" data-profile-photo-panel aria-label="Profile photo"></section>
        </form>` : ""}

      <div class="member-profile-dashboard">
        ${ownerTools(user)}
        ${accountActivity(user)}
        <div class="profile-access-summary">
          ${participationHome(user)}
          ${user.personalProfile ? '<section class="profile-linked-email" aria-labelledby="profile-private-email-title"><h2 id="profile-private-email-title">Linked email</h2><p role="status" data-profile-private-email>Checking your account email…</p></section>' : ""}
        </div>
      </div>
      ${!user.personalProfile ? `<details class="profile-invitation-secondary"><summary>Create a personal profile with an invitation</summary>${createProfileSection(false)}</details>` : ""}

      ${publicMode ? "" : `<div class="profile-grid">
        <div class="info-card">
          <div class="card-eyebrow">Verification &amp; access</div>
          <div class="kvline"><span class="k">Status</span><span class="v">${prettyStatus(user.verificationStatus)}</span></div>
          <div class="kvline"><span class="k">Provider</span><span class="v">${lastV ? "Simulated" : "—"}</span></div>
          <div class="kvline"><span class="k">Reference</span><span class="v mono">${lastV ? escapeHtml(lastV.referenceId) : "—"}</span></div>
          <div class="kvline"><span class="k">Can comment</span><span class="v">${yn(canComment(user))}</span></div>
          <div class="kvline"><span class="k">Can publish posts</span><span class="v">${yn(canPublish(user))}</span></div>
          <div class="kvline"><span class="k">Admin access</span><span class="v">${yn(isAdmin(user))}</span></div>
        </div>

        <div class="info-card">
          <div class="card-eyebrow">Trust score</div>
          <div class="trust-block">
            ${trustRing(user.trustScore)}
            <div class="desc">Built from verified status and a clean participation history. Warnings and blocks lower it; constructive posting raises it.</div>
          </div>
        </div>
      </div>`}

      ${participationMetrics(m, publicMode)}

      ${activity.length || !publicMode ? `<section class="info-card profile-recent-activity">
        <h2>Recent contributions</h2>
        <div class="activity-list">
          ${activity.length
            ? activity.map((a) => {
              const visible = !a.replyId || visibleConversationComments(s, a.postId).some(comment => comment.id === a.replyId);
              return `
              <div class="activity-item">
                <div class="meta">${a.type} · ${timeAgo(a.at)} ago</div>
                <div class="txt">${visible ? `<a class="text-link" data-link href="${escapeHtml(conversationHref(a.postId, a))}">${escapeHtml(a.text)}</a>` : escapeHtml(a.text)}</div>
              </div>`;
            }).join("")
            : `<div class="activity-empty">${user.personalProfile ? "When you take part in the feed, your recent activity will appear here." : "No posts or comments yet. " + (canComment(user) ? "Join the conversation on the feed." : "Get verified to participate.")}</div>`}
        </div>
      </section>` : ""}
    </div>`;

  attachProfileEdit(outlet);
  if (user.personalProfile) {
    const version = profileNavigationVersion;
    const current = () => version === profileNavigationVersion && isServerAuthenticated() && useCurrentUser()?.id === user.id;
    const privateEmail = outlet.querySelector("[data-profile-private-email]");
    if (privateEmail) {
      serverRequest("/api/profile/private").then(({ email }) => {
        if (current() && privateEmail.isConnected) privateEmail.textContent = email || "No email is linked to this profile.";
      }).catch(() => {
        if (current() && privateEmail.isConnected) privateEmail.textContent = "The linked email is unavailable. Reload this page to try again.";
      });
    }
    photoEditors.set(outlet, mountProfilePhotoEditor(outlet.querySelector("[data-profile-photo-panel]"), {
      actor:user, isAllowed:current,
      onPublicPhoto:url => { if (current()) { const img = outlet.querySelector("[data-profile-current-avatar]"); if (img) img.src = url; } },
      onReviewStatus:review => {
        if (!current()) return;
        const summary = outlet.querySelector("[data-profile-photo-review-summary]");
        if (!summary) return;
        summary.hidden = !["pending", "rejected"].includes(review?.status);
        summary.textContent = review?.status === "pending" ? "Photo awaiting approval. Open Edit profile to see your private replacement."
          : "Your replacement photo wasn’t approved. Open Edit profile to choose another photo.";
      },
    }));
  }
}

function createProfileSection(includeAccess = true) {
  return `<section class="signup-card ${includeAccess ? "member-entry-body" : "info-card stack"}" aria-labelledby="${includeAccess ? "signup-page-title" : "signup-invitation-title"}">
    ${includeAccess ? "" : '<h2 id="signup-invitation-title">Start with your invitation</h2>'}
    <form class="profile-edit-form" data-create-personal>
      <label class="field"><span id="signup-invitation-label">Invitation code</span>
        <input name="invitation" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="64" pattern="\\s*(?:[A-Za-z0-9_]|-){32}\\s*" required aria-describedby="signup-invitation-help signup-invitation-error" aria-labelledby="signup-invitation-label">
        <small id="signup-invitation-help">Ask your host for a single-use profile code. Matchday passes are separate.</small>
      </label>
      <p class="form-error" id="signup-invitation-error" data-signup-invitation-error role="alert" hidden></p>
      ${includeAccess ? "" : `<p>${escapeHtml(PERSONAL_INVITATION_ACCESS)}</p>`}
      <div class="form-grid two-col">
        <label class="field"><span id="signup-handle-label">Public handle</span><input name="handle" autocomplete="username" aria-labelledby="signup-handle-label" aria-describedby="signup-handle-help" autocapitalize="none" spellcheck="false" pattern="[A-Za-z][A-Za-z0-9]{2,23}" maxlength="24" required><small id="signup-handle-help">3–24 letters and numbers, starting with a letter.</small></label>
        <label class="field"><span>Display name</span><input name="displayName" autocomplete="nickname" minlength="2" maxlength="40" required></label>
      </div>
      <label class="field"><span id="signup-password-label">Password</span><input name="password" type="password" autocomplete="new-password" aria-labelledby="signup-password-label" aria-describedby="signup-password-help" minlength="12" maxlength="128" required><small id="signup-password-help">At least 12 characters.</small></label>
      ${signupPhotoFields()}
      <p class="form-error" role="alert" data-profile-error tabindex="-1" hidden></p>
      <button class="btn btn-teal member-entry-submit" type="submit">Create my profile</button>
      <details class="profile-invitation-secondary"><summary>Add a bio (optional)</summary>
        <label class="field"><span>Public bio</span><textarea name="bio" maxlength="180" rows="3"></textarea><small>Leave out contact details.</small></label>
      </details>
    </form>
  </section>`;
}

function showSignupComplete(result, resume, url, navigationVersion) {
  const stillHere = () => url === profileUrl() && navigationVersion === profileNavigationVersion
    && isServerAuthenticated() && result.user.id === useCurrentUser().id;
  if (!result?.user?.id || !stillHere()) return;

  let destination = "/feed";
  const buttons = [{label:"Go to feed", class:"btn-teal"}];
  if (resume) buttons.push({
    label:`Continue to ${resume.label}`,
    onClick() { destination = resume.href; },
  });

  const waiting = result.avatarReview?.status === "pending";
  const close = openModal({
    title:"Profile setup complete",
    bodyHtml:`<div class="signup-complete-copy">
      <p>Your profile is set up and you’re signed in.</p>
      ${waiting ? "<p>Your profile photo is awaiting review. You can use the feed in the meantime.</p>" : ""}
    </div>`,
    buttons,
    onClose() {
      window.removeEventListener("k1nd:navigate", close);
      if (!stillHere()) return;
      // The fading dialog can still own focus when the next screen opens.
      const active = document.activeElement;
      if (active?.closest?.(".modal-dialog")?.querySelector(".signup-complete-copy")) active.blur();
      navigate(destination, true);
    },
  });
  window.addEventListener("k1nd:navigate", close, {once:true});
}

function attachProfileEdit(outlet) {
  outlet.querySelectorAll('[name="displayName"], [name="handle"], [name="bio"], [name="location"], [name="favouriteSport"]').forEach((field) => {
    attachLiveSafetyGuard(field, {emojiOnly:true});
  });
  const create = outlet.querySelector("[data-create-personal]");
  if (create) {
    const invitation = create.elements.namedItem("invitation");
    const invitationError = create.querySelector("[data-signup-invitation-error]");
    function showInvitationError(message, focus = false) {
      invitationError.hidden = !message;
      invitationError.textContent = message;
      if (message) invitation.setAttribute("aria-invalid", "true");
      else invitation.removeAttribute("aria-invalid");
      if (focus && create.isConnected) invitation.focus();
    }
    invitation.addEventListener("input", () => showInvitationError(""));
    invitation.addEventListener("invalid", () => showInvitationError(invitation.value.trim()
      ? "Enter the full 32-character code from your host."
      : "Enter the profile invitation code from your host."));
    const invalidInvitation = "This code is invalid, expired or already used. Ask your host for a new one.";
    const photo = mountSignupPhoto(create, () => showInvitationError(invitation.value.trim()
      ? invalidInvitation : "Enter the profile invitation code from your host.", true));
    photoEditors.set(outlet, photo.cleanup);
    create.addEventListener("submit", (event) => submitProfile(event, async (data) => {
      const url = profileUrl(), navigationVersion = profileNavigationVersion;
      const resume = returnToPublicActivity(window.location.search);
      showInvitationError("");
      const code = data.get("invitation").trim();
      const retryingPhoto = photo.needsInvitation();
      const selected = retryingPhoto ? await photo.prepareSelected() : photo.getPhoto();
      if (!selected) {
        if (!retryingPhoto) photo.showError("Add a profile photo to continue.", true);
        return;
      }
      photo.showError("");
      photo.setSaving(true);
      try {
        const result = await createPersonalProfile(code, data.get("handle"), data.get("password"), {
          displayName:data.get("displayName"), bio:data.get("bio"),
        }, selected).finally(() => photo.setSaving(false));
        showSignupComplete(result, resume, url, navigationVersion);
      } catch (problem) {
        if (problem.code === "signup_invitation") {
          if (invitation.value.trim() === code) showInvitationError(invalidInvitation, true);
          return;
        }
        if (problem.code === "signup_photo") { photo.showError(problem.message, true); return; }
        if (!problem.status) throw new Error("We couldn’t confirm signup. Try signing in with your new handle. If signup did not finish, you can retry here.");
        throw problem;
      }
    }));
    return;
  }
  const toggle = outlet.querySelector("[data-profile-edit-toggle]");
  const form = outlet.querySelector("[data-profile-edit-form]");
  if (!toggle || !form) return;

  toggle.addEventListener("click", () => {
    form.hidden = !form.hidden;
    toggle.setAttribute("aria-expanded", String(!form.hidden));
    toggle.textContent = form.hidden ? "Edit profile" : "Cancel editing";
    if (form.hidden) {
      form.reset();
      form.querySelector("[data-profile-error]").hidden = true;
      count.textContent = String(bio.value.length);
    } else {
      form.querySelector('[name="displayName"]')?.focus();
    }
  });

  const bio = form.querySelector('[name="bio"]');
  const count = form.querySelector("[data-bio-count]");
  bio?.addEventListener("input", () => { if (count) count.textContent = String(bio.value.length); });

  form.addEventListener("submit", (event) => submitProfile(event, async (data) => {
    const url = profileUrl(), navigationVersion = profileNavigationVersion, userId = useCurrentUser().id;
    await savePersonalProfile({
      displayName: data.get("displayName"),
      bio: data.get("bio"),
      location: data.get("location"),
      favouriteSport: data.get("favouriteSport"),
    });
    toast("Profile updated");
    focusSavedProfile(userId, url, navigationVersion, form);
  }));
}

async function submitProfile(event, save) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button[type=submit]");
  if (submit.disabled) return;
  const error = form.querySelector("[data-profile-error]");
  const data = new FormData(form);
  if (["displayName", "handle", "bio", "location", "favouriteSport"].some((key) => hasUnsupportedEmoji(data.get(key)))) {
    error.textContent = UNSUPPORTED_EMOJI_MESSAGE;
    error.hidden = false;
    error.focus();
    return;
  }
  submit.disabled = true;
  error.hidden = true;
  try {
    await save(data);
  } catch (problem) {
    if (form.isConnected) {
      error.textContent = problem.code === "unsupported_emoji" ? UNSUPPORTED_EMOJI_MESSAGE : problem.message || "Unable to save your profile.";
      error.hidden = false;
      error.focus();
    }
  } finally {
    submit.disabled = false;
  }
}

function yn(v) { return v ? `<span class="badge badge-ok">yes</span>` : `<span class="badge">no</span>`; }
function prettyStatus(s) {
  return { verified_adult: "Verified Adult", verified_u18: "Verified U18", pending: "Needs manual review", rejected: "Rejected", unverified: "Unverified" }[s] || s;
}
