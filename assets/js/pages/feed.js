// assets/js/pages/feed.js

import {
  useCurrentUser, getState, getProfile, canComment, canPublish, isServerAuthenticated,
  addComment, hasLiked, getLikeCount, commitSocialSnapshot,
  isFollowing, profilePath, toggleRepost, getConversationEnvelope,
  appendServerFeedPosts, hydrateServerPlatform, hasConfirmedFeed, isProfileBlocked, isProfileHidden, isProfileMuted,
} from "../store.js?v=4.24.1.brand1";
import { timeAgo, escapeHtml } from "../lib/util.js";
import { heartIcon, commentIcon, flagIcon, authorBadges, toast } from "../lib/ui.js";
import { submitWithModeration } from "../lib/moderationFlow.js?v=4.24.1.brand1";
import { attachLiveSafetyGuard, getLiveGuardIncident } from "../lib/liveGuard.js?v=4.24.1.brand1";
import { openReportDialog, savedReportFor } from "../lib/reportDialog.js";
import { openTrustTrail } from "../lib/trustTrail.js?v=4.24.1.brand1";
import { navigate, render as renderRoute } from "../lib/router.js";
import { isPublicExperience } from "../lib/publicExperience.js?v=4.24.1.brand1";
import { conversationHref, conversationRequest, conversationSignInHref, safeConversationId, visibleConversationComments } from "../lib/conversation.js";
import { conversationShareButton, conversationShareStatusHtml, shareConversation } from "../lib/conversationShare.js";
import { feedWelcomeHtml, attachFeedWelcome } from "../lib/feedWelcome.js";
import { postDateHtml, showSocialError } from "../lib/socialPresentation.js";
import { hideReportedLink, isSafetyHiddenPost, isSafetyHiddenComment, visibleAvatarUrl } from "../lib/safetyVisibility.js";
import { attachMentionSuggestions, renderMentions } from "../lib/mentions.js";
import { attachPeopleDiscovery, peopleDiscoveryHtml } from "../lib/peopleDiscovery.js";
import { openPostPhoto, postPhotoHtml } from "../lib/postPhoto.js";
import { openPostActions, postActionsButton, postActionStatusHtml } from "../lib/postActions.js";
import { serverRequest, updateSocialPreference } from "../serverPlatform.js?v=4.24.1.brand1";
import { feedUpdatesHtml, mountFeedUpdates } from "../lib/feedUpdates.js";
import { canBlockProfile, confirmBlockProfile } from "../lib/memberBlocks.js";

const HQ_MATCHDAY_POST = "p_95283b4d6fb848c0ae5c4b3fea8989c1";
const HQ_AUTHOR = "member_k1ndworldhq";

// In-progress comment text, preserved across store-driven re-renders.
let commentDrafts = {};
let replyTargets = {};
let feedViewer;
let feedMode = "all";
let discoveryView = {open:null, query:""};
let communitySamplesOpen;
const openThreads = new Set();
let linkedConversationShown;
let conversationLookup;
let conversationNavigationReady = false;
let conversationFocusVersion = 0;
let pendingActionFocus = null;
let focusActionVersion = 0;
let stopFeedUpdates = () => {};

function focusUrl() {
  return window.location.pathname + window.location.search + window.location.hash;
}

// Only an explicit feed action requests restoration. Background refreshes and
// ordinary navigation never capture a focus target of their own.
function withFeedActionFocus(root, button, update, preferred = null, destinationUrl = focusUrl()) {
  if (!root?.isConnected || !button || !root.contains(button)) return update();
  const post = button.closest(".post");
  const snapshot = {
    version:++focusActionVersion, url:destinationUrl, viewerId:feedViewer, origin:button,
    postId:post?.id || null,
    postIds:[...root.querySelectorAll(".post")].map(item => item.id),
    control:preferred || { action:button.dataset.action, id:button.dataset.id, user:button.dataset.user, mode:button.dataset.mode },
  };
  pendingActionFocus = snapshot;
  try { return update(); }
  finally {
    // Failed/no-op actions may not redraw; do not leak their request into a
    // later unrelated store update.
    if (pendingActionFocus === snapshot) pendingActionFocus = null;
  }
}

function watchConversationNavigation() {
  if (conversationNavigationReady || !window.addEventListener) return;
  conversationNavigationReady = true;
  window.addEventListener("k1nd:navigate", (event) => {
    stopFeedUpdates();
    conversationLookup?.controller.abort();
    conversationLookup = null;
    linkedConversationShown = null;
    conversationFocusVersion++;
    if (pendingActionFocus?.url !== event.detail.url) {
      pendingActionFocus = null;
      focusActionVersion++;
    }
  });
}

function comparePostDates(a, b) {
  return String(b.sampleDisplayAt || b.createdAt || "").localeCompare(String(a.sampleDisplayAt || a.createdAt || ""))
    || b.id.localeCompare(a.id);
}

function visibleInFollowing(post, viewer) {
  return viewer && (post.authorId === viewer.id || isFollowing(viewer.id, post.authorId));
}

function pinnedMatchdayHtml(posts, viewer) {
  if (!hasConfirmedFeed(viewer?.id || null)) return "";
  const post = posts.find(item => item.id === HQ_MATCHDAY_POST);
  if (!(post?.authorId === HQ_AUTHOR && post.publicationId && post.moderationStatus === "clean")
      || post.sampleDisplayAt || isSafetyHiddenPost(post.id) || isProfileHidden(post.authorId)) return "";
  const author = getProfile(post.authorId);
  if (!author?.personalProfile || author.handle !== "k1ndworldhq" || !author.displayName) return "";
  return `<a class="feed-pinned-conversation" id="feed-pinned-conversation" data-feed-pin data-link href="${conversationHref(post.id)}">
    <img src="/assets/images/k1nd-icon-192.png" width="36" height="36" alt="">
    <span class="feed-pin-copy"><span>Pinned · ${escapeHtml(author.displayName)}</span><strong>Help shape our first Matchday</strong></span>
    <span class="feed-pin-arrow" aria-hidden="true">→</span>
  </a>`;
}

