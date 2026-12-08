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
    this.dataset = {safetyCase:id};
    this.markup = markup;
    this.list = list;
    this.elements = {reply:Object.assign(new Node(), {value:textarea})};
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
  constructor() { super(); this.forms = []; }
  set innerHTML(html) {
    this.html = html;
    this.forms = [...html.matchAll(/<form[^>]+data-safety-case="([^"]+)">[\s\S]*?<textarea[^>]+>([\s\S]*?)<\/textarea>[\s\S]*?<\/form>/g)]
      .map(([markup, id, textarea]) => new Case(id, textarea, markup, this));
  }
  get innerHTML() { return this.html || ""; }
  querySelectorAll() { return this.forms; }
  submit(form, status) { this.fire("submit", {target:form, submitter:{value:status}, preventDefault() {}}); }
}
class Panel extends Node {
  constructor() {
    super();
    this.children = new Map(["refresh", "rows", "error", "feedback", "count"].map(name => [`[data-safety-inbox-${name}]`, name === "rows" ? new List() : new Node()]));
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
