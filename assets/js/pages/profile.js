// assets/js/pages/profile.js

import {
  useCurrentUser, getState, canComment, canPublish, isAdmin, profilePath, isServerAuthenticated,
} from "../store.js?v=4.24.1.brand1";
import { createPersonalProfile, savePersonalProfile } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo, fmtDate } from "../lib/util.js";
import { sealSvg, authorBadges, toast } from "../lib/ui.js";
import { isPublicExperience } from "../lib/publicExperience.js?v=4.24.1.brand1";
import { attachLiveSafetyGuard } from "../lib/liveGuard.js?v=4.24.1.brand1";
import { hasUnsupportedEmoji, UNSUPPORTED_EMOJI_MESSAGE } from "../lib/unsupportedEmoji.js";

function userMetrics(userId, s) {
  const ev = s.moderationEvents.filter((m) => m.userId === userId);
  return {
    posts: s.posts.filter((p) => p.authorId === userId).length,
    comments: s.comments.filter((c) => c.authorId === userId).length,
    likesGiven: s.likes.filter((l) => l.userId === userId).length,
    clean: ev.filter((m) => m.eventType === "clean").length,
    warnings: ev.filter((m) => m.eventType === "warning").length,
    rewrites: ev.filter((m) => m.eventType === "rewrite_accepted").length,
    blocks: ev.filter((m) => m.eventType === "block").length,
    reportsMade: s.reports.filter((r) => r.reporterId === userId).length,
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

export function renderProfile(outlet) {
  if (!isServerAuthenticated()) {
    outlet.innerHTML = `<div class="profile-wrap"><div class="page-head"><div>
      <span class="eyebrow">Your account</span><h1>Create a profile</h1></div></div>
      <p>Already have a profile? <a class="text-link" data-link href="/sign-in?account=personal">Sign in with your handle</a>.</p>
      ${createProfileSection()}</div>`;
    attachProfileEdit(outlet);
    return;
  }
  const user = useCurrentUser();
  const s = getState();
  const publicMode = isPublicExperience();
  const m = userMetrics(user.id, s);
  const lastV = [...s.verificationEvents].reverse().find((v) => v.userId === user.id);

  const myPosts = s.posts.filter((p) => p.authorId === user.id).map((p) => ({ type: "Post", text: p.content, at: p.createdAt }));
  const myComments = s.comments.filter((c) => c.authorId === user.id).map((c) => ({ type: "Comment", text: c.content, at: c.createdAt }));
  const activity = [...myPosts, ...myComments].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 6);

  outlet.innerHTML = `
    <div class="profile-wrap">
      <div class="page-head"><span class="eyebrow">Your profile</span></div>

      <div class="profile-header member-profile-card">
        <img class="avatar avatar-lg" src="${user.avatarUrl}" alt="">
        <div class="who">
          <div class="row gap-8 wrap">${statusPill(user.verificationStatus)}</div>
          <h1>${escapeHtml(user.displayName)}</h1>
          <span class="member-handle">@${escapeHtml(user.handle || user.id)}</span>
          ${user.bio ? `<p>${escapeHtml(user.bio)}</p>` : ""}
          <div class="row gap-8 wrap">
            ${publicMode ? "" : authorBadges(user)}
            ${publicMode ? "" : `<span class="badge">${escapeHtml(user.role)}</span>`}
            <span class="badge">member since ${fmtDate(user.createdAt)}</span>
          </div>
          ${publicMode ? "" : `<div class="profile-demo-note">🔒 Demo verification status — no real identity is stored.</div>`}
        </div>
        <div class="row gap-8 wrap">
          ${user.personalProfile ? '<button class="btn btn-teal" type="button" data-profile-edit-toggle aria-expanded="false" aria-controls="profile-fields">Edit profile</button>' : ""}
          <a class="btn btn-ghost" data-link href="${profilePath(user)}">View public profile</a>
          ${user.personalProfile ? "" : `<a class="btn btn-ghost" data-link href="/verify">Manage verification</a>`}
          <a class="btn btn-ghost" data-link href="/appeals">Appeal decisions</a>
        </div>
      </div>

      ${user.personalProfile ? `<form class="info-card profile-edit-card profile-edit-form" id="profile-fields" data-profile-edit-form hidden>
          <h2>Edit profile</h2>
          <p class="muted">These details appear on your public K1ND.WORLD profile.</p>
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
          <p class="form-error" role="alert" data-profile-error hidden></p>
        </form>` : createProfileSection()}

      <div class="profile-grid ${publicMode ? "public-profile-mode" : ""}">
        <div class="info-card">
          <div class="card-eyebrow">${publicMode ? "Account access" : "Verification &amp; access"}</div>
          ${user.personalProfile ? '<p>You can browse the feed, follow people and like posts. Commenting and posting are limited to designated preview accounts.</p><a class="text-link" data-link href="/feed">Browse the feed</a>' : ""}
          <div class="kvline"><span class="k">Status</span><span class="v">${prettyStatus(user.verificationStatus)}</span></div>
          ${publicMode ? "" : `<div class="kvline"><span class="k">Provider</span><span class="v">${lastV ? "Simulated" : "—"}</span></div>`}
          ${publicMode ? "" : `<div class="kvline"><span class="k">Reference</span><span class="v mono">${lastV ? escapeHtml(lastV.referenceId) : "—"}</span></div>`}
          <div class="kvline"><span class="k">Can comment</span><span class="v">${yn(canComment(user))}</span></div>
          <div class="kvline"><span class="k">Can publish posts</span><span class="v">${yn(canPublish(user))}</span></div>
          ${publicMode ? "" : `<div class="kvline"><span class="k">Admin access</span><span class="v">${yn(isAdmin(user))}</span></div>`}
        </div>

        ${publicMode ? "" : `<div class="info-card">
          <div class="card-eyebrow">Trust score</div>
          <div class="trust-block">
            ${trustRing(user.trustScore)}
            <div class="desc">Built from verified status and a clean participation history. Warnings and blocks lower it; constructive posting raises it.</div>
          </div>
        </div>`}
      </div>

      <div class="info-card" style="margin-top:16px">
        <div class="card-eyebrow">Participation metrics</div>
        <div class="metric-grid">
          <div class="metric accent"><b>${m.posts}</b><span>Posts published</span></div>
          <div class="metric accent"><b>${m.comments}</b><span>Comments made</span></div>
          <div class="metric"><b>${m.likesGiven}</b><span>Likes given</span></div>
          ${publicMode ? "" : `<div class="metric"><b>${m.clean}</b><span>Clean messages</span></div>`}
          ${publicMode ? "" : `<div class="metric warnc"><b>${m.warnings}</b><span>Warnings received</span></div>`}
          ${publicMode ? "" : `<div class="metric accent"><b>${m.rewrites}</b><span>Safer rewrites accepted</span></div>`}
          ${publicMode ? "" : `<div class="metric blockc"><b>${m.blocks}</b><span>Hard-blocked attempts</span></div>`}
          <div class="metric"><b>${m.reportsMade}</b><span>Reports made</span></div>
        </div>
      </div>

      <div class="info-card" style="margin-top:16px">
        <div class="card-eyebrow">Recent activity</div>
        <p><a class="text-link" data-link href="/submissions">My submissions</a></p>
        <div class="activity-list">
          ${activity.length
            ? activity.map((a) => `
              <div class="activity-item">
                <div class="meta">${a.type} · ${timeAgo(a.at)} ago</div>
                <div class="txt">${escapeHtml(a.text)}</div>
              </div>`).join("")
            : `<div class="activity-empty">${user.personalProfile ? "Browse the feed to find people to follow and posts to like." : "No posts or comments yet. " + (canComment(user) ? "Join the conversation on the feed." : "Get verified to participate.")}</div>`}
        </div>
      </div>
    </div>`;

  attachProfileEdit(outlet);
}

function createProfileSection() {
  return `<section class="info-card stack">
    <h2>Your invitation</h2>
    <p>With this invitation, you can browse the feed, follow people and like posts. Commenting and posting are limited to designated preview accounts.</p>
    <p>Enter the single-use code from your host and choose your own sign-in details. Your handle, display name and bio will be public.</p>
    <form class="profile-edit-form" data-create-personal>
      <label class="field"><span>Invitation code</span><input name="invitation" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="32" required></label>
      <div class="form-grid two-col">
        <label class="field"><span>Public handle</span><input name="handle" autocomplete="username" autocapitalize="none" spellcheck="false" pattern="[A-Za-z][A-Za-z0-9]{2,23}" maxlength="24" required><small>3–24 letters and numbers, starting with a letter.</small></label>
        <label class="field"><span>Display name</span><input name="displayName" minlength="2" maxlength="40" required></label>
      </div>
      <label class="field"><span>Bio (optional)</span><textarea name="bio" maxlength="180" rows="3"></textarea><small>Use a fictional profile for testing. Leave out contact details.</small></label>
      <label class="field"><span>Your new password</span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required><small>At least 12 characters.</small></label>
      <div><button class="btn btn-teal" type="submit">Create my profile</button></div>
      <p class="form-error" role="alert" data-profile-error hidden></p>
    </form>
  </section>`;
}

function attachProfileEdit(outlet) {
  outlet.querySelectorAll('[name="displayName"], [name="handle"], [name="bio"], [name="location"], [name="favouriteSport"]').forEach((field) => {
    attachLiveSafetyGuard(field, {emojiOnly:true});
  });
  const create = outlet.querySelector("[data-create-personal]");
  if (create) {
    create.addEventListener("submit", (event) => submitProfile(event, async (data) => {
      await createPersonalProfile(data.get("invitation").trim(), data.get("handle"), data.get("password"), {
        displayName:data.get("displayName"), bio:data.get("bio"),
      });
      toast("Your profile is ready. You can browse the feed.");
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
    await savePersonalProfile({
      displayName: data.get("displayName"),
      bio: data.get("bio"),
      location: data.get("location"),
      favouriteSport: data.get("favouriteSport"),
    });
    toast("Profile updated");
  }));
}

async function submitProfile(event, save) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button[type=submit]");
  const error = form.querySelector("[data-profile-error]");
  const data = new FormData(form);
  if (["displayName", "handle", "bio", "location", "favouriteSport"].some((key) => hasUnsupportedEmoji(data.get(key)))) {
    error.textContent = UNSUPPORTED_EMOJI_MESSAGE;
    error.hidden = false;
    return;
  }
  submit.disabled = true;
  error.hidden = true;
  try {
    await save(data);
  } catch (problem) {
    error.textContent = problem.code === "unsupported_emoji" ? UNSUPPORTED_EMOJI_MESSAGE : problem.message || "Unable to save your profile.";
    error.hidden = false;
  } finally {
    submit.disabled = false;
  }
}

function yn(v) { return v ? `<span class="badge badge-ok">yes</span>` : `<span class="badge">no</span>`; }
function prettyStatus(s) {
  return { verified_adult: "Verified Adult", verified_u18: "Verified U18", pending: "Needs manual review", rejected: "Rejected", unverified: "Unverified" }[s] || s;
}
