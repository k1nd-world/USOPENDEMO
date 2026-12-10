// node --experimental-test-module-mocks --test tools/member_profile_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const pages = new URL("../assets/js/pages/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, pages), { exports });
let user, state, authenticated, publicMode, outlet, guards, saves, creates, saveProblem, toasts, afterSave, frames;
let photoPreparations, preparePhoto;
let navigations, afterCreate, dialogs, avatarReview;
const navigationListeners = new Set();
stub("../store.js?v=4.24.1.brand1", {
  useCurrentUser:() => user, getState:() => state, isServerAuthenticated:() => authenticated,
  canComment:person => !!person?.commentAccess, canPublish:person => !!person?.postAccess, isAdmin:person => !!person?.staff,
  profilePath:person => "/user/" + person.handle,
});
stub("../serverPlatform.js?v=4.24.1.brand1", {
  getServerSession:() => ({ user:authenticated ? user : null }),
  serverRequest:async () => ({ email:null }),
  createPersonalProfile:async (...args) => {
    if (saveProblem) throw saveProblem;
    creates.push(args);
    await afterCreate();
    authenticated = true;
    return {user, avatarReview};
  },
  savePersonalProfile:async data => { if (saveProblem) throw saveProblem; saves.push(data); await afterSave(data); },
});
stub("../lib/ui.js", { sealSvg:() => "", authorBadges:() => "", toast:message => toasts.push(message) });
stub("../lib/router.js", { navigate:(...args) => navigations.push(args) });
stub("../lib/modal.js", { openModal:options => {
  let open = true;
  const close = () => { if (open) { open = false; options.onClose?.(); } };
  dialogs.push({...options, close});
  return close;
} });
stub("../lib/publicExperience.js?v=4.24.1.brand1", { isPublicExperience:() => publicMode });
stub("../lib/liveGuard.js?v=4.24.1.brand1", { attachLiveSafetyGuard:(field, options) => guards.push({ field, options }) });
stub("../lib/photoResize.js", {
  AVATAR_PHOTO_ACCEPT:"image/jpeg,image/png,image/webp,image/heic,image/heif,.heic,.heif",
  resizeSelectedPhoto:async (file, signal, options) => {
    photoPreparations.push({ file, signal, options });
    return preparePhoto(file, signal, options);
  },
});
const { renderProfile } = await import(new URL("profile.js", pages));
const { setOwnerAccess } = await import(new URL("../lib/ownerAccess.js", pages));

class Node {
  constructor(value = "") { this.value = value; this.textContent = ""; this.hidden = false; this.disabled = false; this.isConnected = true; this.events = new Map(); this.attrs = new Map(); }
  setAttribute(key, value) { this.attrs.set(key, value); }
  removeAttribute(key) { this.attrs.delete(key); if (key === "src") this.src = ""; }
  addEventListener(type, callback) { this.events.set(type, [...this.events.get(type) || [], callback]); }
  async fire(type) { for (const callback of this.events.get(type) || []) await callback({ preventDefault() {}, currentTarget:this, target:this }); }
  focus() { document.activeElement = this; }
}
class Form extends Node {
  constructor(edit) {
    super(); this.hidden = edit; this.nodes = new Map();
    const initial = edit ? { displayName:user.displayName, bio:user.bio || "", location:user.location || "", favouriteSport:user.favouriteSport || "" }
      : { invitation:"", handle:"", displayName:"", bio:"", password:"" };
    this.original = initial; this.elements = Object.fromEntries(Object.entries(initial).map(([name, value]) => [name, new Node(value)]));
    this.elements.namedItem = name => this.elements[name] || null;
    this.error = new Node(); this.error.hidden = true; this.count = new Node(); this.count.textContent = String(initial.bio.length);
  }
  querySelector(selector) {
    const name = selector.match(/^\[name="([^"]+)"\]$/)?.[1];
    if (name) return this.elements[name] || null;
    if (selector === "[data-profile-error]") return this.error;
    if (selector === "[data-bio-count]") return this.count;
    if (selector === 'button[type="submit"]') selector = "button[type=submit]";
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Node());
    return this.nodes.get(selector);
  }
  reset() { for (const [key, value] of Object.entries(this.original)) this.elements[key].value = value; }
  contains(node) { return Object.values(this.elements).includes(node) || [...this.nodes.values()].includes(node); }
}
class Outlet {
  set innerHTML(html) {
    this.html = html; this.edit = html.includes("data-profile-edit-form") ? new Form(true) : null;
    this.create = html.includes("data-create-personal") ? new Form(false) : null;
    this.toggle = this.edit ? new Node() : null;
    this.member = html.includes("data-member-profile-id") ? { isConnected:true, dataset:{ memberProfileId:user.id }, querySelector:() => this.toggle } : null;
  }
  get innerHTML() { return this.html; }
  querySelector(selector) {
    return selector === "[data-create-personal]" ? this.create : selector === "[data-profile-edit-form]" ? this.edit : selector === "[data-profile-edit-toggle]" ? this.toggle : selector === "[data-member-profile-id]" ? this.member : null;
  }
  querySelectorAll() { return Object.entries((this.edit || this.create)?.elements || {}).filter(([name]) => ["displayName", "handle", "bio", "location", "favouriteSport"].includes(name)).map(([, value]) => value); }
  contains(node) { return node === this.member; }
}
function render() { if (outlet?.member) outlet.member.isConnected = false; outlet = new Outlet(); renderProfile(outlet); return outlet.innerHTML; }
function flush() { const ready = frames; frames = []; ready.forEach(callback => callback()); }

