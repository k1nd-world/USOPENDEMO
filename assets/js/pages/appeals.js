import { useCurrentUser, getState, submitAppeal, markAppealDurability, canRetryAppeal, beginAppealRetry, isAppealDeliveryInFlight, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo } from "../lib/util.js";
import { toast } from "../lib/ui.js";
import { persistAppealOnServer } from "../serverEvidence.js?v=4.24.1.brand1";
import { isPublicExperience } from "../lib/publicExperience.js?v=4.24.1.brand1";
import { moderationReason } from "../lib/moderationCopy.js";

const APPEALABLE = new Set(["warning", "block", "review_rejected", "review_required"]);
const retryingAppeals = new Set();

function decisionLabel(item) {
  const content = { post:"Post", comment:"Comment" }[item.contentType] || "Contribution";
  const outcome = {
    warning:"needs an edit", block:"blocked", review_rejected:"review declined", review_required:"held for review",
  }[item.eventType] || "moderated";
  return `${content} ${outcome}`;
}

function decisionContext(item, publicMode = true) {
  if (!item) return "";
  const date = new Date(item.createdAt).toLocaleString(undefined, { dateStyle:"medium", timeStyle:"short" });
  // Show the recorded reason and safe metadata, never the restricted original.
  const decision = {
    category:item.context?.category || item.category || item.originalCategory,
    outcome:{warning:"warning",block:"block",review_required:"review",review_rejected:"review"}[item.eventType],
  };
  const reason = item.eventType === "review_rejected" ? "A moderator declined this contribution after review." : moderationReason(decision);
  return `<h3 id="appeal-selected-heading">${escapeHtml(decisionLabel(item))}</h3>
    <time datetime="${escapeHtml(item.createdAt)}">${escapeHtml(date)}</time>
    <p><strong>Reason</strong> ${escapeHtml(publicMode ? reason : item.reason || "No reason was recorded.")}</p>
    ${publicMode && item.reason ? `<details><summary>Decision details</summary><p>${escapeHtml(item.reason)}</p></details>` : ""}`;
}

function statusCopy(status, publicMode = false) {
  if (publicMode) return {
    pending:"Your appeal was received. A moderator has not recorded a decision yet. Check this page again for the outcome.",
    upheld:"The original decision stays in place. Read the review reason below.",
    overturned:"The original decision was changed after review. An appeal does not automatically publish your original contribution.",
    corrected:"The moderator changed the decision category. Read the review reason below.",
  }[status] || "A review update is available.";
  return {
    pending:publicMode ? "A decision is pending." : "A moderator will review the original context and policy evidence.",
    upheld:"The original moderation decision was upheld.",
    overturned:"The moderator overturned the original decision.",
    corrected:"The moderator changed the decision category.",
  }[status] || status;
}

function appealHistory(item, state, user, publicMode) {
  const adjudication = state.adjudications.find((row) => row.appealId === item.id);
  const retrying = item.status === "pending" && retryingAppeals.has(item.id);
  const retryable = canRetryAppeal(user, item);
  const pending = item.status === "pending";
  const inFlight = isAppealDeliveryInFlight(item);
  const unconfirmed = item.durableStatus === "unavailable" || (item.durableStatus === "pending" && !inFlight);
  const delivery = {
    stored:"Delivery confirmed", unavailable:"Saved on this device. Delivery is not confirmed.",
    pending:inFlight ? "Sending your appeal…" : "Saved on this device. Delivery is not confirmed.",
  }[item.durableStatus] || "Example appeal";
  const decision = pending && unconfirmed
    ? "We haven’t confirmed that your appeal reached the moderation team. Choose Retry delivery; your statement is kept."
    : pending && item.durableStatus === "pending"
      ? "Waiting for delivery confirmation."
      : statusCopy(item.status, publicMode);
  const badge = pending && unconfirmed ? "Delivery unconfirmed"
    : pending && item.durableStatus === "pending" ? "Sending"
      : pending && item.durableStatus === "stored" ? "Awaiting review"
        : ({upheld:"Decision upheld",overturned:"Decision changed",corrected:"Category corrected"}[item.status] || "Review update");
  return `<article data-appeal-id="${escapeHtml(item.id)}">
    <div><span class="badge ${pending ? "badge-review" : item.status === "upheld" ? "badge-warn" : "badge-ok"}">${escapeHtml(badge)}</span><small>${timeAgo(item.createdAt)} ago</small></div>
    <p>“${escapeHtml(item.statement)}”</p><b>${escapeHtml(decision)}</b>
    <small class="appeal-durable ${escapeHtml(item.durableStatus || "seeded")}" role="status">${escapeHtml(delivery)}</small>
    ${retryable || retrying ? `<div><button class="btn btn-ghost btn-sm" type="button" data-retry-appeal="${escapeHtml(item.id)}" ${retrying ? "disabled" : ""}>${retrying ? "Retrying…" : "Retry delivery"}</button></div>` : ""}
    ${adjudication ? `<small>${publicMode ? "Review" : "Moderator"} reason: ${escapeHtml(adjudication.notes)}</small>` : ""}
  </article>`;
}

