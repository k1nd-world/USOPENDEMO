// node --experimental-test-module-mocks --test tools/profile_photo_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
let request, requests, resized, resize, synced, allowed, panel, cleanup, publicPhotos, reviews, created, revoked, events;
const actor = { id:"fictional-member", handle:"fictionalplayer", avatarUrl:"/fictional-original-avatar.jpg" };
const previewUrl = "/api/profile/avatars/pending/" + "a".repeat(32) + ".jpg";
const snapshot = (review = null, avatarUrl = actor.avatarUrl) => ({ ok:true, user:{ ...actor, avatarUrl }, avatarReview:review });
const pending = () => ({ id:"fictional-review", status:"pending", previewUrl, createdAt:"2026-12-07T12:00:00Z", decidedAt:null });
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", lib), { exports:{
  serverRequest:async (path, options) => { requests.push({ path, options }); return request(path, options); },
  syncCurrentAvatar:(...args) => synced.push(args),
} });
mock.module(new URL("photoResize.js", lib), { exports:{
  AVATAR_PHOTO_ACCEPT:"image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif",
  resizeSelectedPhoto:async (...args) => { resized.push(args); return resize(...args); },
} });
const { mountProfilePhotoEditor, mountAvatarReview } = await import(new URL("profilePhoto.js", lib));

class Node {
  constructor() { this.value = ""; this.hidden = false; this.disabled = false; this.textContent = ""; this.innerHTML = ""; this.files = []; this.attrs = new Map(); this.events = new Map(); }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { delete this[name]; this.attrs.delete(name); }
  addEventListener(name, callback) { if (!this.events.has(name)) this.events.set(name, []); this.events.get(name).push(callback); }
  async fire(name, target = this) { for (const callback of this.events.get(name) || []) await callback({ preventDefault() {}, target }); }
  focus() { document.activeElement = this; }
}
class Panel extends Node {
  constructor() { super(); this.isConnected = true; this.nodes = new Map(); }
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Node()); return this.nodes.get(selector); }
  contains(node) { return node.parent === this; }
}
const node = name => panel.querySelector(`[data-avatar-${name}]`);
const reviewNode = name => panel.querySelector(`[data-avatar-review-${name}]`);
const settle = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
async function mount() {
  cleanup = mountProfilePhotoEditor(panel, { actor, isAllowed:() => allowed, onPublicPhoto:url => publicPhotos.push(url), onReviewStatus:review => reviews.push(review) });
  await settle();
}
async function choose(file = new File(["fictional-image"], "fictional.heic", { type:"image/heic" })) {
  node("file").files = [file]; await node("file").fire("change"); return file;
}
function button(decision, id = "fictional-review") {
  const result = new Node(); result.dataset = { avatarDecision:decision, avatarReviewId:id }; result.parent = panel; result.closest = () => result; return result;
}
const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
beforeEach(() => {
  requests = []; resized = []; synced = []; publicPhotos = []; reviews = []; created = []; revoked = []; allowed = true; panel = new Panel(); cleanup = () => {};
  request = async (path, options) => path.endsWith("/review") ? { ok:true, avatars:[] } : snapshot(options?.method === "POST" ? pending() : null);
  resize = async () => new File(["fictional-normalized-jpeg"], "fictional.jpg", { type:"image/jpeg" });
  URL.createObjectURL = blob => { const url = "blob:fictional-" + created.length; created.push({ blob, url }); return url; };
  URL.revokeObjectURL = url => revoked.push(url);
  events = new Map();
  globalThis.window = {
    addEventListener(name, callback) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(callback); },
    removeEventListener(name, callback) { events.get(name)?.delete(callback); },
  };
  globalThis.document = { activeElement:null };
  globalThis.localStorage = { getItem() { throw new Error("Private photos must not persist on device"); }, setItem() { throw new Error("Private photos must not persist on device"); } };
  mock.timers.enable({ apis:["setTimeout"] });
});
afterEach(() => { cleanup(); mock.timers.reset(); URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; });

