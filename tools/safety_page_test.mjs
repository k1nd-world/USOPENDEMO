import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const pages = new URL("../assets/js/pages/", import.meta.url);
const original = "11a00000-0000-4000-8000-000000000019";
const imageLink = "/feed?post=fictional";
let answer, requests, outlet;
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", pages), {exports:{
  serverRequest:(path, options) => {
    const body = JSON.parse(options.body);
    requests.push({path, body});
    return answer(path, body);
  },
}});
const {renderSafety} = await import(new URL("safety.js", pages));

class Node {
  constructor() {
    this.handlers = new Map();
    this.hidden = false;
    this.disabled = false;
    this.isConnected = true;
    this.value = "";
    this.textContent = "";
    this.attributes = new Map();
  }
  addEventListener(type, handler) { this.handlers.set(type, handler); }
  fire(type) { return this.handlers.get(type)?.({preventDefault() {}}); }
  focus() { document.activeElement = this; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
}

class Surface extends Node {
  constructor() { super(); this.nodes = new Map(); }
  querySelector(selector) {
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Node());
    return this.nodes.get(selector);
  }
  querySelectorAll(selector) { return [this.querySelector(selector)]; }
}

class Form extends Surface {
  constructor(names) { super(); this.elements = Object.fromEntries(names.map(name => [name, new Node()])); }
  reset() { for (const input of Object.values(this.elements)) input.value = ""; }
}

const select = key => outlet.querySelector(`[data-safety-${key}]`);
const safetyForm = () => select("form");
const statusForm = () => select("status");

beforeEach(() => {
  requests = [];
  answer = async (_path, body) => ({request:{kind:body.kind, status:"received", reply:""}});
  outlet = new Surface();
  outlet.nodes.set("[data-safety-form]", new Form(["kind", "originalReference", "link", "details", "standing", "goodFaith", "contact"]));
  outlet.nodes.set("[data-safety-status]", new Form(["reference"]));
  outlet.nodes.set("[data-safety-receipt]", new Surface());
  for (const key of ["receipt", "receipt-complaint", "status-complaint"]) select(key).hidden = true;
  select("target").parentElement = new Node();
  globalThis.window = {location:{search:"", hash:"", origin:"https://example.invalid"}};
  globalThis.document = {activeElement:null};
  globalThis.requestAnimationFrame = callback => callback();
  globalThis.FormData = class {
    constructor(form) { this.elements = form.elements; }
    get(name) { return this.elements[name]?.disabled ? null : this.elements[name]?.value; }
    has(name) { return !!this.get(name); }
  };
});

test("existing privacy links reach the privacy section and the new data page without starting a report", () => {
  window.location.hash = "#privacy-requests";
  renderSafety(outlet);
  assert.equal(document.activeElement, outlet.querySelector("#privacy-requests-title"));
  assert.match(outlet.innerHTML, /href="\/your-data">Your data<\/a>/);
  assert.match(outlet.innerHTML, /id="privacy-requests"[\s\S]*?href="\/your-data">Go to Your data<\/a>/);
  assert.deepEqual(requests, []);
});

test("intimate image receipt starts a linked complaint with a new private reference", async () => {
  window.location.search = "?reason=intimate-image";
  renderSafety(outlet);
  const form = safetyForm();
  assert.equal(document.activeElement, form.elements.kind);
  form.elements.link.value = imageLink;
  form.elements.details.value = "A fictional sports photo to test the private reporting flow.";
  await form.fire("submit");
  const reported = requests[0].body.reference;
  assert.equal(select("receipt-complaint").hidden, false);
  select("receipt-complaint").fire("click");
  assert.equal(form.hidden, false);
  assert.equal(form.elements.originalReference.value, reported);
  assert.equal(document.activeElement, form.elements.details);
  assert.equal(form.elements.link.disabled, true);
  form.elements.link.value = "/unrelated";
  form.elements.details.value = "Please review the response to my original test report.";
  await form.fire("submit");
  const submitted = requests[1].body;
  assert.equal(submitted.kind, "intimate-complaint");
  assert.equal(submitted.originalReference, reported);
  assert.equal(submitted.link, "");
  assert.notEqual(submitted.reference, reported);
  assert.equal(select("reference").value, submitted.reference);
  assert.equal(select("receipt-complaint").hidden, true);
  assert.doesNotMatch(outlet.innerHTML, new RegExp(reported));
  assert.equal(window.location.search, "?reason=intimate-image");
});

