// assets/js/pages/publicProfile.js — shareable public profiles for every user.

import {
  useCurrentUser, getState, getProfile, getProfileByHandle, profilePath, isFollowing, getFollowerCount,
  getFollowingCount, getFollowers, getFollowing, hasLiked, getLikeCount, commitSocialSnapshot, isServerAuthenticated, isProfileMuted,
  isProfileBlocked, isProfileHidden,
} from "../store.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo, fmtDate, fmtCount } from "../lib/util.js";
import { authorBadges, heartIcon, commentIcon } from "../lib/ui.js";
import { navigate } from "../lib/router.js";
import { isPublicExperience } from "../lib/publicExperience.js?v=4.24.1.brand1";
import { conversationHref, visibleConversationComments } from "../lib/conversation.js";
import { isSafetyHiddenPost, publicAvatarVersion, visibleAvatarUrl } from "../lib/safetyVisibility.js";
import { conversationShareButton, conversationShareStatusHtml, shareConversation } from "../lib/conversationShare.js";
import { postDateHtml, profileSocialSignIn, showSocialError } from "../lib/socialPresentation.js";
import { renderMentions } from "../lib/mentions.js";
import { muteStatusHtml, profileMuteButton, updateProfileMute } from "../lib/memberMutes.js";
import { openPostPhoto, postPhotoHtml } from "../lib/postPhoto.js";
import { openPostActions, postActionsButton, postActionStatusHtml } from "../lib/postActions.js";
import { updateSocialPreference } from "../serverPlatform.js?v=4.24.1.brand1";
import { memberIcon } from "../lib/memberIcons.js";
import { canBlockProfile, confirmBlockProfile } from "../lib/memberBlocks.js";

const activeTabs = new Map();
const PROFILE_TABS = new Set(["posts", "replies", "about", "followers", "following"]);
let activityShown, activityNavigationReady = false, activityFocusVersion = 0;

function focusProfileActivity(outlet) {
  const key = window.location.pathname + window.location.search + window.location.hash;
  if (!activityNavigationReady && window.addEventListener) {
    activityNavigationReady = true;
    window.addEventListener("k1nd:navigate", () => { activityShown = null; activityFocusVersion++; });
  }
  let id;
  try { id = decodeURIComponent(window.location.hash.slice(1)); } catch (_) { return; }
  if (!/^activity-(post|reply)-[A-Za-z0-9_.-]{1,160}$/.test(id) || activityShown === key) return;
  const target = document.getElementById(id), version = activityFocusVersion;
  if (!target || !outlet.contains(target)) return;
  requestAnimationFrame(() => {
    if (!target.isConnected || version !== activityFocusVersion || key !== window.location.pathname + window.location.search + window.location.hash) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) { activityShown = key; return; }
    target.scrollIntoView({ block:"start" }); target.focus({ preventScroll:true });
    activityShown = key;
  });
}

