import { getProfile } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo } from "./util.js";
import { submissionKind, submissionTitle, submissionPublicationHref, submissionContextHref } from "./submissionPresentation.js";

const mounts = new WeakMap();

export function mountSubmissionReview(panel, hasAccess) {
  if (!panel) return () => {};
  mounts.get(panel)?.();
  let alive = true, loading = false, loaded = false, version = 0, rows = [];
  const busy = new Set(), reasons = new Map();
  const current = () => alive && panel.isConnected && hasAccess();
  panel.innerHTML = `<div class="adm-head"><div><h3>Submitted posts, comments and replies</h3><p class="adm-intro">Private server queue. Read the original in context and inspect any attachment before deciding. Your reason will be visible to the author; leave out restricted wording and private evidence.</p></div><span class="adm-count" data-submission-review-count>Loading…</span></div>
    <button class="btn btn-ghost" type="button" data-submission-review-refresh>Refresh submissions</button>
    <p class="form-error" role="alert" data-submission-review-load-error hidden></p>
    <div role="status" tabindex="-1" data-submission-decision-feedback></div>
    <div data-submission-review-list></div>`;
  const find = name => panel.querySelector(`[data-${name}]`);
  const refresh = find("submission-review-refresh"), error = find("submission-review-load-error");
  const feedback = find("submission-decision-feedback"), list = find("submission-review-list");
  function count() {
    find("submission-review-count").textContent = loading ? "Loading…" : loaded ? `${rows.length} pending` : "Not confirmed";
    refresh.disabled = loading || busy.size > 0;
    if (!rows.length && !loading && loaded) list.innerHTML = '<div class="adm-empty">No submitted contributions are awaiting review.</div>';
  }
  function preserveReasons() {
    list.querySelectorAll("[data-submission-review]").forEach(form => reasons.set(form.dataset.submissionReview, form.elements.reason.value));
  }
  function paintRows() {
    list.innerHTML = rows.map(item => {
      const context = submissionContextHref(item), kind = submissionKind(item);
      return `<form class="review-item" data-submission-review="${escapeHtml(item.id)}">
        <div class="review-item-head"><strong>${escapeHtml(getProfile(item.userId)?.displayName || item.userId)}</strong><span>${submissionTitle(item)} · ${escapeHtml(item.sport || "Conversation")} · ${timeAgo(item.createdAt)} ago</span></div>
        ${context ? `<p><a href="${escapeHtml(context)}" target="_blank" rel="noopener">Open ${kind === "reply" ? "parent reply and conversation" : "conversation"} context</a></p>` : ""}
        <div class="reported-content">${escapeHtml(item.text)}</div>
        ${item.metadata?.imageUrl ? `<a href="${escapeHtml(item.metadata.imageUrl)}" target="_blank" rel="noopener" aria-label="Inspect submitted image"><img src="${escapeHtml(item.metadata.imageUrl)}" alt="${escapeHtml(item.metadata.imageAlt || "Submitted image")}" style="display:block;max-width:100%;max-height:360px;object-fit:contain;margin:12px 0"></a>` : ""}
        <label class="field"><span>Reason for the author</span><textarea name="reason" required minlength="12" maxlength="600" rows="3" placeholder="Explain the decision in safe, clear language.">${escapeHtml(reasons.get(item.id) || "")}</textarea></label>
        <p class="form-error" data-submission-error role="alert" hidden></p>
        <div class="report-actions"><button class="btn btn-teal btn-sm" type="submit" name="decision" value="approved">Approve and publish ${kind}</button><button class="btn btn-danger btn-sm" type="submit" name="decision" value="declined">Decline ${kind}</button></div>
      </form>`;
    }).join("");
    list.querySelectorAll("[data-submission-review]").forEach(form => form.addEventListener("submit", async event => {
      event.preventDefault();
      const id = form.dataset.submissionReview, decision = event.submitter?.value;
      if (!current() || loading || busy.has(id) || !["approved", "declined"].includes(decision)) return;
      const buttons = [...form.querySelectorAll("button")], rowError = form.querySelector("[data-submission-error]");
      const reason = form.elements.reason.value;
      reasons.set(id, reason); busy.add(id); count();
      buttons.forEach(button => { button.disabled = true; }); form.setAttribute("aria-busy", "true"); rowError.hidden = true;
      try {
        const payload = await serverRequest("/api/submissions/resolve", { method:"POST", headers:{ "Content-Type":"application/json" },
          body:JSON.stringify({ submissionId:id, decision, reason }) });
        if (!current()) return;
        const confirmed = payload.submission;
        if (payload.durable !== true || confirmed?.id !== id || confirmed.status !== decision) throw new Error("We couldn’t confirm this review decision. Refresh submissions to check before trying again.");
        const kind = submissionKind(confirmed), publication = submissionPublicationHref(confirmed);
        feedback.innerHTML = `<p>${decision === "approved" ? `${submissionTitle(confirmed)} approved and published.` : `${submissionTitle(confirmed)} declined. The author can read your reason.`}${publication ? ` <a href="${escapeHtml(publication)}" target="_blank" rel="noopener">View ${kind}</a>` : ""}</p>`;
        const restoreFocus = form.contains(document.activeElement);
        rows = rows.filter(item => item.id !== id); reasons.delete(id); form.remove();
        if (restoreFocus) feedback.focus();
      } catch (problem) {
        if (!current()) return;
        rowError.textContent = problem.message || "The decision was not confirmed. Your reason is still here. Refresh submissions to check or try again.";
        rowError.hidden = false;
      } finally {
        busy.delete(id);
        if (current()) { buttons.forEach(button => { button.disabled = false; }); form.setAttribute("aria-busy", "false"); count(); }
      }
    }));
    count();
  }
  async function load() {
    if (!current() || loading || busy.size) return;
    const ticket = ++version; preserveReasons(); loading = true; count(); error.hidden = true;
    list.setAttribute("aria-busy", "true");
    try {
      const payload = await serverRequest("/api/submissions/review");
      if (!current() || ticket !== version) return;
      if (!Array.isArray(payload.submissions)) throw new Error("The private queue could not be confirmed.");
      rows = payload.submissions; loaded = true; paintRows();
    } catch (problem) {
      if (!current() || ticket !== version) return;
      error.textContent = problem.message || "The private queue could not be loaded. Refresh submissions to retry."; error.hidden = false;
    } finally {
      if (current() && ticket === version) { loading = false; count(); list.setAttribute("aria-busy", "false"); }
    }
  }
  function cleanup() { alive = false; version++; rows = []; reasons.clear(); busy.clear(); }
  mounts.set(panel, cleanup);
  refresh.addEventListener("click", load); load();
  return cleanup;
}
