// node --experimental-test-module-mocks --test tools/feed_focus_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { canCommentInPersonalPilot, setPersonalParticipation } from "../assets/js/lib/personalParticipation.js";
import { setSafetyVisibility } from "../assets/js/lib/safetyVisibility.js";

let state, following, muted, blocked, outlet, frames, signedIn = true, feedConfirmed, focusCalls, scrollCalls, socialFailure, lookupResponse, lookups;
const navigationListeners = new Set();
const user = { id:"fictional-viewer" };
const HQ_AUTHOR = "member_k1ndworldhq";
const HQ_POST = "p_95283b4d6fb848c0ae5c4b3fea8989c1";
const people = {
  a:{ id:"a", displayName:"A", handle:"a" },
  b:{ id:"b", displayName:"B", handle:"b" },
  owner:{ id:"owner", displayName:"Owner Fixture", handle:"n1m" },
};
const pages = new URL("../assets/js/pages/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, pages), { exports });
function remount() { outlet.isConnected = false; outlet.root.disconnect(); outlet = new Outlet(); renderFeed(outlet); }
stub("../store.js?v=4.24.1.brand1", {
  useCurrentUser:() => user, getState:() => state, getProfile:id => people[id],
  getProfileByHandle:handle => Object.values(people).find(profile => profile.handle === handle),
  getFollowerCount:() => 0, getFollowingCount:() => 0, getFollowers:() => [], getFollowing:() => [],
  canComment:(viewer, postId, parentId) => viewer?.personalProfile
    ? canCommentInPersonalPilot(viewer, postId, parentId, {...state, authenticated:signedIn}) : !!viewer,
  canPublish:() => false, isServerAuthenticated:() => signedIn,
  hasLiked:(userId, postId) => state.likes.some(item => item.userId === userId && item.postId === postId),
  getLikeCount:postId => state.likes.filter(item => item.postId === postId).length,
  commitSocialSnapshot:({kind, id, active}, userId, notify = true) => {
    if (kind === "follow") active ? following.add(id) : following.delete(id);
    else if (active) state.likes.push({ userId, postId:id });
    else state.likes = state.likes.filter(item => item.postId !== id);
    if (notify) remount();
  },
  isFollowing:(userId, id) => following.has(id),
  toggleRepost:(viewer, postId) => { state.reposts.push({ userId:viewer.id, postId }); remount(); return { ok:true, reposted:true }; },
  profilePath:person => "/user/" + (person.handle || person.id),
  addComment:() => ({ ok:true }), addReport:() => {}, logModerationEvent:() => {},
  getConversationEnvelope:() => ({ conversationHistory:[] }),
  appendServerFeedPosts:() => [],
  hydrateServerPlatform:payload => { Object.assign(state, payload); remount(); },
  hasConfirmedFeed:id => feedConfirmed && id === (signedIn ? user.id : null),
  currentMuteRevision:() => 0, isProfileMuted:id => muted.has(id), isProfileBlocked:id => blocked.has(id),
  isProfileHidden:id => muted.has(id) || blocked.has(id),
});
stub("../serverPlatform.js?v=4.24.1.brand1", {
  getServerSession:() => ({authenticated:signedIn, user}),
  updateSocialPreference:async (kind, id, active) => {
    if (socialFailure) throw new Error(socialFailure);
    return { social:{kind, id, active} };
  },
  serverRequest:(path, options) => {
    lookups.push({path, ...options});
    return lookupResponse();
  },
});
stub("../lib/ui.js", { heartIcon:() => "", commentIcon:() => "", flagIcon:() => "", authorBadges:() => "", toast:() => {} });
stub("../lib/moderationFlow.js?v=4.24.1.brand1", { submitWithModeration:async () => {} });
stub("../lib/liveGuard.js?v=4.24.1.brand1", { attachLiveSafetyGuard:(input, options) => { input.safeInput = options.onSafeInput; }, getLiveGuardIncident:() => null });
stub("../lib/modal.js", { openModal:() => {} });
stub("../lib/postActions.js", {postActionStatusHtml:"", postActionsButton:() => "", openPostActions:(_control, _options, actions) => actions[0].onClick()});
stub("../lib/trustTrail.js?v=4.24.1.brand1", { openTrustTrail:() => {} });
stub("../lib/router.js", { render:() => renderFeed(outlet), navigate:path => {
  const url = new URL(path, "https://fictional.invalid");
  window.location = { pathname:url.pathname, search:url.search, hash:url.hash };
  window.dispatchEvent({ type:"k1nd:navigate", detail:{ url:url.pathname + url.search + url.hash } });
  renderFeed(outlet);
} });
stub("../lib/publicExperience.js?v=4.24.1.brand1", { isPublicExperience:() => true });
const { renderFeed } = await import(new URL("feed.js", pages));
const { renderPublicProfile } = await import(new URL("publicProfile.js", pages));

// A deliberately small DOM model exercises the real action handlers through
// complete outlet replacements. Browser checks cover layout and native Tab.
class Control {
  constructor(dataset, post = null) { this.dataset = dataset; this.post = post; this.isConnected = true; this.disabled = false; this.style = {}; this.value = ""; }
  closest(selector) { return selector === ".post" ? this.post : this; }
  getClientRects() { return this.isConnected ? [{}] : []; }
  setAttribute() {}
  removeAttribute() {}
  focus(options) { document.activeElement = this; focusCalls.push({ target:this, options }); }
}
class Target extends Control {
  constructor(id) { super({}); this.id = id; }
  scrollIntoView(options) { scrollCalls.push({ target:this, options }); }
}
class Post extends Target {
  constructor(post) {
    super("post-" + post.id);
    this.controls = [new Control({ action:"follow", user:post.authorId }, this),
      ...["like", "thread", "post-actions", "comment"].map(action => new Control({ action, id:post.id }, this)),
      new Control({ id:post.id, input:true }, this)];
  }
  querySelectorAll(selector) { return this.controls.filter(item => selector === "[data-comment-input]" ? item.dataset.input : item.dataset.action); }
  querySelector() { return this.controls[0]; }
}
class Root {
  constructor(html) {
    this.isConnected = true; this.html = html;
    const mode = [...html.matchAll(/data-mode="([^"]+)" aria-pressed="true"/g)][0]?.[1] || "all";
    this.filters = ["all", "following", "people"].filter(value => html.includes(`data-mode="${value}"`))
      .map(value => new Control({ action:"feed-mode", mode:value }));
    this.activeFilter = this.filters.find(item => item.dataset.mode === mode);
    this.discovery = [...html.matchAll(/data-action="discover-follow" data-user="([^"]+)"[^>]* aria-pressed="(true|false)"/g)].map(([, id, pressed]) => {
      const control = new Control({action:"discover-follow", user:id});
      const error = {hidden:true, textContent:""};
      control.pressed = pressed === "true";
      control.discoverError = error;
      control.closest = selector => selector === "[data-people-row]" ? {querySelector:() => error} : selector === "[data-action]" ? control : null;
      return control;
    });
    this.posts = state.posts.filter(post => html.includes(`id="post-${post.id}"`)).map(post => new Post(post));
    this.targets = [...this.posts, ...[...html.matchAll(/id="(comment-[^"]+)"/g)].map(match => new Target(match[1]))];
    if (html.includes('id="conversation-notice"')) this.targets.push(new Target("conversation-notice"));
    if (html.includes('class="conversation-back"')) {
      this.backLink = new Control({});
      this.backLink.matches = selector => selector === ".conversation-back";
    }
    if (html.includes('data-action="conversation-retry"')) this.retry = new Control({action:"conversation-retry"});
  }
  get controls() { return [...this.filters, ...this.discovery, ...this.posts.flatMap(post => post.controls), ...(this.backLink ? [this.backLink] : []), ...(this.retry ? [this.retry] : [])]; }
  contains(item) { return this.controls.includes(item); }
  querySelectorAll(selector) { return selector === ".post" ? this.posts : this.controls.filter(item => selector === "[data-comment-input]" ? item.dataset.input : item.dataset.action); }
  querySelector(selector) { return selector === ".conversation-back" ? this.backLink : selector.includes('aria-pressed="true"') ? this.activeFilter : null; }
  addEventListener(type, listener) { if (type === "click") this.click = listener; }
  disconnect() { this.isConnected = false; [...this.controls, ...this.targets].forEach(item => { item.isConnected = false; }); if ([...this.controls, ...this.targets].includes(document.activeElement)) document.activeElement = document.body; }
}
class Outlet {
  constructor() { this.isConnected = true; }
  set innerHTML(html) { this.root?.disconnect(); this.root = new Root(html); }
  querySelector() { return this.root; }
  contains(target) { return this.root.targets.includes(target); }
}
function control(action, postId = "p1") { return outlet.root.posts.find(post => post.id === "post-" + postId)?.controls.find(item => item.dataset.action === action); }
function activate(button) { document.activeElement = button; outlet.root.click({ target:button }); }
function flush() { const ready = frames; frames = []; ready.forEach(callback => callback()); }
async function finishLookup() { await new Promise(resolve => setImmediate(resolve)); flush(); }
function snapshot(overrides = {}) { return {...state, session:{user:signedIn ? user : null}, ...overrides}; }