export function renderPublicProfile(outlet, params = {}) {
  const profileKey = params.id;
  const state = getState();
  const profile = getProfile(profileKey) || getProfileByHandle(profileKey);
  const viewer = useCurrentUser();
  const publicMode = isPublicExperience();

  if (!profile || isProfileBlocked(profile.id)) {
    outlet.innerHTML = `
      <div class="card card-pad stack profile-not-found">
        <span class="eyebrow">Profile unavailable</span>
        <h1>We couldn't find that user</h1>
        <p class="muted">The profile may have been removed or the link may be incorrect.</p>
        <div><a class="btn btn-teal" data-link href="/feed">Return to the feed</a></div>
      </div>`;
    return;
  }

  const muted = isProfileMuted(profile.id);
  const posts = muted ? [] : state.posts
    .filter((post) => post.authorId === profile.id && post.moderationStatus !== "removed" && !isSafetyHiddenPost(post.id))
    .sort((a, b) => new Date(b.sampleDisplayAt || b.createdAt) - new Date(a.sampleDisplayAt || a.createdAt));
  const publicComments = muted ? [] : state.posts.flatMap(post => visibleConversationComments(state, post.id, isProfileHidden));
  const replies = publicComments
    .filter((comment) => comment.authorId === profile.id)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const requestedTab = new URLSearchParams(window.location.search).get("tab");
  const tab = PROFILE_TABS.has(requestedTab) ? requestedTab : activeTabs.get(profile.id) || "posts";
  const ownProfile = isServerAuthenticated() && viewer.id === profile.id;
  const canMute = isServerAuthenticated() && viewer.personalProfile && !ownProfile;
  const canBlock = isServerAuthenticated() && canBlockProfile(viewer, profile);
  const messageHandle = canBlock && profile.personalProfile && /^[a-z][a-z0-9]{2,23}$/.test(profile.handle) ? profile.handle : "";
  const avatar = visibleAvatarUrl(profile.avatarUrl);
  const avatarVersion = publicAvatarVersion(avatar);

  outlet.innerHTML = `
    <div class="public-profile-wrap" data-profile-id="${escapeHtml(profile.id)}">
      ${conversationShareStatusHtml}
      ${postActionStatusHtml}
      ${canMute ? muteStatusHtml : ""}
      <div class="public-profile-cover ${profile.isAthlete ? "athlete-cover-variant" : ""}"></div>
      <section class="public-profile-header">
        <img class="avatar public-profile-avatar" src="${escapeHtml(avatar)}" alt="">
        ${ownProfile ? '<div class="public-profile-actions"><a class="btn btn-ghost" data-link href="/profile">Manage my profile</a></div>' : `
        <details class="site-menu public-profile-options" data-site-menu>
          <summary aria-label="More profile options">${memberIcon("more")}</summary>
          <div class="site-menu-panel">
            <a class="site-menu-item" data-link href="/safety?profile=${encodeURIComponent(profile.handle || profile.id)}">${memberIcon("report")}<span>Report profile</span></a>
            ${avatarVersion ? `<a class="site-menu-item" data-link href="/safety?avatar=${avatarVersion}">${memberIcon("photo")}<span>Report profile photo</span></a>` : ""}
            ${canBlock ? `<button class="site-menu-item" type="button" data-block-profile>${memberIcon("block")}<span>Block account</span></button>` : ""}
          </div>
        </details>`}
        <div class="public-profile-name-row">
          <h1>${escapeHtml(profile.displayName)}</h1>
          ${ownProfile ? "" : followButton(viewer, profile, tab)}
          ${messageHandle ? `<a class="follow-action public-profile-message" data-link href="/messages?to=${encodeURIComponent(messageHandle)}" aria-label="Message ${escapeHtml(profile.displayName)}">${memberIcon("comment")}<span>Message</span></a>` : ""}
        </div>
        <div class="public-profile-handle"><span>@${escapeHtml(profile.handle || profile.id)}</span>${authorBadges(profile, { hideRole: publicMode })}</div>
        <p class="form-error social-action-error" data-social-error role="alert" hidden></p>
        ${profile.bio ? `<p class="public-profile-bio">${escapeHtml(profile.bio)}</p>` : ""}
        <div class="public-profile-meta">
          ${profile.location ? `<span>⌖ ${escapeHtml(profile.location)}</span>` : ""}
          ${profile.favouriteSport ? `<span>◉ ${escapeHtml(profile.favouriteSport)}</span>` : ""}
          <span>Joined ${fmtDate(profile.createdAt)}</span>
          ${!profile.personalProfile && publicMode ? '<span class="fictional-tag">Sample profile</span>' : ""}
          ${profile.isAthlete && !publicMode ? '<span class="fictional-tag">Fictional demo athlete</span>' : ""}
        </div>
        <div class="public-profile-counts">
          <button class="count-link" data-profile-tab="followers"><b data-follower-count>${fmtCount(getFollowerCount(profile.id))}</b> followers</button>
          <button class="count-link" data-profile-tab="following"><b>${fmtCount(getFollowingCount(profile.id))}</b> following</button>
          ${canMute ? profileMuteButton(profile, muted, "profile-mute-action") : ""}
        </div>
      </section>

      <nav class="profile-tabs" aria-label="Profile sections">
        ${tabButton("posts", "Posts", posts.length, tab)}
        ${tabButton("replies", "Replies", replies.length, tab)}
        ${tabButton("about", "About", null, tab)}
      </nav>

      <section class="public-profile-content" data-profile-content>
        ${renderTab(tab, profile, viewer, state, posts, replies, publicMode, muted)}
      </section>
    </div>`;

  attachProfileHandlers(outlet.querySelector(".public-profile-wrap"), profile, viewer);
  focusProfileActivity(outlet);
}