function addNewCards(root, payload, viewer, mode, request) {
  if ((payload.session?.user?.id || null) !== (viewer?.id || null)
      || !(payload.feedCursor === null || typeof payload.feedCursor === "string")
      || !["profiles", "posts", "comments"].every(key => Array.isArray(payload[key]))) {
    throw new Error("Feed update could not be confirmed.");
  }
  const feed = root.querySelector(".feed");
  const cards = new Map([...feed.children].filter(node => node.matches("article.post")).map(node => [node.id, node]));
  const headerBottom = document.querySelector(".product-topbar")?.getBoundingClientRect().bottom || 0;
  const anchor = feed.getBoundingClientRect().top < headerBottom &&
    [...feed.querySelectorAll("article.post")].find(node => node.getBoundingClientRect().bottom > headerBottom);
  const previousTop = anchor ? anchor.getBoundingClientRect().top : null;
  const added = appendServerFeedPosts(payload);
  const visible = added.filter(post => !post.sampleDisplayAt && !isSafetyHiddenPost(post.id) && !isProfileHidden(post.authorId)
    && (mode === "all" || visibleInFollowing(post, viewer)));
  const newIds = new Set(visible.map(post => post.id));
  if (!newIds.size) return { count:0, focusTarget:anchor || root.querySelector('[data-action="feed-mode"][aria-pressed="true"]') };
  const state = getState();
  if (mode === "all" && newIds.has(HQ_MATCHDAY_POST) && !root.querySelector("[data-feed-pin]")) {
    feed.insertAdjacentHTML("beforebegin", pinnedMatchdayHtml(visible, viewer));
  }
  const template = document.createElement("template");
  const ordered = state.posts.filter(post => newIds.has(post.id) || cards.has(`post-${post.id}`)).sort(comparePostDates).reverse();
  const sampleSection = feed.querySelector(".feed-samples");
  let next = sampleSection, firstAdded = null;
  for (const post of ordered) {
    if (newIds.has(post.id)) {
      template.innerHTML = renderPost(post, viewer, state, true, request, mode === "all");
      const card = template.content.firstElementChild;
      feed.insertBefore(card, next);
      attachCommentDrafts(card);
      firstAdded = card;
      next = card;
    } else {
      next = cards.get(`post-${post.id}`);
    }
  }
  if (mode === "all" && sampleSection?.open && !cards.size && communitySamplesOpen === undefined) {
    const readingSamples = (anchor && sampleSection.contains(anchor)) || sampleSection.contains(document.activeElement);
    if (readingSamples) communitySamplesOpen = true;
    else sampleSection.open = false;
  }
  feed.querySelector(":scope > .activity-empty")?.remove();
  if (anchor) window.scrollBy({top:anchor.getBoundingClientRect().top - previousTop, behavior:"instant"});
  return { count:newIds.size, focusTarget:anchor || firstAdded };
}

function conversationBackLink(request) {
  const profile = request.from && getProfile(request.from);
  if (!profile) return '<a class="conversation-back" data-link href="/feed">Back to feed</a>';
  const activity = request.tab === "replies" && request.replyId ? "reply-" + request.replyId : request.postId ? "post-" + request.postId : "";
  const href = profilePath(profile) + "?tab=" + request.tab + (activity ? "#activity-" + encodeURIComponent(activity) : "");
  return `<a class="conversation-back" data-link href="${escapeHtml(href)}" aria-label="Back to profile for ${escapeHtml(profile.displayName)}">Back to profile</a>`;
}

function focusLinkedConversation(outlet, targetId) {
  const url = focusUrl();
  if (linkedConversationShown === url) return;
  const target = document.getElementById(targetId);
  if (!target || !outlet.contains(target)) return;
  const version = conversationFocusVersion;
  requestAnimationFrame(() => {
    if (!target.isConnected || url !== focusUrl() || version !== conversationFocusVersion) return;
    const active = document.activeElement;
    linkedConversationShown = url;
    if (active && active !== document.body && active !== document.documentElement) return;
    target.scrollIntoView({ block: "start", behavior: "instant" });
    target.focus({ preventScroll: true });
  });
}

function lookUpConversation(request, viewerId) {
  const url = focusUrl();
  if (conversationLookup?.url === url && conversationLookup.viewerId === viewerId) return conversationLookup;
  conversationLookup?.controller.abort();
  const lookup = {url, viewerId, controller:new AbortController(), status:"loading"};
  conversationLookup = lookup;
  function current() {
    return conversationLookup === lookup && focusUrl() === url
      && (isServerAuthenticated() ? useCurrentUser().id : null) === viewerId;
  }
  void (async () => {
    try {
      // The existing snapshot includes the complete public feed. Synchronize
      // only this conversation so opening a link does not advance the feed cursor.
      const payload = await serverRequest("/api/platform/bootstrap", {signal:lookup.controller.signal});
      if (!current()) return;
      if (!payload.session || (payload.session.user?.id || null) !== viewerId
          || !["profiles", "posts", "comments"].every(key => Array.isArray(payload[key]))) {
        throw new Error("Conversation not confirmed.");
      }
      const state = getState();
      const id = request.postId;
      const post = payload.posts.find(item => item.id === id && item.moderationStatus !== "removed");
      const posts = state.posts.filter(item => item.id !== id);
      const comments = state.comments.filter(item => item.postId !== id);
      const profiles = new Map(payload.profiles.map(person => [person.id, person]));
      if (post) {
        posts.push(post);
        comments.push(...visibleConversationComments(payload, id, isProfileHidden));
      }
      lookup.status = "settled";
      rememberConversationBackFocus(lookup);
      hydrateServerPlatform({posts, comments, profiles:[...profiles.values()]});
    } catch (_) {
      if (!current()) return;
      lookup.status = "error";
      rememberConversationBackFocus(lookup);
      renderRoute();
    }
  })();
  return lookup;
}

function rememberConversationBackFocus(lookup) {
  const active = document.activeElement;
  lookup.restoreBackFocus = !!active?.matches?.(".conversation-back");
  if (active && active !== document.body && active !== document.documentElement) linkedConversationShown = lookup.url;
}

