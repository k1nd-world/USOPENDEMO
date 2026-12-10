import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { safeConversationId } from "./conversation.js";
import { openModal } from "./modal.js";
import { mountSafetyCopyReview } from "./safetyCopyReview.js";
import { publicAvatarVersion } from "./safetyVisibility.js";
import { escapeHtml } from "./util.js";
import { memberIcon } from "./memberIcons.js";

const TYPE_LABELS = {
  "community-standards":"Community standards report",
  illegal:"Suspected illegal content", "child-safety":"Child safety concern", "immediate-safety":"Immediate safety concern",
  "intimate-image":"Intimate image report", complaint:"Safety complaint", "intimate-complaint":"Intimate image complaint",
};
const URGENT = new Set(["child-safety", "immediate-safety", "intimate-image", "intimate-complaint"]);
const OUTCOMES = new Set(["reviewing", "closed", "hold", "restore", "remove"]);
const CONTRIBUTION_LABELS = {post:"Post", comment:"Reply", reaction:"Matchday reaction", "direct-message":"Private message"};
const ORIGINAL_REPORT_STATUS = {received:"Received", reviewing:"In review", closed:"Decision recorded"};
const AVATAR_REMOVE_LABEL = "Remove profile photo and close";
const DATE = new Intl.DateTimeFormat("en-GB", {
  day:"numeric", month:"short", year:"numeric", hour:"2-digit", minute:"2-digit",
  timeZone:"Europe/London", timeZoneName:"short",
});

function localTarget(value) {
  if (typeof value !== "string" || !/^\/(?!\/)/.test(value) || /[\\\u0000-\u0020\u007f]/.test(value)) return "";
  if (publicAvatarVersion(value)) return value;
  const url = new URL(value, "https://k1nd.invalid");
  if (value.startsWith("/user/") && /^\/user\/[A-Za-z0-9_.-]{1,160}$/.test(url.pathname)) return url.pathname;
  if (url.pathname === "/arena") {
    const reaction = url.searchParams.get("reaction");
    return reaction && /^arena_msg_[0-9a-f]{32}$/.test(reaction) ? "/arena?reaction=" + reaction : "/arena";
  }
  if (!["/", "/feed"].includes(url.pathname)) return "";
  const post = url.searchParams.get("post"), reply = url.searchParams.get("reply");
  if (!safeConversationId(post) || (reply !== null && !safeConversationId(reply))) return "";
  const params = new URLSearchParams({post});
  if (reply) params.set("reply", reply);
  return `/feed?${params}`;
}

function caseDate(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return "Unavailable";
  return `<time datetime="${date.toISOString()}">${escapeHtml(DATE.format(date))}</time>`;
}

