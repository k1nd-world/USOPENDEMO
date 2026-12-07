const DISMISSED_KEY = "k1nd.feed-welcome.dismissed.v1";
let dismissedInThisPage = false;
const attached = new WeakSet();

function dismissed() {
  if (dismissedInThisPage) return true;
  for (const name of ["localStorage", "sessionStorage"]) {
    try { if (globalThis[name]?.getItem(DISMISSED_KEY) === "1") return true; }
    catch (_) { /* A blocked preference store must not prevent browsing. */ }
  }
  return false;
}

function rememberDismissal() {
  dismissedInThisPage = true;
  for (const name of ["localStorage", "sessionStorage"]) {
    try {
      if (!globalThis[name]) continue;
      globalThis[name].setItem(DISMISSED_KEY, "1");
      return;
    } catch (_) { /* Retain the dismissal in this page if storage is blocked. */ }
  }
}

export function feedWelcomeHtml({ signedIn = false, readingConversation = false } = {}) {
  if (signedIn || readingConversation || dismissed()) return "";
  return `<section class="feed-first-visit" data-feed-welcome aria-labelledby="feed-welcome-title">
    <div class="feed-first-visit-heading"><h2 id="feed-welcome-title">Welcome to K1ND.WORLD</h2>
      <button type="button" class="btn btn-quiet btn-sm" data-feed-welcome-dismiss aria-label="Dismiss welcome">Dismiss</button></div>
    <p>Browse sports conversations as a guest. Posts and comments are checked before they appear.</p>
    <p>Create a profile with your host’s invitation to follow people and like posts. Only eligible preview accounts can post or comment.</p>
    <a class="text-link" data-link href="/profile">Use a profile invitation</a>
  </section>`;
}

export function attachFeedWelcome(root) {
  const welcome = root?.querySelector("[data-feed-welcome]");
  const button = welcome?.querySelector("[data-feed-welcome-dismiss]");
  if (!button || attached.has(button)) return;
  attached.add(button);
  button.addEventListener("click", () => {
    const restoreFocus = welcome.contains(document.activeElement);
    const next = root.querySelector(".feed .post a[href]") || root.querySelector(".feed a[href]")
      || root.querySelector('.feed-filter-btn[aria-pressed="true"]');
    rememberDismissal();
    welcome.remove();
    if (restoreFocus) next?.focus({ preventScroll:true });
  });
}