function renderFocusedConversation(outlet, request, state, viewer, publicMode) {
  const entry = state.posts.find(post => post.id === request.postId);
  const reported = isSafetyHiddenPost(request.postId) || isSafetyHiddenComment(request.replyId);
  const muted = isProfileMuted(entry?.authorId);
  const hidden = reported || isProfileHidden(entry?.authorId);
  const post = entry && entry.moderationStatus !== "removed"
    && !isSafetyHiddenPost(request.postId) && !isProfileHidden(entry.authorId) ? entry : null;
  const reply = post && request.replyId && visibleConversationComments(state, post.id, isProfileHidden).find(comment => comment.id === request.replyId);
  const missingReply = post && request.replyRequested && !reply;
  const needsLookup = !hidden && request.postId && entry?.moderationStatus !== "removed"
    && (!post || (missingReply && request.replyId));
  const lookup = needsLookup ? lookUpConversation(request, viewer?.id || null) : conversationLookup;
  const status = needsLookup && lookup?.status;
  const newVisit = linkedConversationShown !== focusUrl();
  if (newVisit && post) openThreads.add(post.id);
  const notice = status === "loading" ? '<section class="info-card conversation-notice" id="conversation-notice" role="status"><p>Loading conversation…</p></section>'
    : status === "error" ? `<section class="info-card conversation-notice" id="conversation-notice" tabindex="-1" role="status">
      <h2>Couldn’t load the ${post ? "reply" : "conversation"}</h2><p>Check your connection and try again.</p>
      <button type="button" class="btn btn-ghost" data-action="conversation-retry">Try again</button></section>`
    : !post || missingReply ? `<section class="info-card conversation-notice" id="conversation-notice" tabindex="-1" role="status">
      <h2>${post ? "Reply unavailable" : "Conversation unavailable"}</h2>
      <p>${reported ? "You reported this content. It is hidden from your view." : muted ? "This post is from a profile you muted." : post ? "This reply may have been removed. You can still read the conversation below." : "This post may have been removed or the link may be incorrect."}</p>
    </section>` : "";

  outlet.innerHTML = `
    <div class="feed-wrap ${publicMode ? "product-feed " : ""}conversation-view">
      ${conversationShareStatusHtml}
      ${postActionStatusHtml}
      <section class="product-timeline" aria-labelledby="conversation-title">
        <header class="conversation-header">
          ${conversationBackLink(request)}
          <h1 id="conversation-title">Conversation</h1>
        </header>
        ${notice}
        ${post ? renderPost(post, viewer, state, publicMode, request) : ""}
      </section>
    </div>`;
  const root = outlet.querySelector(".feed-wrap");
  attachHandlers(root, viewer);
  if (lookup?.restoreBackFocus) {
    lookup.restoreBackFocus = false;
    root?.querySelector(".conversation-back")?.focus({preventScroll:true});
  }
  if (restoreFeedActionFocus(outlet, viewer)) {
    linkedConversationShown = focusUrl();
  } else if (status !== "loading") {
    focusLinkedConversation(outlet, notice ? "conversation-notice" : reply ? `comment-${reply.id}` : `post-${post.id}`);
  }
}

function matchingControl(scope, control, exact = true) {
  if (!scope) return null;
  const selector = control.action === "comment-input" ? "[data-comment-input]" : "[data-action]";
  return [...scope.querySelectorAll(selector)].find(item => !item.disabled
    && (control.action === "comment-input" || item.dataset.action === control.action)
    && (!exact || ["id", "user", "mode"].every(key => control[key] === undefined || item.dataset[key] === control[key]))
    && item.getClientRects().length) || null;
}

function restoreFeedActionFocus(outlet, viewer) {
  const snapshot = pendingActionFocus;
  if (!snapshot) return false;
  pendingActionFocus = null;
  if (snapshot.url !== focusUrl() || snapshot.viewerId !== viewer?.id) return false;
  requestAnimationFrame(() => {
    if (!outlet.isConnected || snapshot.version !== focusActionVersion || snapshot.url !== focusUrl()
      || snapshot.viewerId !== (isServerAuthenticated() ? useCurrentUser().id : undefined)) return;
    const root = outlet.querySelector(".feed-wrap");
    if (!root) return;
    const posts = [...root.querySelectorAll(".post")].filter(post => post.getClientRects().length);
    const samePost = posts.find(post => post.id === snapshot.postId);
    let target = matchingControl(snapshot.postId ? samePost : root, snapshot.control);
    if (!target && snapshot.postId) {
      // When unfollowing removes a Following item, continue with the next
      // surviving post, then the previous one, then the selected feed filter.
      const index = snapshot.postIds.indexOf(snapshot.postId);
      const nearby = [...snapshot.postIds.slice(index + 1), ...snapshot.postIds.slice(0, index).reverse()];
      const fallbackPost = samePost || nearby.map(id => posts.find(post => post.id === id)).find(Boolean);
      target = matchingControl(fallbackPost, snapshot.control, false)
        || fallbackPost?.querySelector("a[href], button:not([disabled]), textarea:not([disabled])");
    }
    target ||= root.querySelector('[data-action="feed-mode"][aria-pressed="true"]');
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && active !== snapshot.origin && active !== target) return;
    target?.focus({ preventScroll:true });
    if (snapshot.control.selection) target?.setSelectionRange?.(...snapshot.control.selection);
  });
  return true;
}

