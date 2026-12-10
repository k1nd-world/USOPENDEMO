import { getServerSession, serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { navigate } from "../lib/router.js";
import { closeModal, openModal } from "../lib/modal.js";
import { memberIcon } from "../lib/memberIcons.js";
import { confirmBlockProfile } from "../lib/memberBlocks.js";
import { CHAT_ID, messagesHref, messagesSelection, validMessageHandle } from "../lib/messageNavigation.js";
import { visibleAvatarUrl } from "../lib/safetyVisibility.js";
import { escapeHtml } from "../lib/util.js";

const MESSAGE_ID = /^dm_msg_[0-9a-f]{32}$/;
const LIMIT = 1000;
const RECHECK = 15000;
const REASONS = {
  "community-standards":"Breaks the community standards",
  "illegal":"May be illegal",
  "child-safety":"Could harm a child",
  "immediate-safety":"Immediate threat or safety concern",
};
let stopCurrent = () => {};

const validMessageId = value => typeof value === "string" && MESSAGE_ID.test(value);
const announceActivity = () => window.dispatchEvent(new Event("k1nd:messages-activity"));

function isDeletedPeer(peer) {
  return peer?.deleted === true || (peer?.id === "" && peer?.handle === "" && peer.displayName === "Deleted member");
}

function peerName(peer) {
  if (isDeletedPeer(peer)) return "Deleted member";
  return peer?.displayName || peer?.handle || "K1ND.WORLD member";
}

function avatar(peer) {
  const url = isDeletedPeer(peer) ? "" : visibleAvatarUrl(peer?.avatarUrl);
  const safe = typeof url === "string" && /^\/(?:api\/profile\/avatars\/[0-9a-f]{32}\.jpg|assets\/images\/[A-Za-z0-9_-]+\.(?:avif|webp|svg|png|jpg|jpeg))$/u.test(url);
  const initials = peerName(peer).trim().split(/\s+/u).slice(0, 2).map(word => Array.from(word)[0] || "").join("").toUpperCase();
  return `<span class="message-user-chip" aria-hidden="true">${safe ? `<img src="${escapeHtml(url)}" alt="">` : escapeHtml(initials)}</span>`;
}

function profileHref(peer) {
  return !isDeletedPeer(peer) && validMessageHandle(peer?.handle) ? "/user/" + encodeURIComponent(peer.handle) : null;
}

function post(body, signal) {
  return serverRequest("/api/messages", {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body), signal,
  });
}

function timestamp(value) {
  if (typeof value !== "string") return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return `<time datetime="${escapeHtml(value)}">${escapeHtml(date.toLocaleString(undefined, {dateStyle:"short", timeStyle:"short"}))}</time>`;
}

function line(item, position) {
  const unread = Number.isSafeInteger(item.unread) && item.unread > 0 ? item.unread : 0;
  const description = isDeletedPeer(item.peer) ? "Conversation closed"
    : item.status === "requested" ? (item.incoming ? "Message request" : "Request sent")
    : item.status === "closed" ? "Conversation closed"
    : item.status === "declined" ? "Request declined" : (item.preview || "Open conversation");
  return `<li><a class="message-inbox-row" data-link href="${messagesHref({chat:item.id})}"${position === item.id ? ' aria-current="page"' : ""}>
    ${avatar(item.peer)}
    <span class="message-row-person"><strong>${escapeHtml(peerName(item.peer))}</strong><small>${escapeHtml(description)}</small></span>
    ${unread ? `<span class="message-unread" aria-label="${unread} unread">${unread > 99 ? "99+" : unread}</span>` : ""}
  </a></li>`;
}

export function inboxHtml(conversations, position) {
  const valid = conversations.filter(thread => CHAT_ID.test(thread?.id));
  const requests = valid.filter(item => item.incoming && item.status === "requested");
  const other = valid.filter(item => !(item.incoming && item.status === "requested"));
  if (!valid.length) return '<p class="messages-empty">No messages yet. <a class="text-link" data-link href="/feed">Find someone in the community</a> to start a conversation.</p>';
  return `${requests.length ? `<h3>Requests</h3><ul class="messages-inbox-list">${requests.map(item => line(item, position)).join("")}</ul>` : ""}
    ${other.length ? `<h3>Conversations</h3><ul class="messages-inbox-list">${other.map(item => line(item, position)).join("")}</ul>` : ""}`;
}

