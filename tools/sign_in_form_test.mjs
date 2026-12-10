// node --experimental-test-module-mocks --test tools/sign_in_form_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { setStaffAccessConfig } from "../assets/js/lib/staffAccess.js";

const pages = new URL("../assets/js/pages/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, pages), { exports });
let authenticated, user, login, calls, destination, toasts, outlet, form, passkeyAvailable, passkeyAttempt;
stub("../store.js?v=4.24.1.brand1", { useCurrentUser:() => user, isServerAuthenticated:() => authenticated });
stub("../serverPlatform.js?v=4.24.1.brand1", { loginServerSession:async (...args) => { calls.push(args); return login(...args); } });
stub("../lib/passkeys.js", {supportsPasskeys:() => passkeyAvailable, usePasskey:(signal) => passkeyAttempt(signal),
  passkeyError:problem => problem.message});
stub("../lib/router.js", { navigate:path => { destination = path; } });
stub("../lib/ui.js", { toast:message => toasts.push(message) });
const { renderSignIn, signInDestination } = await import(new URL("signIn.js", pages));

class Node {
  constructor() { this.isConnected = true; this.value = ""; this.disabled = false; this.required = false; this.hidden = false; this.textContent = ""; this.pattern = ""; this.attrs = new Map(); this.events = new Map(); }
  setAttribute(key, value) { this.attrs.set(key, value); }
  removeAttribute(key) { this.attrs.delete(key); if (key === "pattern") this.pattern = ""; }
  addEventListener(type, callback) { this.events.set(type, [...this.events.get(type) || [], callback]); }
  async fire(type) { for (const callback of this.events.get(type) || []) await callback({ preventDefault() {}, target:this, currentTarget:this }); }
  focus() { document.activeElement = this; }
}
class Form extends Node {
  constructor() {
    super(); this.elements = { userId:new Node(), handle:new Node(), pin:new Node(), phoneCode:new Node() };
    this.elements.userId.value = "u_adult"; this.elements.pin.required = true;
    this.nodes = new Map();
  }
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Node()); return this.nodes.get(selector); }
}
class Outlet {
  constructor() { this.innerHTML = ""; this.form = new Form(); }
  querySelector() { return this.form; }
}
const mode = () => form.querySelector("[data-auth-mode-toggle]");
const error = () => form.querySelector("[data-auth-error]");
const submit = () => form.querySelector("button[type=submit]");
function credentials() { form.elements.handle.value = "  FictionalPlayer  "; form.elements.pin.value = "fictional profile password"; }
function render(search = "") { window.location.search = search; outlet = new Outlet(); form = outlet.form; renderSignIn(outlet); }

beforeEach(() => {
  setStaffAccessConfig({staffPasswordRequired:false});
  authenticated = false; user = { id:"fictional", displayName:"Fictional Player", personalProfile:true };
  calls = []; destination = null; toasts = []; login = async () => ({});
  passkeyAvailable = false; passkeyAttempt = async () => {};
  globalThis.window = Object.assign(new EventTarget(), { location:{ search:"" } }); globalThis.document = { activeElement:null };
  mock.timers.enable({ apis:["setTimeout"] }); render();
});
afterEach(() => mock.timers.reset());

test("personal handle/password is the initial form, including the existing personal invitation link", () => {
  assert.equal(form.querySelector("[data-handle-field]").hidden, false);
  assert.equal(form.elements.handle.disabled, false); assert.equal(form.elements.handle.required, true);
  assert.equal(form.querySelector("[data-secret-label]").textContent, "Password");
  assert.equal(form.elements.pin.maxLength, 128); assert.equal(form.elements.pin.inputMode, "text");
  assert.equal(form.elements.pin.pattern, ""); assert.equal(form.elements.pin.required, true);
  assert.equal(form.querySelector("[data-preview-account-field]").hidden, true);
  assert.equal(form.elements.userId.disabled, true);
  assert.match(mode().textContent, /supplied preview account/); assert.equal(mode().attrs.get("aria-expanded"), "false");
  assert.match(outlet.innerHTML, /Have an invitation code\?.*href="\/profile"/);
  assert.match(outlet.innerHTML, /name="handle"[^>]*autocomplete="username"[^>]*maxlength="24" required/);
  render("?account=personal");
  assert.equal(form.querySelector("[data-handle-field]").hidden, false);
});

