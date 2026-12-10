import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
const urgent = {
  id:"safety_urgent", kind:"intimate-image", status:"received", standing:"depicted", link:"/feed?post=p1&reply=c2&ignored=none",
  details:"<b>Fictional details</b>", contact:"case+test@example.invalid", canRemove:true,
  created_at:"2026-12-08T10:00:00Z", due_at:"2026-12-10T10:00:00Z", reply:"",
};
const untrusted = {...urgent, id:"safety_external", kind:"complaint", link:"//example.invalid/other", due_at:null};
let requests, request, dialog, panel, events, allowed;
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", lib), {exports:{
  serverRequest:(path, options) => {
    const body = options?.body && JSON.parse(options.body);
    requests.push({path, body});
    return request(path, body);
  },
}});
mock.module(new URL("modal.js", lib), {exports:{
  openModal:options => {
    dialog = options;
    return () => { dialog = null; options.onClose(); };
  },
}});
const {mountSafetyInbox} = await import(new URL("safetyInbox.js", lib));

class Node {
  constructor() { this.listeners = new Map(); this.isConnected = true; this.textContent = ""; this.hidden = true; }
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  setAttribute() {}
  focus() { document.activeElement = this; }
  fire(name, event) { this.listeners.get(name)?.(event); }
}
class Case extends Node {
  constructor(id, textarea, markup, list) {
    super();
    this.dataset = {[list.kind]:id};
    this.markup = markup;
    this.list = list;
    this.elements = {[list.kind === "safetyCase" ? "reply" : "reason"]:Object.assign(new Node(), {value:textarea})};
    this.buttons = [new Node(), new Node(), new Node()];
    this.nodes = new Map();
  }
  querySelectorAll() { return this.buttons; }
  contains(target) { return this.buttons.includes(target) || target === this.elements.reply; }
  querySelector(selector) {
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Node());
    return this.nodes.get(selector);
  }
  remove() { this.isConnected = false; this.list.forms = this.list.forms.filter(form => form !== this); }
}
class List extends Node {
  constructor(kind = "safetyCase") { super(); this.forms = []; this.kind = kind; }
  parse(html) {
    return [...html.matchAll(/<form[^>]+data-(?:safety-case|safety-correction|copy-candidate)="([^"]+)">[\s\S]*?<textarea[^>]*>([\s\S]*?)<\/textarea>[\s\S]*?<\/form>/g)]
      .map(([markup, id, textarea]) => new Case(id, textarea, markup, this));
  }
  set innerHTML(html) {
    this.html = html;
    this.forms = this.parse(html);
  }
  get innerHTML() { return this.html || ""; }
  insertAdjacentHTML(_position, html) { this.forms.push(...this.parse(html)); }
  querySelectorAll() { return this.forms; }
  submit(form, status) { this.fire("submit", {target:form, submitter:{value:status}, preventDefault() {}}); }
}
class Panel extends Node {
  constructor() {
    super();
    this.children = new Map(["refresh", "rows", "error", "feedback", "count", "corrections", "correction-section"]
      .map(name => [`[data-safety-inbox-${name}]`, ["rows", "corrections"].includes(name) ? new List(name === "corrections" ? "safetyCorrection" : "safetyCase") : new Node()]));
    const copySection = new Node();
    const children = new Map(["cases", "results", "heading", "status", "error", "candidates", "next"]
      .map(name => [`[data-copy-${name}]`, name === "candidates" ? new List("copyCandidate") : new Node()]));
    copySection.querySelector = selector => children.get(selector);
    copySection.querySelectorAll = () => [];
    this.children.set("[data-safety-inbox-copy-review]", copySection);
  }
  querySelector(selector) { return this.children.get(selector); }
}
const inbox = name => panel.querySelector(`[data-safety-inbox-${name}]`);
const flush = () => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
  requests = []; dialog = null; events = new Set(); panel = new Panel(); allowed = true;
  request = async () => ({rows:[urgent, untrusted].map(item => ({...item}))});
  globalThis.window = {addEventListener:(_event, listener) => events.add(listener), removeEventListener:(_event, listener) => events.delete(listener)};
  globalThis.document = {activeElement:null, body:{}, documentElement:{}};
});

test("access gating and safe local links protect the private inbox", async () => {
  allowed = false;
  mountSafetyInbox(panel, () => allowed);
  assert.deepEqual(requests, []);
  allowed = true;
  mountSafetyInbox(panel, () => allowed);
  await flush();
  const [first, second] = inbox("rows").forms;
  assert.match(first.markup, /Priority/);
  assert.match(first.markup, /Action due/);
  assert.match(first.markup, /href="\/feed\?post=p1&amp;reply=c2"/);
  assert.match(first.markup, /&lt;b&gt;Fictional details&lt;\/b&gt;/);
  assert.match(first.markup, /Private contact/);
  assert.doesNotMatch(first.markup, /ignored=none|target="_blank"(?! rel="noopener noreferrer")/);
  assert.doesNotMatch(second.markup, /href=|value="remove"/);
  assert.equal(inbox("count").textContent, "2 open");
});

