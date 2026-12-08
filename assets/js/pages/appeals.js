import { useCurrentUser, getState, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo } from "../lib/util.js";
import { persistAppealOnServer } from "../serverEvidence.js?v=4.24.1.brand1";
import { moderationReason } from "../lib/moderationCopy.js";
import { getMemberAppeals, pendingMemberAppeals, keepPendingMemberAppeal, forgetPendingMemberAppeal } from "../lib/memberSafety.js";
import { privateCaseId, privateCaseSignInHref } from "../lib/privateCase.js";

const renders = new WeakMap();
const sending = new Set();

function decisionLabel(item) {
  const content = {post:"Post",comment:"Comment"}[item.contentType] || "Contribution";
  return `${content} ${{warning:"needs an edit",block:"blocked",review_rejected:"review declined",review_required:"held for review"}[item.eventType] || "moderated"}`;
}

function decisionContext(item) {
  if (!item) return "";
  const date = new Date(item.createdAt).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"});
  return `<h3 id="appeal-selected-heading">${escapeHtml(decisionLabel(item))}</h3><time datetime="${escapeHtml(item.createdAt)}">${escapeHtml(date)}</time><p><strong>Reason</strong> ${escapeHtml(moderationReason({category:item.category,outcome:{warning:"warning",block:"block",review_required:"review"}[item.eventType]}))}</p>`;
}

function historyItem(item) {
  const unconfirmed = item.durableStatus !== "stored";
  const active = sending.has(item.id);
  const badge = unconfirmed ? active ? "Sending" : "Delivery unconfirmed" : {pending:"Awaiting review",upheld:"Decision upheld",overturned:"Decision changed",corrected:"Category corrected"}[item.status] || "Review update";
  const copy = unconfirmed ? "Delivery is not confirmed. Your statement is kept; retry with the same appeal."
    : {pending:"Your appeal was received. Check this page again for the moderator’s decision.",upheld:"The original decision stays in place.",overturned:"The original decision was changed after review. An appeal does not automatically publish your original contribution.",corrected:"The moderator changed the decision category."}[item.status] || "A review update is available.";
  return `<article data-appeal-id="${escapeHtml(item.id)}" tabindex="-1"><div><span class="badge ${unconfirmed || item.status === "pending" ? "badge-review" : item.status === "upheld" ? "badge-warn" : "badge-ok"}">${escapeHtml(badge)}</span><small>${timeAgo(item.createdAt)} ago</small></div><p>“${escapeHtml(item.statement)}”</p><b>${escapeHtml(copy)}</b><small class="appeal-durable" role="status">${unconfirmed ? "Not confirmed by the server" : "Delivery confirmed · saved with your account"}</small>${item.reason ? `<p><strong>Review reason</strong> ${escapeHtml(item.reason)}</p>` : ""}${unconfirmed ? `<button class="btn btn-ghost btn-sm" type="button" data-retry-appeal="${escapeHtml(item.id)}" ${active ? "disabled" : ""}>${active ? "Sending…" : "Retry delivery"}</button>` : ""}</article>`;
}

