import { canPublish, getState, isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";
import { submissionKind, submissionTitle, submissionPublicationHref, submissionContextHref } from "../lib/submissionPresentation.js";
import { privateCaseId, privateCaseSignInHref } from "../lib/privateCase.js";

const statuses = {
  pending: { label: "Under review", className: "badge-review" },
  approved: { label: "Published", className: "badge-ok" },
  declined: { label: "Not published", className: "badge-warn" },
};
const dateAndTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function submissionDate(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? dateAndTime.format(date) : "";
}

function submissionCard(item, highlighted) {
  const state = statuses[item.status];
  if (!state) return "";
  const created = submissionDate(item.createdAt);
  const resolved = submissionDate(item.resolvedAt);
  const sport = item.sport ? item.sport[0].toUpperCase() + item.sport.slice(1) : "";
  const kind = submissionKind(item), title = submissionTitle(item);
  const publicationHref = submissionPublicationHref(item), contextHref = submissionContextHref(item);
  const publicationLink = publicationHref
    ? `<a class="btn btn-ghost" href="${escapeHtml(publicationHref)}">View ${kind}</a>` : "";
  const message = item.status === "pending"
    ? `Your ${kind} has been received and is private while a moderator reviews it. Refresh status for the decision.`
    : item.status === "approved" ? `A moderator approved your ${kind} and it was published.`
    : `A moderator declined this ${kind}. Use the reason below when writing a new ${kind}.`;
  const reason = item.decisionReason || item.reason;

  return `<li><article class="info-card submission-card${highlighted ? " submission-card-highlighted" : ""}" data-submission-id="${escapeHtml(item.id)}" tabindex="-1">
    <div class="submission-card-header">
      <div><h2>${sport ? `${escapeHtml(sport)} ${kind}` : title}</h2>
        ${created ? `<p class="muted">Sent <time datetime="${escapeHtml(item.createdAt)}">${escapeHtml(created)}</time></p>` : ""}
      </div>
      <span class="badge ${state.className}">${state.label}</span>
    </div>
    <p>${message}</p>
    ${item.status !== "pending" && reason ? `<p>${escapeHtml(reason)}</p>` : ""}
    ${resolved ? `<p class="muted">Decided <time datetime="${escapeHtml(item.resolvedAt)}">${escapeHtml(resolved)}</time></p>` : ""}
    ${publicationLink}
    ${!publicationHref && contextHref ? `<a class="btn btn-ghost" href="${escapeHtml(contextHref)}">Return to conversation</a>` : ""}
    ${item.status === "declined" && kind === "post" && canPublish(useCurrentUser()) ? '<a class="btn btn-ghost" data-link href="/create">Write a new post</a>' : ""}
  </article></li>`;
}

export function renderSubmissions(outlet) {
  const signedIn = isServerAuthenticated();
  const user = useCurrentUser();
  const sentId = new URLSearchParams(window.location.search).get("sent");
  const requestedCase = new URLSearchParams(window.location.search).has("case"), caseId = privateCaseId(window.location.search);
  const hasEarlierItems = signedIn && getState().reviewQueue.some(item => item.userId === user.id && ["post", "comment"].includes(item.contentType));
  outlet.innerHTML = `<section class="submissions-wrap" aria-labelledby="submissions-title">
    <div class="submissions-heading">
      ${signedIn ? '<a class="text-link" data-link href="/profile">Back to my profile</a>' : ""}
      <h1 id="submissions-title" tabindex="-1">My submissions</h1>
      <p>Track posts, comments and replies received for review. Pending submissions stay private to you and the moderation team.</p>
      ${signedIn ? '<button class="btn btn-ghost" type="button" data-refresh-submissions>Refresh status</button>' : ""}
    </div>
    ${signedIn ? '<p class="submission-feedback" data-submission-feedback role="status"></p><div data-submission-results aria-busy="true"></div>' : `<div class="info-card submission-card">
      <h2>Sign in to see your submissions</h2>
      <a class="btn btn-teal" data-link href="${escapeHtml(privateCaseSignInHref("submission",window.location.search))}">Sign in</a>
    </div>`}
    ${hasEarlierItems ? '<p class="submission-legacy muted">Earlier preview posts and comments saved only on this device were not delivered through this queue. My submissions shows contributions received by the server.</p>' : ""}
  </section>`;
  if (!signedIn) return;

  const section = outlet.querySelector(".submissions-wrap");
  const results = section.querySelector("[data-submission-results]");
  const feedback = section.querySelector("[data-submission-feedback]");
  const refresh = section.querySelector("[data-refresh-submissions]");
  const current = () => section.isConnected && isServerAuthenticated() && useCurrentUser().id === user.id;
  let loading = false;
  let caseFocusPending = requestedCase;
  if (sentId) section.querySelector("h1").focus();

  const load = async () => {
    if (!current() || loading) return;
    loading = true; refresh.disabled = true;
    feedback.textContent = "Loading your submissions…";
    results.setAttribute("aria-busy", "true");
    try {
      const { submissions } = await serverRequest("/api/submissions");
      if (!current()) return;
      if (!Array.isArray(submissions)) throw new Error("Missing submissions");
      const sent = submissions.find(item => item.id === sentId);
      const selected = caseId && submissions.find(item => item.id === caseId);
      feedback.textContent = requestedCase && !selected ? "This submission is not available to this account. Your other submissions are below." : selected ? `${submissionTitle(selected)} decision: ${statuses[selected.status]?.label || "Update available"}.` : sent ? `${submissionTitle(sent)} received for review.` : "";
      results.innerHTML = submissions.length ? `<ul class="submissions-list">${submissions.map(item => submissionCard(item, item.id === (caseId || sentId))).join("")}</ul>`
        : `<div class="info-card submission-card">
            <h2>No submissions sent for review yet</h2>
            <p>When you send a post, comment or reply for review, its status will appear here.</p>
            <a class="btn btn-ghost" data-link href="${canPublish(user) ? "/create" : "/feed"}">${canPublish(user) ? "Create a post" : "Browse the feed"}</a>
          </div>`;
      if (caseFocusPending) {
        caseFocusPending = false;
        const target = selected && [...results.querySelectorAll("[data-submission-id]")].find(node => node.dataset.submissionId === caseId);
        const active = document.activeElement, heading = section.querySelector("h1");
        if (target && (!active || !active.isConnected || active === document.body || active === document.documentElement || active === heading)) {
          target.focus({preventScroll:true}); target.scrollIntoView?.({block:"center"});
        }
      }
    } catch {
      if (!current()) return;
      feedback.textContent = "";
      results.innerHTML = `<div class="info-card submission-card">
        <p role="alert">We couldn’t load your submissions. Try again.</p>
        <button class="btn btn-teal" type="button" data-retry-submissions>Try again</button>
      </div>`;
      results.querySelector("[data-retry-submissions]").addEventListener("click", async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        await load();
        if (current()) (results.querySelector("[data-retry-submissions]") || section.querySelector("h1")).focus();
      });
    } finally {
      loading = false;
      if (current()) { results.setAttribute("aria-busy", "false"); refresh.disabled = false; }
    }
  };

  refresh.addEventListener("click", load); load();
}
