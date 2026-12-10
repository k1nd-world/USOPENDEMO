// node --experimental-test-module-mocks --test tools/owner_controls_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const pages = new URL("../assets/js/pages/", import.meta.url);
let user, authenticated, access, requests, request, subscribers, outlet, mounts, disposed, cleanups, windowEvents,
  deletionMounts, deletionDisposals, weeklyMounts, weeklyDisposals;
const owner = { id:"fictional-owner", handle:"n1m", role:"observer", personalProfile:true };
const closed = () => ({ eligible:true, unlocked:false, expiresAt:null });
const opened = () => ({ eligible:true, unlocked:true, expiresAt:new Date(Date.now() + 60000).toISOString() });
function update(value) { access = value; [...subscribers].forEach(listener => listener(value)); }
async function action(stage, actor, password) { requests.push({ stage, actor, password }); const next = await request(stage, actor, password); update(next); return next; }
mock.module(new URL("../store.js?v=4.24.1.brand1", pages), { exports:{ useCurrentUser:() => user, isServerAuthenticated:() => authenticated } });
mock.module(new URL("../lib/publishingAccess.js", pages), { exports:{ mountPublishingAccess:() => () => {} } });
mock.module(new URL("../lib/accountDeletionOwner.js", pages), { exports:{ mountAccountDeletionOwner:(_panel, isAllowed) => {
  deletionMounts.push(isAllowed);
  return () => { deletionDisposals++; };
} } });
mock.module(new URL("../lib/ownerWeeklyReport.js", pages), {exports:{mountOwnerWeeklyReport:(_panel, isAllowed) => {
  weeklyMounts.push(isAllowed);
  return () => { weeklyDisposals++; };
}}});
mock.module(new URL("../lib/hostedMatchdayOwner.js", pages), { exports:{ mountHostedMatchdayOwner:() => () => {} } });
mock.module(new URL("../lib/ownerAccess.js", pages), { exports:{
  isOwnerActor:actor => !!actor?.id && actor.handle === "n1m",
  getOwnerAccess:() => access,
  subscribeOwnerAccess:listener => { subscribers.add(listener); return () => subscribers.delete(listener); },
  refreshOwnerAccess:actor => action("status", actor),
  unlockOwnerAccess:(actor, password) => action("unlock", actor, password),
  lockOwnerAccess:actor => action("lock", actor),
} });
const { renderOwnerControls } = await import(new URL("ownerControls.js", pages));
class Node {
  constructor() { this.hidden = false; this.disabled = false; this.value = ""; this.textContent = ""; this.innerHTML = ""; this.attrs = new Map(); this.events = new Map(); }
  setAttribute(name, value) { this.attrs.set(name, value); }
  addEventListener(name, callback) { if (!this.events.has(name)) this.events.set(name, []); this.events.get(name).push(callback); }
  async fire(name) { for (const callback of this.events.get(name) || []) await callback({ preventDefault() {}, target:this }); }
  focus() { document.activeElement = this; }
}
class Outlet {
  set innerHTML(html) {
    if (this.page) this.page.isConnected = false;
    this.html = html; this.nodes = new Map();
    this.page = html.includes("data-owner-controls>") ? { isConnected:true, querySelector:selector => this.querySelector(selector) } : null;
  }
  get innerHTML() { return this.html; }
  querySelector(selector) {
    if (selector === "[data-owner-controls]") return this.page;
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Node());
    return this.nodes.get(selector);
  }
  contains(node) { return node === this.page; }
}
const node = name => outlet.querySelector(`[data-owner-${name}]`);
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
async function mount() {
  const cleanup = renderOwnerControls(outlet, (container, isAllowed) => {
    mounts.push({ container, isAllowed }); return () => { disposed++; };
  }); cleanups.push(cleanup); await settle(); return cleanup;
}
beforeEach(() => {
  user = { ...owner }; authenticated = true; access = closed(); requests = []; subscribers = new Set();
  request = async stage => stage === "unlock" ? opened() : closed();
  outlet = new Outlet(); mounts = []; disposed = 0; cleanups = []; windowEvents = new Map();
  deletionMounts = []; deletionDisposals = 0; weeklyMounts = []; weeklyDisposals = 0;
  globalThis.window = {
    location:{search:""},
    addEventListener(name, callback) { if (!windowEvents.has(name)) windowEvents.set(name, new Set()); windowEvents.get(name).add(callback); },
    removeEventListener(name, callback) { windowEvents.get(name)?.delete(callback); },
  };
  globalThis.document = { activeElement:null };
  mock.timers.enable({ apis:["setTimeout"] });
});
afterEach(() => { cleanups.forEach(cleanup => cleanup()); mock.timers.reset(); });