beforeEach(() => {
  delete people[HQ_AUTHOR];
  state = { profiles:Object.values(people), posts:[{ id:"p1", authorId:"a", content:"First", createdAt:"2026-12-06T12:00:00Z" }, { id:"p2", authorId:"b", content:"Second", createdAt:"2026-12-06T11:00:00Z" }], likes:[], reposts:[], comments:[] };
  following = new Set(["a", "b"]); frames = []; focusCalls = []; scrollCalls = []; signedIn = true;
  muted = new Set();
  blocked = new Set();
  feedConfirmed = true;
  user.personalProfile = false;
  setPersonalParticipation();
  setSafetyVisibility(user.id);
  socialFailure = "";
  lookups = [];
  lookupResponse = async () => snapshot();
  globalThis.window ||= {
    addEventListener:(type, listener) => { if (type === "k1nd:navigate") navigationListeners.add(listener); },
    dispatchEvent:event => navigationListeners.forEach(listener => listener(event)),
  };
  window.location = { pathname:"/feed", search:"", hash:"" };
  globalThis.document = { body:{}, documentElement:{}, activeElement:null, getElementById:id => outlet.root.targets.find(target => target.id === id) };
  document.activeElement = document.body;
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  outlet = new Outlet(); renderFeed(outlet);
  activate(outlet.root.filters[0]); flush(); focusCalls = [];
});