export function renderFeed(outlet) {
  stopFeedUpdates();
  watchConversationNavigation();
  const user = useCurrentUser();
  const s = getState();
  const publicMode = isPublicExperience();
  const signedIn = isServerAuthenticated();
  const viewer = signedIn ? user : null;
  if (feedViewer !== viewer?.id) {
    commentDrafts = {};
    replyTargets = {};
    discoveryView = {open:null, query:""};
    communitySamplesOpen = undefined;
    openThreads.clear();
    feedViewer = viewer?.id;
  }
  const request = conversationRequest(window.location.search);
  if (request.requested) {
    renderFocusedConversation(outlet, request, s, viewer, publicMode);
    return;
  }
  linkedConversationShown = null;
  const allPosts = [...s.posts].filter((p) => p.moderationStatus !== "removed" && !isSafetyHiddenPost(p.id) && !isProfileHidden(p.authorId))
    .sort((a, b) => (publicMode ? Number(Boolean(a.sampleDisplayAt)) - Number(Boolean(b.sampleDisplayAt)) : 0)
      || comparePostDates(a, b));
  const displayMode = feedMode;
  let posts = allPosts;
  if (displayMode === "following") {
    posts = allPosts.filter(post => visibleInFollowing(post, viewer));
  } else if (displayMode === "people") {
    posts = [];
  }
  const updatesAvailable = publicMode && s.feedCursor !== undefined
    && (displayMode === "all" || (displayMode === "following" && viewer));
  const communityPosts = publicMode ? posts.filter((post) => !post.sampleDisplayAt) : posts;
  const samplePosts = publicMode ? posts.filter((post) => post.sampleDisplayAt) : [];
  const renderCard = (post) => renderPost(post, viewer, s, publicMode, request,
    publicMode && displayMode === "all" && !post.sampleDisplayAt);
  const timelineCards = communityPosts.map(renderCard);
  const welcome = displayMode === "all" ? feedWelcomeHtml({signedIn, readingConversation:false}) : "";
  const welcomeAfterLead = publicMode && displayMode === "all" && timelineCards.length > 0;
  const sampleCards = samplePosts.map(renderCard).join("");
  const showSamples = communitySamplesOpen ?? !communityPosts.length;
  const discovery = displayMode === "all" ? null : {profiles:s.profiles.filter(person => !isProfileBlocked(person.id)), posts:allPosts, viewer, profilePath, isFollowing};

  outlet.innerHTML = `
    <div class="feed-wrap ${publicMode ? "product-feed feed-experience" : ""}">
      ${conversationShareStatusHtml}
      ${postActionStatusHtml}
      <section class="product-timeline" aria-labelledby="feed-title">
        <div class="page-head feed-page-head">
          <h1 id="feed-title">The feed<span class="feed-period" aria-hidden="true">.</span></h1>
          ${viewer && canPublish(viewer) ? '<a class="btn btn-teal feed-create" data-link href="/create">New post</a>' : ""}
        </div>
        <div class="feed-filter" role="group" aria-label="Feed filter">
          <button class="feed-filter-btn ${displayMode === "all" ? "active" : ""}" data-action="feed-mode" data-mode="all" aria-pressed="${displayMode === "all"}">Community</button>
          <button class="feed-filter-btn ${displayMode === "following" ? "active" : ""}" data-action="feed-mode" data-mode="following" aria-pressed="${displayMode === "following"}">Following</button>
          ${publicMode ? `<button class="feed-filter-btn ${displayMode === "people" ? "active" : ""}" data-action="feed-mode" data-mode="people" aria-pressed="${displayMode === "people"}">People</button>` : ""}
        </div>
        ${updatesAvailable ? feedUpdatesHtml() : ""}
        ${viewer && !viewer.personalProfile && !canComment(viewer) && displayMode === "all" ? observerBanner() : ""}
        ${welcomeAfterLead ? "" : welcome}
        ${displayMode === "following" && !viewer ? '<div class="activity-empty feed-empty"><b>See posts from people you follow</b><a class="btn btn-primary btn-sm" data-link href="/sign-in">Sign in to view Following</a></div>' : ""}
        ${discovery ? peopleDiscoveryHtml(discoveryView, discovery, !posts.length, displayMode === "people") : ""}
        ${publicMode && displayMode === "all" ? pinnedMatchdayHtml(communityPosts, viewer) : ""}
        <div class="feed">
          ${timelineCards[0] || ""}
          ${welcomeAfterLead ? welcome : ""}
          ${timelineCards.slice(1).join("")}
          ${samplePosts.length ? (displayMode === "all" ? `<details class="feed-samples" data-community-samples${showSamples ? " open" : ""}>
            <summary id="feed-samples-title">Sample conversations</summary>
            ${sampleCards}
          </details>` : `<section class="feed-samples" aria-labelledby="feed-samples-title">
            <h2 id="feed-samples-title">Sample conversations</h2>
            ${sampleCards}
          </section>`) : ""}
          ${!posts.length && !discovery ? '<p class="activity-empty">No posts yet.</p>' : ""}
        </div>
      </section>
      ${publicMode ? feedSidebar(signedIn, allPosts) : ""}
    </div>`;

  const root = outlet.querySelector(".feed-wrap");
  attachHandlers(root, viewer);
  attachFeedWelcome(root);
  const samples = root?.querySelector("[data-community-samples]");
  samples?.querySelector("summary")?.addEventListener("click", () => { communitySamplesOpen = !samples.open; });
  if (updatesAvailable) stopFeedUpdates = mountFeedUpdates(root, {
    checkForUpdates: signal => {
      const params = new URLSearchParams({ view: displayMode === "following" ? "following" : "community" });
      if (getState().feedCursor) params.set("after", getState().feedCursor);
      return serverRequest("/api/feed/updates?" + params, { signal });
    },
    loadUpdates: signal => serverRequest("/api/platform/bootstrap", { signal }),
    knownPost: id => getState().posts.some(post => post.id === id),
    applyUpdates: payload => addNewCards(root, payload, viewer, displayMode, request),
  });
  if (discovery) attachPeopleDiscovery(root?.querySelector("[data-people-discovery]"), discoveryView, discovery);
  restoreFeedActionFocus(outlet, viewer);
}

function feedSidebar(signedIn, posts) {
  const attributed = posts.filter(post => !isErasedContribution(post));
  const community = attributed.filter(post => !post.sampleDisplayAt);
  const people = [...new Set((community.length ? community : attributed).map(post => post.authorId))]
    .map(getProfile).filter(Boolean).slice(0, 3);
  return `
    <aside class="product-feed-aside" aria-label="Around K1ND.WORLD">
      <section class="product-match-card">
        <div class="product-match-visual" role="presentation"></div>
        <div class="product-match-copy">
          <span class="eyebrow">Matchday</span>
          <h2>Centre Court</h2>
          <p>Match conversations and tour scores.</p>
          <a class="btn btn-teal btn-sm" data-link href="/arena">Explore Matchday <span aria-hidden="true">↗</span></a>
        </div>
      </section>
      ${people.length ? `<section class="feed-people"><h2>${community.length ? "People posting" : "Sample profiles"}</h2>
        ${people.map(person => `<a data-link href="${profilePath(person)}">
          <img class="avatar" src="${escapeHtml(visibleAvatarUrl(person.avatarUrl || ""))}" alt="">
          <span><strong>${escapeHtml(person.displayName)}</strong><small>@${escapeHtml(person.handle || person.id)}</small></span>
        </a>`).join("")}</section>` : ""}

      <div class="product-feed-footer">
        <span>The sample accounts and match data are fictional.</span>
        ${signedIn ? "" : '<a data-link href="/sign-in">Sign in</a>'}
        <a data-link href="/about">Community standards</a>
        <a data-link href="/your-data">Your data</a>
      </div>
    </aside>`;
}