test("urgent image complaints show linked original context separately from the complaint", async () => {
  const complaint = {...urgent, id:"safety_complaint", kind:"intimate-complaint", due_at:null,
    originalReport:{status:"closed", createdAt:urgent.created_at, dueAt:urgent.due_at,
      reply:"<b>The fictional original decision</b>", reference:"must-not-render"}};
  request = async () => ({rows:[complaint, {...complaint, id:"safety_unlinked", originalReport:null}]});
  mountSafetyInbox(panel, () => allowed);
  await flush();
  const [linked, unlinked] = inbox("rows").forms;
  assert.match(linked.markup, /Intimate image complaint/);
  assert.match(linked.markup, /Priority/);
  assert.match(linked.markup, /Original intimate image report<\/strong> · Decision recorded/);
  assert.match(linked.markup, /Original action due <time datetime="2026-12-10T10:00:00.000Z"/);
  assert.match(linked.markup, /&lt;b&gt;The fictional original decision&lt;\/b&gt;/);
  assert.doesNotMatch(linked.markup, /<strong>Action due|must-not-render/);
  assert.match(unlinked.markup, /No original report is linked/);
});

test("the private copy review continues in batches and preserves an in-progress decision reason", async () => {
  const source = {...urgent, caseId:"safety_copy_fixture", availability:"ready", pendingCount:1};
  const candidate = {candidate:"private-fixture-token", type:"post", link:"/feed?post=fixture"};
  request = async path => path.endsWith("/inbox") ? {rows:[], copyReviews:[source]}
    : {candidates:[candidate], limited:true, progress:{complete:false, examined:3, skipped:1}};
  mountSafetyInbox(panel, () => allowed);
  await flush();
  const child = name => inbox("copy-review").querySelector(`[data-copy-${name}]`);
  assert.equal(requests.length, 1);
  assert.match(child("cases").innerHTML, /1 possible copy awaiting review/);
  child("cases").fire("click", {target:{closest:() => ({dataset:{copyScan:source.caseId}})}});
  await flush();
  const [form] = child("candidates").forms;
  assert.match(form.markup, /href="\/feed\?post=fixture"/);
  assert.doesNotMatch(form.markup, /private-fixture-token|<img/);
  form.elements.reason.value = "Fictional private reason in progress.";
  assert.match(child("status").textContent, /2 existing public photos checked\. 1 could not be checked\. More existing photos/);
  assert.equal(child("next").textContent, "Continue checking");

  request = async () => ({candidates:[candidate], limited:true, progress:{complete:true, examined:5, skipped:1}});
  child("next").fire("click");
  await flush();
  assert.equal(child("candidates").forms[0], form);
  assert.equal(form.elements.reason.value, "Fictional private reason in progress.");
  assert.equal(child("next").textContent, "Refresh possible copies");
});

test("refresh and failed saves keep the latest draft and only a confirmed reply changes the row", async () => {
  mountSafetyInbox(panel, () => allowed);
  await flush();
  const rows = inbox("rows");
  let [form] = rows.forms;
  let finishLoad;
  request = () => new Promise(resolve => { finishLoad = resolve; });
  inbox("refresh").fire("click");
  form.elements.reply.value = "We are carefully checking the reported material.";
  finishLoad({rows:[{...urgent}]});
  await flush();
  [form] = rows.forms;
  assert.match(form.elements.reply.value, /carefully checking/);
  request = async () => { throw new Error("local fixture unavailable"); };
  rows.submit(form, "reviewing");
  await flush();
  assert.match(form.querySelector("[data-safety-case-error]").textContent, /Your draft is still here/);
  assert.match(form.elements.reply.value, /carefully checking/);
  request = async (_path, {reply}) => ({request:{status:"reviewing", reply}});
  rows.submit(form, "reviewing");
  await flush();
  assert.equal(form.elements.reply.value, "");
  assert.equal(form.querySelector("[data-safety-case-status]").textContent, "In review");
  assert.equal(inbox("feedback").textContent, "Review update saved.");
  assert.equal(inbox("count").textContent, "1 open");
});

test("takedown waits for explicit confirmation and then announces a durable final reply", async () => {
  mountSafetyInbox(panel, () => allowed);
  await flush();
  const rows = inbox("rows");
  const [form] = rows.forms;
  form.elements.reply.value = "We removed the reported content.";
  rows.submit(form, "remove");
  assert.equal(dialog.title, "Remove reported content?");
  assert.match(dialog.bodyHtml, /Exact copies/);
  assert.equal(requests.length, 1);
  request = async (_path, {reply}) => ({request:{status:"closed", reply}});
  await dialog.buttons.find(button => button.label === "Remove content and close").onClick();
  assert.deepEqual(requests.at(-1), {path:"/api/safety/resolve", body:{id:urgent.id, status:"remove", reply:"We removed the reported content."}});
  assert.equal(form.isConnected, false);
  assert.equal(inbox("feedback").textContent, "Content removed and final reply saved.");
  assert.equal(dialog.returnFocus(), inbox("feedback"));
});

