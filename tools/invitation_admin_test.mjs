// node --experimental-test-module-mocks --test tools/invitation_admin_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, lib), { exports });
let user, authenticated, calls, request, clipboard, panel, cleanups, windowEvents;
stub("../store.js?v=4.24.1.brand1", { useCurrentUser:() => user, isServerAuthenticated:() => authenticated, isAdmin:person => person?.role === "admin" });
stub("../serverPlatform.js?v=4.24.1.brand1", { serverRequest:async (path, options) => { calls.push({ path, options }); return request(path, options); } });
const { mountInvitationAdmin } = await import(new URL("invitationAdmin.js", lib));
const { mountPublishingAccess } = await import(new URL("publishingAccess.js", lib));

class Node {
  constructor() { this.value = ""; this.textContent = ""; this.innerHTML = ""; this.hidden = false; this.disabled = false; this.events = new Map(); this.attrs = new Map(); this.selections = 0; }
  setAttribute(key, value) { this.attrs.set(key, value); }
  addEventListener(type, callback) { this.events.set(type, [...this.events.get(type) || [], callback]); }
  async fire(type, target = this) { for (const callback of this.events.get(type) || []) await callback({ preventDefault() {}, currentTarget:this, target }); }
  focus() { document.activeElement = this; }
  select() { this.selections++; }
}
class Panel {
  constructor() { this.isConnected = true; this.classList = { add:() => {} }; this.nodes = new Map(); this.writes = 0; }
  set innerHTML(html) { this.html = html; this.nodes = new Map(); this.writes++; }
  get innerHTML() { return this.html; }
  querySelector(selector) {
    if (!this.nodes.has(selector)) {
      const node = new Node();
      if (/error|code-section/.test(selector)) node.hidden = true;
      this.nodes.set(selector, node);
    }
    return this.nodes.get(selector);
  }
}
const node = name => panel.querySelector(`[data-invitation-${name}]`);
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function invitation(id, accountType = "member", extra = {}) {
  return { id, accountType, createdAt:new Date().toISOString(), expiresAt:new Date(Date.now() + 7 * 86400000).toISOString(), usedAt:null, ...extra };
}
async function mount() { const cleanup = mountInvitationAdmin(panel); cleanups.push(cleanup); await settle(); return cleanup; }

beforeEach(() => {
  user = { id:"fictional-staff", role:"admin" }; authenticated = true; calls = []; clipboard = []; cleanups = [];
  request = async () => ({ ok:true, invitations:[] }); panel = new Panel();
  globalThis.document = { activeElement:null };
  windowEvents = new Map();
  globalThis.window = {
    addEventListener(type, listener) { if (!windowEvents.has(type)) windowEvents.set(type, new Set()); windowEvents.get(type).add(listener); },
    removeEventListener(type, listener) { windowEvents.get(type)?.delete(listener); },
  };
  Object.defineProperty(globalThis, "navigator", { configurable:true, value:{ clipboard:{ writeText:async code => clipboard.push(code) } } });
  globalThis.localStorage = { getItem() { throw new Error("Code must not enter persistence"); }, setItem() { throw new Error("Code must not enter persistence"); } };
  mock.timers.enable({ apis:["setTimeout"] });
});
afterEach(() => { cleanups.forEach(cleanup => cleanup()); mock.timers.reset(); });

test("staff-only mount updates only its panel and lists non-secret account/usage metadata", async () => {
  const sibling = new Panel(); sibling.innerHTML = "Untouched review queue";
  request = async () => ({ ok:true, invitations:[
    invitation("active-member", "member", { code:"MUST-NOT-APPEAR" }),
    invitation("used-publisher", "publisher", { usedAt:new Date().toISOString() }),
    invitation("expired-member", "member", { expiresAt:new Date(Date.now() - 1000).toISOString() }),
  ] });
  await mount();
  assert.match(panel.innerHTML, /seven days/);
  assert.match(panel.innerHTML, /New members can publish posts/);
  assert.doesNotMatch(panel.innerHTML, /<select|<option/);
  assert.match(node("list").innerHTML, />Member</);
  assert.match(node("list").innerHTML, /Publisher \(legacy\)/);
  assert.match(node("list").innerHTML, /Active/); assert.match(node("list").innerHTML, /Used/); assert.match(node("list").innerHTML, /Expired/);
  assert.doesNotMatch(node("list").innerHTML, /MUST-NOT-APPEAR/);
  assert.equal(sibling.innerHTML, "Untouched review queue"); assert.equal(sibling.writes, 1);
  assert.equal(node("code").value, "");
});

test("guest and non-staff mounts make no invitation requests", async () => {
  authenticated = false; await mount(); assert.equal(calls.length, 0);
  assert.match(panel.innerHTML, /signed-in staff/);
  authenticated = true; user.role = "observer"; await mount(); assert.equal(calls.length, 0);
});