test("guest and non-owner direct routes do not request or mount private tools", async () => {
  authenticated = false; await mount();
  assert.equal(requests.length, 0); assert.equal(mounts.length, 0); assert.equal(deletionMounts.length, 0); assert.equal(weeklyMounts.length, 0);
  assert.match(outlet.innerHTML, /unavailable to this account/); assert.doesNotMatch(outlet.innerHTML, /@n1m/);
  authenticated = true; user.handle = "hq"; await mount();
  assert.equal(requests.length, 0); assert.equal(mounts.length, 0);
});

test("fresh server status gates cached access and exposes a labelled password form", async () => {
  let finish;
  access = opened(); request = () => new Promise(resolve => { finish = resolve; });
  await mount();
  assert.equal(mounts.length, 0); assert.equal(node("workflows").hidden, true);
  assert.match(outlet.innerHTML, /type="password".*autocomplete="current-password".*aria-describedby="owner-password-help owner-access-error"/);
  assert.match(outlet.innerHTML, /<span>Owner password<\/span><input type="password" name="ownerPassword"/);
  assert.match(outlet.innerHTML, /separate from your personal sign-in password/);
  assert.match(outlet.innerHTML, /Private workspace · @n1m/);
  assert.match(outlet.innerHTML, /aria-label="Owner shortcuts"/);
  for (const route of ["/safety-drill", "/account-security", "/profile"]) {
    assert.ok(outlet.innerHTML.includes(`href="${route}"`));
  }
  assert.doesNotMatch(outlet.innerHTML, /moderator password|moderatorPassword/i);
  assert.match(outlet.innerHTML, /role="alert"/);
  finish(closed()); await settle();
  assert.equal(node("unlock-form").hidden, false);
  assert.equal(node("password").disabled, false);
});

test("unlock keeps identity, clears password immediately and mounts all four workflows once", async () => {
  await mount();
  let finish;
  request = () => new Promise(resolve => { finish = resolve; });
  node("password").value = "fictional-owner-password";
  const pending = node("unlock-form").fire("submit"); await settle();
  assert.equal(node("password").value, ""); assert.equal(node("unlock").disabled, true);
  await node("unlock-form").fire("submit");
  assert.equal(requests.filter(item => item.stage === "unlock").length, 1);
  finish(opened()); await pending;
  assert.equal(user.role, "observer"); assert.equal(user.id, owner.id);
  assert.equal(mounts.length, 1); assert.equal(mounts[0].isAllowed(), true);
  assert.equal(node("unlock-form").hidden, true);
  assert.match(node("status").textContent, /^Locks at /);
  assert.doesNotMatch(node("status").textContent, /password|personal profile/i);
  for (const selector of ["hosted-matchday-owner", "profile-invitations", "account-deletion-owner", "post-submissions-review", "server-reports", "server-appeals"]) assert.match(node("workflows").innerHTML, new RegExp(`data-${selector}`));
  assert.equal(deletionMounts.length, 1);
  assert.equal(deletionMounts[0](), true);
  assert.equal(weeklyMounts.length, 1); assert.equal(weeklyMounts[0](), true);
  assert.ok(node("workflows").innerHTML.indexOf("data-owner-weekly-report") < node("workflows").innerHTML.indexOf("data-safety-inbox"));
  assert.equal(document.activeElement, node("access-heading"));
  update(opened()); assert.equal(mounts.length, 1);
});