test("private pending photo stays separate from public photo and uses only authorized same-origin preview", async () => {
  request = async () => snapshot(pending()); await mount();
  assert.equal(node("public").src, actor.avatarUrl); assert.equal(node("private").src, previewUrl);
  assert.equal(node("private-figure").hidden, false);
  assert.match(node("status").textContent, /saved.*awaiting owner approval.*public photo stays the same/);
  assert.deepEqual(synced.at(-1), [actor.id, actor.avatarUrl]);
  assert.match(panel.innerHTML, /32 MB.*HEIC or HEIF/);
  assert.doesNotMatch(node("file").accept, /gif/);
  request = async () => snapshot({ ...pending(), previewUrl:"https://fictional.invalid/private.jpg" });
  await node("refresh").fire("click");
  assert.equal(node("private-figure").hidden, true); assert.equal(node("private").src, undefined);
});

test("full-size source uses avatar preparation then saves normalized raw bytes without changing text drafts", async () => {
  await mount();
  const textDraft = { name:"Unsaved fictional display name", bio:"Unsaved fictional bio" };
  const source = await choose(new File([new Uint8Array(10 * 1024 * 1024)], "phone.heic", { type:"image/heic" }));
  assert.equal(resized[0][0], source); assert.deepEqual(resized[0][2], { purpose:"avatar" });
  assert.match(node("private-label").textContent, /not saved/);
  assert.equal(node("save").disabled, false);
  await node("save").fire("click");
  const post = requests.find(row => row.options?.method === "POST");
  assert.equal(post.path, "/api/profile/avatar"); assert.equal(post.options.headers["Content-Type"], "image/jpeg");
  assert.equal(await post.options.body.text(), "fictional-normalized-jpeg");
  assert.deepEqual(textDraft, { name:"Unsaved fictional display name", bio:"Unsaved fictional bio" });
  assert.equal(node("private").src, previewUrl); assert.equal(node("save").disabled, true);
  assert.ok(revoked.includes(created[0].url));
});

test("preparation and delivery failures are durable, preserve a selection and clear after recovery", async () => {
  await mount(); resize = async () => { throw new Error("Fictional photo could not be decoded"); };
  await choose(); mock.timers.tick(6000);
  assert.equal(node("error").hidden, false); assert.match(node("error").textContent, /could not be decoded/);
  assert.equal(node("file").attrs.get("aria-invalid"), "true");
  resize = async () => new File(["fictional-recovered"], "recovered.jpg", { type:"image/jpeg" }); await choose();
  assert.equal(node("error").hidden, true);
  const selectedUrl = node("private").src;
  request = async () => { throw new Error("Fictional lost response"); };
  await node("save").fire("click"); mock.timers.tick(6000);
  assert.equal(node("error").hidden, false); assert.match(node("error").textContent, /Refresh photo status before/);
  assert.equal(node("private").src, selectedUrl); assert.equal(node("save").disabled, false);
  request = async () => snapshot(pending()); await node("save").fire("click");
  assert.equal(node("error").hidden, true); assert.equal(node("private").src, previewUrl);
});

test("refresh keeps selected media, reflects approval/rejection and synchronizes only public avatar", async () => {
  await mount(); await choose(); const selectedUrl = node("private").src;
  request = async () => snapshot({ ...pending(), status:"approved", previewUrl:null }, "/fictional-approved-avatar.jpg");
  await node("refresh").fire("click");
  assert.equal(node("private").src, selectedUrl); assert.equal(node("public").src, "/fictional-approved-avatar.jpg");
  assert.deepEqual(synced.at(-1), [actor.id, "/fictional-approved-avatar.jpg"]);
  await node("discard").fire("click"); assert.match(node("status").textContent, /approved.*now public/);
  request = async () => snapshot({ ...pending(), status:"rejected", previewUrl:null }, "/fictional-approved-avatar.jpg");
  await node("refresh").fire("click"); assert.match(node("status").textContent, /wasn’t approved.*not changed/);
  assert.equal(node("private-figure").hidden, true); assert.equal(reviews.at(-1).status, "rejected");
});