function observerBanner() {
  return `<div class="observer-banner product-join-banner">
    <span>This sample account has browsing access.</span>
    <a class="btn btn-primary btn-sm" data-link href="/verify">View verification details</a>
  </div>`;
}

function isErasedContribution(item) {
  return item.moderationStatus === "account_erased" || item.authorId === "u_erased_author";
}

function contributionAuthor(item) {
  return isErasedContribution(item) ? null : getProfile(item.authorId) || { displayName:"Unknown", avatarUrl:"" };
}

function authorAvatar(author, small = false) {
  const avatarClass = small ? "avatar avatar-sm" : "avatar";
  if (!author) return `<span class="avatar-link" aria-hidden="true"><span class="${avatarClass}"></span></span>`;
  return `<a class="avatar-link" data-link href="${profilePath(author)}" aria-label="View ${escapeHtml(author.displayName)}'s profile">
    <img class="${avatarClass}" src="${escapeHtml(visibleAvatarUrl(author.avatarUrl || ""))}" alt=""></a>`;
}

function authorName(author, className) {
  return author ? `<a class="${className} user-link" data-link href="${profilePath(author)}">${escapeHtml(author.displayName)}</a>`
    : `<span class="${className}">Deleted member</span>`;
}

function renderPost(p, viewer, s, publicMode, request, mediaFirst = false) {
  const a = contributionAuthor(p);
  const liked = !!viewer && hasLiked(viewer.id, p.id);
  const likeCount = getLikeCount(p.id);
  const comments = visibleConversationComments(s, p.id, isProfileHidden);
  const focused = request.postId === p.id;
  const photo = a ? postPhotoHtml(p) : "";
  const visibleProfiles = s.profiles.filter(profile => !isProfileBlocked(profile.id));
  const commentView = {user:viewer, publicMode, profiles:visibleProfiles, linkedReplyId:focused ? request.replyId : null, readOnly:!a};

  return `
    <article class="post" id="post-${escapeHtml(p.id)}" tabindex="-1">
      <header class="post-head">
        ${authorAvatar(a)}
        <div class="post-author-block">
          <div class="post-author-row">
            ${authorName(a, "post-author")}
            ${feedFollowButton(viewer, a, p.id)}
          </div>
          <div class="post-time post-metadata">
            ${a ? `<span>@${escapeHtml(a.handle || a.id)}</span>` : ""}
            ${postDateHtml(p.sampleDisplayAt || p.createdAt)}
            ${p.editedAt ? "<span>Edited</span>" : ""}
            ${a ? `<span>${escapeHtml(p.sport)}${p.sampleDisplayAt ? " · Sample post" : ""}</span>${authorBadges(a, { hideRole: publicMode })}` : ""}
          </div>
        </div>
        ${publicMode || !a ? "" : `<button class="trust-icon-btn" data-action="trust" data-type="post" data-id="${p.id}" title="Open K1ND.WORLD Trust Trail">🛡</button>`}
        ${a ? postActionsButton(p, viewer, !viewer || canComment(viewer) || canBlockProfile(viewer, a)) : ""}
        ${!a || (viewer?.id === p.authorId && p.publicationId) ? "" : reportControl(viewer, "post", p.id)}
      </header>

      ${mediaFirst ? photo : ""}
      <div class="post-body">${a ? renderMentions(p.content, visibleProfiles, profilePath) : "Post deleted"}</div>
      ${mediaFirst ? "" : photo}

      <div class="post-actions conversation-share-actions">
        ${a ? memberControl(viewer, "Like post", `act ${liked ? "act-on" : ""}`,
          `${heartIcon(liked)} <span>${likeCount}</span>`,
          `data-action="like" data-id="${escapeHtml(p.id)}" aria-pressed="${liked}"`, `${likeCount} likes`, p.id) : ""}
        <button type="button" class="act feed-thread-action" data-action="thread" data-id="${p.id}" aria-label="Comments, ${comments.length}" aria-controls="thread-${p.id}" aria-expanded="${openThreads.has(p.id)}">${commentIcon()} <span>Comments</span>${comments.length ? ` <span class="feed-thread-count">${comments.length}</span>` : ""}</button>
        ${conversationShareButton(p.id)}
      </div>
      <p class="form-error social-action-error" data-social-error role="alert" hidden></p>

      <div class="comments" id="thread-${p.id}" ${openThreads.has(p.id) ? "" : "hidden"}>
        ${focused ? `<h2 class="conversation-comments-heading">Comments</h2>${comments.length ? "" : '<p class="conversation-comments-empty">No comments yet.</p>'}` : ""}
        ${comments.filter((c) => !c.parentId).map((c) => renderComment(c, comments, commentView)).join("")}
        ${commentComposer(p, viewer, publicMode, request, comments)}
      </div>
    </article>`;
}

// A guest sees public totals. Account-specific controls lead to sign-in
// without reading or changing the observer fixture's reactions or follows.
function memberControl(viewer, label, className, content, attributes, count = "", postId = null) {
  const action = viewer ? label : "Sign in to " + label[0].toLowerCase() + label.slice(1);
  const name = escapeHtml(count ? action + ", " + count : action);
  const common = `class="${className}" aria-label="${name}" title="${escapeHtml(action)}"`;
  const context = conversationRequest(window.location.search);
  const signIn = postId && context.postId !== postId
    ? conversationSignInHref(`?post=${encodeURIComponent(postId)}`)
    : conversationSignInHref(window.location.search);
  return viewer ? `<button type="button" ${common} ${attributes}>${content}</button>`
    : `<a data-link href="${escapeHtml(signIn)}" ${common}>${content}</a>`;
}