test("unlock and status errors persist beyond a toast timeout and clear on recovery", async () => {
  request = async () => { throw new Error("Fictional unavailable service"); };
  await mount(); mock.timers.tick(6000);
  assert.equal(node("error").hidden, false); assert.match(node("error").textContent, /couldn’t confirm/);
  assert.equal(node("refresh").hidden, false);
  request = async () => closed(); await node("refresh").fire("click");
  assert.equal(node("error").hidden, true);
  request = async () => { throw new Error("Fictional bad password"); };
  node("password").value = "fictional-wrong-password"; await node("unlock-form").fire("submit");
  mock.timers.tick(6000);
  assert.equal(node("error").hidden, false); assert.equal(node("password").attrs.get("aria-invalid"), "true");
  assert.equal(node("password").value, ""); assert.equal(document.activeElement, node("password"));
  assert.match(node("error").textContent, /Check your Owner password/);
  await node("password").fire("input"); assert.equal(node("error").hidden, true);
  request = async () => opened(); node("password").value = "fictional-correct-password";
  await node("unlock-form").fire("submit"); assert.equal(mounts.length, 1);
});

test("empty and unconfirmed unlocks ask for the independent Owner password", async () => {
  await mount();
  await node("unlock-form").fire("submit");
  assert.equal(node("error").textContent, "Enter your Owner password.");
  assert.equal(requests.filter(item => item.stage === "unlock").length, 0);
  request = async () => closed();
  node("password").value = "fictional-unconfirmed-owner-password";
  await node("unlock-form").fire("submit");
  assert.match(node("error").textContent, /Enter your Owner password to try again/);
  assert.match(node("status").textContent, /Your personal profile stays signed in/);
  assert.doesNotMatch(node("error").textContent + node("status").textContent, /moderator password/i);
});

test("expiry, confirmed lock and failed lock immediately clear workflow contents", async () => {
  request = async () => opened(); await mount();
  update(closed()); assert.equal(disposed, 1); assert.equal(node("workflows").innerHTML, "");
  assert.equal(deletionDisposals, 1); assert.equal(deletionMounts[0](), false);
  assert.equal(weeklyDisposals, 1); assert.equal(weeklyMounts[0](), false);
  assert.equal(mounts[0].isAllowed(), false); assert.equal(node("unlock-form").hidden, false);
  update(opened()); assert.equal(mounts.length, 2);
  request = async () => { throw new Error("Fictional lost lock response"); };
  await node("lock").fire("click");
  assert.equal(disposed, 2); assert.equal(node("workflows").hidden, true);
  assert.match(node("error").textContent, /couldn’t confirm the lock/);
  assert.equal(node("refresh").hidden, false); assert.equal(mounts.at(-1).isAllowed(), false);
  request = async () => closed(); await node("lock").fire("click");
  assert.equal(node("error").hidden, true); assert.equal(node("password").disabled, false);
});

test("navigation/account changes discard pending responses and never focus an old page", async () => {
  await mount();
  let finish; request = () => new Promise(resolve => { finish = resolve; });
  node("password").value = "fictional-secret";
  const pending = node("unlock-form").fire("submit"); await settle();
  windowEvents.get("k1nd:navigate").forEach(listener => listener());
  const destinationFocus = {}; document.activeElement = destinationFocus;
  finish(opened()); await pending;
  assert.equal(document.activeElement, destinationFocus); assert.equal(mounts.length, 0);
  assert.equal(subscribers.size, 0); assert.equal(node("password").value, "");
  request = async () => opened(); await mount(); assert.equal(mounts.length, 1);
  user = { id:"fictional-hq", handle:"hq" }; update(closed());
  assert.equal(disposed, 1); assert.equal(node("workflows").innerHTML, "");
});