const backLink = `<a class="message-back" data-link href="/messages" aria-label="Back to messages">${memberIcon("arrow")}</a>`;
const refreshButton = `<button class="messages-refresh" type="button" data-messages-refresh aria-label="Refresh messages">${memberIcon("refresh")}</button>`;

function threadHead(peer, thread) {
  const profile = profileHref(peer);
  const hasTools = !!thread && !!profile;
  const open = thread?.status === "open";
  const canClose = open || (thread?.status === "requested" && !thread.incoming);
  const action = typeof peer?.id === "string" && peer.id
    ? '<button type="button" data-message-action="block">Block account</button>'
    : `<a data-link href="${escapeHtml(profile)}">Block from profile</a>`;
  return `<header class="message-thread-head">
    ${backLink}${avatar(peer)}<div class="message-thread-person">
      <h2 tabindex="-1">${profile ? `<a data-link href="${escapeHtml(profile)}">${escapeHtml(peerName(peer))}</a>` : escapeHtml(peerName(peer))}</h2>
      ${profile ? `<p>@${escapeHtml(peer.handle)}</p>` : ""}
    </div>${refreshButton}
    ${hasTools ? `<details class="message-thread-tools"><summary aria-label="Conversation options">${memberIcon("more")}</summary>
      <div class="message-thread-show-tools">
        ${open ? '<button type="button" data-message-action="tone-settings">Tone checks</button>' : ""}
        ${canClose ? '<button type="button" data-message-action="close">' + (open ? 'Close conversation' : 'Withdraw request') + '</button>' : ""}
        ${action}
      </div></details>` : ""}
  </header>`;
}

function threadMessages(thread) {
  if (thread?.status === "requested" && thread.incoming) return "";
  if (!thread?.messages?.length) return "";
  const rows = thread.messages.filter(message => validMessageId(message?.id) &&
    (message.sender === "me" || (message.sender === "peer" && !isDeletedPeer(thread.peer))));
  if (!rows.length) return "";
  return `<ol class="message-log-list" aria-label="Conversation messages">${rows.map(message => `<li class="message-log-row${message.sender === "me" ? " is-sent" : ""}" data-message-row="${escapeHtml(message.id)}">
    <div class="message-bubble"><span class="visually-hidden">${message.sender === "me" ? "You: " : escapeHtml(peerName(thread.peer)) + ": "}</span>${escapeHtml(message.text)}</div>
    <span class="message-row-meta">${timestamp(message.createdAt)}
      ${message.sender === "peer" ? `<button type="button" class="message-report-icon" data-message-report="${escapeHtml(message.id)}" aria-label="Report this message" title="Report this message">${memberIcon("report")}</button>` : ""}
    </span></li>`).join("")}</ol>`;
}

function followGuidance(peer) {
  const profile = profileHref(peer);
  return `<p>You can message once you both follow each other.${profile ? ` <a class="text-link" data-link href="${escapeHtml(profile)}">Open profile</a>` : ""}</p>`;
}

function threadNotice(thread, target) {
  if (isDeletedPeer(thread?.peer)) return '<div class="message-request-card"><p>This conversation is closed. You can still read the messages you sent.</p></div>';
  if (!thread) return target?.canMessage === true ? "" : `<div class="message-request-card">${followGuidance(target)}</div>`;
  if (thread.status === "requested") return thread.incoming
    ? `<div class="message-request-card"><p>This person would like to message you. Accept to read their introduction and reply.</p>
        ${thread.canMessage === true ? "" : followGuidance(thread.peer)}<div class="message-inline-actions">
        ${thread.canMessage === true ? '<button type="button" class="btn btn-teal" data-message-action="accept">Accept</button>' : ""}
        <button type="button" class="btn btn-ghost" data-message-action="decline">Decline</button></div></div>`
    : `<div class="message-request-card"><p>Request sent. They can read your introduction once they accept.</p>${thread.canMessage === true ? "" : followGuidance(thread.peer)}</div>`;
  if (thread.status === "declined") return '<div class="message-request-card"><p>This message request has been declined.</p></div>';
  if (thread.status === "closed") return '<div class="message-request-card"><p>This conversation is closed.</p></div>';
  if (thread.canMessage !== true) return `<div class="message-request-card">${followGuidance(thread.peer)}</div>`;
  return "";
}