function reportControl(viewer, type, id, postId = id) {
  if (!viewer) {
    const params = new URLSearchParams();
    if (safeConversationId(postId)) {
      params.set("post", postId);
      if (type === "comment" && safeConversationId(id)) params.set("reply", id);
    }
    const href = params.size ? `/safety?${params}` : "/safety";
    return `<a data-link href="${escapeHtml(href)}" class="icon-btn report-control" aria-label="Report ${type}" title="Report ${type}">${flagIcon()}</a>`;
  }
  const reported = savedReportFor(viewer.id, type, id);
  return memberControl(viewer, reported ? `Reported ${type}. View saved reason` : "Report " + type,
    "icon-btn report-control" + (reported ? " is-reported" : ""),
    flagIcon() + (reported ? '<span>Reported</span>' : ""),
    `data-action="report" data-type="${type}" data-id="${escapeHtml(id)}" aria-haspopup="dialog"${reported ? ' data-reported="true"' : ""}`);
}

function feedFollowButton(viewer, author, postId) {
  if (!author?.id || viewer?.id === author.id) return "";
  const following = !!viewer && isFollowing(viewer.id, author.id);
  const label = following ? `Following ${author.displayName}. Unfollow` : `Follow ${author.displayName}`;
  return memberControl(viewer, label, "follow-action follow-action--feed" + (following ? " is-following" : ""),
    following ? "Following" : "Follow",
    `data-action="follow" data-user="${escapeHtml(author.id)}" aria-pressed="${following}"`, "", postId);
}

function replyAction(comment, viewer) {
  if (isErasedContribution(comment) || !canComment(viewer, comment.postId, comment.id)) return "";
  return `<button class="reply-action" data-action="reply" data-id="${escapeHtml(comment.id)}" data-post="${escapeHtml(comment.postId)}" data-author="${escapeHtml(comment.authorId)}">Reply</button>`;
}

function renderComment(c, comments, context) {
  const {user, publicMode, profiles, linkedReplyId, readOnly} = context;
  const a = contributionAuthor(c);
  const replies = comments.filter(reply => reply.parentId === c.id);
  return `
    <div class="comment-thread" id="comment-${escapeHtml(c.id)}" tabindex="-1"${c.id === linkedReplyId ? " data-linked-reply" : ""}>
      <div class="comment">
        ${authorAvatar(a, true)}
        <div class="body">
          <div class="c-top">
            ${authorName(a, "c-name")}
            ${a ? authorBadges(a, { hideRole: publicMode }) : ""}
            <span class="c-time">· ${timeAgo(c.sampleDisplayAt || c.createdAt)} ago</span>
          </div>
          <div class="c-text">${a ? renderMentions(c.content, profiles, profilePath) : "Comment deleted"}</div>
          <div class="conversation-share-comment-actions">
            ${readOnly ? "" : replyAction(c, user)}
            ${conversationShareButton(c.postId, c.id, "comment")}
          </div>
        </div>
        ${publicMode || !a ? "" : `<button class="trust-icon-btn" data-action="trust" data-type="comment" data-id="${c.id}" title="Open K1ND.WORLD Trust Trail">🛡</button>`}
        ${a ? reportControl(user, "comment", c.id, c.postId) : ""}
      </div>
      ${replies.length ? `<div class="comment-replies">${replies.map((r) => renderReply(r, comments, context)).join("")}</div>` : ""}
    </div>`;
}

function renderReply(c, comments, context) {
  const {user, publicMode, profiles, linkedReplyId, readOnly} = context;
  const a = contributionAuthor(c);
  const replies = comments.filter(reply => reply.parentId === c.id);
  return `<div class="comment-reply-branch"><div class="comment reply-comment" id="comment-${escapeHtml(c.id)}" tabindex="-1"${c.id === linkedReplyId ? " data-linked-reply" : ""}>
    ${authorAvatar(a, true)}
    <div class="body"><div class="c-top">${authorName(a, "c-name")}${a ? authorBadges(a, { hideRole: publicMode }) : ""}<span class="c-time">· ${timeAgo(c.sampleDisplayAt || c.createdAt)} ago</span></div><div class="c-text">${a ? renderMentions(c.content, profiles, profilePath) : "Comment deleted"}</div>
      <div class="conversation-share-comment-actions">${readOnly ? "" : replyAction(c, user)}${conversationShareButton(c.postId, c.id)}</div>
    </div>
    ${publicMode || !a ? "" : `<button class="trust-icon-btn" data-action="trust" data-type="comment" data-id="${c.id}" title="Open K1ND.WORLD Trust Trail">🛡</button>`}
    ${a ? reportControl(user, "comment", c.id, c.postId) : ""}
  </div>${replies.length ? `<div class="comment-replies">${replies.map(reply => renderReply(reply, comments, context)).join("")}</div>` : ""}</div>`;
}