function caseRow(item, draft) {
  const target = localTarget(item.link);
  const profilePhoto = !!publicAvatarVersion(target);
  const held = !profilePhoto && item.held;
  const privateMessage = item.target?.type === "direct-message";
  const removal = item.canRemove && (Boolean(target) || privateMessage);
  const urgent = URGENT.has(item.kind);
  const standing = item.standing === "depicted" ? "Person depicted" : item.standing === "representative" ? "Authorised representative" : "";
  const original = item.kind === "intimate-complaint" ? item.originalReport : null;
  const originalStatus = original && Object.hasOwn(ORIGINAL_REPORT_STATUS, original.status)
    ? ORIGINAL_REPORT_STATUS[original.status] : "Unavailable";
  return `<form class="review-item safety-inbox-case" data-safety-case="${escapeHtml(item.id)}">
    <div class="review-item-head"><div><strong>${TYPE_LABELS[item.kind] || "Safety request"}</strong>
      ${urgent ? '<span class="badge badge-warn">Priority</span>' : ""}
      ${held ? '<span class="badge badge-warn">Hidden pending review</span>' : ""}
      <span class="badge" data-safety-case-status>${item.status === "reviewing" ? "In review" : "Received"}</span></div>
      <span>Received ${caseDate(item.created_at)}</span></div>
    ${item.due_at ? `<p><strong>Action due</strong> ${caseDate(item.due_at)}</p>` : ""}
    ${original ? `<p><strong>Original intimate image report</strong> · ${originalStatus}<br>
      Received ${caseDate(original.createdAt)}${original.dueAt ? `<br>Original action due ${caseDate(original.dueAt)}` : ""}</p>
      ${original.reply ? `<details><summary>Response on the original report</summary><p class="reported-content">${escapeHtml(original.reply)}</p></details>` : ""}`
      : item.kind === "intimate-complaint" ? "<p>No original report is linked. Check the complaint details.</p>" : ""}
    ${urgent ? item.acknowledgedAt ? `<p>Alert acknowledged ${caseDate(item.acknowledgedAt)}</p>`
      : '<button class="btn btn-ghost btn-sm" type="button" data-safety-ack>Acknowledge alert</button>' : ""}
    ${profilePhoto && !item.target ? "<p>The reported version is no longer public.</p>"
      : target && !held ? `<p><a href="${escapeHtml(target)}" target="_blank" rel="noopener noreferrer">${profilePhoto ? "Open reported profile photo in a new tab" : "Open reported content"}</a></p>` : ""}
    ${item.target ? `<details><summary>Reported ${profilePhoto ? "profile photo" : privateMessage ? "private message" : escapeHtml(item.target.type)}</summary>
      <p>${escapeHtml(item.target.author || "Community member")}</p>
      ${profilePhoto ? "" : `<p class="reported-content">${escapeHtml(item.target.preview || "No text was attached.")}</p>`}</details>` : ""}
    <details><summary>Report details</summary><div class="reported-content">${escapeHtml(item.details || "")}</div>
      ${standing ? `<p>${standing}</p>` : ""}
      ${item.contact ? `<p><strong>Private contact</strong> ${escapeHtml(item.contact)}</p>` : ""}</details>
    <div data-safety-prior-reply ${item.reply ? "" : "hidden"}><p><strong>Previous response</strong></p><p data-safety-case-reply>${escapeHtml(item.reply || "")}</p></div>
    <label class="field"><span>Reply to the person who reported this</span>
      <textarea name="reply" required minlength="12" maxlength="600" rows="3">${escapeHtml(draft || "")}</textarea>
      <small>They can read this reply using their private reference. Leave out private evidence.</small>
    </label>
    <p class="form-error" data-safety-case-error role="alert" tabindex="-1" hidden></p>
    <div class="report-actions">
      <button class="btn btn-ghost btn-sm" type="submit" value="reviewing">Send review update</button>
      <button class="btn btn-teal btn-sm" type="submit" value="closed">${held ? "Restore and close" : "Send final reply"}</button>
      ${!profilePhoto && item.canHold ? '<button class="btn btn-ghost btn-sm" type="submit" value="hold">Hide pending review</button>' : ""}
      ${held ? '<button class="btn btn-ghost btn-sm" type="submit" value="restore">Restore and keep open</button>' : ""}
      ${removal ? `<button class="btn btn-danger btn-sm" type="submit" value="remove">${profilePhoto ? AVATAR_REMOVE_LABEL : "Remove content and close"}</button>` : ""}
    </div>
  </form>`;
}

