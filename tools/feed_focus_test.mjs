// node --experimental-test-module-mocks --test tools/feed_focus_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let state, following, outlet, frames, signedIn = true, focusCalls;
const user = { id:"fictional-viewer" };
const people = { a:{ id:"a", displayName:"A", handle:"a" }, b:{ id:"b", displayName:"B", handle:"b" } };
const pages = new URL("../assets/js/pages/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, pages), { exports });
function remount() { outlet.isConnected = false; outlet.root.disconnect(); outlet = new Outlet(); renderFeed(outlet); }
stub("../store.js?v=4.24.1.brand1", {
  useCurrentUser:() => user, getState:() => state, getProfile:id => people[id],
  canComment:() => true, canPublish:() => false, isServerAuthenticated:() => signedIn,
  addLike:(userId, postId) => { state.likes.push({ userId, postId }); remount(); },
  removeLike:(userId, postId) => { state.likes = state.likes.filter(item => item.postId !== postId); remount(); },
  isFollowing:(userId, id) => following.has(id),
  toggleFollow:(userId, id) => { following.has(id) ? following.delete(id) : following.add(id); remount(); return { ok:true, following:following.has(id) }; },
  toggleRepost:(viewer, postId) => { state.reposts.push({ userId:viewer.id, postId }); remount(); return { ok:true, reposted:true }; },
  profilePath:person => "/user/" + person.id,
  addComment:() => ({ ok:true }), addReport:() => {}, logModerationEvent:() => {},
  getConversationEnvelope:() => ({ conversationHistory:[] }),
});
stub("../lib/ui.js", { heartIcon:() => "", commentIcon:() => "", flagIcon:() => "", authorBadges:() => "", toast:() => {} });
stub("../lib/moderationFlow.js?v=4.24.1.brand1", { submitWithModeration:async () => {} });
stub("../lib/liveGuard.js?v=4.24.1.brand1", { attachLiveSafetyGuard:() => {}, getLiveGuardIncident:() => null });
stub("../lib/modal.js", { openModal:() => {} });
stub("../lib/trustTrail.js?v=4.24.1.brand1", { openTrustTrail:() => {} });
stub("../lib/router.js", { render:() => renderFeed(outlet) });
stub("../lib/publicExperience.js?v=4.24.1.brand1", { isPublicExperience:() => true });
const { renderFeed } = await import(new URL("feed.js", pages));

// A deliberately small DOM model exercises the real action handlers through
// complete outlet replacements. Browser checks cover layout and native Tab.
class Control {
  constructor(dataset, post = null) { this.dataset = dataset; this.post = post; this.isConnected = true; this.disabled = false; this.style = {}; this.value = ""; }
  closest(selector) { return selector === ".post" ? this.post : this; }
  getClientRects() { return this.isConnected ? [{}] : []; }
  focus(options) { document.activeElement = this; focusCalls.push({ target:this, options }); }
}
class Post {
  constructor(post) {
    this.id = "post-" + post.id;
    this.controls = [new Control({ action:"follow", user:post.authorId }, this),
      ...["like", "thread", "repost", "comment"].map(action => new Control({ action, id:post.id }, this)),
      new Control({ id:post.id, input:true }, this)];
  }
  querySelectorAll(selector) { return this.controls.filter(item => selector === "[data-comment-input]" ? item.dataset.input : item.dataset.action); }
  querySelector() { return this.controls[0]; }
}
class Root {
  constructor(html) {
    this.isConnected = true;
    const mode = html.includes('data-mode="following" aria-pressed="true"') ? "following" : "all";
    this.filters = ["all", "following"].map(value => new Control({ action:"feed-mode", mode:value }));
    this.activeFilter = this.filters.find(item => item.dataset.mode === mode);
    this.posts = state.posts.filter(post => mode === "all" || following.has(post.authorId)).map(post => new Post(post));
  }
  get controls() { return [...this.filters, ...this.posts.flatMap(post => post.controls)]; }
  contains(item) { return this.controls.includes(item); }
  querySelectorAll(selector) { return selector === ".post" ? this.posts : this.controls.filter(item => selector === "[data-comment-input]" ? item.dataset.input : item.dataset.action); }
  querySelector(selector) { return selector.includes('aria-pressed="true"') ? this.activeFilter : null; }
  addEventListener(type, listener) { if (type === "click") this.click = listener; }
  disconnect() { this.isConnected = false; this.controls.forEach(item => { item.isConnected = false; }); if (this.controls.includes(document.activeElement)) document.activeElement = document.body; }
}
class Outlet {
  constructor() { this.isConnected = true; }
  set innerHTML(html) { this.root?.disconnect(); this.root = new Root(html); }
  querySelector() { return this.root; }
  contains() { return false; }
}
function control(action, postId = "p1") { return outlet.root.posts.find(post => post.id === "post-" + postId)?.controls.find(item => item.dataset.action === action); }
function activate(button) { document.activeElement = button; outlet.root.click({ target:button }); }
function flush() { const ready = frames; frames = []; ready.forEach(callback => callback()); }

beforeEach(() => {
  state = { posts:[{ id:"p1", authorId:"a", content:"First", createdAt:"2026-12-06T12:00:00Z" }, { id:"p2", authorId:"b", content:"Second", createdAt:"2026-12-06T11:00:00Z" }], likes:[], reposts:[], comments:[] };
  following = new Set(["a", "b"]); frames = []; focusCalls = []; signedIn = true;
  globalThis.window = { location:{ pathname:"/feed", search:"", hash:"" } };
  globalThis.document = { body:{}, documentElement:{}, activeElement:null };
  document.activeElement = document.body;
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  outlet = new Outlet(); renderFeed(outlet);
  activate(outlet.root.filters[0]); flush(); focusCalls = [];
});

for (const action of ["like", "follow", "repost"]) {
  test(`${action} returns focus to the same control in the same post after remount`, () => {
    const original = control(action); activate(original); flush();
    assert.notEqual(document.activeElement, original);
    assert.equal(document.activeElement, control(action));
    assert.deepEqual(focusCalls.at(-1).options, { preventScroll:true });
  });
}
test("feed filters keep focus on their logical filter", () => {
  activate(outlet.root.filters[1]); flush();
  assert.equal(document.activeElement, outlet.root.filters[1]);
  activate(outlet.root.filters[0]); flush();
  assert.equal(document.activeElement, outlet.root.filters[0]);
});
test("removing Following items prefers next post, then selected filter when empty", () => {
  activate(outlet.root.filters[1]); flush();
  activate(control("follow", "p1")); flush();
  assert.equal(document.activeElement, control("follow", "p2"));
  activate(control("follow", "p2")); flush();
  assert.equal(document.activeElement, outlet.root.activeFilter);
});
test("navigation, background updates and a later focus choice are not stolen", () => {
  activate(control("like"));
  window.location.pathname = "/profile"; flush();
  assert.equal(focusCalls.length, 0);
  window.location.pathname = "/feed";
  remount(); flush(); assert.equal(focusCalls.length, 0);
  activate(control("repost"));
  const userChoice = outlet.root.filters[1]; document.activeElement = userChoice; flush();
  assert.equal(document.activeElement, userChoice);
  assert.equal(focusCalls.length, 0);
});