function signupForm() {
  authenticated = false;
  render();
  const form = outlet.create;
  const details = {
    invitation:"  FICTIONAL-CODE  ", handle:"FictionalPlayer", displayName:"Fictional Player",
    password:"a fictional long password", bio:"A fictional tennis bio",
  };
  for (const [name, value] of Object.entries(details)) form.elements[name].value = value;
  return { form, details };
}

async function chooseSignupPhoto(form, file) {
  const input = form.querySelector("[data-signup-photo-file]");
  input.files = [file];
  await input.fire("change");
}

beforeEach(() => {
  navigationListeners.forEach(listener => listener());
  user = { id:"fictional-member", handle:"fictionalplayer", displayName:"Fictional Player", bio:"Weekend tennis and thoughtful match talk.", avatarUrl:"", personalProfile:true, role:"observer", verificationStatus:"unverified", createdAt:"2026-12-01T12:00:00Z" };
  state = { moderationEvents:[], posts:[], comments:[], likes:[], reports:[], verificationEvents:[] };
  authenticated = true; publicMode = true; guards = []; saves = []; creates = []; toasts = []; saveProblem = null; afterSave = async () => {}; frames = [];
  navigations = []; dialogs = []; avatarReview = {status:"pending"}; afterCreate = async () => {};
  photoPreparations = []; preparePhoto = async () => new File(["prepared"], "avatar.jpg", { type:"image/jpeg" });
  setOwnerAccess(null, user);
  globalThis.window ||= {
    addEventListener(type, listener) { if (type === "k1nd:navigate") navigationListeners.add(listener); },
    removeEventListener(type, listener) { if (type === "k1nd:navigate") navigationListeners.delete(listener); },
  };
  window.location = { pathname:"/profile", search:"", hash:"" };
  globalThis.document = { body:{}, documentElement:{}, getElementById:id => id === "outlet" ? outlet : null };
  document.activeElement = document.body;
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  globalThis.FormData = class { constructor(form) { this.form = form; } get(name) { return this.form.elements[name]?.value ?? null; } };
});

test("personal identity leads, Edit is primary and account actions are visible together", () => {
  const html = render();
  assert.ok(html.indexOf('id="member-profile-name"') < html.indexOf("data-profile-account-activity"));
  assert.match(html, /<h1[^>]*>Fictional Player<\/h1>/); assert.match(html, /Weekend tennis/);
  assert.match(html, /class="btn btn-teal"[^>]*data-profile-edit-toggle/);
  assert.match(html, /class="btn btn-ghost"[^>]*href="\/user\/fictionalplayer"[^>]*data-public-profile-preview/);
  assert.match(html, /<h2[^>]*>Activity and safety<\/h2>/);
  assert.match(html, /href="\/muted-profiles">[\s\S]*?<strong>Muted profiles/);
  assert.match(html, /Public bio/);
  assert.match(html, /aria-describedby="profile-public-preview-help"/);
  assert.match(html, /See your name, bio and contributions as other people see them/);
  assert.match(html, /data-profile-photo-panel/);
  assert.match(html, /Photo changes are saved separately for owner review below/);
  assert.equal((html.match(/href="\/submissions"/g) || []).length, 1);
  assert.equal((html.match(/href="\/appeals"/g) || []).length, 1);
  assert.doesNotMatch(html, /status-pill|Can comment|Can publish posts|data-profile-participation|Recent contributions/);
  assert.match(html, /Posting is paused for this profile\. You can still reply in the feed\./);
  assert.match(html, /data-profile-summary[\s\S]*?href="\/account-security"[^>]*>[\s\S]*?Account security<\/span>[\s\S]*?<\/section>/);
  assert.doesNotMatch(html, /data-profile-create-post|data-profile-owner-tools/);
});