export async function renderAppeals(outlet) {
  const token = {};
  renders.set(outlet,token);
  if (!isServerAuthenticated()) {
    outlet.innerHTML = `<div class="appeals-wrap"><section class="product-access-card"><h1>Your appeals</h1><p>Sign in to view your moderation decisions and track your appeals.</p><a class="btn btn-teal" data-link href="${escapeHtml(privateCaseSignInHref("appeal",window.location.search))}">Sign in</a></section></div>`;
    return;
  }
  const owner = useCurrentUser().id;
  const current = () => renders.get(outlet) === token && outlet.isConnected !== false && isServerAuthenticated() && useCurrentUser().id === owner && window.location.pathname === "/appeals";
  let data = {appeals:[],decisions:[]};
  const requestedCase = new URLSearchParams(window.location.search).has("case"), caseId = privateCaseId(window.location.search);
  let historyLoaded = false, caseFocusPending = requestedCase;
  let pageError = "";
  outlet.innerHTML = '<div class="appeals-wrap"><section class="info-card" role="status"><h1>Your appeals</h1><p>Loading your account’s moderation decisions and appeals…</p></section></div>';

  const attempts = () => {
    const receipts = new Set(data.decisions.map(item => item.receiptId));
    const confirmed = new Set(data.appeals.map(item => item.receiptId));
    const pending = pendingMemberAppeals(owner).filter(item => receipts.has(item.receiptId) && !confirmed.has(item.receiptId));
    // Preserve receipt-backed undelivered attempts from the older preview. The
    // server-owned receipt list, not a local fixture, establishes eligibility.
    for (const item of getState().appeals || []) {
      if (item.userId === owner && /^ap_/.test(item.id) && item.status === "pending" && item.durableStatus !== "stored" && receipts.has(item.receiptId) && !confirmed.has(item.receiptId) && !pending.some(row => row.receiptId === item.receiptId)) pending.push(item);
    }
    return pending;
  };
  const focusHistory = (id) => Array.from(outlet.querySelectorAll("[data-appeal-id]")).find(node => node.dataset.appealId === id)?.focus();

  function paint() {
    if (!current()) return;
    const priorFocus = globalThis.document?.activeElement;
    const mayFocusCase = !priorFocus || !priorFocus.isConnected || priorFocus === document.body || priorFocus === document.documentElement || (priorFocus.tagName === "H1" && outlet.contains?.(priorFocus));
    const selectedCase = caseId && data.appeals.find(item => item.id === caseId);
    if (historyLoaded && requestedCase && !selectedCase && !pageError) pageError = "This appeal is not available to this account. Your other history is below.";
    const pending = attempts();
    const used = new Set([...data.appeals,...pending].map(item => item.receiptId));
    const events = data.decisions.filter(item => !used.has(item.receiptId));
    const history = [...data.appeals,...pending].sort((a,b) => new Date(b.createdAt)-new Date(a.createdAt));
    outlet.innerHTML = `<div class="appeals-wrap"><section class="appeals-hero"><div><h1>Appeal a moderation decision</h1><p>Choose a decision and tell the moderator what context was missed. Your history is private and saved with your account.</p></div></section><p class="form-error" role="alert" data-appeals-error ${pageError ? "" : "hidden"}>${escapeHtml(pageError)}</p><div class="appeals-grid"><section class="info-card"><h2 class="card-eyebrow">Eligible decisions</h2>${events.length ? `<form class="appeal-form" data-appeal-form><label class="field"><span>Decision</span><select name="eventId" aria-describedby="appeal-decision-help" required>${events.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(decisionLabel(item))} · ${timeAgo(item.createdAt)} ago</option>`).join("")}</select></label><p class="appeal-field-help" id="appeal-decision-help">The reason for your selected decision appears below.</p><section class="appeal-decision-context" data-appeal-context aria-labelledby="appeal-selected-heading" aria-live="polite" aria-atomic="true">${decisionContext(events[0])}</section><label class="field"><span>What should the moderator know?</span><textarea name="statement" aria-describedby="appeal-statement-help" minlength="12" maxlength="600" rows="5" required placeholder="For example, were you quoting someone or describing the play?"></textarea></label><p class="appeal-field-help" id="appeal-statement-help">Use 12–600 characters to explain the context. This statement is private to you and the moderation team.</p><button class="btn btn-teal" type="submit">Submit appeal</button><p class="form-error" data-appeal-send-error role="alert" hidden></p></form>` : '<div class="adm-empty">There are no new eligible decisions on this account.</div>'}</section><section class="info-card"><div class="adm-head"><h2 class="card-eyebrow">My appeals</h2><button class="btn btn-ghost btn-sm" type="button" data-refresh-appeals>Refresh history</button></div><div class="appeal-history">${history.length ? history.map(historyItem).join("") : '<div class="adm-empty">No appeals submitted yet.</div>'}</div></section></div><div class="appeal-boundary"><b>Your right to human review</b><span>A member of the safety team considers your context and records a reason. A changed decision does not automatically publish the original contribution.</span></div></div>`;
    outlet.querySelector('[name="eventId"]')?.addEventListener("change",event => {
      const selected = events.find(item => item.id === event.target.value);
      const context = outlet.querySelector("[data-appeal-context]");
      if (context) context.innerHTML = decisionContext(selected);
    });
    outlet.querySelector("[data-refresh-appeals]")?.addEventListener("click",async event => {
      event.currentTarget.disabled = true;
      await refresh();
    });
    outlet.querySelector("[data-appeal-form]")?.addEventListener("submit",async event => {
      event.preventDefault();
      if (!current()) return;
      const form = event.currentTarget;
      const fields = new FormData(form);
      const selected = events.find(item => item.id === fields.get("eventId"));
      const statement = String(fields.get("statement") || "").trim();
      if (!selected || statement.length < 12 || statement.length > 600) return;
      if (attempts().some(item => item.receiptId === selected.receiptId)) { paint(); return; }
      const attempt = {id:"ap_" + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)),userId:owner,receiptId:selected.receiptId,moderationEventId:selected.id,statement,createdAt:new Date().toISOString(),status:"pending",durableStatus:"unavailable"};
      // Record identity before the request so response loss never creates a
      // second appeal. No confirmed server history is copied into local state.
      const persisted = keepPendingMemberAppeal(owner,attempt);
      const button = form.querySelector('button[type="submit"]');
      if (button) button.disabled = true;
      await deliver(attempt,form.querySelector("[data-appeal-send-error]"),persisted);
      if (button?.isConnected) button.disabled = false;
    });
    outlet.querySelectorAll("[data-retry-appeal]").forEach(button => button.addEventListener("click",async () => {
      const item = attempts().find(row => row.id === button.dataset.retryAppeal);
      if (!item || sending.has(item.id)) return;
      button.disabled = true;
      await deliver(item,outlet.querySelector("[data-appeals-error]"),keepPendingMemberAppeal(owner,item));
      if (button.isConnected) button.disabled = false;
    }));
    if (historyLoaded && caseFocusPending) {
      caseFocusPending = false;
      const target = selectedCase && [...outlet.querySelectorAll("[data-appeal-id]")].find(node => node.dataset.appealId === caseId);
      if (target && mayFocusCase) { target.focus({preventScroll:true}); target.scrollIntoView?.({block:"center"}); }
    }
  }

  async function deliver(attempt,errorNode,persisted) {
    if (!current() || sending.has(attempt.id)) return;
    sending.add(attempt.id);
    try {
      await persistAppealOnServer({appealId:attempt.id,receiptId:attempt.receiptId,localEventId:attempt.moderationEventId,userId:owner,statement:attempt.statement});
      forgetPendingMemberAppeal(owner,attempt.id);
      if (current()) { await refresh(); focusHistory(attempt.id); }
    } catch (error) {
      // Resolve a lost response or another-device duplicate against the server.
      let reconciled = false;
      try {
        const latest = await getMemberAppeals();
        if (current() && latest.appeals?.some(row => row.receiptId === attempt.receiptId)) {
          forgetPendingMemberAppeal(owner,attempt.id);
          data = latest; historyLoaded = true; pageError = ""; paint(); focusHistory(latest.appeals.find(row => row.receiptId === attempt.receiptId).id); reconciled = true;
        }
      } catch { /* Keep the immutable attempt for Retry delivery. */ }
      if (!reconciled && current()) {
        const message = `Delivery is not confirmed. ${persisted ? "Your statement is saved on this device; choose Retry delivery." : "Your statement is kept in this tab. Keep this page open and retry; this browser could not save it for a reload."}`;
        sending.delete(attempt.id);
        pageError = message;
        paint();
        focusHistory(attempt.id);
      }
    } finally { sending.delete(attempt.id); }
  }

  async function refresh() {
    try { const latest = await getMemberAppeals(); if (!current()) return; data = latest; historyLoaded = true; pageError = ""; paint(); }
    catch { if (!current()) return; pageError = "We couldn’t load your account’s appeal history. Choose Refresh history to try again. Nothing was submitted."; paint(); }
  }
  await refresh();
}
