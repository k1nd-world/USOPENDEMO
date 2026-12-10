import {escapeHtml} from "./util.js";

const labels = {scheduled:"Scheduled", published:"Published", cancelled:"Cancelled", failed:"Needs attention"};

export function dateForSchedule(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
    throw new Error("Choose a future date and time.");
  }
  if (localDate(date) !== value.slice(0, 16)) throw new Error("That time doesn’t exist on this date. Choose another.");
  return date.toISOString();
}

function localDate(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function displayTime(value) {
  return new Intl.DateTimeFormat(undefined, {dateStyle:"medium", timeStyle:"short"}).format(new Date(value));
}

export function scheduledPostsHtml() {
  return `<details class="scheduled-posts" data-scheduled-posts>
    <summary>Scheduled posts</summary>
    <div class="scheduled-posts-body">
      <button class="btn btn-quiet btn-sm" type="button" data-scheduled-refresh>Refresh</button>
      <p role="status" data-scheduled-status></p><p role="alert" class="action-error" data-scheduled-error hidden></p>
      <ul data-scheduled-list></ul>
    </div>
  </details>`;
}

export function mountScheduledPosts(panel, active) {
  if (!panel) return null;
  const list = panel.querySelector("[data-scheduled-list]");
  const status = panel.querySelector("[data-scheduled-status]");
  const error = panel.querySelector("[data-scheduled-error]");
  const refresh = panel.querySelector("[data-scheduled-refresh]");
  let working = false;
  let posts = [];

  function issue(message = "") {
    error.hidden = !message;
    error.textContent = message;
  }

  function row(post) {
    const editable = post.status === "scheduled";
    return `<li data-schedule-id="${escapeHtml(post.id)}">
      <p class="scheduled-posts-preview">${escapeHtml(post.preview)}</p>
      <p class="scheduled-posts-meta"><strong>${labels[post.status] || "Unavailable"}</strong>
        <time datetime="${escapeHtml(post.publishAt)}">${escapeHtml(displayTime(post.publishAt))}</time></p>
      ${post.failure ? `<p>${escapeHtml(post.failure)}</p>` : ""}
      ${editable ? `<details><summary>Change time or cancel</summary>
        <form class="scheduled-posts-change">
          <label class="field"><span>Publish time</span>
            <input type="datetime-local" name="date" value="${localDate(new Date(post.publishAt))}" required></label>
          <button class="btn btn-ghost btn-sm" type="submit">Save new time</button>
          <button class="btn btn-quiet btn-sm" type="button" data-cancel-schedule>Cancel schedule</button>
        </form></details>` : ""}
      ${post.status === "published" && post.postId ? `<a class="text-link" data-link href="/feed?post=${encodeURIComponent(post.postId)}">View post</a>` : ""}
    </li>`;
  }

  function paint() {
    list.innerHTML = posts.map(row).join("");
  }

  async function load(message = "") {
    if (!active() || working) return;
    working = true;
    refresh.disabled = true;
    status.textContent = message || "Loading scheduled posts…";
    issue();
    try {
      const {serverRequest} = await import("../serverPlatform.js?v=4.24.1.brand1");
      const payload = await serverRequest("/api/posts/scheduled");
      if (!active()) return;
      posts = payload.posts;
      paint();
      status.textContent = message || (posts.length ? "" : "You have no scheduled posts.");
    } catch (problem) {
      if (active()) { status.textContent = message; issue(problem.message || "Couldn’t load scheduled posts."); }
    } finally { working = false; refresh.disabled = false; }
  }

  async function update(form, payload, button) {
    if (!active() || working) return;
    working = true;
    const controls = [...form.querySelectorAll("button")];
    controls.forEach(control => { control.disabled = true; });
    issue();
    try {
      const {serverRequest} = await import("../serverPlatform.js?v=4.24.1.brand1");
      const result = await serverRequest("/api/posts/scheduled", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload),
      });
      if (!active()) return;
      posts = posts.map(post => post.id === payload.id ? result.scheduled : post);
      paint();
      status.textContent = payload.action === "cancel" ? "Schedule cancelled." : "Publish time updated.";
      panel.querySelector("summary").focus({preventScroll:true});
    } catch (problem) {
      if (active()) { issue(problem.message || "Couldn’t update the schedule."); button?.focus(); }
    } finally {
      working = false;
      controls.forEach(control => { control.disabled = false; });
    }
  }

  list.addEventListener("submit", event => {
    event.preventDefault();
    const form = event.target;
    const id = form.closest("[data-schedule-id]")?.dataset.scheduleId;
    if (!id) return;
    let at;
    try { at = dateForSchedule(form.elements.date.value); }
    catch (problem) { issue(problem.message); form.elements.date.focus(); return; }
    void update(form, {id, action:"reschedule", at}, event.submitter);
  });
  list.addEventListener("click", event => {
    const button = event.target.closest("[data-cancel-schedule]");
    if (!button) return;
    const form = button.closest("form");
    const id = form.closest("[data-schedule-id]")?.dataset.scheduleId;
    if (!id) return;
    if (button.dataset.confirm !== "yes") {
      button.dataset.confirm = "yes";
      button.textContent = "Confirm cancellation";
      status.textContent = "Confirm to keep this post private.";
      return;
    }
    void update(form, {id, action:"cancel"}, button);
  });
  refresh.addEventListener("click", () => load());
  panel.addEventListener("toggle", () => { if (panel.open) void load(); });

  return {
    reveal(post) {
      const message = post.status === "scheduled" ? `Post scheduled for ${displayTime(post.publishAt)}.`
        : `Scheduled post status is ${(labels[post.status] || "unavailable").toLowerCase()}.`;
      panel.open = true;
      panel.querySelector("summary").focus();
      void load(message);
    },
  };
}