test("private Owner controls link appears only for a server-eligible signed-in owner", () => {
  assert.doesNotMatch(render(), /data-owner-controls-link/);
  user.handle = "n1m"; assert.doesNotMatch(render(), /data-owner-controls-link/);
  setOwnerAccess({ eligible:true, unlocked:false, expiresAt:null }, user);
  const ownerHtml = render();
  assert.match(ownerHtml, /href="\/owner" data-owner-controls-link/);
  assert.match(ownerHtml, /Site management/);
  assert.match(ownerHtml, /separate Owner password/);
  assert.match(ownerHtml, /You stay signed in with this personal profile/);
  assert.doesNotMatch(ownerHtml, /moderator password|moderatorPassword/i);
  assert.ok(ownerHtml.indexOf('id="member-profile-name"') < ownerHtml.indexOf("data-profile-owner-tools"));
  assert.ok(ownerHtml.indexOf("data-profile-owner-tools") < ownerHtml.indexOf("data-profile-account-activity"));
  const personalActivity = ownerHtml.slice(ownerHtml.indexOf("data-profile-account-activity"));
  assert.doesNotMatch(personalActivity, /data-owner-controls-link/);
  assert.doesNotMatch(ownerHtml, /data-profile-create-post/);
  authenticated = false; assert.doesNotMatch(render(), /data-owner-controls-link/);
  authenticated = true; user = { ...user, id:"fictional-hq", handle:"hq" };
  assert.doesNotMatch(render(), /data-owner-controls-link/);
});

test("a member with active posting has one clear Create a post home", () => {
  user.handle = "fictionalpublisher"; user.postAccess = true;
  const html = render();
  assert.match(html, /data-profile-publishing/);
  assert.match(html, /Post and reply in the feed as @fictionalpublisher/);
  assert.match(html, /class="btn btn-teal"[^>]*href="\/create" data-profile-create-post>Create a post/);
  assert.equal((html.match(/href="\/create"/g) || []).length, 1);
  assert.ok(html.indexOf("data-profile-account-activity") < html.indexOf("data-profile-publishing"));
  assert.equal((html.match(/data-profile-access/g) || []).length, 1);
  assert.doesNotMatch(html, /Posting is paused|data-profile-owner-tools|data-profile-member-access/);
  assert.equal((html.match(/href="\/submissions"/g) || []).length, 1);
  assert.equal((html.match(/href="\/appeals"/g) || []).length, 1);
});

test("recent contributions link to their exact public post and reply", () => {
  state.posts.push({id:"fictional-post", authorId:user.id, content:"A published post", createdAt:"2026-12-02"});
  state.comments.push({id:"fictional-reply", postId:"fictional-post", authorId:user.id, content:"A published reply", createdAt:"2026-12-03"});
  const html = render();
  assert.match(html, /href="\/feed\?post=fictional-post">A published post/);
  assert.match(html, /href="\/feed\?post=fictional-post&amp;reply=fictional-reply">A published reply/);
});

test("public participation shows meaningful nonzero counts, excluding fixtures and removed content", () => {
  state.likes.push({ userId:user.id, postId:"p1" });
  state.reports.push({ id:"r1", reporterId:user.id, source:"fixture" });
  state.posts.push({ authorId:user.id, moderationStatus:"removed", content:"Removed content must not be listed" });
  let html = render();
  assert.match(html, /data-profile-participation/); assert.match(html, /Likes given/);
  assert.doesNotMatch(html, /Posts published|Comments made|Reports made|Removed content must not be listed/);
  state.reports.push({ id:"r_actual", reporterId:user.id, source:"device-local" });
  html = render(); assert.match(html, /Reports made/);
});