function tabButton(id, label, count, active) {
  return `<button class="profile-tab ${active === id ? "active" : ""}" data-profile-tab="${id}" aria-pressed="${active === id}">
    ${label}${count == null ? "" : ` <span>${count}</span>`}
  </button>`;
}

function followButton(viewer, profile, tab) {
  if (!isServerAuthenticated()) {
    return `<a class="follow-action follow-action--profile" data-link href="${escapeHtml(profileSocialSignIn(profilePath(profile), tab))}" aria-label="Sign in to follow ${escapeHtml(profile.displayName)}">Follow</a>`;
  }
  const following = isFollowing(viewer.id, profile.id);
  const label = escapeHtml(following ? `Following ${profile.displayName}. Unfollow` : `Follow ${profile.displayName}`);
  return `<button type="button" class="follow-action follow-action--profile${following ? " is-following" : ""}" data-follow-user="${escapeHtml(profile.id)}" aria-pressed="${following}" aria-label="${label}">${following ? "Following" : "Follow"}</button>`;
}

function renderTab(tab, profile, viewer, state, posts, replies, publicMode, muted) {
  if (muted && (tab === "posts" || tab === "replies")) {
    return emptyState("You muted this profile", "Their posts and replies are hidden for you.");
  }
  if (tab === "replies") return renderReplies(replies, state, profile);
  if (tab === "about") return renderAbout(profile, posts, replies, publicMode, muted);
  if (tab === "followers") return renderPeopleList("Followers", getFollowers(profile.id), publicMode);
  if (tab === "following") return renderPeopleList("Following", getFollowing(profile.id), publicMode);
  return renderPosts(posts, viewer, state, profile);
}

function renderPosts(posts, viewer, state, profile) {
  if (!posts.length) return emptyState("No posts yet", "This user hasn't published a post.");
  return `<div class="profile-post-list">${posts.map((post) => {
    const signedIn = isServerAuthenticated();
    const liked = signedIn && hasLiked(viewer.id, post.id);
    const likeCount = getLikeCount(post.id);
    const commentCount = visibleConversationComments(state, post.id, isProfileHidden).length;
    const href = conversationHref(post.id, { from:profile.id, tab:"posts" });
    return `<article class="post profile-post" id="activity-post-${escapeHtml(post.id)}" tabindex="-1">
      <header class="profile-post-head">
        <div class="post-time post-metadata">${postDateHtml(post.sampleDisplayAt || post.createdAt)}${post.editedAt ? "<span>Edited</span>" : ""}<a data-link href="${escapeHtml(href)}" aria-label="View this post and conversation">${escapeHtml(post.sport || "sport")}${post.sampleDisplayAt ? " · Sample post" : ""}</a></div>
        ${postActionsButton(post, signedIn ? viewer : null)}
      </header>
      <div class="post-body">${renderMentions(post.content, state.profiles, profilePath)}</div>
      ${postPhotoHtml(post)}
      <div class="post-actions conversation-share-actions">
        ${signedIn ? `<button type="button" class="act ${liked ? "act-on" : ""}" data-profile-like="${escapeHtml(post.id)}" aria-pressed="${liked}" aria-label="Like post, ${likeCount} likes">${heartIcon(liked)} <span>${likeCount}</span></button>`
          : `<a class="act" data-link href="${escapeHtml(profileSocialSignIn(profilePath(profile), "posts", post.id))}" aria-label="Sign in to like post, ${likeCount} likes">${heartIcon(false)} <span>${likeCount}</span></a>`}
        <a class="act" data-link href="${escapeHtml(href)}" aria-label="View conversation, ${commentCount} ${commentCount === 1 ? "comment" : "comments"}">${commentIcon()} <span>${commentCount}</span></a>
        ${conversationShareButton(post.id)}
      </div>
      <p class="form-error social-action-error" data-social-error role="alert" hidden></p>
    </article>`;
  }).join("")}</div>`;
}