function commentComposer(p, user, publicMode, request, comments) {
  if (isErasedContribution(p)) {
    const saved = commentDrafts[p.id];
    return `<div class="locked-note"><div class="cc-input"><p>This conversation is read-only.</p>
      ${saved ? `<label class="field"><span>Copy your unsent draft</span><textarea data-comment-draft-copy rows="3" readonly>${escapeHtml(saved)}</textarea></label>` : ""}</div></div>`;
  }
  if (!canComment(user, p.id)) {
    if (user?.personalProfile) return `<div class="locked-note">${p.publicationId
      ? "Comments are unavailable on this post." : "This sample conversation is read-only."}</div>`;
    const signIn = conversationSignInHref(request.postId === p.id ? window.location.search : `?post=${encodeURIComponent(p.id)}`);
    return `<div class="locked-note"><a data-link href="${user ? "/verify" : escapeHtml(signIn)}">${user ? "View verification details" : "Sign in to comment"}</a></div>`;
  }
  const draft = escapeHtml(commentDrafts[p.id] || "");
  const replyTarget = replyTargets[p.id];
  const replyUnavailable = !!replyTarget && !comments.some(comment =>
    comment.id === replyTarget.commentId && !isErasedContribution(comment));
  const replyTo = replyTarget && getProfile(replyTarget.authorId);
  const envelope = getConversationEnvelope({ postId:p.id, parentId:replyTarget?.commentId, currentAuthorId:user.id });
  const contextLabel = replyTo?.isAthlete
    ? `Athlete reply · ${envelope.conversationHistory.length} recent turns assessed`
    : replyTo
      ? `Reply context · ${envelope.conversationHistory.length} recent turns assessed`
      : `Post + conversation context · ${envelope.conversationHistory.length} recent turns assessed`;
  return `
    ${replyUnavailable ? `<div class="replying-banner"><span>The reply target is unavailable. Your draft is still here.</span><button data-action="reply-cancel" data-id="${p.id}">Keep as comment</button></div>`
      : replyTo ? `<div class="replying-banner"><span>Replying to <b>@${escapeHtml(replyTo.handle || replyTo.id)}</b>${replyTo.isAthlete ? `<em>Player protection active</em>` : ""}</span><button data-action="reply-cancel" data-id="${p.id}" aria-label="Cancel reply">×</button></div>` : ""}
    <div class="comment-composer">
      <img class="avatar avatar-sm" src="${user.avatarUrl}" alt="">
      <div class="cc-input">
        <textarea data-comment-input data-id="${p.id}" rows="1" aria-label="${replyTo ? "Write a reply" : "Write a comment"}" placeholder="${replyTo ? "Write your reply…" : "Add a comment…"}">${draft}</textarea>
        <p class="form-error" role="alert" data-comment-error data-id="${p.id}" hidden></p>
        <div class="cc-row">
          <span class="cc-hint">${publicMode ? "Checked before it appears" : `🛡 ${escapeHtml(contextLabel)}`}</span>
          <button class="btn btn-teal btn-sm" data-action="comment" data-id="${p.id}"${replyUnavailable ? " disabled" : ""}>${replyTarget ? "Reply" : "Comment"}</button>
        </div>
      </div>
    </div>`;
}

function autoGrow(ta) { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; }

function attachCommentDrafts(root) {
  // Preserve drafts, auto-grow and stop hard-block content on the keystroke
  // that would complete it. The submit gate still re-checks everything.
  root.querySelectorAll("[data-comment-input]").forEach((ta) => {
    attachLiveSafetyGuard(ta, {
      onSafeInput: (value) => {
        commentDrafts[ta.dataset.id] = value;
        const error = root.querySelector(`[data-comment-error][data-id="${ta.dataset.id}"]`);
        if (error) { error.hidden = true; error.textContent = ""; }
        autoGrow(ta);
      },
    });
    attachMentionSuggestions(ta, () => getState().profiles.filter(person => !isProfileBlocked(person.id)));
    if (ta.value) autoGrow(ta);
  });
}

function attachHandlers(root, user) {
  if (!root) return;
  attachCommentDrafts(root);

  root.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const { action, id, type } = btn.dataset;
    if (action === "view-photo") { openPostPhoto(btn); return; }
    if (action === "share-conversation") { shareConversation(btn); return; }
    if (action === "conversation-retry") {
      conversationLookup = null;
      linkedConversationShown = null;
      renderRoute();
      return;
    }

    if (!["feed-mode", "thread"].includes(action)
        && !(action === "post-actions" && !user && !isServerAuthenticated())
        && (!user || !isServerAuthenticated() || useCurrentUser().id !== user.id)) return;

    if (action === "feed-mode") {
      withFeedActionFocus(root, btn, () => {
        const mode = btn.dataset.mode;
        feedMode = ["following", "people"].includes(mode) ? mode : "all";
        renderRoute();
      });
    } else if (action === "thread") {
      const thread = document.getElementById(btn.getAttribute("aria-controls"));
      if (!thread) return;
      const show = thread.hidden;
      thread.hidden = !show;
      btn.setAttribute("aria-expanded", String(show));
      if (show) openThreads.add(id);
      else openThreads.delete(id);
    } else if (action === "post-actions") {
      const { from, tab } = conversationRequest(window.location.search);
      const reposted = user && getState().reposts.some(row => row.userId === user.id && row.postId === id);
      const extraAction = !user || canComment(user) ? {
        label:user ? reposted ? "Remove repost" : "Repost on this device" : "Sign in to repost",
        onClick:() => {
          if (!user) return navigate(conversationSignInHref("?post=" + encodeURIComponent(id)));
          const result = withFeedActionFocus(root, btn, () => toggleRepost(user, id));
          toast(result.ok ? result.reposted ? "Repost saved on this device" : "Repost removed" : result.error || "Unable to repost");
        },
      } : null;
      const extras = extraAction ? [extraAction] : [];
      const post = getState().posts.find(item => item.id === id);
      const author = post && getProfile(post.authorId);
      if (canBlockProfile(user, author)) {
        const returnFocus = () => btn.isConnected ? btn : document.querySelector('[data-action="feed-mode"][aria-pressed="true"]');
        extras.push({label:"Block account", onClick:() => confirmBlockProfile(author, {
          returnFocus,
          onBlocked: () => {
            if (conversationRequest(window.location.search).requested) navigate("/feed");
            else returnFocus()?.focus({preventScroll:true});
          },
        })});
      }
      openPostActions(btn, from ? {from, tab} : undefined, extras);
    } else if (action === "follow" || action === "discover-follow" || action === "like") {
      if (action === "discover-follow") discoveryView.open = true;
      updateFeedSocial(root, btn, user, action === "like" ? "like" : "follow", action === "like" ? id : btn.dataset.user);
    } else if (action === "reply") {
      withFeedActionFocus(root, btn, () => {
        replyTargets[btn.dataset.post] = { commentId: id, authorId: btn.dataset.author };
        renderRoute();
      }, { action:"comment-input", id:btn.dataset.post });
    } else if (action === "reply-cancel") {
      withFeedActionFocus(root, btn, () => {
        delete replyTargets[id];
        renderRoute();
      }, { action:"comment-input", id });
    } else if (action === "comment") {
      submitComment(user, id, root);
    } else if (action === "trust") {
      const state = getState();
      const item = type === "post" ? state.posts.find((x) => x.id === id) : state.comments.find((x) => x.id === id);
      if (item) openTrustTrail(item, type);
    } else if (action === "report") {
      const state = getState();
      const item = (type === "post" ? state.posts : state.comments).find((row) => row.id === id);
      if (!item) { toast("This content is no longer available."); return; }
      const route = focusUrl();
      const matchingReport = () => [...document.querySelectorAll('[data-action="report"]')]
        .find((control) => control.dataset.type === type && control.dataset.id === id);
      const sameContext = () => isServerAuthenticated() && useCurrentUser().id === user.id && focusUrl() === route;
      const restoreReportFocus = () => {
        if (!sameContext()) return;
        const target = matchingReport() || document.querySelector('.conversation-back, .feed-filter-btn[aria-pressed="true"]');
        target?.focus({preventScroll:true});
      };
      openReportDialog({
        user, targetType:type, targetId:id, text:item.content,
        author:getProfile(item.authorId)?.displayName || "Community member",
        imageUrl:type === "post" ? item.imageUrl : undefined,
        imageAlt:type === "post" ? item.imageAlt : undefined,
        onClose:restoreReportFocus,
        onSaved:(_report, {dialogClosed} = {}) => {
          if (!sameContext()) return;
          const params = new URLSearchParams({post:type === "post" ? id : item.postId});
          if (type === "comment") params.set("reply", id);
          if (hideReportedLink("/feed?" + params)) {
            withFeedActionFocus(root, btn, renderRoute);
            if (dialogClosed) toast("Report sent. This content is hidden from your view.");
          }
          if (dialogClosed && document.activeElement === document.body) restoreReportFocus();
        },
      });
    }
  });
}