test("preview permissions are explained once and staff workspace access remains visible", () => {
  user.personalProfile = false; user.commentAccess = true;
  let html = render();
  assert.match(html, /This preview account can comment/); assert.doesNotMatch(html, /data-profile-edit-toggle|Can comment/);
  assert.ok(html.indexOf("data-profile-account-activity") < html.indexOf("profile-invitation-secondary"));
  assert.match(html, /href="\/verify"/); assert.match(html, /data-create-personal/);
  user.postAccess = true; html = render(); assert.match(html, /can post and comment/);
  user.staff = true; html = render();
  assert.match(html, /staff preview account can post, comment and use the moderation workspace/);
  assert.match(html, /href="\/admin"/);
  assert.equal((html.match(/data-profile-access/g) || []).length, 1);
});

test("guest invitation and validation/sign-in route stay intact", () => {
  authenticated = false; const html = render();
  assert.match(html, /Use your invitation to post, reply, like and follow/);
  assert.match(html, /href="\/sign-in\?account=personal"/);
  assert.match(html, /name="invitation"[^>]*maxlength="64"[^>]*\{32\}[^>]* required aria-describedby="signup-invitation-help signup-invitation-error"/);
  assert.match(html, /Ask your host for a single-use profile code\. Matchday passes are separate\./);
  assert.ok(html.indexOf("data-signup-invitation-error") < html.indexOf('name="handle"'));
  assert.ok(html.indexOf("Create my profile") < html.indexOf("Add a bio (optional)"));
  assert.match(html, /name="handle"[^>]*pattern="\[A-Za-z\]\[A-Za-z0-9\]\{2,23\}"/);
  assert.match(html, /name="password"[^>]*minlength="12" maxlength="128" required/);
  assert.match(html, /<input(?=[^>]*type="file")(?=[^>]*\brequired\b)[^>]*data-signup-photo-file[^>]*>/);
  assert.match(html, /(?:public|visible)[^.]*after[^.]*approv|until[^.]*approv/i);
  assert.doesNotMatch(html, /data-profile-account-activity|data-profile-participation/);
});

test("Edit still focuses the name, counts bio characters and Cancel restores the saved values", async () => {
  render(); await outlet.toggle.fire("click");
  assert.equal(outlet.edit.hidden, false); assert.equal(outlet.toggle.attrs.get("aria-expanded"), "true");
  assert.equal(document.activeElement, outlet.edit.elements.displayName);
  outlet.edit.elements.bio.value = "A changed bio"; await outlet.edit.elements.bio.fire("input");
  assert.equal(outlet.edit.count.textContent, "13");
  await outlet.toggle.fire("click");
  assert.equal(outlet.edit.hidden, true); assert.equal(outlet.edit.elements.bio.value, user.bio);
  assert.equal(outlet.edit.count.textContent, String(user.bio.length));
  assert.ok(guards.every(({ options }) => options.emojiOnly === true));
});

test("signup offers the exact public reply as a secondary option after completion", async () => {
  window.location.search = "?next=conversation&post=p1&reply=c1&from=fictionalprofile&tab=replies";
  const { form } = signupForm();
  assert.match(outlet.innerHTML, /href="\/sign-in\?next=conversation&amp;post=p1&amp;reply=c1&amp;from=fictionalprofile&amp;tab=replies&amp;account=personal"/);
  await chooseSignupPhoto(form, new File(["source"], "photo.jpg", { type:"image/jpeg" }));
  await form.fire("submit");
  assert.deepEqual(navigations, []);
  const [completion] = dialogs;
  assert.deepEqual(completion.buttons.map(button => button.label), ["Go to feed", "Continue to the conversation"]);
  completion.buttons[1].onClick();
  document.activeElement = {closest:selector => selector === ".modal-dialog" ? {querySelector:() => ({})} : null,
    blur:() => { document.activeElement = null; }};
  completion.close();
  assert.equal(document.activeElement, null, "the fading completion dialog releases focus before navigation");
  assert.deepEqual(navigations, [["/feed?post=p1&reply=c1&from=fictionalprofile&tab=replies", true]]);
});

