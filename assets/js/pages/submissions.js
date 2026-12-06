import { canPublish, getState, isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";

const statuses = {
  pending: { label: "Under review", className: "badge-review", message: "Your post has been received and is private while a moderator reviews it. Check My submissions again for the decision." },
  approved: { label: "Published", className: "badge-ok", message: "A moderator approved your post and it was published. Choose View post to open it." },
  declined: { label: "Not published", className: "badge-warn", message: "A moderator declined this post. Use the reason below when writing a new post." },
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
  const publicationLink = item.status === "approved" && item.postId
    ? `<a class="btn btn-ghost" href="/feed?post=${encodeURIComponent(item.postId)}">View post</a>` : "";
  const reason = item.decisionReason || item.reason;

  return `<li><article class="info-card submission-card${highlighted ? " submission-card-highlighted" : ""}">
    <div class="submission-card-header">
      <div><h2>${sport ? `${escapeHtml(sport)} post` : "Post"}</h2>
        ${created ? `<p class="muted">Sent <time datetime="${escapeHtml(item.createdAt)}">${escapeHtml(created)}</time></p>` : ""}
      </div>
      <span class="badge ${state.className}">${state.label}</span>
    </div>
    <p>${state.message}</p>
    ${item.status !== "pending" && reason ? `<p>${escapeHtml(reason)}</p>` : ""}
    ${resolved ? `<p class="muted">Decided <time datetime="${escapeHtml(item.resolvedAt)}">${escapeHtml(resolved)}</time></p>` : ""}
    ${publicationLink}
    ${item.status === "declined" && canPublish(useCurrentUser()) ? '<a class="btn btn-ghost" data-link href="/create">Write a new post</a>' : ""}
  </article></li>`;
}

export function renderSubmissions(outlet) {
  const signedIn = isServerAuthenticated();
  const user = useCurrentUser();
  const sentId = new URLSearchParams(window.location.search).get("sent");
  const hasEarlierPosts = signedIn && getState().reviewQueue.some(item => item.userId === user.id && item.contentType === "post");
  outlet.innerHTML = `<section class="submissions-wrap" aria-labelledby="submissions-title">
    <div class="submissions-heading">
      ${signedIn ? '<a class="text-link" data-link href="/profile">Back to my profile</a>' : ""}
      <h1 id="submissions-title" tabindex="-1">My submissions</h1>
      <p>Track posts you sent for review. Only you and the moderation team can see your submissions.</p>
    </div>
    ${signedIn ? '<p class="submission-feedback" data-submission-feedback role="status"></p><div data-submission-results aria-busy="true"></div>' : `<div class="info-card submission-card">
      <h2>Sign in to see your submissions</h2>
      <a class="btn btn-teal" data-link href="/sign-in?next=submissions">Sign in</a>
    </div>`}
    ${hasEarlierPosts ? '<p class="submission-legacy muted">Earlier posts submitted from this browser were saved on this device. My submissions tracks posts received by the server.</p>' : ""}
  </section>`;
  if (!signedIn) return;

  const section = outlet.querySelector(".submissions-wrap");
  const results = section.querySelector("[data-submission-results]");
  const feedback = section.querySelector("[data-submission-feedback]");
  if (sentId) section.querySelector("h1").focus();

  const load = async () => {
    feedback.textContent = "Loading your submissions…";
    results.setAttribute("aria-busy", "true");
    try {
      const { submissions } = await serverRequest("/api/submissions");
      if (!section.isConnected || !isServerAuthenticated() || useCurrentUser().id !== user.id) return;
      feedback.textContent = submissions.some(item => item.id === sentId) ? "Post sent for review." : "";
      results.innerHTML = submissions.length ? `<ul class="submissions-list">${submissions.map(item => submissionCard(item, item.id === sentId)).join("")}</ul>`
        : `<div class="info-card submission-card">
            <h2>No posts sent for review yet</h2>
            <p>When you send a post for review, its status will appear here.</p>
            <a class="btn btn-ghost" data-link href="${canPublish(user) ? "/create" : "/feed"}">${canPublish(user) ? "Create a post" : "Browse the feed"}</a>
          </div>`;
    } catch {
      if (!section.isConnected || useCurrentUser().id !== user.id) return;
      feedback.textContent = "";
      results.innerHTML = `<div class="info-card submission-card">
        <p role="alert">We couldn’t load your submissions. Try again.</p>
        <button class="btn btn-teal" type="button" data-retry-submissions>Try again</button>
      </div>`;
      results.querySelector("[data-retry-submissions]").addEventListener("click", async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        await load();
        if (section.isConnected) (results.querySelector("[data-retry-submissions]") || section.querySelector("h1")).focus();
      });
    } finally {
      results.setAttribute("aria-busy", "false");
    }
  };

  load();
}