export function mountSafetyInbox(panel, hasAccess) {
  if (!panel?.querySelector || !hasAccess()) return () => {};
  let alive = true, loading = false, loaded = false, closeConfirmation = null, copyBusy = false, canShowCopyReview = false;
  const rows = new Map(), drafts = new Map(), pending = new Set();
  const current = () => alive && panel.isConnected && hasAccess();
  panel.innerHTML = `<div class="adm-head safety-inbox-overview">
      <div><h2>Safety reports and complaints</h2><span class="adm-count" data-safety-inbox-count></span></div>
      <button class="btn btn-ghost safety-inbox-refresh" type="button" data-safety-inbox-refresh aria-label="Refresh safety inbox">${memberIcon("refresh")}<span>Refresh</span></button>
    </div>
    <p data-safety-inbox-alerts hidden></p>
    <p class="form-error" role="alert" data-safety-inbox-error hidden></p>
    <p role="status" tabindex="-1" data-safety-inbox-feedback></p>
    <div data-safety-inbox-rows></div>
    <details data-safety-inbox-copy-review hidden></details>
    <details data-safety-inbox-correction-section hidden>
      <summary>Recent removal corrections</summary>
      <p>You can restore an exact text contribution after confirming the removal was a mistake. Use manual review for photos and earlier removals.</p>
      <div data-safety-inbox-corrections></div>
    </details>`;
  const find = name => panel.querySelector(`[data-safety-inbox-${name}]`);
  const refresh = find("refresh"), list = find("rows"), error = find("error"), feedback = find("feedback");
  const correctionList = find("corrections"), correctionSection = find("correction-section");
  const copyReview = mountSafetyCopyReview(find("copy-review"), {
    current, caseDate, canStart:() => !loading && !pending.size,
    setBusy(value) { copyBusy = value; updateCount(); },
    onAccessLost() {
      hideRestrictedData();
      error.textContent = "Access to the safety inbox could not be confirmed. Check your access and refresh.";
      error.hidden = false;
    },
  });

  function updateCount() {
    find("count").textContent = loading ? "Loading…" : loaded ? `${rows.size} open` : "Not confirmed";
    refresh.disabled = loading || pending.size > 0 || copyBusy;
    if (!rows.size && !loading && loaded) list.innerHTML = '<p class="adm-empty">No safety reports or complaints are waiting.</p>';
  }
  function hideRestrictedData() {
    rows.clear(); drafts.clear(); list.innerHTML = ""; feedback.textContent = ""; loaded = false;
    copyReview.clear();
    if (correctionList) correctionList.innerHTML = "";
    if (correctionSection) correctionSection.hidden = true;
    const delivery = find("alerts");
    if (delivery) { delivery.textContent = ""; delivery.hidden = true; }
  }
  async function load() {
    if (!current() || loading || pending.size || copyBusy) return;
    loading = true;
    error.hidden = true;
    list.setAttribute("aria-busy", "true");
    updateCount();
    try {
      const result = await serverRequest("/api/safety/inbox");
      if (!current()) return;
      if (!Array.isArray(result.rows)) throw new Error("The inbox could not be confirmed.");
      const delivery = find("alerts");
      if (delivery && result.alerts) {
        const failed = (result.alerts.primary?.failed || 0) + (result.alerts.backup?.failed || 0);
        delivery.setAttribute("data-delivery-tone",
          result.alerts.ready && result.alerts.workerRunning && !failed ? "ready" : "attention");
        delivery.textContent = !result.alerts.ready ? "Urgent email needs a sender and two recipients. Check this inbox directly."
          : !result.alerts.workerRunning ? "Urgent email delivery is offline. Check this inbox directly."
          : failed ? "An urgent email could not be delivered. Check the inbox and contact the backup responder."
          : "Urgent email delivery is running.";
        delivery.hidden = false;
      }
      for (const form of list.querySelectorAll("[data-safety-case]")) drafts.set(form.dataset.safetyCase, form.elements.reply.value);
      rows.clear();
      for (const item of result.rows) rows.set(item.id, item);
      for (const id of drafts.keys()) if (!rows.has(id)) drafts.delete(id);
      loaded = true;
      list.innerHTML = result.rows.map(item => caseRow(item, drafts.get(item.id))).join("");
      showCorrections(result.corrections || []);
      canShowCopyReview = Array.isArray(result.copyReviews);
      if (canShowCopyReview) copyReview.show(result.copyReviews);
      else copyReview.clear();
      const linked = new URLSearchParams(globalThis.window?.location?.search).get("safety");
      if (linked && rows.has(linked) && !panel.dataset.safetyFocus) {
        const target = [...list.querySelectorAll("[data-safety-case]")].find(form => form.dataset.safetyCase === linked);
        panel.dataset.safetyFocus = "true";
        target?.querySelector("summary,textarea")?.focus();
      }
    } catch (problem) {
      if (!current()) return;
      if ([401,403].includes(problem.status)) hideRestrictedData();
      error.textContent = "The safety inbox could not load. Check your access and try again.";
      error.hidden = false;
    } finally {
      if (current()) { loading = false; list.setAttribute("aria-busy", "false"); updateCount(); }
    }
  }
  function correctionRow(item, reason) {
    const label = CONTRIBUTION_LABELS[item.type] || "Contribution";
    if (item.restoredAt) {
      return `<article class="review-item"><strong>${label} restored</strong>
        <p>Removed ${caseDate(item.removedAt)} · restored ${caseDate(item.restoredAt)}</p></article>`;
    }
    return `<form class="review-item" data-safety-correction="${escapeHtml(item.id)}">
      <div class="review-item-head"><strong>${label}</strong><span>Removed ${caseDate(item.removedAt)}</span></div>
      <details><summary>Contribution and author</summary><p>${escapeHtml(item.author || "Community member")}</p>
        <p class="reported-content">${escapeHtml(item.preview || "No text was attached.")}</p></details>
      <label class="field"><span>Private reason for restoring</span>
        <textarea name="reason" required minlength="12" maxlength="600" rows="3">${escapeHtml(reason || "")}</textarea>
        <small>The audit log keeps this reason. The author and reporter receive separate updates.</small>
      </label>
      <p class="form-error" data-safety-correction-error role="alert" tabindex="-1" hidden></p>
      <button class="btn btn-teal btn-sm" type="submit">Restore contribution</button>
    </form>`;
  }
  function showCorrections(items) {
    if (!correctionList || !correctionSection) return;
    const reasons = new Map([...correctionList.querySelectorAll("[data-safety-correction]")]
      .map(form => [form.dataset.safetyCorrection, form.elements.reason.value]));
    correctionSection.hidden = false;
    correctionList.innerHTML = items.map(item => correctionRow(item, reasons.get(item.id))).join("")
      || '<p class="adm-empty">There are no recent removals eligible for correction.</p>';
  }
  async function saveCorrection(form, button, reason, alert) {
    const caseId = form.dataset.safetyCorrection;
    if (!current() || !form.isConnected || loading || pending.has(caseId)) return;
    pending.add(caseId);
    updateCount();
    form.setAttribute("aria-busy", "true");
    form.elements.reason.disabled = true;
    if (button) button.disabled = true;
    alert.hidden = true;
    let saved = false;
    try {
      const {correction} = await serverRequest("/api/safety/correct-removal", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({caseId, reason}),
      });
      if (!current()) return;
      if (correction?.id !== caseId || !correction.restoredAt) throw new Error("The correction could not be confirmed.");
      form.remove();
      feedback.textContent = "Contribution restored. The correction has been recorded.";
      saved = true;
    } catch (problem) {
      if (!current()) return;
      if ([401,403].includes(problem.status)) {
        hideRestrictedData();
        error.textContent = "Access to the safety inbox could not be confirmed. Check your access and refresh.";
        error.hidden = false;
      } else {
        alert.textContent = problem.status === 400 ? problem.message : "The correction could not be confirmed. Your reason is still here.";
        alert.hidden = false;
      }
    } finally {
      pending.delete(caseId);
      if (current()) {
        form.setAttribute("aria-busy", "false");
        form.elements.reason.disabled = false;
        if (button) button.disabled = false;
        updateCount();
        if (saved) void load();
      }
    }
  }
  async function save(form, status, reply) {
    const id = form.dataset.safetyCase;
    if (!current() || !rows.has(id) || loading || pending.has(id)) return;
    const alert = form.querySelector("[data-safety-case-error]");
    const buttons = [...form.querySelectorAll("button")];
    const originalFocus = document.activeElement;
    const focusWasInForm = form.contains(originalFocus);
    let refreshCopyReview = false;
    alert.hidden = true;
    pending.add(id);
    updateCount();
    form.setAttribute("aria-busy", "true");
    for (const button of buttons) button.disabled = true;
    form.elements.reply.disabled = true;
    try {
      const result = await serverRequest("/api/safety/resolve", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({id, status, reply}),
      });
      if (!current() || !rows.has(id)) return;
      const confirmed = status === "remove" || status === "closed" ? "closed" : "reviewing";
      if (result.request?.status !== confirmed || result.request.reply !== reply) throw new Error("The response could not be confirmed.");
      const profilePhoto = !!publicAvatarVersion(rows.get(id).link);
      refreshCopyReview = canShowCopyReview && status === "remove" && ["intimate-image", "intimate-complaint"].includes(rows.get(id).kind);
      drafts.delete(id);
      if (confirmed === "closed") {
        rows.delete(id);
        form.remove();
      } else {
        const item = rows.get(id);
        item.status = confirmed;
        item.reply = reply;
        if (status === "hold" || status === "restore") {
          item.held = status === "hold";
          item.canHold = status === "restore";
          form.outerHTML = caseRow(item, "");
        } else {
          form.elements.reply.value = "";
          form.querySelector("[data-safety-case-status]").textContent = "In review";
          form.querySelector("[data-safety-prior-reply]").hidden = false;
          form.querySelector("[data-safety-case-reply]").textContent = reply;
        }
      }
      const savedMessages = {remove:profilePhoto ? "Profile photo removed and final reply saved." : "Content removed and final reply saved.", hold:"Content hidden while review continues.",
        restore:"Content restored. The review is still open.", closed:"Final reply saved and request closed.", reviewing:"Review update saved."};
      feedback.textContent = savedMessages[status];
      const active = document.activeElement;
      if (focusWasInForm && [originalFocus, document.body, document.documentElement].includes(active)) feedback.focus();
    } catch (problem) {
      if (!current()) return;
      if ([401,403].includes(problem.status)) {
        hideRestrictedData();
        error.textContent = "Access to the safety inbox could not be confirmed. Check your access and refresh.";
        error.hidden = false;
      } else {
        alert.textContent = problem.status === 400 ? problem.message : "The reply could not be confirmed. Your draft is still here. Try again.";
        alert.hidden = false;
      }
    } finally {
      pending.delete(id);
      if (current()) {
        form.elements.reply.disabled = false;
        for (const button of buttons) button.disabled = false;
        form.setAttribute("aria-busy", "false");
        updateCount();
        if (refreshCopyReview) void load();
      }
    }
  }
  list.addEventListener("click", async event => {
    const button = event.target.closest("[data-safety-ack]");
    if (!button) return;
    const form = button.closest("[data-safety-case]"), id = form.dataset.safetyCase;
    const item = rows.get(id);
    if (!current() || !item || loading || pending.has(id)) return;
    button.disabled = true;
    pending.add(id);
    updateCount();
    try {
      const result = await serverRequest("/api/safety/ack", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({id}),
      });
      if (!current() || !form.isConnected) return;
      if (typeof result.acknowledgedAt !== "string") throw new Error("Acknowledgement was not confirmed.");
      item.acknowledgedAt = result.acknowledgedAt;
      const message = document.createElement("p");
      message.textContent = "Alert acknowledged.";
      button.replaceWith(message);
      feedback.textContent = "Alert acknowledged. The case stays open for review.";
      feedback.focus();
    } catch (problem) {
      if (!current()) return;
      if ([401,403].includes(problem.status)) hideRestrictedData();
      error.textContent = "The alert acknowledgement could not be confirmed. Refresh the inbox and try again.";
      error.hidden = false;
    } finally {
      pending.delete(id);
      if (current()) { button.disabled = false; updateCount(); }
    }
  });
  list.addEventListener("submit", event => {
    event.preventDefault();
    const form = event.target, status = event.submitter?.value;
    const item = rows.get(form.dataset.safetyCase);
    if (!current() || !item || !OUTCOMES.has(status) || loading || pending.has(item.id)) return;
    const profilePhoto = !!publicAvatarVersion(item.link);
    if (profilePhoto && (status === "hold" || status === "restore")) return;
    const reply = form.elements.reply.value.trim(), alert = form.querySelector("[data-safety-case-error]");
    if (reply.length < 12 || reply.length > 600) {
      alert.textContent = "Write a reply of 12–600 characters.";
      alert.hidden = false;
      form.elements.reply.focus();
      return;
    }
    if (status !== "remove" && status !== "hold") { void save(form, status, reply); return; }
    if ((status === "hold" ? !item.canHold : !item.canRemove) || !localTarget(item.link)) return;
    const initiator = event.submitter;
    const holding = status === "hold";
    closeConfirmation = openModal({
      title:holding ? "Hide this content while you review it?" : profilePhoto ? "Remove this profile photo?" : "Remove reported content?",
      bodyHtml:holding ? "<p>Only use this after checking the reported content and confirming the urgent concern. You can restore it or remove it when the review is complete.</p>"
        : profilePhoto ? "<p>Confirm you reviewed the reported photo. This removes that exact version from the profile, sends your final reply and closes the request.</p>"
        : `<p>This will hide the reported content, send your final reply and close the request.${item.kind === "intimate-image" ? " Exact copies of a reported intimate image may be removed from other posts." : ""}</p>`,
      returnFocus:() => current() ? form.isConnected ? alert.hidden ? initiator : alert : feedback : null,
      onClose:() => { closeConfirmation = null; },
      buttons:[{label:"Cancel", class:"btn-teal"}, {label:holding ? "Hide pending review" : profilePhoto ? AVATAR_REMOVE_LABEL : "Remove content and close",
        class:"btn-danger", onClick:() => save(form, status, reply)}],
    });
  });
  correctionList?.addEventListener("submit", event => {
    event.preventDefault();
    const form = event.target, button = event.submitter, caseId = form.dataset.safetyCorrection;
    if (!current() || !caseId || loading || pending.has(caseId)) return;
    const reason = form.elements.reason.value.trim(), alert = form.querySelector("[data-safety-correction-error]");
    if (reason.length < 12 || reason.length > 600) {
      alert.textContent = "Write a private reason of 12–600 characters.";
      alert.hidden = false;
      form.elements.reason.focus();
      return;
    }
    alert.hidden = true;
    closeConfirmation = openModal({
      title:"Restore this contribution?",
      bodyHtml:"<p>Confirm you reviewed the removal and found it was a mistake. Restoring makes the contribution visible again where it was posted.</p>",
      returnFocus:() => current() ? form.isConnected ? alert.hidden ? button || form.elements.reason : alert : feedback : null,
      onClose:() => { closeConfirmation = null; },
      buttons:[{label:"Cancel", class:"btn-teal"}, {label:"Restore contribution", class:"btn-ghost",
        onClick:() => saveCorrection(form, button, reason, alert)}],
    });
  });
  const cleanup = () => {
    if (!alive) return;
    alive = false;
    if (closeConfirmation) closeConfirmation();
    hideRestrictedData();
    window.removeEventListener("k1nd:navigate", cleanup);
  };
  window.addEventListener("k1nd:navigate", cleanup, {once:true});
  refresh.addEventListener("click", load);
  void load();
  return cleanup;
}