test("a signup finishing after navigation does not pull the user back to the previous profile", async () => {
  window.location.search = "?next=public-profile&profile=fictionalprofile&tab=posts&activity=p1";
  const { form } = signupForm();
  assert.match(outlet.innerHTML, /href="\/user\/fictionalprofile\?tab=posts#activity-post-p1"/);
  await chooseSignupPhoto(form, new File(["source"], "photo.jpg", { type:"image/jpeg" }));
  afterCreate = () => navigationListeners.forEach(listener => listener());
  await form.fire("submit");
  assert.deepEqual(dialogs, []);
  assert.deepEqual(navigations, []);
});

test("confirmed signup shows a completion dialog and goes to the feed on dismissal", async () => {
  const { form } = signupForm();
  await chooseSignupPhoto(form, new File(["source"], "photo.jpg", {type:"image/jpeg"}));
  await form.fire("submit");
  const [completion] = dialogs;
  assert.equal(completion.title, "Profile setup complete");
  assert.deepEqual(completion.buttons.map(button => button.label), ["Go to feed"]);
  assert.match(completion.bodyHtml, /photo is awaiting review/);
  assert.deepEqual(navigations, []);
  completion.close();
  completion.close();
  assert.deepEqual(navigations, [["/feed", true]]);
});

test("new navigation dismisses the signup dialog without pulling the member back to feed", async () => {
  avatarReview = {status:"approved"};
  const { form } = signupForm();
  await chooseSignupPhoto(form, new File(["source"], "photo.jpg", {type:"image/jpeg"}));
  await form.fire("submit");
  assert.doesNotMatch(dialogs[0].bodyHtml, /awaiting review/);
  window.location.pathname = "/arena";
  navigationListeners.forEach(listener => listener());
  assert.deepEqual(navigations, []);
});

test("profile save and its emoji/failure guards preserve the existing editable fields", async () => {
  render(); const form = outlet.edit; await outlet.toggle.fire("click");
  form.elements.bio.value = "🙈"; await form.fire("submit");
  assert.equal(saves.length, 0); assert.equal(form.error.hidden, false); assert.match(form.error.textContent, /monkey emoji/);
  form.elements.bio.value = "A safe fictional bio"; form.elements.location.value = "Fictional town"; form.elements.favouriteSport.value = "Tennis";
  saveProblem = new Error("Fictional save failed"); await form.fire("submit");
  assert.equal(form.error.hidden, false); assert.equal(form.elements.bio.value, "A safe fictional bio");
  assert.equal(form.querySelector("button[type=submit]").disabled, false);
  saveProblem = null; await form.fire("submit");
  assert.deepEqual(saves, [{ displayName:user.displayName, bio:"A safe fictional bio", location:"Fictional town", favouriteSport:"Tennis" }]);
  assert.equal(form.error.hidden, true); assert.deepEqual(toasts, ["Profile updated"]);
});

test("invitation creation sends the prepared photo with the existing account details", async () => {
  const { form } = signupForm();
  const original = new File(["source"], "phone.heic", { type:"image/heic" });
  const prepared = new File(["resized"], "phone.jpg", { type:"image/jpeg" });
  preparePhoto = async () => prepared;
  await chooseSignupPhoto(form, original);
  await form.fire("submit");
  assert.equal(photoPreparations[0].file, original);
  assert.equal(photoPreparations[0].options.purpose, "avatar");
  assert.equal(photoPreparations[0].options.invitation, "FICTIONAL-CODE");
  assert.deepEqual(creates, [["FICTIONAL-CODE", "FictionalPlayer", "a fictional long password", { displayName:"Fictional Player", bio:"A fictional tennis bio" }, prepared]]);
});

test("missing signup photo keeps the form details and moves focus to the photo input", async () => {
  const { form, details } = signupForm();
  await form.fire("submit");
  const input = form.querySelector("[data-signup-photo-file]");
  const error = form.querySelector("[data-signup-photo-error]");
  assert.deepEqual(creates, []);
  assert.equal(input.attrs.get("aria-invalid"), "true");
  assert.equal(document.activeElement, input);
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /photo/i);
  for (const [name, value] of Object.entries(details)) assert.equal(form.elements[name].value, value);
});

