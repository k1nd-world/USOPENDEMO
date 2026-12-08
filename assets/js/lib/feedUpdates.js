const CHECK_INTERVAL = 20_000;

export function feedUpdatesHtml() {
  return `<div class="feed-updates" data-feed-updates>
    <div class="feed-updates-control" data-feed-updates-control hidden>
      <button class="btn btn-teal btn-sm" type="button" data-load-feed-updates>New posts</button>
      <p class="action-error" data-feed-updates-error role="alert" hidden></p>
    </div>
    <p class="visually-hidden" data-feed-updates-status role="status"></p>
  </div>`;
}

export function mountFeedUpdates(root, { checkForUpdates, loadUpdates, knownPost, applyUpdates }) {
  const panel = root?.querySelector("[data-feed-updates]");
  if (!panel?.hasAttribute?.("data-feed-updates")) return () => {};
  const controls = panel.querySelector("[data-feed-updates-control]");
  const button = panel.querySelector("[data-load-feed-updates]");
  const error = panel.querySelector("[data-feed-updates-error]");
  const status = panel.querySelector("[data-feed-updates-status]");
  const lifetime = new AbortController();
  const active = () => root.isConnected && !lifetime.signal.aborted;
  let timer = null, available = false, checking = false, loading = false;
  let generation = 0;

  async function check() {
    if (checking || loading || !active() || document.hidden) return;
    clearTimeout(timer);
    checking = true;
    const started = generation;
    try {
      const result = await checkForUpdates(lifetime.signal);
      if (!active() || generation !== started) return;
      const hasUpdates = result.hasMore || result.postIds.some(id => !knownPost(id));
      if (hasUpdates && !available) status.textContent = "New posts are available.";
      // Keep the action available if a background check resolves while it has focus.
      available = hasUpdates || document.activeElement === button;
      controls.hidden = !available;
    } catch (_) {
      // A missed background check should not interrupt reading or editing.
    } finally {
      checking = false;
      if (active() && !document.hidden && !loading) {
        clearTimeout(timer);
        timer = setTimeout(check, CHECK_INTERVAL);
      }
    }
  }

  async function load() {
    if (!active() || loading) return;
    clearTimeout(timer);
    loading = true;
    generation++;
    button.setAttribute("aria-disabled", "true");
    button.textContent = "Loading new posts…";
    error.hidden = true;
    try {
      const snapshot = await loadUpdates(lifetime.signal);
      if (!active()) return;
      const shouldRestoreFocus = document.activeElement === button;
      const { count, focusTarget } = applyUpdates(snapshot);
      status.textContent = count ? (count === 1 ? "One new post added." : `${count} new posts added.`) : "You’re up to date.";
      if (shouldRestoreFocus) focusTarget?.focus({ preventScroll:true });
      available = false;
      controls.hidden = true;
    } catch (_) {
      if (!active()) return;
      error.textContent = "Couldn’t load new posts. Try again.";
      error.hidden = false;
    } finally {
      loading = false;
      if (active()) {
        button.removeAttribute("aria-disabled");
        button.textContent = error.hidden ? "New posts" : "Retry loading posts";
        if (!document.hidden) timer = setTimeout(check, CHECK_INTERVAL);
      }
    }
  }

  function visibilityChanged() {
    clearTimeout(timer);
    if (!document.hidden) void check();
  }
  button.addEventListener("click", load);
  document.addEventListener("visibilitychange", visibilityChanged);
  void check();
  return () => {
    lifetime.abort();
    clearTimeout(timer);
    button.removeEventListener("click", load);
    document.removeEventListener("visibilitychange", visibilityChanged);
  };
}