test("the invitation link carries public conversation context without reusing private or external destinations", () => {
  render("?next=conversation&post=p2&reply=c7&from=fictionalplayer&tab=replies&case=private");
  assert.match(outlet.innerHTML, /You’ll return to the conversation after signing in/);
  assert.match(outlet.innerHTML, /href="\/profile\?next=conversation&amp;post=p2&amp;reply=c7&amp;from=fictionalplayer&amp;tab=replies"/);
  render("?next=appeals&case=private-token");
  assert.match(outlet.innerHTML, /Have an invitation code\?.*href="\/profile"/);
  render("?next=public-profile&profile=%2F%2Fexternal.invalid");
  assert.match(outlet.innerHTML, /Have an invitation code\?.*href="\/profile"/);
});

test("preview PIN accounts require an explicit choice and switching methods updates validation/focus", async () => {
  credentials(); await mode().fire("click");
  assert.equal(document.activeElement, form.elements.userId);
  assert.equal(form.querySelector("[data-preview-account-field]").hidden, false);
  assert.equal(form.elements.userId.disabled, false); assert.equal(form.elements.userId.required, true);
  assert.equal(form.elements.handle.disabled, true); assert.equal(form.elements.handle.required, false);
  assert.equal(form.querySelector("[data-secret-label]").textContent, "PIN");
  assert.equal(form.elements.pin.pattern, "[0-9]{4}"); assert.equal(form.elements.pin.maxLength, 4);
  assert.equal(form.elements.pin.inputMode, "numeric"); assert.equal(form.elements.pin.value, "");
  form.elements.pin.value = "6253"; await form.elements.userId.fire("change");
  assert.equal(form.elements.pin.value, "");
  await mode().fire("click");
  assert.equal(document.activeElement, form.elements.handle);
  assert.equal(form.elements.handle.value, "  FictionalPlayer  ");
  assert.equal(form.elements.pin.pattern, ""); assert.equal(form.elements.pin.maxLength, 128);
  assert.equal(form.querySelector("[data-secret-label]").textContent, "Password");
});

test("personal credentials retain exact conversation continuation captured before the request", async () => {
  render("?next=conversation&post=p2&reply=c7&from=u_coach&tab=replies"); credentials();
  login = async () => { window.location.search = ""; };
  await form.fire("submit");
  assert.deepEqual(calls, [["member_fictionalplayer", "fictional profile password"]]);
  assert.equal(destination, "/feed?post=p2&reply=c7&from=u_coach&tab=replies");
  assert.deepEqual(toasts, ["Signed in"]);
});

test("a verified password can reveal and focus a phone code without losing the continuation", async () => {
  render("?next=account-security"); credentials();
  login = async (...args) => {
    if (args.length < 3) throw Object.assign(new Error("Enter the authenticator code."), {code:"phone_code_required"});
  };
  await form.fire("submit");
  const field = form.querySelector("[data-phone-code]");
  assert.equal(field.hidden, false);
  assert.equal(form.elements.phoneCode.required, true);
  assert.equal(document.activeElement, form.elements.phoneCode);
  assert.equal(destination, null);
  form.elements.phoneCode.value = "392010";
  await form.fire("submit");
  assert.deepEqual(calls.at(-1), ["member_fictionalplayer", "fictional profile password", "392010"]);
  assert.equal(destination, "/account-security");
});

test("preview choice signs into the selected supplied account and retains appeals/submissions continuation", async () => {
  for (const next of ["appeals", "submissions"]) {
    render("?next=" + next); await mode().fire("click");
    form.elements.userId.value = "u_trusted"; form.elements.pin.value = "6253";
    await form.fire("submit");
    assert.deepEqual(calls.at(-1), ["u_trusted", "6253"]);
    assert.equal(destination, "/" + next);
  }
});

test("hosted moderator uses a separate password while other supplied accounts retain PIN validation", async () => {
  setStaffAccessConfig({staffPasswordRequired:true});
  render("?next=appeals"); await mode().fire("click");
  form.elements.pin.value = "6253";
  form.elements.userId.value = "u_admin"; await form.elements.userId.fire("change");
  assert.equal(form.querySelector("[data-secret-label]").textContent, "Moderator password");
  assert.match(form.querySelector("[data-preview-auth-help]").textContent, /separate password/);
  assert.equal(form.elements.pin.value, ""); assert.equal(form.elements.pin.pattern, "");
  assert.equal(form.elements.pin.inputMode, "text"); assert.equal(form.elements.pin.minLength, 16);
  form.elements.pin.value = "fictional separate moderator password";
  await form.fire("submit");
  assert.deepEqual(calls.at(-1), ["u_admin", "fictional separate moderator password"]);
  assert.equal(destination, "/appeals");
  form.elements.userId.value = "u_trusted"; await form.elements.userId.fire("change");
  assert.equal(form.querySelector("[data-secret-label]").textContent, "PIN");
  assert.equal(form.elements.pin.pattern, "[0-9]{4}"); assert.equal(form.elements.pin.maxLength, 4);
  assert.equal(form.elements.pin.value, "");
});