test("clearing the prepared signup photo requires another valid selection", async () => {
  const { form } = signupForm();
  const original = new File(["source"], "photo.jpg", { type:"image/jpeg" });
  await chooseSignupPhoto(form, original);
  const clear = form.querySelector("[data-signup-photo-clear]");
  const selection = form.querySelector("[data-signup-photo-selection]");
  const preview = form.querySelector("[data-signup-photo-preview]");
  assert.equal(selection.hidden, false);
  assert.equal(preview.hidden, false);
  assert.match(preview.src, /^blob:/);
  const firstPreview = preview.src;
  await clear.fire("click");
  assert.equal(selection.hidden, true);
  assert.equal(preview.hidden, true);
  assert.equal(preview.src, "");
  await form.fire("submit");
  assert.deepEqual(creates, []);
  const replacement = new File(["source"], "replacement.png", { type:"image/png" });
  const prepared = new File(["new photo"], "replacement.jpg", { type:"image/jpeg" });
  preparePhoto = async () => prepared;
  await chooseSignupPhoto(form, replacement);
  assert.equal(preview.hidden, false);
  assert.match(preview.src, /^blob:/);
  assert.notEqual(preview.src, firstPreview);
  await form.fire("submit");
  assert.equal(creates.length, 1);
  assert.equal(creates[0][4], prepared);
});

test("a failed signup request leaves the prepared photo and details ready to retry", async () => {
  const { form, details } = signupForm();
  const original = new File(["source"], "photo.png", { type:"image/png" });
  const prepared = new File(["prepared"], "photo.jpg", { type:"image/jpeg" });
  preparePhoto = async () => prepared;
  await chooseSignupPhoto(form, original);
  const preview = form.querySelector("[data-signup-photo-preview]");
  const preparedPreview = preview.src;
  saveProblem = new Error("Fictional signup temporarily unavailable.");
  await form.fire("submit");
  assert.deepEqual(creates, []);
  assert.equal(form.error.hidden, false);
  assert.match(form.error.textContent, /couldn’t confirm signup/i);
  assert.deepEqual(dialogs, []);
  assert.match(form.error.textContent, /signing in|retry/i);
  assert.equal(form.querySelector("[data-signup-photo-selection]").hidden, false);
  assert.equal(preview.hidden, false);
  assert.equal(preview.src, preparedPreview);
  for (const [name, value] of Object.entries(details)) assert.equal(form.elements[name].value, value);
  saveProblem = null;
  await form.fire("submit");
  assert.equal(photoPreparations.length, 1);
  assert.equal(creates.length, 1);
  assert.equal(creates[0][4], prepared);
});

test("invitation rejection focuses its field while retaining the prepared photo and profile details", async () => {
  const { form, details } = signupForm();
  const invitation = form.elements.invitation;
  const error = form.querySelector("[data-signup-invitation-error]");
  invitation.value = "";
  await invitation.fire("invalid");
  assert.match(error.textContent, /enter the profile invitation code from your host/i);
  invitation.value = "short";
  await invitation.fire("invalid");
  assert.match(error.textContent, /full 32-character code/i);
  invitation.value = details.invitation;
  await invitation.fire("input");
  await chooseSignupPhoto(form, new File(["source"], "photo.png", { type:"image/png" }));
  const preview = form.querySelector("[data-signup-photo-preview]");
  const originalPreview = preview.src;
  saveProblem = Object.assign(new Error("Rejected invitation"), { code:"signup_invitation", status:403 });
  await form.fire("submit");
  assert.match(error.textContent, /ask your host for a new one/i);
  assert.equal(error.hidden, false);
  assert.equal(form.error.hidden, true);
  assert.equal(invitation.attrs.get("aria-invalid"), "true");
  assert.equal(document.activeElement, invitation);
  assert.equal(preview.src, originalPreview);
  for (const [name, value] of Object.entries(details)) assert.equal(form.elements[name].value, value);
  invitation.value = "  replaced-fictional-invitation-01  ";
  await invitation.fire("input");
  assert.equal(error.hidden, true);
  assert.equal(invitation.attrs.has("aria-invalid"), false);
  saveProblem = null;
  await form.fire("submit");
  assert.equal(creates[0][0], "replaced-fictional-invitation-01");
  assert.equal(photoPreparations.length, 1);
});