async function deliverAppeal(appeal, publicMode) {
  try {
    const receipt = await persistAppealOnServer({
      appealId:appeal.id, receiptId:appeal.receiptId,
      localEventId:appeal.moderationEventId, userId:appeal.userId, statement:appeal.statement,
    });
    retryingAppeals.delete(appeal.id);
    markAppealDurability(appeal.id, "stored", receipt);
    if (useCurrentUser().id === appeal.userId)
      toast(receipt.status && receipt.status !== "pending" ? "Appeal delivery confirmed. A review decision is available." : publicMode ? "Appeal received for review" : "Appeal stored for human review");
  } catch (_) {
    retryingAppeals.delete(appeal.id);
    markAppealDurability(appeal.id, "unavailable");
    if (useCurrentUser().id === appeal.userId) toast("Your statement is saved on this device. Delivery is not confirmed. Choose Retry delivery.");
  }
}

export function renderAppeals(outlet) {
  if (!isServerAuthenticated()) {
    outlet.innerHTML = `<div class="appeals-wrap"><section class="product-access-card"><h1>Your appeals</h1><p>Sign in to view your moderation decisions and track your appeals.</p><a class="btn btn-teal" data-link href="/sign-in?next=appeals">Sign in</a></section></div>`;
    return;
  }
  const user = useCurrentUser();
  const state = getState();
  const publicMode = isPublicExperience();
  const appeals = state.appeals.filter((item) => item.userId === user.id).sort((a,b) => new Date(b.createdAt)-new Date(a.createdAt));
  const pendingFor = new Set(appeals.filter((item) => item.status === "pending").map((item) => item.moderationEventId));
  const events = state.moderationEvents.filter((item) => item.userId === user.id && APPEALABLE.has(item.eventType) && !pendingFor.has(item.id)).sort((a,b) => new Date(b.createdAt)-new Date(a.createdAt)).slice(0,12);
  outlet.innerHTML = `<div class="appeals-wrap">
    <section class="appeals-hero"><div><h1>Appeal a moderation decision</h1><p>${publicMode ? "Choose a decision and tell the moderator what context was missed." : "Tell a moderator what the first decision missed. The original audit event stays intact; any correction creates a linked adjudication and regression-learning item."}</p></div></section>
    <div class="appeals-grid">
      <section class="info-card"><h2 class="card-eyebrow">Eligible decisions</h2>${events.length ? `<form class="appeal-form" data-appeal-form>
        <label class="field"><span>Decision</span><select name="eventId" aria-describedby="appeal-decision-help" required>${events.map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(decisionLabel(item))} · ${timeAgo(item.createdAt)} ago</option>`).join("")}</select></label>
        <p class="appeal-field-help" id="appeal-decision-help">The reason for your selected decision appears below.</p>
        <section class="appeal-decision-context" data-appeal-context aria-labelledby="appeal-selected-heading" aria-live="polite" aria-atomic="true">${decisionContext(events[0], publicMode)}</section>
        <label class="field"><span>What should the moderator know?</span><textarea name="statement" aria-describedby="appeal-statement-help" minlength="12" maxlength="600" rows="5" required placeholder="For example, were you quoting someone or describing the play?"></textarea></label>
        <p class="appeal-field-help" id="appeal-statement-help">Use 12–600 characters to explain the context.</p>
        <button class="btn btn-teal" type="submit">Submit appeal</button>
      </form>` : `<div class="adm-empty">There are no new eligible decisions on this account.</div>`}</section>
      <section class="info-card"><div class="card-eyebrow">My appeals</div><div class="appeal-history">${appeals.length ? appeals.map((item) => appealHistory(item, state, user, publicMode)).join("") : `<div class="adm-empty">No appeals submitted yet.</div>`}</div></section>
    </div>
    <div class="appeal-boundary"><b>${publicMode ? "Your right to human review" : "Appeals are a safety control"}</b><span>${publicMode ? "A member of the safety team considers your context and records the reason for the final decision." : "They catch context errors, reveal language gaps and prevent the policy from learning directly from raw user submissions. Only adjudicated corrections enter the regression backlog."}</span></div>
  </div>`;
  outlet.querySelector('[name="eventId"]')?.addEventListener("change", (event) => {
    const selected = events.find((item) => item.id === event.target.value);
    const context = outlet.querySelector("[data-appeal-context]");
    if (context) context.innerHTML = decisionContext(selected, publicMode);
  });
  outlet.querySelector("[data-appeal-form]")?.addEventListener("submit", async (event) => {
    event.preventDefault(); const data = new FormData(event.currentTarget);
    const result = submitAppeal(useCurrentUser(), data.get("eventId"), data.get("statement"));
    if (!result.ok) { toast(result.error); return; }
    await deliverAppeal(result.appeal, publicMode);
  });
  outlet.querySelectorAll("[data-retry-appeal]").forEach((button) => button.addEventListener("click", async () => {
    const appealId = button.dataset.retryAppeal;
    if (retryingAppeals.has(appealId)) return;
    retryingAppeals.add(appealId);
    const result = beginAppealRetry(useCurrentUser(), appealId);
    if (!result.ok) { retryingAppeals.delete(appealId); toast(result.error); return; }
    await deliverAppeal(result.appeal, publicMode);
  }));
}
