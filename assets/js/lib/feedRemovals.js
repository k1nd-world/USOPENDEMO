import { safeConversationId } from "./conversation.js";
import { closeModal } from "./modal.js";

const INTERVAL = 30_000;
const MAX_IDS = 64;
const MAX_QUERY_LENGTH = 5000;
const FOCUSABLE = 'a[href], button:not([disabled]), input, textarea, select, summary, [tabindex]';
const RESPONSE_FIELDS = {
  postIds:"post", commentIds:"comment", erasedPostIds:"post", erasedCommentIds:"comment",
};
const CONTROL_KEYS = ["href", "name", "type", "data-action", "data-id", "data-mode", "data-user",
  "data-people-search", "data-comment-input", "data-profile-tab", "data-profile-like", "data-share-post", "data-share-reply"];

function removalBatches({posts, comments}) {
  const batches = [];
  let params = new URLSearchParams();
  let count = 0, size = 0;
  for (const [key, items] of [["post", posts], ["comment", comments]]) {
    const ids = new Set(items.filter(item => item.moderationStatus !== "removed").map(item => item.id).filter(safeConversationId));
    for (const id of ids) {
      const length = key.length + id.length + 2;
      if (count >= MAX_IDS || size + length > MAX_QUERY_LENGTH) {
        batches.push(params);
        params = new URLSearchParams();
        count = size = 0;
      }
      params.append(key, id);
      count++;
      size += length;
    }
  }
  if (count) batches.push(params);
  return batches;
}

export function startFeedRemovals({getContent, request, apply, onChange}) {
  const lifetime = new AbortController();
  let timer, running = false;
  async function check() {
    if (running || document.hidden || lifetime.signal.aborted) return;
    clearTimeout(timer);
    running = true;
    const changes = { postIds:[], commentIds:[], erasedPostIds:[], erasedCommentIds:[] };
    try {
      for (const batch of removalBatches(getContent())) {
        if (document.hidden || lifetime.signal.aborted) break;
        const result = await request(`/api/feed/removals?${batch}`, lifetime.signal);
        for (const [field, type] of Object.entries(RESPONSE_FIELDS)) {
          if (!Array.isArray(result[field])) continue;
          const asked = new Set(batch.getAll(type));
          changes[field].push(...result[field].filter(id => asked.has(id)));
        }
      }
    } catch (_) {
      // A missed check must leave the user's reading and writing uninterrupted.
    } finally {
      running = false;
      if (lifetime.signal.aborted) return;
      if (Object.values(changes).some(ids => ids.length)) {
        const changed = apply(changes);
        if (Object.values(changed).some(ids => ids.length)) onChange(changed);
      }
      if (!document.hidden) timer = setTimeout(check, INTERVAL);
    }
  }
  function onVisibility() {
    clearTimeout(timer);
    if (!document.hidden) void check();
  }
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onVisibility);
  void check();
  return () => {
    lifetime.abort();
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onVisibility);
  };
}

// Only redraw pages containing a withdrawn public post or reply. A session form
// elsewhere in the app, and controls in the persistent header, stay untouched.
export function refreshRemovedContent({postIds, commentIds, erasedPostIds = [], erasedCommentIds = []}, render) {
  const changedPosts = [...postIds, ...erasedPostIds], changedComments = [...commentIds, ...erasedCommentIds];
  const photo = document.querySelector?.(".modal-overlay.show [data-open-photo-post]");
  if (photo && changedPosts.includes(photo.dataset.openPhotoPost)) {
    photo.remove();
    closeModal();
  }
  const preview = document.querySelector?.(".modal-overlay.show [data-feed-post-preview]");
  if (preview && changedPosts.includes(preview.dataset.feedPostPreview)) {
    preview.textContent = "";
    closeModal();
  }
  const report = document.querySelector?.("[data-feed-report-id]");
  if (report && (report.dataset.feedReportType === "post" ? changedPosts : changedComments).includes(report.dataset.feedReportId)) {
    report.textContent = "This contribution is no longer available.";
  }
  const outlet = document.getElementById("outlet");
  const candidates = [
    ...changedPosts.flatMap(id => [`post-${id}`, `activity-post-${id}`]),
    ...changedComments.flatMap(id => [`comment-${id}`, `activity-reply-${id}`]),
  ];
  const quotes = [...(outlet?.querySelectorAll?.("[data-feed-quote-post]") || [])];
  if (!outlet || (!candidates.some(id => outlet.contains(document.getElementById(id)))
    && !quotes.some(quote => changedPosts.includes(quote.dataset.feedQuotePost)))) return;
  const active = document.activeElement;
  const scope = outlet.contains(active) ? active.closest("[id]") : null;
  const matches = element => element.tagName === active.tagName
    && CONTROL_KEYS.every(key => element.getAttribute(key) === active.getAttribute(key));
  const position = scope && [...scope.querySelectorAll(FOCUSABLE)].filter(matches).indexOf(active);
  const selection = typeof active?.selectionStart === "number" ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  render();
  if (!scope || document.activeElement !== document.body) return;
  const replacement = document.getElementById(scope.id);
  let target = replacement && (active === scope ? replacement : [...replacement.querySelectorAll(FOCUSABLE)].filter(matches)[position]);
  if (!target && active.matches?.("[data-comment-input]")) target = replacement?.querySelector("[data-comment-draft-copy]");
  if (!target && replacement?.hasAttribute?.("tabindex")) target = replacement;
  if (!target) target = outlet.querySelector('.conversation-back, [data-profile-tab][aria-pressed="true"], [data-action="feed-mode"][aria-pressed="true"]');
  target?.focus({preventScroll:true});
  if (selection && target?.tagName === active.tagName) target.setSelectionRange?.(...selection);
}