test("an iPhone photo awaiting a valid invitation can be prepared on retry without choosing it again", async () => {
  const { form } = signupForm();
  const invitation = form.elements.invitation;
  const file = new File(["source"], "phone.heic", { type:"image/heic" });
  const prepared = new File(["prepared"], "phone.jpg", { type:"image/jpeg" });
  preparePhoto = async (_file, _signal, options) => {
    if (options.invitation === "FICTIONAL-CODE") throw Object.assign(new Error("Rejected invitation"), { code:"signup_invitation" });
    return prepared;
  };
  await chooseSignupPhoto(form, file);
  assert.equal(document.activeElement, invitation);
  assert.equal(form.querySelector("[data-signup-photo-file]").files[0], file);
  assert.match(form.querySelector("[data-signup-photo-status]").textContent, /stays selected/i);
  assert.equal(form.querySelector("[data-signup-photo-error]").hidden, true);
  invitation.value = "replaced-fictional-invitation-01";
  await invitation.fire("input");
  await form.fire("submit");
  assert.equal(photoPreparations.length, 2);
  assert.equal(photoPreparations[1].file, file);
  assert.equal(creates[0][4], prepared);
});

test("a slow previous selection cannot replace a newer signup photo", async () => {
  const { form } = signupForm();
  const first = new File(["first source"], "first.heic", { type:"image/heic" });
  const second = new File(["second source"], "second.png", { type:"image/png" });
  const newest = new File(["resized second"], "second.jpg", { type:"image/jpeg" });
  let resolveFirst;
  preparePhoto = async file => file === first ? new Promise(resolve => { resolveFirst = resolve; }) : newest;
  const previousSelection = chooseSignupPhoto(form, first);
  assert.equal(form.querySelector('button[type="submit"]').disabled, true);
  await chooseSignupPhoto(form, second);
  assert.equal(photoPreparations[0].signal.aborted, true);
  const preview = form.querySelector("[data-signup-photo-preview]");
  const newestPreview = preview.src;
  resolveFirst(new File(["late first"], "first.jpg", { type:"image/jpeg" }));
  await previousSelection;
  assert.equal(preview.src, newestPreview);
  await form.fire("submit");
  assert.equal(creates[0][4], newest);
});

test("staff/private operational verification details are preserved outside public mode", () => {
  user.personalProfile = false; user.staff = true; user.commentAccess = true; user.postAccess = true; user.trustScore = 80;
  publicMode = false; const html = render();
  assert.match(html, /Verification &amp; access|Admin access/); assert.match(html, /Trust score/);
  assert.match(html, /href="\/admin"/); assert.match(html, /Clean messages/);
});

test("successful save returns focus to the current rendered Edit profile toggle", async () => {
  render(); const original = outlet, form = outlet.edit;
  afterSave = async data => { user = { ...user, ...data }; render(); document.activeElement = document.body; };
  await form.fire("submit"); flush();
  assert.notEqual(outlet, original);
  assert.equal(document.activeElement, outlet.toggle);
  assert.notEqual(document.activeElement, original.toggle);
});

test("save focus does not move after navigation away and back while saving", async () => {
  render(); const form = outlet.edit; let release;
  afterSave = () => new Promise(resolve => { release = resolve; });
  const pending = form.fire("submit"); await Promise.resolve();
  window.location.pathname = "/feed"; navigationListeners.forEach(listener => listener());
  window.location.pathname = "/profile"; navigationListeners.forEach(listener => listener());
  render(); document.activeElement = document.body;
  release(); await pending; flush();
  assert.equal(document.activeElement, document.body);
});

test("a later focus choice or account change is not stolen by successful-save recovery", async () => {
  render(); let form = outlet.edit;
  afterSave = async () => { render(); document.activeElement = document.body; };
  await form.fire("submit"); const chosen = new Node(); chosen.focus(); flush();
  assert.equal(document.activeElement, chosen);
  form = outlet.edit;
  afterSave = async () => { user = { ...user, id:"another-fictional-member" }; render(); document.activeElement = document.body; };
  await form.fire("submit"); flush();
  assert.equal(document.activeElement, document.body);
});
