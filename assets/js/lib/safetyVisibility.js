const STORAGE = "k1nd.safety-hidden.v1:";
const CONTENT_ID = /^[A-Za-z0-9_.-]{1,160}$/;
const REACTION_ID = /^arena_msg_[0-9a-f]{32}$/;
const PUBLIC_AVATAR = /^\/api\/profile\/avatars\/([a-f0-9]{32})\.jpg$/;
const DEFAULT_AVATAR_URL = "/assets/images/profile-avatar.svg";
const memory = new Map();
let actor = "guest";
let accountHidden = new Set();

export function setSafetyVisibility(userId, reports = [], links = []) {
  actor = userId || "guest";
  accountHidden = new Set(links.map(keyFor).filter(Boolean));
  for (const report of reports) {
    if (report.reporterId === userId && ["post","comment"].includes(report.targetType) && CONTENT_ID.test(report.targetId)) {
      accountHidden.add(report.targetType + ":" + report.targetId);
    }
  }
}

function keyFor(link) {
  if (typeof link !== "string" || !link.startsWith("/") || link.startsWith("//")) return null;
  const avatar = publicAvatarVersion(link);
  if (avatar) return "avatar:" + avatar;
  const url = new URL(link, "https://k1nd.invalid");
  if (url.origin !== "https://k1nd.invalid") return null;
  const one = name => url.searchParams.getAll(name).length === 1 ? url.searchParams.get(name) : null;
  const post = one("post"), reply = one("reply"), reaction = one("reaction");
  if (url.pathname === "/arena" && reaction && REACTION_ID.test(reaction)) return "reaction:" + reaction;
  if (!["/", "/feed"].includes(url.pathname) || !post || !CONTENT_ID.test(post)) return null;
  if (url.searchParams.has("reply")) return reply && CONTENT_ID.test(reply) ? "comment:" + reply : null;
  return "post:" + post;
}

function hidden(key) {
  if (accountHidden.has(key) || memory.get(actor)?.has(key)) return true;
  try { return localStorage.getItem(STORAGE + actor + ":" + key) === "1"; }
  catch (_) { return false; }
}

export function hideReportedLink(link) {
  const key = keyFor(link);
  if (!key) return false;
  if (!memory.has(actor)) memory.set(actor, new Set());
  memory.get(actor).add(key);
  try { localStorage.setItem(STORAGE + actor + ":" + key, "1"); }
  catch (_) { /* Current-page visibility still works without browser storage. */ }
  return true;
}

export function isSafetyHiddenPost(id) { return hidden("post:" + id); }
export function isSafetyHiddenComment(id) { return hidden("comment:" + id); }
export function isSafetyHiddenReaction(id) { return hidden("reaction:" + id); }

export function publicAvatarVersion(url) {
  if (typeof url !== "string") return null;
  const match = PUBLIC_AVATAR.exec(url);
  return match?.[0] === url ? match[1] : null;
}

export function visibleAvatarUrl(url) {
  const version = publicAvatarVersion(url);
  return version && hidden("avatar:" + version) ? DEFAULT_AVATAR_URL : url;
}

export function subscribeSafetyVisibility(listener) {
  const onStorage = event => {
    if (event.key?.startsWith(STORAGE + actor + ":")) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