test("owner can create a targeted invitation and cancel exactly the checked pending invitations", async () => {
  const rows = [invitation("pending-one"), invitation("pending-two", "publisher"), invitation("already-used", "member", {usedAt:new Date().toISOString()})];
  const created = invitation("new-target", "member", { email:"invitee@example.invalid", handle:"fixtureinvitee" });
  request = async (path, options) => path.endsWith("/revoke")
    ? { ok:true, invitations:rows.slice(0, 2).map(row => ({...row, revokedAt:new Date().toISOString()})) }
    : options?.method === "POST" ? { ok:true, code:"FICTIONAL-TARGETED-CODE", invitation:created }
    : { ok:true, invitations:rows, canManagePrivate:true };
  await mount();
  assert.equal(node("target").hidden, false);
  assert.doesNotMatch(node("list").innerHTML, /data-invitation-select="already-used"/);
  node("email").value = created.email.toUpperCase();
  node("handle").value = created.handle.toUpperCase();
  await node("create-form").fire("submit");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {accountType:"member", email:created.email, handle:created.handle});
  assert.match(node("code-expiry").textContent, /Member · @fixtureinvitee · Expires/);
  assert.match(node("list").innerHTML, /invitee@example.invalid/);
  for (const id of ["pending-one", "pending-two"]) {
    await node("list").fire("change", {dataset:{invitationSelect:id}, checked:true});
  }
  await node("revoke-start").fire("click");
  assert.equal(node("revoke-confirmation").hidden, false);
  assert.equal(document.activeElement, node("revoke-confirm"));
  await node("revoke-confirm").fire("click");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {ids:["pending-one", "pending-two"]});
  assert.equal(node("revoke-status").textContent, "2 invitations cancelled.");
  assert.doesNotMatch(node("list").innerHTML, /data-invitation-select="pending-one"/);
  assert.match(node("list").innerHTML, /Cancelled/);
});

test("creation sends a standard Member invitation and exposes the one-time code only in the current field", async () => {
  request = async (path, options) => options?.method === "POST"
    ? { ok:true, code:"FICTIONAL-ONE-TIME-CODE", invitation:invitation("new-member") }
    : { ok:true, invitations:[] };
  const cleanup = await mount();
  await node("create-form").fire("submit");
  const post = calls.find(call => call.options?.method === "POST");
  assert.deepEqual(JSON.parse(post.options.body), { accountType:"member" });
  assert.equal(node("code").value, "FICTIONAL-ONE-TIME-CODE"); assert.equal(node("code-section").hidden, false);
  assert.doesNotMatch(panel.innerHTML, /FICTIONAL-ONE-TIME-CODE/);
  assert.doesNotMatch(node("list").innerHTML, /FICTIONAL-ONE-TIME-CODE/);
  assert.match(node("code-expiry").textContent, /Member.*Expires/);
  await node("copy").fire("click");
  assert.deepEqual(clipboard, ["FICTIONAL-ONE-TIME-CODE"]); assert.match(node("copy-status").textContent, /Code copied/);
  cleanup(); assert.equal(node("code").value, ""); assert.equal(node("code-section").hidden, true);
});

test("loading and creation failures persist until explicit recovery, retaining a previous code", async () => {
  request = async () => { throw new Error("Fictional unavailable service"); };
  await mount(); mock.timers.tick(5000);
  assert.equal(node("load-error").hidden, false); assert.match(node("load-error").textContent, /could not be loaded/);
  request = async (path, options) => options?.method === "POST"
    ? { ok:true, code:"FICTIONAL-KEPT-CODE", invitation:invitation("kept-code") } : { ok:true, invitations:[] };
  await node("refresh").fire("click"); assert.equal(node("load-error").hidden, true);
  await node("create-form").fire("submit");
  request = async () => { throw new Error("Fictional lost response"); };
  await node("create-form").fire("submit"); mock.timers.tick(5000);
  assert.equal(node("create-error").hidden, false); assert.match(node("create-error").textContent, /couldn’t confirm/);
  assert.equal(node("code").value, "FICTIONAL-KEPT-CODE");
  assert.equal(node("create").disabled, false);
});

test("in-flight create is duplicate-safe and stale load responses do not replace its new receipt", async () => {
  let finishLoad, finishCreate;
  request = (path, options) => options?.method === "POST"
    ? new Promise(resolve => { finishCreate = resolve; }) : new Promise(resolve => { finishLoad = resolve; });
  await mount();
  const pending = node("create-form").fire("submit"); await settle();
  assert.equal(node("create").disabled, true);
  assert.equal(node("create-form").attrs.get("aria-busy"), "true");
  await node("create-form").fire("submit");
  assert.equal(calls.filter(call => call.options?.method === "POST").length, 1);
  finishCreate({ ok:true, code:"FICTIONAL-NEW-CODE", invitation:invitation("newest") }); await pending;
  finishLoad({ ok:true, invitations:[] }); await settle();
  assert.match(node("list").innerHTML, /Active/); assert.equal(node("code").value, "FICTIONAL-NEW-CODE");
});