function renderReplies(replies, state, profile) {
  if (!replies.length) return emptyState("No replies yet", "This user hasn't joined a public conversation.");
  return `<div class="profile-reply-list">${replies.map((reply) => {
    const post = state.posts.find((item) => item.id === reply.postId);
    const erasedPost = post?.moderationStatus === "account_erased";
    const postAuthor = post && !erasedPost ? getProfile(post.authorId) : null;
    return `<article class="profile-reply-card" id="activity-reply-${escapeHtml(reply.id)}" tabindex="-1">
      <div class="post-time">Replying on ${postAuthor ? `<a data-link href="${profilePath(postAuthor)}">${escapeHtml(postAuthor.displayName)}</a>` : "a post"} · ${timeAgo(reply.sampleDisplayAt || reply.createdAt)} ago</div>
      <div class="profile-reply-text">${renderMentions(reply.content, state.profiles, profilePath)}</div>
      ${post ? `<div class="quoted-post" data-feed-quote-post="${escapeHtml(post.id)}">${erasedPost ? "Post deleted" : renderMentions(post.content, state.profiles, profilePath)}</div>` : ""}
      <div class="conversation-share-profile-actions">
        <a class="text-link" data-link href="${escapeHtml(conversationHref(reply.postId, { replyId:reply.id, from:profile.id, tab:"replies" }))}">View conversation</a>
        ${conversationShareButton(reply.postId, reply.id)}
      </div>
    </article>`;
  }).join("")}</div>`;
}

function renderAbout(profile, posts, replies, publicMode, muted) {
  const likesReceived = posts.reduce((total, post) => total + getLikeCount(post.id), 0);
  return `<div class="profile-about-grid">
    <div class="info-card">
      <div class="card-eyebrow">About</div>
      <p>${escapeHtml(profile.bio || "K1ND.WORLD community member.")}</p>
      <div class="kvline"><span class="k">Public handle</span><span class="v">@${escapeHtml(profile.handle || profile.id)}</span></div>
      <div class="kvline"><span class="k">Favourite sport</span><span class="v">${escapeHtml(profile.favouriteSport || "Sport")}</span></div>
      <div class="kvline"><span class="k">Location</span><span class="v">${escapeHtml(profile.location || "Not shared")}</span></div>
    </div>
    ${muted ? "" : `<div class="info-card">
      <div class="card-eyebrow">Community activity</div>
      <div class="metric-grid compact-metrics">
        <div class="metric accent"><b>${posts.length}</b><span>Posts</span></div>
        <div class="metric"><b>${replies.length}</b><span>Replies</span></div>
        <div class="metric accent"><b>${likesReceived}</b><span>Likes received</span></div>
        <div class="metric"><b>${publicMode ? fmtCount(getFollowerCount(profile.id)) : profile.trustScore || 0}</b><span>${publicMode ? "Followers" : "Trust score"}</span></div>
      </div>
    </div>`}
  </div>`;
}