function composerHtml(request) {
  return `<form class="message-composer" data-message-form>
    <label class="visually-hidden" for="private-message-content">${request ? "Write a message request" : "Write a message"}</label>
    <textarea id="private-message-content" name="message" rows="2" required maxlength="${LIMIT}" placeholder="${request ? "Write a short introduction…" : "Write a message…"}" aria-describedby="private-message-error"></textarea>
    <p class="form-error" id="private-message-error" role="alert" hidden></p>
    <div class="message-composer-footer"><small>${request ? "They can read your introduction after accepting your request." : "Text messages"}</small>
      <button class="btn btn-teal" type="submit">${request ? "Send request" : "Send"}</button>
    </div></form>`;
}

export function renderMessages(outlet) {
  stopCurrent();
  const auth = getServerSession();
  const selection = messagesSelection(window.location.search);
  if (!auth.authenticated || !auth.user?.personalProfile) {
    const query = {next:"messages", ...(selection || {})};
    outlet.innerHTML = `<section class="messages-workspace">
      <header class="messages-heading"><h1>Messages<span class="messages-heading-period" aria-hidden="true">.</span></h1></header>
      <div class="messages-conversation"><p>${auth.authenticated ? "Messages are available with a personal profile." : "Sign in to read or send private messages."}</p>
      <a class="btn btn-teal" data-link href="${escapeHtml(auth.authenticated ? "/profile" : "/sign-in?" + new URLSearchParams(query))}">${auth.authenticated ? "Open profile" : "Sign in"}</a></div>
    </section>`;
    return;
  }

  const direct = !!(selection?.chat || selection?.to);
  outlet.innerHTML = `<section class="messages-workspace" data-message-mode="${direct ? "thread" : "inbox"}">
    <header class="messages-heading"><h1>Messages<span class="messages-heading-period" aria-hidden="true">.</span></h1></header>
    <div class="messages-layout"><aside class="messages-inbox" aria-label="Messages inbox">
      <div class="message-thread-head"><h2 class="message-thread-person">Inbox</h2>${refreshButton}</div>
      <div data-messages-inbox>${selection ? '<p class="messages-empty">Loading messages…</p>' : ""}</div>
    </aside>
    <section class="messages-conversation" data-messages-conversation${direct || !selection ? "" : " hidden"}>
      <div data-message-header>${backLink}</div>
      <p class="message-inline-status" data-message-status role="status"></p>
      <p class="form-error" data-message-error role="alert" hidden></p>
      <div data-message-notice></div>
      <div data-message-history></div>
      <div class="message-log" data-message-log role="region" aria-label="Message history"></div>
      <div data-message-compose></div>
    </section></div>
  </section>`;
  const root = outlet.querySelector(".messages-workspace");
  const inbox = root.querySelector("[data-messages-inbox]");
  const panel = root.querySelector("[data-messages-conversation]");
  const head = root.querySelector("[data-message-header]");
  const status = root.querySelector("[data-message-status]");
  const error = root.querySelector("[data-message-error]");
  const notice = root.querySelector("[data-message-notice]");
  const historyTools = root.querySelector("[data-message-history]");
  const log = root.querySelector("[data-message-log]");
  const compose = root.querySelector("[data-message-compose]");
  const controller = new AbortController();
  const signal = controller.signal;
  const active = () => root.isConnected && getServerSession() === auth && !signal.aborted;
  const state = {conversations:[], thread:null, target:null, loading:false, lookedUp:false, mutating:false, revision:0};
  const painted = new Map();
  let timer;
  let lastRead;
  let requestedDraft;
  let pausedDraft = "";
  let dismissDialog;
  let composeKind;
  let focusedThread = false;
  let before = null;

  function html(element, markup) {
    if (painted.get(element) === markup) return false;
    element.innerHTML = markup;
    painted.set(element, markup);
    return true;
  }

  function showError(message = "", control = error) {
    control.hidden = !message;
    control.textContent = message;
  }

  function showStatus(message = "") {
    panel.hidden = false;
    status.textContent = message;
  }

  function paint() {
    if (!active()) return;
    const {thread, target, conversations} = state;
    const peer = thread?.peer || target;
    const position = thread?.id || selection?.chat;
    html(inbox, inboxHtml(conversations, position));
    if (!direct) return;
    if (!peer) {
      if (state.lookedUp) {
        html(head, `<header class="message-thread-head">${backLink}<h2 tabindex="-1">Conversation unavailable</h2>${refreshButton}</header>`);
        html(notice, '<p class="messages-empty">Choose a conversation from your inbox.</p>');
      }
      html(historyTools, "");
      html(log, "");
      html(compose, "");
      composeKind = null;
      pausedDraft = "";
      return;
    }
    html(head, threadHead(peer, thread));
    html(notice, threadNotice(thread, target));
    const oldest = thread?.messages?.[0]?.id;
    html(historyTools, thread?.hasOlder || before ? `<div class="message-history-tools">
      ${thread?.hasOlder && validMessageId(oldest) ? '<button type="button" class="btn btn-ghost" data-message-history-page="older">Earlier messages</button>' : ""}
      ${before ? '<button type="button" class="btn btn-ghost" data-message-history-page="latest">Back to latest</button>' : ""}</div>` : "");
    const reportId = log.contains(document.activeElement) ? document.activeElement.dataset.messageReport : "";
    const nearLatest = log.scrollHeight - log.clientHeight - log.scrollTop < 56;
    if (html(log, threadMessages(thread))) {
      if (!before && nearLatest) log.scrollTop = log.scrollHeight;
      if (validMessageId(reportId)) log.querySelector(`[data-message-report="${reportId}"]`)?.focus({preventScroll:true});
    }
    const scrollable = log.scrollHeight > log.clientHeight;
    log.tabIndex = scrollable ? 0 : -1;
    let kind = null;
    if (!before && !isDeletedPeer(peer) && thread?.status === "open" && thread.canMessage === true) kind = "send";
    if (!thread && target?.canMessage === true) kind = "request";
    if (kind !== composeKind) {
      if (!kind) pausedDraft = compose.querySelector("textarea")?.value || "";
      const restoringDraft = !!kind && !!pausedDraft;
      html(compose, kind ? composerHtml(kind === "request") : "");
      if (restoringDraft) compose.querySelector("textarea").value = pausedDraft;
      if (kind) pausedDraft = "";
      composeKind = kind;
      if (!before && !restoringDraft) requestedDraft = null;
    }
  }

  function focusThreadTitle() {
    if (!direct || focusedThread) return;
    focusedThread = true;
    requestAnimationFrame(() => {
      const current = document.activeElement;
      if (active() && (current === document.body || current === document.documentElement || current === outlet
        || current === root.querySelector("h1"))) head.querySelector("h2")?.focus({preventScroll:true});
    });
  }

  function updateThread(thread) {
    if (!thread || !CHAT_ID.test(thread.id)) return;
    state.thread = thread;
    const index = state.conversations.findIndex(item => item.id === thread.id);
    if (index === -1) state.conversations.unshift(thread);
    else state.conversations[index] = thread;
    state.conversations.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    paint();
  }

  async function markRead() {
    const thread = state.thread;
    const message = thread?.messages?.at(-1);
    if (!active() || before || document.hidden || !thread?.unread || isDeletedPeer(thread.peer)
      || !validMessageId(message?.id) || lastRead === message.id) return;
    lastRead = message.id;
    const revision = state.revision;
    try {
      const result = await post({action:"read", chat:thread.id, messageId:message.id}, signal);
      if (active()) {
        announceActivity();
        if (!before && revision === state.revision && state.thread?.id === thread.id && result.thread?.id === thread.id) updateThread(result.thread);
      }
    } catch { if (active() && lastRead === message.id) lastRead = null; }
  }

  async function refresh({quiet = false, requestedPage = before} = {}) {
    if (!active() || !selection || state.loading || state.mutating || (quiet && document.hidden)) return;
    state.loading = true;
    const revision = state.revision;
    if (!quiet && !state.lookedUp && direct) showStatus("Loading conversation…");
    if (!quiet) showError();
    try {
      const query = requestedPage ? {chat:state.thread?.id || selection.chat, before:requestedPage} : selection;
      const result = await serverRequest("/api" + messagesHref(query), {signal});
      if (!active() || revision !== state.revision) return;
      if (!Array.isArray(result.conversations)) throw new Error("Couldn’t confirm the inbox.");
      if ((result.thread && !CHAT_ID.test(result.thread.id)) ||
          (query.chat && result.thread && result.thread.id !== query.chat) ||
          (selection.to && result.thread && result.thread.peer?.handle !== selection.to)) {
        throw new Error("Couldn’t confirm the selected conversation.");
      }
      state.conversations = result.conversations;
      state.thread = result.thread || null;
      state.target = result.target?.handle === selection.to ? result.target : null;
      state.lookedUp = true;
      const historyChanged = before !== requestedPage;
      before = requestedPage;
      if (!quiet) status.textContent = "";
      paint();
      focusThreadTitle();
      if (historyChanged) {
        log.scrollTop = before ? 0 : log.scrollHeight;
        historyTools.querySelector(`[data-message-history-page="${before ? "latest" : "older"}"]`)?.focus({preventScroll:true});
        showStatus(before ? "Earlier messages shown." : "Latest messages shown.");
      }
      void markRead();
    } catch (problem) {
      if (!active() || revision !== state.revision) return;
      if ([401, 403, 404].includes(problem.status)) {
        state.conversations = [];
        state.thread = null;
        state.target = null;
        before = null;
        pausedDraft = "";
        state.lookedUp = true;
        if (dismissDialog) dismissDialog();
        paint();
        focusThreadTitle();
      } else if (quiet) return;
      panel.hidden = false;
      status.textContent = "";
      showError(problem.message || "Couldn’t load messages. Try again.");
      html(inbox, '<p class="messages-empty"><button type="button" class="btn btn-ghost" data-messages-refresh>Try again</button></p>');
      if (direct && !state.lookedUp) html(head, `<header class="message-thread-head">${backLink}<h2 tabindex="-1">Conversation unavailable</h2>${refreshButton}</header>`);
      focusThreadTitle();
    } finally { state.loading = false; }
  }

  function schedule() {
    if (!active()) { cleanup(); return; }
    timer = window.setTimeout(async () => {
      await refresh({quiet:true});
      schedule();
    }, RECHECK);
  }

  async function change(action, payload, button, onSuccess, failure = error) {
    if (!active() || state.mutating) return false;
    state.mutating = true;
    state.revision += 1;
    showError("", failure);
    button.disabled = true;
    try {
      const result = await post({action, ...payload}, signal);
      if (!active()) return false;
      if (!result.thread || !CHAT_ID.test(result.thread.id)
        || (payload.chat && result.thread.id !== payload.chat)
        || (payload.handle && result.thread.peer?.handle !== payload.handle)) {
        throw new Error("Couldn’t confirm this conversation. Try again.");
      }
      if (before) {
        state.thread = {...result.thread,
          messages:state.thread.messages.filter(message => action !== "report" || message.id !== payload.messageId),
          hasOlder:state.thread.hasOlder,
        };
        paint();
      } else updateThread(result.thread);
      if (action === "report") announceActivity();
      onSuccess?.(result);
      return true;
    } catch (problem) {
      if (active()) showError(problem.message || "Couldn’t save this change. Try again.", failure);
      return false;
    } finally {
      state.mutating = false;
      button.disabled = false;
    }
  }

  function submitMessage(form) {
    const control = form.elements.message;
    const button = form.querySelector('button[type="submit"]');
    const text = control.value.trim();
    const messageError = form.querySelector("#private-message-error");
    if (!text || text.length > LIMIT) {
      showError("Write a message between 1 and 1,000 characters.", messageError);
      control.focus();
      return;
    }
    if (!requestedDraft || text !== requestedDraft.text) requestedDraft = {text, requestId:crypto.randomUUID()};
    const action = composeKind;
    const target = action === "request" ? {handle:state.target?.handle} : {chat:state.thread?.id};
    if (!action || (!target.handle && !target.chat)) return;
    control.readOnly = true;
    void change(action, {...target, ...requestedDraft}, button, result => {
      requestedDraft = null;
      if (action === "request") {
        navigate(messagesHref({chat:result.thread.id}), true);
        return;
      }
      control.value = "";
      showStatus("Message sent.");
      control.focus({preventScroll:true});
      log.scrollTop = log.scrollHeight;
    }, messageError).finally(() => { control.readOnly = false; });
  }

  function toneSettings(button, thread) {
    const opener = root.querySelector(".message-thread-tools summary") || button;
    button.closest("details")?.removeAttribute("open");
    const checked = thread.myToneChecks ? " checked" : "";
    const sentence = thread.toneChecks ? "Tone checks are on for this conversation." : "Tone checks are off for this conversation.";
    dismissDialog = openModal({title:"Tone checks", onClose:() => { dismissDialog = null; }, returnFocus:() => opener,
      bodyHtml:`<div class="message-toggle-wrap">
        <p>${sentence}</p><p>Each person can choose. Tone checks stay on unless both people turn them off. Core safety rules always apply.</p>
        <label><input type="checkbox" data-tone-checkbox${checked}> Keep tone checks on for me</label>
        <p class="form-error" data-private-dialog-error role="alert" hidden></p>
      </div>`,
      buttons:[{label:"Save preference", class:"btn-teal", closeAfter:false, onClick:async control => {
        const dialog = control.closest('[role="dialog"]');
        const enabled = dialog.querySelector("[data-tone-checkbox]").checked;
        const failure = dialog.querySelector("[data-private-dialog-error]");
        await change("tone", {chat:thread.id, enabled}, control, () => {
          showStatus("Tone preference saved.");
          closeModal();
        }, failure);
        return false;
      }}]});
  }

  function reportMessage(button, messageId) {
    const thread = state.thread;
    const message = thread?.messages?.find(item => item.id === messageId && item.sender === "peer");
    if (!message || isDeletedPeer(thread.peer)) return;
    const excerpt = Array.from(String(message.text || "")).slice(0, 180).join("");
    dismissDialog = openModal({title:"Report this message", onClose:() => { dismissDialog = null; },
      returnFocus:() => button.isConnected ? button : root.querySelector(".message-thread-person h2"),
      bodyHtml:`<form class="message-report-form">
        <blockquote class="message-exact-excerpt">${escapeHtml(excerpt)}${(message.text || "").length > excerpt.length ? "…" : ""}</blockquote>
        <p>This report goes privately to the safety team.</p>
        <label class="field"><span>Reason</span><select name="reason" required><option value="">Choose a reason</option>
          ${Object.entries(REASONS).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>
        <label class="field"><span>Anything else we should know? (optional)</span><textarea name="details" rows="2" maxlength="600"></textarea></label>
        <p class="form-error" data-private-dialog-error role="alert" hidden></p>
      </form>`,
      buttons:[{label:"Send report", class:"btn-teal", closeAfter:false, onClick:async control => {
        const dialog = control.closest('[role="dialog"]');
        const form = dialog.querySelector(".message-report-form");
        const failure = dialog.querySelector("[data-private-dialog-error]");
        const reason = form.elements.reason.value;
        if (!Object.hasOwn(REASONS, reason)) {
          showError("Choose a reason before sending.", failure);
          form.elements.reason.focus();
          return false;
        }
        await change("report", {chat:thread.id, messageId, reason, details:form.elements.details.value.trim()}, control, result => {
          const reference = result.report?.reference;
          showStatus(reference ? "Report sent. Your private reference is " + reference + "." : "Report sent.");
          closeModal();
        }, failure);
        return false;
      }}]});
  }

  function closeConversation(button, thread) {
    button.closest("details")?.removeAttribute("open");
    const withdrawing = thread.status === "requested";
    const label = withdrawing ? "Withdraw request" : "Close conversation";
    dismissDialog = openModal({title:label, onClose:() => { dismissDialog = null; },
      returnFocus:() => root.querySelector(".message-thread-tools summary") || head.querySelector("h2"),
      bodyHtml:`<p>${withdrawing ? "They won’t be able to accept this request." : "Closing ends further messages in this conversation."}</p><p class="form-error" data-private-dialog-error role="alert" hidden></p>`,
      buttons:[{label, class:"btn-teal", closeAfter:false, onClick:async control => {
        const failure = control.closest('[role="dialog"]').querySelector("[data-private-dialog-error]");
        await change("close", {chat:thread.id}, control, () => {
          showStatus(withdrawing ? "Request withdrawn." : "Conversation closed.");
          closeModal();
        }, failure);
        return false;
      }}]});
  }

  function cleanup() {
    if (dismissDialog) dismissDialog();
    controller.abort();
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", revisit);
    window.removeEventListener("focus", revisit);
    window.removeEventListener("k1nd:navigate", cleanup);
    if (stopCurrent === cleanup) stopCurrent = () => {};
  }

  function revisit() {
    if (!active()) { cleanup(); return; }
    if (!document.hidden) void refresh({quiet:true});
  }

  root.addEventListener("submit", event => {
    if (!event.target.matches("[data-message-form]")) return;
    event.preventDefault();
    if (!state.mutating) submitMessage(event.target);
  });

  root.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button || !active()) return;
    if (button.hasAttribute("data-messages-refresh")) { void refresh(); return; }
    if (button.dataset.messageHistoryPage) {
      const cursor = button.dataset.messageHistoryPage === "older" ? state.thread?.messages?.[0]?.id : null;
      if (!cursor || validMessageId(cursor)) void refresh({requestedPage:cursor || null});
      return;
    }
    if (button.dataset.messageReport) { reportMessage(button, button.dataset.messageReport); return; }
    const thread = state.thread;
    if (!thread || isDeletedPeer(thread.peer)) return;
    const action = button.dataset.messageAction;
    if (action === "tone-settings") { toneSettings(button, thread); return; }
    if (action === "close") { closeConversation(button, thread); return; }
    if (action === "block") {
      button.closest("details")?.removeAttribute("open");
      const source = window.location.href;
      confirmBlockProfile(thread.peer, {returnFocus:() => root.querySelector(".message-thread-tools summary"),
        onBlocked:() => {
          if (getServerSession() !== auth || window.location.href !== source) return;
          navigate("/messages", true);
        }});
      return;
    }
    if (action === "accept" || action === "decline") {
      void change(action, {chat:thread.id}, button, () => {
        showStatus(action === "accept" ? "Message request accepted." : "Message request declined.");
        if (action === "accept") compose.querySelector("textarea")?.focus();
        else head.querySelector("h2")?.focus();
      });
    }
  });

  if (!selection) {
    showError("That message link is invalid. Open your inbox to choose a conversation.");
    html(notice, '<p><a class="btn btn-ghost" data-link href="/messages">Open inbox</a></p>');
    return;
  }
  window.addEventListener("k1nd:navigate", cleanup);
  stopCurrent = cleanup;
  window.addEventListener("focus", revisit);
  document.addEventListener("visibilitychange", revisit);
  void refresh();
  schedule();
}