async function submitComment(user, postId, root) {
  const ta = root.querySelector(`[data-comment-input][data-id="${postId}"]`);
  const text = ta ? ta.value : commentDrafts[postId] || "";
  if (!text.trim()) return;

  const pendingParentId = replyTargets[postId]?.commentId || null;
  if (!canComment(user, postId, pendingParentId)) return;
  if (pendingParentId && !visibleConversationComments(getState(), postId, isProfileHidden).some(comment => comment.id === pendingParentId)) return;
  const moderationContext = getConversationEnvelope({ postId, parentId:pendingParentId, currentAuthorId:user.id });
  const submittedRoute = focusUrl(), submittedNavigation = conversationFocusVersion;
  const sameContext = () => isServerAuthenticated() && useCurrentUser().id === user.id
    && submittedRoute === focusUrl() && submittedNavigation === conversationFocusVersion;
  const activeRoot = () => root.isConnected ? root : document.getElementById("outlet")?.querySelector(".feed-wrap");
  await submitWithModeration({
    user, contentType: "comment", text, postId, parentId: pendingParentId,
    moderationContext,
    guardIncident: getLiveGuardIncident(ta),
    onActionError: (message) => {
      if (!sameContext()) return;
      const active = activeRoot(), input = active?.querySelector(`[data-comment-input][data-id="${postId}"]`);
      if (!input || input.value !== text) return;
      const error = active.querySelector(`[data-comment-error][data-id="${postId}"]`);
      if (error) { error.textContent = message; error.hidden = false; }
    },
    onPublish: (finalText, meta = {}) => {
      commentDrafts[postId] = "";
      const parentId = pendingParentId;
      delete replyTargets[postId];
      const publish = () => addComment(user, postId, finalText, meta.status || "clean", parentId, {
        intervention:meta.intervention,
        conversationContext:meta.conversationContext || moderationContext,
        serverReceipt:meta.serverReceipt,
      }); // emits → feed re-renders
      const submit = matchingControl(root, { action:"comment", id:postId });
      const saved = root.isConnected && [ta, submit].includes(document.activeElement)
        ? withFeedActionFocus(root, submit, publish, { action:"comment-input", id:postId }) : publish();
      if (!saved.ok) toast(saved.error || "The comment was not published");
    },
    onReviewSubmitted: (submission) => {
      if (!isServerAuthenticated() || useCurrentUser().id !== user.id) return;
      const sameDraft = (commentDrafts[postId] ?? ta?.value) === text
        && (replyTargets[postId]?.commentId || null) === pendingParentId;
      if (sameDraft) { commentDrafts[postId] = ""; delete replyTargets[postId]; }
      if (sameContext() && sameDraft) navigate(`/submissions?sent=${encodeURIComponent(submission.id)}`);
      else toast("Your contribution was received for review. Check My submissions for its status.");
    },
    onEditRequest: () => {
      if (!sameContext()) return;
      const t = activeRoot()?.querySelector(`[data-comment-input][data-id="${postId}"]`);
      if (t) { t.focus(); const v = t.value; t.value = ""; t.value = v; }
    },
  });
}

async function updateFeedSocial(root, button, user, kind, targetId) {
  if (button.dataset.pending) return;
  const active = !(kind === "like" ? hasLiked(user.id, targetId) : isFollowing(user.id, targetId));
  const discovery = button.dataset.action === "discover-follow";
  const scope = button.closest(discovery ? "[data-people-row]" : ".post");
  const route = focusUrl();
  showSocialError(scope, "");
  button.dataset.pending = "true";
  button.setAttribute("aria-busy", "true");
  try {
    const result = await updateSocialPreference(kind, targetId, active);
    if (focusUrl() !== route) {
      commitSocialSnapshot(result.social, user.id, false);
    } else if (root.isConnected && (document.activeElement === button || document.activeElement === document.body)) {
      withFeedActionFocus(root, button, () => commitSocialSnapshot(result.social, user.id));
    } else if (discovery && root.isConnected && document.activeElement?.matches?.("[data-people-search]") && root.contains(document.activeElement)) {
      const search = document.activeElement;
      withFeedActionFocus(root, search, () => commitSocialSnapshot(result.social, user.id),
        {action:"people-search", selection:[search.selectionStart, search.selectionEnd, search.selectionDirection]});
    } else {
      commitSocialSnapshot(result.social, user.id);
    }
  } catch (error) {
    if (root.isConnected) showSocialError(scope, error.message || "This change could not be saved. Try again.");
  } finally {
    delete button.dataset.pending;
    button.removeAttribute("aria-busy");
  }
}
