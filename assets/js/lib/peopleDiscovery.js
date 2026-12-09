import { profileSocialSignIn } from "./socialPresentation.js";
import { visibleAvatarUrl } from "./safetyVisibility.js";
import { escapeHtml } from "./util.js";

const SUGGESTION_LIMIT = 4;
const SEARCH_LIMIT = 12;

function normalise(value) {
  return String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim().replace(/\s+/gu, " ");
}

function nameWords(value) {
  return value.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function findPeople(profiles, recentPosts, viewerId, input = "") {
  const entered = normalise(input);
  const handleOnly = entered.startsWith("@");
  const query = handleOnly ? entered.slice(1).trim() : entered;
  const nameQuery = handleOnly ? "" : nameWords(query);
  const activity = new Map();
  for (const post of recentPosts) {
    if (!activity.has(post.authorId) && post.moderationStatus !== "removed") activity.set(post.authorId, activity.size);
  }
  const matches = [];
  for (const person of profiles) {
    if (!person.id || person.id === viewerId || !person.handle || !person.displayName) continue;
    const handle = normalise(person.handle);
    const name = nameWords(normalise(person.displayName));
    const rank = !query || handle === query || (nameQuery && name === nameQuery) ? 0
      : handle.startsWith(query) || (nameQuery && name.startsWith(nameQuery)) ? 1
      : handle.includes(query) || (nameQuery && name.includes(nameQuery)) ? 2 : -1;
    if (rank >= 0) matches.push({person, rank, activity:activity.get(person.id) ?? activity.size});
  }
  matches.sort((a, b) => a.rank - b.rank || a.activity - b.activity
    || Number(!!b.person.personalProfile) - Number(!!a.person.personalProfile)
    || a.person.displayName.localeCompare(b.person.displayName) || a.person.handle.localeCompare(b.person.handle));
  return {
    items: matches.slice(0, query ? SEARCH_LIMIT : SUGGESTION_LIMIT).map(({person}) => person),
    total: matches.length,
    searching: !!query,
  };
}

function discoveryResults(data, query) {
  const {profiles, posts, viewer, profilePath, isFollowing} = data;
  const {items, searching, total} = findPeople(profiles, posts, viewer?.id, query);
  const count = total === 1 ? "1 match" : `${total} matches`;
  const status = !searching ? "Suggested profiles" : items.length < total ? `Showing ${items.length} of ${count}` : count;
  if (!items.length) return {
    status: searching ? "No matches" : "",
    html: `<p class="people-discovery-empty">${searching ? "Try another name or @handle." : "No profiles to suggest yet."}</p>`,
  };
  return {
    status,
    html: `<ul class="people-discovery-list">${items.map(person => {
      const path = profilePath(person);
      const name = escapeHtml(person.displayName);
      const following = !!viewer && isFollowing(viewer.id, person.id);
      const followClass = `follow-action follow-action--directory${following ? " is-following" : ""}`;
      const followLabel = following ? `Following ${name}. Unfollow` : `Follow ${name}`;
      return `<li class="people-discovery-row" data-people-row>
        <a class="people-discovery-profile" href="${escapeHtml(path)}" data-link>
          ${person.avatarUrl ? `<img class="avatar" src="${escapeHtml(visibleAvatarUrl(person.avatarUrl))}" alt="">` : ""}
          <span><strong>${name}</strong><small>@${escapeHtml(person.handle)}</small></span>
        </a>
        ${viewer ? `<button type="button" class="${followClass}" data-action="discover-follow" data-user="${escapeHtml(person.id)}" aria-label="${followLabel}" aria-pressed="${following}">${following ? "Following" : "Follow"}</button>`
          : `<a class="${followClass}" data-link href="${escapeHtml(profileSocialSignIn(path))}" aria-label="Sign in to follow ${name}">Follow</a>`}
        <p class="form-error social-action-error" data-social-error role="alert" hidden></p>
      </li>`;
    }).join("")}</ul>`,
  };
}

export function peopleDiscoveryHtml(view, data, empty, standalone = false) {
  const sections = discoveryResults(data, view.query);
  const open = view.open ?? empty;
  const start = standalone
    ? '<section class="people-discovery people-directory" data-people-discovery aria-labelledby="people-directory-title"><h2 id="people-directory-title">Find people to follow</h2>'
    : `<details class="people-discovery" data-people-discovery ${open ? "open" : ""}><summary>Find people to follow</summary>`;
  return `${start}
    ${empty && data.viewer ? "<p>Follow someone to see their posts in Following.</p>" : ""}
    <label for="following-people-search">Search by name or @handle</label>
    <input id="following-people-search" type="search" maxlength="80" autocomplete="off" spellcheck="false" data-people-search data-action="people-search" value="${escapeHtml(view.query)}">
    <p class="people-discovery-status" data-people-status role="status">${escapeHtml(sections.status)}</p>
    <div data-people-results>${sections.html}</div>
  ${standalone ? "</section>" : "</details>"}`;
}

export function attachPeopleDiscovery(panel, view, data) {
  if (!panel) return;
  const search = panel.querySelector("[data-people-search]");
  if (!search) return;
  const status = panel.querySelector("[data-people-status]");
  const results = panel.querySelector("[data-people-results]");
  const collapsible = "open" in panel;
  // Capture user toggles but leave automatic first-open behaviour intact.
  if (collapsible) {
    const initialOpen = panel.open;
    panel.addEventListener("toggle", () => { if (panel.open !== initialOpen || view.open !== null) view.open = panel.open; });
  }
  function update() {
    if (view.query === search.value) return;
    if (collapsible) view.open = panel.open;
    view.query = search.value;
    const sections = discoveryResults(data, view.query);
    status.textContent = sections.status;
    results.innerHTML = sections.html;
  }
  search.addEventListener("input", (event) => { if (!event.isComposing) update(); });
  search.addEventListener("compositionend", update);
}
