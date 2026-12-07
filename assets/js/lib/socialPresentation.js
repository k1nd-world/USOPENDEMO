import { escapeHtml, timeAgo } from "./util.js";

const profileTabs = new Set(["posts", "replies", "about", "followers", "following"]);
const segment = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/;
const dateAndTime = new Intl.DateTimeFormat("en-GB", { dateStyle:"long", timeStyle:"short" });

export function profileSocialSignIn(path, tab, postId) {
  const params = new URLSearchParams({ next:"public-profile", profile:path.split("/").pop() });
  if (profileTabs.has(tab)) params.set("tab", tab);
  if (postId) params.set("activity", postId);
  return `/sign-in?${params}`;
}

export function returnToSocialProfile(params) {
  const profile = params.get("profile") || "", tab = params.get("tab"), activity = params.get("activity");
  if (!segment.test(profile)) return "/feed";
  return `/user/${encodeURIComponent(profile)}${profileTabs.has(tab) ? "?tab=" + tab : ""}${activity && tab === "posts" && segment.test(activity) ? "#activity-post-" + encodeURIComponent(activity) : ""}`;
}

export function postDateHtml(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return "";
  const relative = escapeHtml(`${timeAgo(value)} ago`), datetime = date.toISOString();
  return `<details class="post-date"><summary aria-label="Posted ${relative}. Show full date and time"><time datetime="${datetime}">${relative}</time></summary><time class="post-date-full" datetime="${datetime}">${escapeHtml(dateAndTime.format(date))}</time></details>`;
}

export function postTextHtml(text) {
  const parts = String(text || "").split(/(https:\/\/www\.instagram\.com\/k1nd\.world\/p\/[A-Za-z0-9_-]+\/)(?=\s|$)/g);
  return parts.map((part, index) => index % 2
    ? `<a class="text-link" href="${escapeHtml(part)}" target="_blank" rel="noopener noreferrer">Original on Instagram</a>`
    : escapeHtml(index + 1 < parts.length ? part.replace(/\n\s*\n\s*$/, "\n") : part)).join("");
}

export function showSocialError(scope, error) {
  const message = scope?.querySelector("[data-social-error]");
  if (message) {
    message.textContent = error || "";
    message.hidden = !error;
  }
}