function renderPeopleList(title, people, publicMode) {
  return `<div class="people-panel">
    <div class="card-eyebrow">${title}</div>
    ${people.length ? people.map((person) => `
      <a class="person-row" data-link href="${profilePath(person)}">
        <img class="avatar" src="${escapeHtml(visibleAvatarUrl(person.avatarUrl))}" alt="">
        <span class="person-copy"><b>${escapeHtml(person.displayName)}</b><small>@${escapeHtml(person.handle || person.id)}</small></span>
        <span class="person-badges">${authorBadges(person, { hideRole: publicMode })}</span>
      </a>`).join("") : `<div class="activity-empty">No ${title.toLowerCase()} to show yet.</div>`}
  </div>`;
}

function emptyState(title, text) {
  return `<div class="activity-empty profile-empty"><b>${title}</b><span>${text}</span></div>`;
}

function attachProfileHandlers(root, profile, viewer) {
  if (!root) return;
  root.addEventListener("click", (event) => {
    const photo = event.target.closest('[data-action="view-photo"]');
    if (photo) { openPostPhoto(photo); return; }
    const share = event.target.closest('[data-action="share-conversation"]');
    if (share) { shareConversation(share); return; }
    const actions = event.target.closest('[data-action="post-actions"]');
    if (actions) { openPostActions(actions, {from:profile.id, tab:"posts"}); return; }

    const mute = event.target.closest("[data-mute-profile]");
    if (mute) {
      updateProfileMute(root, mute, profile);
      return;
    }
    const block = event.target.closest("[data-block-profile]");
    if (block) {
      const menu = block.closest("details");
      if (menu) menu.open = false;
      confirmBlockProfile(profile, {
        returnFocus: () => root.querySelector(".public-profile-options > summary"),
        onBlocked: () => navigate("/feed"),
      });
      return;
    }

    const follow = event.target.closest("[data-follow-user]");
    if (follow) {
      updateProfileSocial(root, follow, viewer, "follow", follow.dataset.followUser);
      return;
    }

    const like = event.target.closest("[data-profile-like]");
    if (like) {
      updateProfileSocial(root, like, viewer, "like", like.dataset.profileLike);
      return;
    }

    const tab = event.target.closest("[data-profile-tab]");
    if (tab) {
      activeTabs.set(profile.id, tab.dataset.profileTab);
      navigate(profilePath(profile) + "?tab=" + encodeURIComponent(tab.dataset.profileTab));
    }
  });
}

async function updateProfileSocial(root, button, viewer, kind, targetId) {
  if (button.dataset.pending || !isServerAuthenticated() || useCurrentUser().id !== viewer.id) return;
  const scope = button.closest(".post, .public-profile-header");
  const dataKey = kind === "like" ? "profileLike" : "followUser";
  const selector = kind === "like" ? "[data-profile-like]" : "[data-follow-user]";
  const active = !(kind === "like" ? hasLiked(viewer.id, targetId) : isFollowing(viewer.id, targetId));
  const url = window.location.href;
  showSocialError(scope, "");
  button.dataset.pending = "true";
  button.setAttribute("aria-busy", "true");
  try {
    const result = await updateSocialPreference(kind, targetId, active);
    const restore = root.isConnected && document.activeElement === button;
    commitSocialSnapshot(result.social, viewer.id, root.isConnected || window.location.href === url);
    if (restore) requestAnimationFrame(() => {
      if (window.location.href !== url || useCurrentUser().id !== viewer.id || document.activeElement !== document.body) return;
      const next = [...document.querySelectorAll(`.public-profile-wrap ${selector}`)].find(item => item.dataset[dataKey] === targetId);
      next?.focus({preventScroll:true});
    });
  } catch (error) {
    if (root.isConnected) showSocialError(scope, error.message || "This change could not be saved. Try again.");
  } finally {
    delete button.dataset.pending;
    button.removeAttribute("aria-busy");
  }
}