test("checking an intimate report shows an action without saving the private reference in the route", async () => {
  renderSafety(outlet);
  answer = async () => ({request:{kind:"intimate-image", status:"closed", reply:"The fictional report was checked."}});
  statusForm().elements.reference.value = original.toUpperCase();
  await statusForm().fire("submit");
  assert.deepEqual(requests.at(-1), {path:"/api/safety/status", body:{reference:original}});
  assert.equal(select("status-complaint").hidden, false);
  select("status-complaint").fire("click");
  assert.equal(safetyForm().elements.originalReference.value, original);
  assert.equal(window.location.search, "");
  assert.doesNotMatch(outlet.innerHTML, new RegExp(original));
});

test("changed or unrelated status references never carry the previous original into a complaint", async () => {
  renderSafety(outlet);
  const input = statusForm().elements.reference;
  let finish;
  answer = () => new Promise(resolve => { finish = resolve; });
  input.value = original;
  const checking = statusForm().fire("submit");
  input.value = "11a00000-0000-4000-8000-000000000023";
  input.fire("input");
  finish({request:{kind:"intimate-image", status:"reviewing"}});
  await checking;
  assert.equal(select("status-complaint").hidden, true);
  select("status-complaint").fire("click");
  assert.equal(safetyForm().elements.originalReference.value, "");
  answer = async () => ({request:{kind:"intimate-complaint", status:"received"}});
  await statusForm().fire("submit");
  assert.equal(select("status-complaint").hidden, true);
});

test("direct complaint entry allows a lost reference and ordinary reports do not send it", async () => {
  window.location.search = "?reason=intimate-complaint";
  renderSafety(outlet);
  const form = safetyForm();
  assert.equal(form.elements.kind.value, "intimate-complaint");
  assert.equal(form.elements.originalReference.disabled, false);
  assert.equal(form.elements.link.disabled, false);
  form.elements.link.value = imageLink;
  form.elements.details.value = "I lost my original reference but can explain the issue.";
  await form.fire("submit");
  assert.equal(requests[0].body.link, imageLink);
  assert.equal("originalReference" in requests[0].body, false);
  select("complaint").fire("click");
  form.elements.originalReference.value = original;
  form.elements.details.value = "An unrelated case about the community and safety process.";
  await form.fire("submit");
  assert.equal(requests[1].body.kind, "complaint");
  assert.equal("originalReference" in requests[1].body, false);
});

test("an unusable original reference has a focused inline error and can be cleared without losing details", async () => {
  window.location.search = "?reason=intimate-complaint";
  renderSafety(outlet);
  const form = safetyForm();
  const details = "I can describe the original report even without its private reference.";
  form.elements.originalReference.value = original;
  form.elements.originalReference.fire("input");
  form.elements.details.value = details;
  form.elements.link.value = imageLink;
  answer = async () => { throw Object.assign(new Error("Check the original private reference."), {status:400, code:"safety_original_reference"}); };
  await form.fire("submit");
  const field = form.elements.originalReference, fieldError = outlet.querySelector("#safety-original-error");
  assert.equal(document.activeElement, field);
  assert.equal(field.attributes.get("aria-invalid"), "true");
  assert.equal(fieldError.hidden, false);
  assert.equal(form.elements.details.value, details);
  field.value = ""; field.fire("input");
  assert.equal(fieldError.hidden, true);
  assert.equal(field.attributes.has("aria-invalid"), false);
  answer = async () => ({request:{kind:"intimate-complaint", status:"received"}});
  await form.fire("submit");
  assert.equal(requests.at(-1).body.link, imageLink);
  assert.equal("originalReference" in requests.at(-1).body, false);
});

test("child-safety shortcut starts a plain-language report with optional contact", () => {
  window.location.search = "?reason=child-safety";
  renderSafety(outlet);
  const form = safetyForm();
  assert.equal(form.elements.kind.value, "child-safety");
  assert.equal(form.elements.contact.required, false);
  assert.match(form.querySelector("#safety-detail-help").textContent, /Share only the details we need/);
});