for (const action of ["like", "follow", "post-actions"]) {
  test(`${action} returns focus to the same control in the same post after remount`, async () => {
    const original = control(action); activate(original); await Promise.resolve(); flush();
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
test("a personal member can reply to published posts without an invitation banner and sample rules stay local", () => {
  user.personalProfile = true;
  state.posts[0].sampleDisplayAt = "2026-12-07T12:00:00Z";
  state.posts[0].sport = "tennis";
  Object.assign(state.posts[1], {publicationId:"pub_sample_for_test", sport:"football"});
  state.posts.push({id:"p3", authorId:"owner", sport:"tennis", content:"Read-only sample", sampleDisplayAt:"2026-12-05T12:00:00Z"});
  setPersonalParticipation({personalCommentPostIds:["p1"], personalCommentPublications:true});
  remount();
  const card = id => outlet.root.html.match(new RegExp(`<article[^>]*id="post-${id}"[\\s\\S]*?<\\/article>`))?.[0] || "";
  assert.match(card("p2"), /data-comment-input/);
  assert.match(card("p1"), /data-comment-input/);
  assert.doesNotMatch(card("p3"), /data-comment-input/);
  assert.match(card("p3"), /This sample conversation is read-only/);
  assert.doesNotMatch(outlet.root.html, /Join a pilot conversation|Find a pilot conversation|· Pilot conversation/);
  muted.add("b");
  remount();
  assert.equal(card("p2"), "");
  state.posts[1].moderationStatus = "removed";
  muted.clear();
  setSafetyVisibility(user.id, [], ["/feed?post=p1"]);
  remount();
  assert.doesNotMatch(outlet.root.html, /id="post-p1"|id="post-p2"|data-comment-input/);
});
test("comments use a visible label and keep exact disclosure and reporting controls", () => {
  signedIn = false;
  state.comments.push({ id:"c1", postId:"p1", authorId:"a", content:"First comment", createdAt:"2026-12-06T12:01:00Z" });
  remount();
  assert.match(outlet.root.html, /aria-label="Comments, 1" aria-controls="thread-p1" aria-expanded="false">\s*<span>Comments<\/span>\s+<span class="feed-thread-count">1<\/span>/);
  assert.match(outlet.root.html, /aria-label="Comments, 0" aria-controls="thread-p2" aria-expanded="false">\s*<span>Comments<\/span><\/button>/);
  assert.match(outlet.root.html, /href="\/safety\?post=p1&amp;reply=c1"[^>]*aria-label="Report comment"/);
});
test("a focused muted post is described as muted", () => {
  muted.add("a");
  window.location.search = "?post=p1";
  remount();
  assert.match(outlet.root.html, /This post is from a profile you muted/);
  assert.doesNotMatch(outlet.root.html, /You reported this content|id="post-p1"/);
});
test("the guest post menu keeps the exact post when sending a guest to sign in to repost", () => {
  signedIn = false;
  remount();
  activate(control("post-actions", "p2"));
  assert.equal(window.location.pathname, "/sign-in");
  assert.equal(new URLSearchParams(window.location.search).get("post"), "p2");
});

test("Community leads with real posts and groups visibly labelled sample conversations after them", () => {
  state.posts[0].sampleDisplayAt = "2026-12-07T12:00:00Z";
  state.posts[1].createdAt = "2026-11-10T12:00:00Z";
  remount();
  const html = outlet.root.html;
  const latest = html.indexOf('id="post-p2"');
  const sampleHeading = html.indexOf('id="feed-samples-title"');
  const sample = html.indexOf('id="post-p1"');
  assert.ok(latest >= 0 && latest < sampleHeading && sampleHeading < sample);
  assert.match(html, /<details class="feed-samples" data-community-samples>\s*<summary id="feed-samples-title">Sample conversations/);
  state.posts = [state.posts[0]];
  remount();
  assert.match(outlet.root.html, /<details class="feed-samples" data-community-samples open>/);
  window.location.search = "?post=p1";
  remount();
  assert.match(outlet.root.html, /id="post-p1"/);
  assert.doesNotMatch(outlet.root.html, /data-community-samples/);
});

function addMatchdayFixture(overrides = {}) {
  people[HQ_AUTHOR] = {id:HQ_AUTHOR, handle:"k1ndworldhq", displayName:"K1ND.WORLD HQ", personalProfile:true};
  state.profiles.push(people[HQ_AUTHOR]);
  const post = {id:HQ_POST, authorId:HQ_AUTHOR, publicationId:"fictional-published-id", moderationStatus:"clean",
    content:"Fictional first Matchday discussion", createdAt:"2026-12-05T12:00:00Z", ...overrides};
  state.posts.push(post);
  return post;
}

test("the Community pin links to the exact HQ post without replacing or moving its full card", () => {
  addMatchdayFixture();
  signedIn = false;
  remount();
  const html = outlet.root.html;
  assert.match(html, new RegExp(`data-feed-pin data-link href="/feed\\?post=${HQ_POST}"`));
  assert.match(html, /Pinned · K1ND.WORLD HQ[\s\S]*Help shape our first Matchday/);
  assert.ok(html.indexOf("data-feed-pin") < html.indexOf('id="post-p1"'));
  assert.ok(html.indexOf('id="post-p2"') < html.indexOf(`id="post-${HQ_POST}"`));
  assert.equal(html.match(new RegExp(`id="post-${HQ_POST}"`, "g")).length, 1);
  assert.equal(html.match(/Fictional first Matchday discussion/g).length, 1);

  signedIn = true;
  following.add(HQ_AUTHOR);
  remount();
  assert.match(outlet.root.html, /data-feed-pin/);
  activate(outlet.root.filters[1]);
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  assert.match(outlet.root.html, new RegExp(`id="post-${HQ_POST}"`));
  activate(outlet.root.filters[2]);
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  window.location.search = "?post=" + HQ_POST;
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  assert.match(outlet.root.html, new RegExp(`id="post-${HQ_POST}"`));
});

test("the pin needs a current server projection and withdraws with the HQ post", () => {
  const post = addMatchdayFixture();
  remount();
  assert.match(outlet.root.html, /data-feed-pin/);
  for (const heldState of ["removed", "account_erased", "review"]) {
    post.moderationStatus = heldState;
    remount();
    assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  }
  post.moderationStatus = "clean";
  feedConfirmed = false;
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  feedConfirmed = true;
  post.sampleDisplayAt = "2026-12-07T12:00:00Z";
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  delete post.sampleDisplayAt;
  post.authorId = "a";
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  post.authorId = HQ_AUTHOR;
  blocked.add(HQ_AUTHOR);
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  blocked.clear();
  muted.add(HQ_AUTHOR);
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  muted.clear();
  setSafetyVisibility(user.id, [{reporterId:user.id, targetType:"post", targetId:HQ_POST}]);
  remount();
  assert.doesNotMatch(outlet.root.html, /data-feed-pin/);
  setSafetyVisibility(null);
  signedIn = false;
  remount();
  assert.match(outlet.root.html, /data-feed-pin/);
});

test("a guest sees the live photo and caption before onboarding, with the exact photo control", () => {
  signedIn = false;
  state.posts[0].imageUrl = "/assets/images/player-action.jpg";
  state.posts[0].imageAlt = "Tennis player at the baseline";
  remount();
  const html = outlet.root.html;
  const photo = html.indexOf('class="post-image"');
  const caption = html.indexOf('<div class="post-body">First');
  const welcome = html.indexOf('data-feed-welcome');
  const laterPost = html.indexOf('id="post-p2"');
  assert.ok(photo >= 0 && photo < caption && caption < welcome && welcome < laterPost);
  assert.match(html, /aria-label="Expand photo: Tennis player at the baseline" data-photo-post="p1"/);
});

test("People is reachable from Community and opens search directly", () => {
  activate(outlet.root.filters[2]);
  flush();
  assert.match(outlet.root.html, /data-mode="people" aria-pressed="true"/);
  assert.match(outlet.root.html, /<section class="people-discovery people-directory"/);
  assert.match(outlet.root.html, /type="search"/);
  assert.doesNotMatch(outlet.root.html, /id="post-p1"/);
  assert.equal(document.activeElement, outlet.root.filters[2]);
});
test("removing Following items prefers next post, then selected filter when empty", async () => {
  activate(outlet.root.filters[1]); flush();
  activate(control("follow", "p1")); await Promise.resolve(); flush();
  assert.equal(document.activeElement, control("follow", "p2"));
  activate(control("follow", "p2")); await Promise.resolve(); flush();
  assert.equal(document.activeElement, outlet.root.activeFilter);
});
test("navigation, background updates and a later focus choice are not stolen", async () => {
  activate(control("like"));
  window.location.pathname = "/profile"; await Promise.resolve(); flush();
  assert.equal(focusCalls.length, 0);
  window.location.pathname = "/feed";
  remount(); flush(); assert.equal(focusCalls.length, 0);
  activate(control("post-actions"));
  const userChoice = outlet.root.filters[1]; document.activeElement = userChoice; flush();
  assert.equal(document.activeElement, userChoice);
  assert.equal(focusCalls.length, 0);
});

test("guest deep link opens and focuses an exact nested reply, without another focus on redraw", () => {
  signedIn = false;
  state.comments = [
    { id:"c1", postId:"p1", authorId:"a", content:"Root", createdAt:"2026-12-06T12:00:00Z" },
    { id:"c2", postId:"p1", parentId:"c1", authorId:"b", content:"Reply", createdAt:"2026-12-06T12:01:00Z" },
    { id:"c3", postId:"p1", parentId:"c2", authorId:"a", content:"Nested", createdAt:"2026-12-06T12:02:00Z" },
  ];
  window.location.search = "?post=p1&reply=c3&from=a&tab=replies";
  remount(); flush();
  assert.equal(document.activeElement.id, "comment-c3");
  assert.match(outlet.root.html, /id="thread-p1" >/);
  assert.match(outlet.root.html, /next=conversation/);
  assert.match(outlet.root.html, /reply=c3&amp;from=a&amp;tab=replies">Sign in to comment/);
  assert.match(outlet.root.html, /href="\/safety\?post=p1" class="icon-btn report-control" aria-label="Report post"/);
  assert.match(outlet.root.html, /href="\/safety\?post=p1&amp;reply=c3" class="icon-btn report-control" aria-label="Report comment"/);
  assert.match(outlet.root.html, /id="comment-c3" tabindex="-1" data-linked-reply/);
  assert.match(outlet.root.html, /tab=replies#activity-reply-c3/);
  assert.match(outlet.root.html, /data-share-post="p1" data-share-kind="post"/);
  assert.match(outlet.root.html, /data-share-post="p1" data-share-reply="c1" data-share-kind="comment"/);
  assert.match(outlet.root.html, /data-share-post="p1" data-share-reply="c3" data-share-kind="reply"/);
  assert.doesNotMatch(outlet.root.html, /id="post-p2"|data-action="feed-mode"|product-feed-aside|feed-samples|>Reply<\/button>/);
  assert.equal(lookups.length, 0);
  assert.equal(scrollCalls.length, 1);
  remount(); flush();
  assert.equal(scrollCalls.length, 1);
});

test("missing/removed posts and missing replies get focused recovery instead of unrelated content", async () => {
  state.posts[0].moderationStatus = "removed";
  window.location.search = "?post=p1";
  remount(); flush();
  assert.equal(document.activeElement.id, "conversation-notice");
  assert.match(outlet.root.html, /Conversation unavailable/);
  assert.match(outlet.root.html, /href="\/feed">Back to feed/);
  assert.doesNotMatch(outlet.root.html, /<div class="post-body">First/);
  window.location.search = "?post=p2&reply=absent";
  remount();
  assert.match(outlet.root.html, /Loading conversation/);
  await finishLookup();
  assert.equal(document.activeElement.id, "conversation-notice");
  assert.match(outlet.root.html, /Reply unavailable/);
});

test("a focused post renders outside Following while Back to feed keeps the selected view", () => {
  activate(outlet.root.filters[1]); flush();
  following.clear();
  window.location.search = "?post=p1";
  remount(); flush();
  assert.equal(document.activeElement.id, "post-p1");
  assert.match(outlet.root.html, /<h1 id="conversation-title">Conversation/);
  assert.match(outlet.root.html, /No comments yet/);
  assert.doesNotMatch(outlet.root.html, /data-mode="all"|id="post-p2"/);
  window.location.search = "";
  window.dispatchEvent({type:"k1nd:navigate", detail:{url:"/feed"}});
  remount(); flush();
  assert.equal(window.location.search, "");
  assert.match(outlet.root.html, /data-mode="following" aria-pressed="true"/);
});

test("returning to an identical permalink is a new explicit visit, but later user focus wins", () => {
  window.location.search = "?post=p1";
  remount(); flush();
  assert.equal(scrollCalls.length, 1);
  window.dispatchEvent({ type:"k1nd:navigate", detail:{ url:"/user/a" } });
  window.dispatchEvent({ type:"k1nd:navigate", detail:{ url:"/feed?post=p1" } });
  remount(); flush();
  assert.equal(scrollCalls.length, 2);
  window.location.search = "?post=p2";
  remount();
  document.activeElement = outlet.root.backLink; flush();
  assert.equal(scrollCalls.length, 2);
});

test("bootstrap remounts before the first frame keep the final deep-link focus request", () => {
  window.location.search = "?post=p2";
  remount(); remount(); remount();
  flush();
  assert.equal(document.activeElement.id, "post-p2");
  assert.equal(scrollCalls.length, 1);
  remount(); flush();
  assert.equal(scrollCalls.length, 1);
});

test("a late share lookup merges just its post and exact reply without updating the feed cursor", async () => {
  const latePost = {id:"late", authorId:"a", content:"A post shared after the feed loaded", createdAt:"2026-12-06T12:00:00Z"};
  const lateReply = {id:"late-reply", postId:"late", authorId:"b", content:"The requested reply", createdAt:"2026-12-06T12:01:00Z"};
  let resolve;
  lookupResponse = () => new Promise(accept => { resolve = accept; });
  window.location.search = "?post=late&reply=late-reply&from=unknown";
  remount(); remount(); flush();
  assert.match(outlet.root.html, /Loading conversation/);
  assert.match(outlet.root.html, /href="\/feed">Back to feed/);
  assert.doesNotMatch(outlet.root.html, /id="post-p1"|Conversation unavailable/);
  assert.equal(lookups.length, 1);
  const originalPosts = state.posts;
  resolve(snapshot({posts:[latePost, {...latePost, id:"unrelated"}], comments:[lateReply], feedCursor:"later"}));
  await finishLookup();
  assert.equal(document.activeElement.id, "comment-late-reply");
  assert.deepEqual(state.posts, [...originalPosts, latePost]);
  assert.equal(state.feedCursor, undefined);
  assert.doesNotMatch(outlet.root.html, /id="post-p1"|Loading conversation/);
});

test("a lookup failure offers a retry and a late answer does not pull a visitor back from the feed", async () => {
  lookupResponse = async () => { throw new Error("offline"); };
  window.location.search = "?post=late";
  remount(); await finishLookup();
  assert.match(outlet.root.html, /Couldn’t load the conversation/);
  assert.equal(document.activeElement.id, "conversation-notice");
  let resolve;
  lookupResponse = () => new Promise(accept => { resolve = accept; });
  activate(outlet.root.retry);
  assert.match(outlet.root.html, /Loading conversation/);
  window.location.search = "";
  window.dispatchEvent({type:"k1nd:navigate", detail:{url:"/feed"}});
  remount(); flush();
  assert.equal(lookups.at(-1).signal.aborted, true);
  resolve(snapshot({posts:[{id:"late", authorId:"a", content:"Late"}]}));
  await finishLookup();
  assert.doesNotMatch(outlet.root.html, /id="post-late"/);
  assert.match(outlet.root.html, /data-mode="all" aria-pressed="true"/);
});

test("return link keeps focus if a post arrives while the visitor is on that control", async () => {
  let resolve;
  lookupResponse = () => new Promise(accept => { resolve = accept; });
  window.location.search = "?post=late";
  remount(); outlet.root.backLink.focus();
  resolve(snapshot({posts:[{id:"late", authorId:"a", content:"Found it"}]}));
  await finishLookup();
  assert.equal(document.activeElement, outlet.root.backLink);
  assert.equal(scrollCalls.length, 0);
});

test("signed-in readers can reply to a nested contribution with the existing permission check", () => {
  state.comments = [
    { id:"c1", postId:"p1", authorId:"a", content:"Root" },
    { id:"nested", postId:"p1", parentId:"c1", authorId:"b", content:"Nested" },
  ];
  window.location.search = "?post=p1&reply=nested";
  remount(); flush();
  assert.match(outlet.root.html, /data-action="reply" data-id="nested" data-post="p1" data-author="b">Reply/);
});

test("withdrawing a reply preserves the draft and requires an explicit choice before it can become a comment", () => {
  state.comments = [{id:"target", postId:"p1", authorId:"a", content:"Original"}];
  window.location.search = "?post=p1";
  remount(); flush();
  activate(new Control({action:"reply", id:"target", post:"p1", author:"a"}));
  outlet.root.querySelectorAll("[data-comment-input]")[0].safeInput("My unsent reply.");
  state.comments = [];
  remount(); flush();
  assert.match(outlet.root.html, /reply target is unavailable/);
  assert.match(outlet.root.html, /data-action="comment" data-id="p1" disabled/);
  assert.match(outlet.root.html, /My unsent reply\./);
  activate(new Control({action:"reply-cancel", id:"p1"}));
  assert.doesNotMatch(outlet.root.html, /reply target is unavailable|data-id="p1" disabled/);
  assert.match(outlet.root.html, /My unsent reply\./);
  outlet.root.querySelectorAll("[data-comment-input]")[0].safeInput("");
});

test("known tags link in feed posts, comments, nested replies and public profile activity", () => {
  signedIn = false;
  state.posts[0].content = "Post tag for @N1M";
  state.comments = [
    { id:"c1", postId:"p1", authorId:"a", content:"Comment tag for @n1m and @missing <b>", createdAt:"2026-12-06T12:01:00Z" },
    { id:"c2", postId:"p1", parentId:"c1", authorId:"a", content:"Reply tag for @n1m", createdAt:"2026-12-06T12:02:00Z" },
    { id:"c3", postId:"p1", parentId:"c2", authorId:"a", content:"Nested tag for @n1m", createdAt:"2026-12-06T12:03:00Z" },
  ];
  remount();
  const tagLinks = html => html.match(/<a class="mention-link" data-link href="\/user\/n1m">@n1m<\/a>/gi) || [];
  assert.equal(tagLinks(outlet.root.html).length, 4);
  assert.match(outlet.root.html, /and @missing &lt;b&gt;/);
  assert.doesNotMatch(outlet.root.html, /data-comment-input/);
  const profileOutlet = {innerHTML:"", querySelector:() => null};
  window.location.pathname = "/user/a";
  window.location.search = "?tab=posts";
  renderPublicProfile(profileOutlet, {id:"a"});
  assert.equal(tagLinks(profileOutlet.innerHTML).length, 1);
  assert.match(profileOutlet.innerHTML, /data-share-post="p1" data-share-kind="post"/);
  window.location.search = "?tab=replies";
  renderPublicProfile(profileOutlet, {id:"a"});
  assert.equal(tagLinks(profileOutlet.innerHTML).length, 6, "three replies each include the original post");
  assert.match(profileOutlet.innerHTML, /and @missing &lt;b&gt;/);
  assert.match(profileOutlet.innerHTML, /data-share-post="p1" data-share-reply="c3" data-share-kind="reply"/);
});

test("following discovery shows saved follow state, restores its focus and keeps existing posts in sync", async () => {
  following.clear();
  activate(outlet.root.filters[1]); flush();
  assert.match(outlet.root.html, /data-people-discovery open>/);
  const first = outlet.root.discovery.find(button => button.dataset.user === "a");
  assert.equal(first.pressed, false);
  activate(first); await Promise.resolve(); flush();
  assert.equal(following.has("a"), true);
  assert.match(outlet.root.html, /class="post" id="post-p1"/);
  assert.match(outlet.root.html, /data-people-discovery open>/);
  const updated = outlet.root.discovery.find(button => button.dataset.user === "a");
  assert.equal(updated.pressed, true);
  assert.equal(document.activeElement, updated);
});

test("a failed discovery follow keeps the row and displays an inline error", async () => {
  following.clear();
  activate(outlet.root.filters[1]); flush();
  const first = outlet.root.discovery.find(button => button.dataset.user === "a");
  socialFailure = "Could not save Follow. Try again.";
  activate(first); await Promise.resolve(); flush();
  assert.equal(first.discoverError.hidden, false);
  assert.equal(first.discoverError.textContent, socialFailure);
  assert.equal(following.has("a"), false);
  assert.equal(document.activeElement, first);
});

test("deleted post and comment placeholders preserve linked contributions without a synthetic profile", () => {
  Object.assign(state.posts[0], {authorId:"u_erased_author", moderationStatus:"account_erased", content:"private stale post"});
  state.comments = [
    {id:"erased-parent", postId:"p1", authorId:"u_erased_author", moderationStatus:"account_erased", content:"private stale comment"},
    {id:"retained-reply", postId:"p1", parentId:"erased-parent", authorId:"b", content:"Still part of this conversation"},
  ];
  window.location.search = "?post=p1&reply=retained-reply";
  remount(); flush();
  assert.match(outlet.root.html, /class="post-author">Deleted member<\/span>/);
  assert.match(outlet.root.html, /class="c-name">Deleted member<\/span>/);
  assert.match(outlet.root.html, /Post deleted[\s\S]+Comment deleted[\s\S]+Still part of this conversation/);
  assert.match(outlet.root.html, /data-share-reply="retained-reply"/);
  assert.match(outlet.root.html, /This conversation is read-only/);
  assert.doesNotMatch(outlet.root.html, /private stale|u_erased_author|data-comment-input|data-action="follow"|data-action="reply"/);
});

test("an erased post leaves a reader’s unsent draft copyable in read-only history", () => {
  state.comments = [{id:"retained", postId:"p1", authorId:"b", content:"Still public"}];
  window.location.search = "?post=p1";
  remount(); flush();
  outlet.root.querySelectorAll("[data-comment-input]")[0].safeInput("Draft <reply> stays.");
  Object.assign(state.posts[0], {authorId:"u_erased_author", moderationStatus:"account_erased", content:"Post deleted"});
  remount(); flush();
  assert.match(outlet.root.html, /data-comment-draft-copy rows="3" readonly>Draft &lt;reply&gt; stays\.<\/textarea>/);
  assert.doesNotMatch(outlet.root.html, /data-comment-input/);
  assert.match(outlet.root.html, /Still public/);
});