test("local moderator keeps the fixture PIN and hosted personal sign-in remains unchanged", async () => {
  await mode().fire("click"); form.elements.userId.value = "u_admin"; await form.elements.userId.fire("change");
  assert.equal(form.querySelector("[data-secret-label]").textContent, "PIN");
  assert.equal(form.elements.pin.pattern, "[0-9]{4}");
  setStaffAccessConfig({staffPasswordRequired:true}); await mode().fire("click");
  assert.equal(form.querySelector("[data-secret-label]").textContent, "Password");
  assert.equal(form.elements.pin.pattern, ""); assert.equal(form.elements.pin.maxLength, 128);
  assert.equal(form.elements.pin.inputMode, "text");
});

test("failed sign-in keeps credentials and an error beyond toast duration, then recovers", async () => {
  credentials(); login = async () => { throw new Error("Fictional credentials were not accepted."); };
  await form.fire("submit"); mock.timers.tick(5000);
  assert.equal(error().hidden, false); assert.match(error().textContent, /not accepted/);
  assert.equal(form.elements.handle.value, "  FictionalPlayer  ");
  assert.equal(form.elements.pin.value, "fictional profile password");
  assert.equal(submit().disabled, false); assert.equal(mode().disabled, false);
  assert.equal(form.attrs.get("aria-busy"), "false"); assert.deepEqual(toasts, []);
  login = async () => ({}); await form.fire("submit");
  assert.equal(error().hidden, true); assert.equal(destination, "/feed");
});

test("in-progress sign-in announces busy state and prevents mode changes/duplicate submission", async () => {
  credentials(); let release;
  login = () => new Promise(resolve => { release = resolve; });
  const pending = form.fire("submit"); await Promise.resolve();
  assert.equal(submit().disabled, true); assert.equal(submit().textContent, "Signing in…");
  assert.equal(mode().disabled, true); assert.equal(form.attrs.get("aria-busy"), "true");
  await mode().fire("click"); await form.fire("submit");
  assert.equal(calls.length, 1); assert.equal(form.querySelector("[data-secret-label]").textContent, "Password");
  release({}); await pending;
  assert.equal(submit().disabled, false); assert.equal(mode().disabled, false);
});

test("continuations are restricted to existing paths and validated conversation identifiers", () => {
  assert.equal(signInDestination("?next=appeals"), "/appeals");
  assert.equal(signInDestination("?next=submissions"), "/submissions");
  assert.equal(signInDestination("?next=submissions&case=sub_focused"),"/submissions?case=sub_focused");
  assert.equal(signInDestination("?next=appeals&case=ap_focused"),"/appeals?case=ap_focused");
  assert.equal(signInDestination("?next=appeals&case=%00bad"),"/appeals");
  assert.equal(signInDestination("?next=https://example.invalid"), "/feed");
  assert.equal(signInDestination("?next=conversation&post=//example.invalid"), "/feed");
  assert.equal(signInDestination("?next=conversation&post=p2&reply=c7&from=https://example.invalid&tab=admin"), "/feed?post=p2&reply=c7&tab=posts");
  assert.equal(signInDestination("?next=public-profile&profile=maravolkov&tab=posts&activity=p1"), "/user/maravolkov?tab=posts#activity-post-p1");
  assert.equal(signInDestination("?next=public-profile&profile=%2F%2Fexample.invalid&tab=posts"), "/feed");
  authenticated = true; render("?next=conversation&post=p2&reply=c7&tab=replies");
  assert.match(outlet.innerHTML, /Return to conversation/);
  assert.match(outlet.innerHTML, /href="\/feed\?post=p2&amp;reply=c7&amp;tab=replies"/);
});

test("passkey sign-in preserves the conversation continuation and password fallback", async () => {
  passkeyAvailable = true;
  render("?next=conversation&post=p2&reply=c7");
  const button = form.querySelector("[data-passkey-sign-in]");
  assert.equal(button.hidden, false);
  passkeyAttempt = async () => { throw new Error("The device prompt closed."); };
  await button.fire("click");
  assert.equal(error().textContent, "The device prompt closed.");
  assert.equal(submit().disabled, false);
  passkeyAttempt = async signal => { assert.equal(signal.aborted, false); };
  await button.fire("click");
  assert.equal(destination, "/feed?post=p2&reply=c7&tab=posts");
});
