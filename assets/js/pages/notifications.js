import { getServerSession, serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { conversationHref } from "../lib/conversation.js";
import { applyNotificationCount } from "../lib/notificationBadge.js";
import { deviceNotificationsHtml, mountDeviceNotifications } from "../lib/deviceNotifications.js";
import { escapeHtml, timeAgo } from "../lib/util.js";
import { closeNotifications } from "../lib/router.js";
import { privateCaseHref } from "../lib/privateCase.js";
import { memberIcon } from "../lib/memberIcons.js";

const MESSAGE = {
  mention:"mentioned you",
  comment:"commented on your post",
  reply:"replied to your comment",
};
const DECISIONS = {
  submission_approved:{type:"submission",message:kind => `Your ${kind} was approved and published.`},
  submission_declined:{type:"submission",message:kind => `Your ${kind} was not approved for publication.`},
  appeal_upheld:{type:"appeal",message:() => "Your appeal was reviewed. The original decision was upheld."},
  appeal_overturned:{type:"appeal",message:() => "Your appeal was reviewed. The original decision was overturned."},
  appeal_corrected:{type:"appeal",message:() => "Your appeal was reviewed. The decision category was corrected."},
};

function heading(authenticated) {
  return `<div class="notifications-heading">
    <div class="notifications-intro"><h1 id="notifications-title" tabindex="-1">Notifications</h1><p data-notifications-intro-text>${authenticated ? "Mentions, replies and review decisions appear here." : "Sign in to see mentions, replies and review decisions."}</p></div>
    <button class="btn btn-ghost notifications-close" type="button" aria-label="Close notifications" title="Close notifications" data-notifications-close>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
    </button>
    ${authenticated ? `<div class="notification-actions">
      <button class="notification-text-action" type="button" data-notifications-refresh aria-label="Refresh notifications">${memberIcon("refresh")}<span>Refresh</span></button>
      <button class="notification-text-action" type="button" data-notifications-read-all disabled>Mark all as read</button>
    </div>` : ""}
  </div>`;
}

function attachClose(section) {
  section.querySelector("[data-notifications-close]").addEventListener("click", closeNotifications);
}

function renderItem(item) {
  if (!Number.isSafeInteger(item.id) || item.id <= 0) return "";
  const avatarPending = item.kind === "avatar_pending" && item.caseType === "avatar";
  if (avatarPending && !/^[a-f0-9]{32}$/.test(item.caseId)) return "";
  const label = Object.hasOwn(MESSAGE, item.kind) ? MESSAGE[item.kind] : "joined a conversation";
  const decision = Object.hasOwn(DECISIONS,item.kind) ? DECISIONS[item.kind] : null;
  const kind = item.contentKind === "avatar" ? "profile photo"
    : ["post","comment","reply","reaction"].includes(item.contentKind) ? item.contentKind : "contribution";
  const safetyMessages = {safety_reported:"New safety report or complaint. Open Owner controls.",
    safety_held:`Your ${kind} is temporarily hidden while the safety team reviews it.`,
    safety_restored:`The safety team finished its review and restored your ${kind}.`,
    safety_removed:`The safety team reviewed and removed your ${kind}.`};
  const safetyNotice = item.caseType === "safety" && Object.hasOwn(safetyMessages, item.kind);
  const href = avatarPending ? "/owner?avatar=" + item.caseId : safetyNotice ? (item.kind === "safety_reported" ? "/owner?safety=" + encodeURIComponent(item.caseId) : "/safety#moderation-actions")
    : decision ? (decision.type === item.caseType && privateCaseHref(decision.type,item.caseId)) : conversationHref(item.postId, {replyId:item.replyId});
  if (!href) return "";
  const message = avatarPending ? `<b>${escapeHtml(item.actorName || "A member")}</b> has a profile photo waiting for review.`
    : safetyNotice ? escapeHtml(safetyMessages[item.kind]) : decision ? escapeHtml(decision.message(kind))
    : `<b>${escapeHtml(item.actorName)}</b> ${label}.`;
  const date = new Date(item.createdAt);
  const time = item.createdAt && Number.isFinite(date.getTime()) ? timeAgo(item.createdAt) : "";
  const icon = avatarPending ? "photo" : safetyNotice || decision ? "security" : item.kind === "mention" ? "mention" : "comment";
  return `<li><a class="notification-item${item.readAt ? "" : " notification-unread"}" href="${escapeHtml(href)}" data-notification-id="${item.id}">
    <span class="notification-glyph notification-glyph--${icon}">${memberIcon(icon)}</span>
    <span class="notification-copy"><span>${message}</span>
      <span class="notification-meta">${item.readAt ? "" : '<span class="visually-hidden">Unread</span>'}
      ${time ? `<time datetime="${escapeHtml(item.createdAt)}" title="${escapeHtml(date.toLocaleString())}">${escapeHtml(time)} ago</time>` : ""}
      </span>
    </span>
    <span class="notification-end" aria-hidden="true">${item.readAt ? memberIcon("arrow") : '<span class="notification-dot"></span>'}</span>
  </a></li>`;
}

function renderActivity(items) {
  const groups = {unread:[], read:[]};
  for (const item of items) {
    const row = renderItem(item);
    if (row) groups[item.readAt ? "read" : "unread"].push(row);
  }
  return [["Unread", groups.unread], ["Read", groups.read]].map(([label, rows]) => rows.length
    ? `<li class="notification-group"><h2>${label}</h2></li>${rows.join("")}` : "").join("");
}

export function renderNotifications(outlet) {
  const auth = getServerSession();
  if (!auth.authenticated) {
    outlet.innerHTML = `<section class="product-access-card notifications-page" aria-labelledby="notifications-title">${heading(false)}
      <a class="btn btn-teal" data-link href="/sign-in?next=notifications">Sign in</a></section>`;
    const section = outlet.querySelector(".notifications-page");
    attachClose(section); section.querySelector("h1").focus({preventScroll:true});
    return;
  }
  outlet.innerHTML = `<section class="notifications-page" aria-labelledby="notifications-title">
    ${heading(true)}
    <p role="status" data-notifications-status></p>
    <p role="alert" class="action-error" data-notifications-error hidden></p>
    <div data-notifications-results aria-busy="true">
      <div class="notification-empty" data-notifications-empty hidden>${memberIcon("bell")}<h2>You’re all caught up</h2><p>Mentions, replies and review decisions will appear here.</p></div>
      <ul class="notification-list" data-notifications-list aria-label="Recent notifications"></ul>
    </div>
    <button class="btn btn-ghost" type="button" data-notifications-more hidden>Load older notifications</button>
    ${auth.user?.personalProfile ? `<details class="notification-device-details">
      <summary>${memberIcon("bell")}<span>Device notifications</span>${memberIcon("down")}</summary>
      ${deviceNotificationsHtml()}
    </details>` : ""}
  </section>`;

  const section = outlet.querySelector(".notifications-page");
  attachClose(section);
  if (auth.user?.personalProfile) mountDeviceNotifications(section, auth);
  const list = section.querySelector("[data-notifications-list]");
  const results = section.querySelector("[data-notifications-results]");
  const empty = section.querySelector("[data-notifications-empty]");
  const intro = section.querySelector("[data-notifications-intro-text]");
  const status = section.querySelector("[data-notifications-status]");
  const error = section.querySelector("[data-notifications-error]");
  const refresh = section.querySelector("[data-notifications-refresh]");
  const readAll = section.querySelector("[data-notifications-read-all]");
  const older = section.querySelector("[data-notifications-more]");
  const active = () => section.isConnected && getServerSession() === auth;
  let items = [];
  let cursor = null;
  let unread = 0;
  let busy = false;

  function showError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  function syncControls() {
    refresh.disabled = busy;
    readAll.disabled = busy || !unread || !items.length;
    older.disabled = busy;
    older.hidden = !cursor;
    results.setAttribute("aria-busy", String(busy));
  }

  function updateView() {
    const activity = renderActivity(items);
    list.innerHTML = activity;
    empty.hidden = Boolean(activity);
    intro.hidden = !activity;
    syncControls();
  }

  async function load(before = null) {
    if (busy || !active()) return;
    busy = true;
    syncControls();
    showError();
    status.textContent = before ? "Loading older notifications…" : "Loading notifications…";
    try {
      const page = await serverRequest(before ? `/api/notifications?before=${before}` : "/api/notifications");
      if (!active()) return;
      const appended = before ? page.notifications : [];
      items = before ? [...items, ...appended] : page.notifications;
      cursor = page.nextCursor;
      unread = page.unread;
      applyNotificationCount(auth, unread);
      status.textContent = before && appended.length ? "Older notifications loaded." : "";
      updateView();
      if (before && appended.length) list.querySelector(`[data-notification-id="${appended[0].id}"]`)?.focus();
    } catch {
      if (active()) {
        status.textContent = "";
        showError("We couldn’t load your notifications. Try refreshing.");
      }
    } finally {
      if (active()) { busy = false; syncControls(); }
    }
  }

  function markRead(payload, signal) {
    return serverRequest("/api/notifications/read", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload), signal,
    });
  }

  refresh.addEventListener("click", () => load());
  older.addEventListener("click", () => load(cursor));
  readAll.addEventListener("click", async () => {
    if (busy || !items.length) return;
    busy = true;
    syncControls();
    showError();
    const through = items[0].id;
    let marked = false;
    try {
      const result = await markRead({through});
      if (!active()) return;
      unread = result.unread;
      items = items.map(item => item.id <= through ? {...item, readAt:item.readAt || result.readAt} : item);
      applyNotificationCount(auth, unread);
      status.textContent = unread ? "Earlier notifications marked as read. Refresh to see new notifications." : "Notifications marked as read.";
      updateView();
      marked = true;
    } catch {
      if (active()) showError("We couldn’t mark your notifications as read. Try again.");
    } finally {
      if (active()) {
        busy = false;
        syncControls();
        (marked ? refresh : readAll).focus();
      }
    }
  });
  list.addEventListener("click", async (event) => {
    const link = event.target.closest("[data-notification-id]");
    if (!link || !link.classList.contains("notification-unread") || event.defaultPrevented ||
        event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const href = link.getAttribute("href");
    try {
      const result = await markRead({id:Number(link.dataset.notificationId)}, AbortSignal.timeout?.(2000));
      if (active()) applyNotificationCount(auth, result.unread);
    } catch {
      // A read-status error shouldn't keep a member out of the conversation.
    } finally {
      // Reload the feed snapshot so a newly posted reply is available even
      // when it arrived after this tab was opened.
      if (active()) window.location.assign(href);
    }
  });
  section.querySelector("h1").focus({preventScroll:true});
  void load();
}