test("staff can open and remove only the reported public photo version on confirmation", async () => {
  const link = "/api/profile/avatars/abe25600337f4a66845d65db49d6a83b.jpg";
  const photo = {...urgent, id:"safety_photo", link, canHold:true, held:true,
    target:{type:"avatar", author:"Fictional Photo Owner"}};
  const stale = {...photo, id:"safety_old_photo", canRemove:false, target:null};
  const invalid = {...photo, id:"safety_photo_noncanonical", link:link + "?extra=1", canHold:false, held:false};
  request = async () => ({rows:[photo, stale, invalid]});
  mountSafetyInbox(panel, () => allowed);
  await flush();
  const rows = inbox("rows"), [form, oldForm, badForm] = rows.forms;
  assert.ok(form.markup.includes(`href="${link}" target="_blank" rel="noopener noreferrer">Open reported profile photo in a new tab`));
  assert.match(form.markup, /Reported profile photo/);
  assert.match(form.markup, /Remove profile photo and close/);
  assert.doesNotMatch(form.markup, /<img|Hide pending review|Restore and/);
  assert.match(oldForm.markup, /The reported version is no longer public/);
  assert.doesNotMatch(oldForm.markup, /href=|value="remove"/);
  assert.doesNotMatch(badForm.markup, /href=|value="remove"/);
  const reply = "We removed that specific photo from the profile.";
  form.elements.reply.value = reply;
  rows.submit(form, "remove");
  assert.equal(dialog.title, "Remove this profile photo?");
  assert.match(dialog.bodyHtml, /removes that exact version/);
  assert.doesNotMatch(dialog.bodyHtml, /Exact copies/);
  assert.equal(requests.length, 1);
  request = async () => ({request:{status:"closed", reply}});
  await dialog.buttons.find(button => button.label === "Remove profile photo and close").onClick();
  assert.deepEqual(requests.at(-1), {path:"/api/safety/resolve", body:{id:photo.id, status:"remove", reply}});
  assert.equal(inbox("feedback").textContent, "Profile photo removed and final reply saved.");
});

test("lock, navigation, and server access errors wipe private material", async () => {
  const cleanup = mountSafetyInbox(panel, () => allowed);
  await flush();
  request = async () => { throw Object.assign(new Error("local fixture locked"), {status:403}); };
  inbox("refresh").fire("click");
  await flush();
  assert.equal(inbox("rows").innerHTML, "");
  assert.match(inbox("error").textContent, /Check your access/);
  request = async () => ({rows:[urgent]});
  inbox("refresh").fire("click");
  cleanup();
  await flush();
  assert.equal(inbox("rows").innerHTML, "");
  assert.equal(events.size, 0);
});

test("removal correction keeps the private reason on failure and closes only after a verified restore", async () => {
  const candidate = {id:"safety_fictional", type:"comment", author:"<em>Fictional author</em>",
    removedAt:"2026-12-08T11:00:00Z", preview:"<b>Fictional reply</b>"};
  const reason = "The fictional case was resolved in favour of the safe text.";
  const restoredAt = "2026-12-08T12:00:00Z";
  let restored = false;
  request = async path => path === "/api/safety/inbox"
    ? {rows:[], corrections:[{...candidate, restoredAt:restored ? restoredAt : null}]}
    : Promise.reject(new Error("fixture connection unavailable"));
  const cleanup = mountSafetyInbox(panel, () => allowed);
  await flush();
  const list = inbox("corrections"), [form] = list.forms;
  assert.match(form.markup, /&lt;b&gt;Fictional reply&lt;\/b&gt;/);
  assert.match(form.markup, /Private reason for restoring/);
  form.elements.reason.value = reason;
  list.submit(form);
  assert.equal(dialog.title, "Restore this contribution?");
  assert.equal(requests.length, 1);
  const confirm = () => dialog.buttons.find(button => button.label === "Restore contribution").onClick();
  await confirm();
  assert.deepEqual(requests.at(-1), {path:"/api/safety/correct-removal", body:{caseId:candidate.id,reason}});
  assert.equal(form.elements.reason.value, reason);
  assert.match(dialog.returnFocus().textContent, /Your reason is still here/);
  const read = request;
  request = async path => {
    if (path === "/api/safety/correct-removal") {
      restored = true;
      return {correction:{id:candidate.id,restoredAt}};
    }
    return read(path);
  };
  list.submit(form);
  await confirm();
  await flush();
  assert.equal(dialog.returnFocus(), inbox("feedback"));
  assert.match(inbox("feedback").textContent, /Contribution restored/);
  assert.match(list.innerHTML, /Reply restored/);
  assert.doesNotMatch(list.innerHTML, /Fictional author/);
  cleanup();
  assert.equal(list.innerHTML, "");
});