test("clipboard failure offers manual copying and used/expired refresh clears the shown secret", async () => {
  const created = invitation("copy-fixture");
  request = async (path, options) => options?.method === "POST" ? { ok:true, code:"FICTIONAL-COPY-CODE", invitation:created } : { ok:true, invitations:[] };
  await mount(); await node("create-form").fire("submit");
  navigator.clipboard.writeText = async () => { throw new Error("Clipboard denied"); };
  await node("copy").fire("click");
  assert.match(node("copy-status").textContent, /copy the code manually/);
  assert.equal(document.activeElement, node("code")); assert.ok(node("code").selections > 0);
  request = async () => ({ ok:true, invitations:[{ ...created, usedAt:new Date().toISOString() }] });
  await node("refresh").fire("click"); assert.equal(node("code").value, ""); assert.equal(node("code-section").hidden, true);
});

test("cleanup, replacement mount and lost staff access discard pending secret responses", async () => {
  let finishCreate;
  request = (path, options) => options?.method === "POST" ? new Promise(resolve => { finishCreate = resolve; }) : Promise.resolve({ ok:true, invitations:[] });
  const cleanup = await mount(); const oldCode = node("code");
  const pending = node("create-form").fire("submit"); await settle();
  cleanup(); authenticated = false;
  finishCreate({ ok:true, code:"FICTIONAL-DO-NOT-REVEAL", invitation:invitation("discarded") }); await pending;
  assert.equal(oldCode.value, "");
  assert.doesNotMatch(panel.innerHTML, /FICTIONAL-DO-NOT-REVEAL/);
});

test("wrong invitation types and malformed receipts stay explicit errors without a code", async () => {
  await mount();
  request = async () => ({ok:true, code:"FICTIONAL-WRONG-RECEIPT", invitation:invitation("wrong-type", "publisher")});
  await node("create-form").fire("submit");
  assert.equal(node("code").value, "");
  assert.equal(node("create-error").hidden, false);
  request = async () => ({ ok:true, invitation:invitation("no-code") });
  await node("create-form").fire("submit");
  assert.equal(node("code").value, ""); assert.equal(node("code-section").hidden, true);
  assert.equal(node("create-error").hidden, false);
});

test("a scoped Member invite cannot be created or revealed without its exact confirmed recipient", async () => {
  request = async () => ({ok:true, invitations:[], canManagePrivate:true});
  await mount();
  node("handle").value = "fixtureinvitee";
  await node("create-form").fire("submit");
  assert.equal(calls.length, 1);
  assert.equal(document.activeElement, node("email"));
  assert.match(node("create-error").textContent, /both a public handle and a private email/);
  node("email").value = "fixture@example.invalid";
  request = async () => ({ok:true, code:"FICTIONAL-UNSCOPED-CODE", invitation:invitation("missing-recipient")});
  await node("create-form").fire("submit");
  assert.equal(node("code").value, "");
  assert.equal(node("code-section").hidden, true);
  assert.match(node("create-error").textContent, /couldn’t confirm/);
});

test("Owner can pause and restore an individual member with the same access contract", async () => {
  const field = new Node(), find = new Node(), change = new Node(), status = new Node();
  const form = new Node();
  form.elements = {handle:field};
  form.querySelector = () => find;
  const publishingPanel = new Node();
  const controls = new Map([["form", form], ["change", change], ["status", status], ["error", new Node()]]);
  publishingPanel.contains = () => true;
  publishingPanel.querySelector = selector => controls.get(selector.slice("[data-publish-access-".length, -1));
  publishingPanel.isConnected = true;
  const cleanup = mountPublishingAccess(publishingPanel, () => true);
  request = async (_path, options) => {
    const {handle, canPost = true} = JSON.parse(options.body);
    return {profile:{displayName:"Fictional Member",handle,canPost}};
  };
  assert.match(publishingPanel.innerHTML, /Members can publish by default/);
  field.value = "@FixtureMember";
  await form.fire("submit"); await settle();
  assert.equal(change.textContent, "Pause publishing");
  await change.fire("click"); await settle();
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {handle:"fixturemember",canPost:false});
  assert.match(status.textContent, /Publishing is paused for Fictional Member/);
  assert.equal(change.textContent, "Restore publishing");
  await change.fire("click"); await settle();
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {handle:"fixturemember",canPost:true});
  assert.match(status.textContent, /Fictional Member \(@fixturemember\) can publish posts/);
  cleanup();
});

test("leaving the page or navigating away clears the visible one-time secret", async () => {
  request = async (path, options) => options?.method === "POST"
    ? { ok:true, code:"FICTIONAL-EPHEMERAL-CODE", invitation:invitation("ephemeral") } : { ok:true, invitations:[] };
  await mount(); await node("create-form").fire("submit");
  windowEvents.get("pagehide").forEach(listener => listener());
  assert.equal(node("code").value, ""); assert.equal(node("code-section").hidden, true);
  await node("create-form").fire("submit");
  windowEvents.get("k1nd:navigate").forEach(listener => listener());
  assert.equal(node("code").value, ""); assert.equal(node("code-section").hidden, true);
  const before = calls.length; await node("create-form").fire("submit"); assert.equal(calls.length, before);
});