test("removal requires clear confirmation, clears public and pending to default and recovers from errors", async () => {
  request = async () => snapshot(pending()); await mount(); await choose();
  await node("remove").fire("click");
  assert.match(panel.innerHTML, /Remove your public photo and any pending replacement/);
  assert.equal(requests.filter(row => row.options?.method === "POST").length, 0);
  assert.equal(document.activeElement, node("confirm-remove"));
  await node("cancel-remove").fire("click"); assert.equal(node("remove-confirm").hidden, true);
  await node("remove").fire("click");
  request = async () => { throw new Error("Fictional remove failed"); }; await node("confirm-remove").fire("click");
  assert.match(node("error").textContent, /couldn’t confirm.*removed/); assert.equal(node("remove-confirm").hidden, false);
  request = async () => snapshot(null, "/fictional-default-avatar.svg"); await node("confirm-remove").fire("click");
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { remove:true });
  assert.equal(node("public").src, "/fictional-default-avatar.svg"); assert.equal(node("private-figure").hidden, true);
  assert.equal(node("remove-confirm").hidden, true); assert.match(node("status").textContent, /Photo removed.*default/);
  assert.equal(node("error").hidden, true);
});

test("navigation and account changes discard stale private responses and release local previews", async () => {
  await mount(); await choose(); const selectedUrl = node("private").src;
  let finish; request = () => new Promise(resolve => { finish = resolve; });
  const saving = node("save").fire("click"); await settle();
  events.get("k1nd:navigate").forEach(listener => listener());
  const updates = synced.length;
  finish(snapshot(pending())); await saving;
  assert.equal(synced.length, updates); assert.equal(node("private").src, undefined); assert.ok(revoked.includes(selectedUrl));
  request = async () => snapshot(); await mount();
  request = () => new Promise(resolve => { finish = resolve; });
  const refreshing = node("refresh").fire("click"); await settle(); allowed = false;
  finish(snapshot(pending())); await refreshing;
  assert.equal(reviews.at(-1), null);
});

test("older refresh response cannot replace a later confirmed removal", async () => {
  await mount();
  let finish; request = (path, options) => options?.method === "POST" ? Promise.resolve(snapshot(null, "/fictional-default.svg")) : new Promise(resolve => { finish = resolve; });
  const refreshing = node("refresh").fire("click"); await settle();
  await node("remove").fire("click"); await node("confirm-remove").fire("click");
  finish(snapshot(pending())); await refreshing;
  assert.equal(node("public").src, "/fictional-default.svg"); assert.deepEqual(synced.at(-1), [actor.id, "/fictional-default.svg"]);
});

test("owner queue has authorized photo cards and confirmed approve/reject decisions", async () => {
  request = async (path, options) => options?.method === "POST" ? { ok:true, decision:{ id:"fictional-review", status:JSON.parse(options.body).decision === "approve" ? "approved" : "rejected" } }
    : { ok:true, avatars:[{ ...pending(), userId:actor.id, handle:actor.handle, displayName:"Fictional Player" }] };
  cleanup = mountAvatarReview(panel, () => allowed); await settle();
  assert.match(reviewNode("list").innerHTML, /Fictional Player/); assert.match(reviewNode("list").innerHTML, /Approve photo/);
  assert.match(reviewNode("list").innerHTML, /api\/profile\/avatars\/pending/);
  await panel.fire("click", button("approve"));
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { id:"fictional-review", decision:"approve" });
  assert.match(reviewNode("status").textContent, /approved.*now public/); assert.equal(reviewNode("list").innerHTML, "");
  assert.equal(document.activeElement, reviewNode("refresh"));
  await reviewNode("refresh").fire("click"); await panel.fire("click", button("reject"));
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), { id:"fictional-review", decision:"reject" });
  assert.match(reviewNode("status").textContent, /rejected.*stays the same/);
});

test("owner stale/errors stay explicit until refresh, and lost access clears private review content", async () => {
  request = async (path, options) => {
    if (options?.method === "POST") { const failure = new Error("This request is no longer pending"); failure.code = "stale_avatar_review"; throw failure; }
    return { ok:true, avatars:[{ ...pending(), handle:actor.handle, displayName:"Fictional Player" }] };
  };
  cleanup = mountAvatarReview(panel, () => allowed); await settle(); await panel.fire("click", button("approve")); mock.timers.tick(6000);
  assert.equal(reviewNode("error").hidden, false); assert.match(reviewNode("error").textContent, /already reviewed.*Refresh photos/);
  request = async () => ({ ok:true, avatars:[] }); await reviewNode("refresh").fire("click");
  assert.equal(reviewNode("error").hidden, true); assert.match(reviewNode("status").textContent, /No profile photos/);
  const count = requests.length; allowed = false; await reviewNode("refresh").fire("click"); assert.equal(requests.length, count);
  cleanup(); assert.equal(reviewNode("list").innerHTML, "");
});
