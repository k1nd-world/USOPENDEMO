import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const pages = new URL("../assets/js/pages/", import.meta.url);
const api = "/api/safety/drill";
let authenticated, request, calls, nodes, outlet;
mock.module(new URL("../store.js?v=4.24.1.brand1", pages), {exports:{
  isServerAuthenticated: () => authenticated,
}});
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", pages), {exports:{
  serverRequest: (path, options) => {
    const body = options?.body ? JSON.parse(options.body) : undefined;
    calls.push({path, body});
    return request(path, body);
  },
}});
const {renderSafetyDrill} = await import(new URL("safetyDrill.js", pages));

class Node {
  constructor() { this.hidden = true; this.textContent = ""; this.innerHTML = ""; this.handlers = new Map(); }
  addEventListener(name, handler) { this.handlers.set(name, handler); }
  press() { this.focus(); this.handlers.get("click")(); }
  focus() { document.activeElement = this; }
}

const node = name => nodes.get(`[data-drill-${name}]`);
const settle = async () => { for (let n = 0; n < 8; n++) await Promise.resolve(); };
const accepted = {status:"accepted", sentAt:"2026-06-10T11:00:00Z"};
const waiting = {status:"pending", nextAttemptAt:"2026-06-10T11:10:00Z"};
const record = (mode, primary = waiting, backup = waiting) => ({
  id:"drill_fixture", ...(mode ? {mode} : {}), active:true,
  deliveries:{primary, backup},
});
const view = (role, drill = null) => ({role, drill, canStart:role === "primary", emailReady:true});

beforeEach(() => {
  authenticated = true;
  calls = [];
  request = async () => view("primary");
  nodes = new Map();
  const page = {isConnected:true, querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector, new Node());
    return nodes.get(selector);
  }};
  outlet = {innerHTML:"", querySelector:() => page};
  globalThis.document = {body:{}, documentElement:{}, activeElement:null};
  document.activeElement = document.body;
  mock.timers.enable({apis:["setTimeout"]});
});
afterEach(() => mock.timers.reset());

test("guest goes to sign-in without fetching the private drill", () => {
  authenticated = false;
  renderSafetyDrill(outlet);
  assert.match(outlet.innerHTML, /href="\/sign-in\?next=safety-drill"/);
  assert.deepEqual(calls, []);
});

test("delivery action waits for both acceptances and enables an immediate repeat after acknowledgement", async () => {
  renderSafetyDrill(outlet);
  await settle();
  assert.match(outlet.innerHTML, />Send both test emails</);
  assert.match(outlet.innerHTML, />Test backup escalation</);
  assert.equal(node("options").hidden, false);

  request = async () => ({drill:record("delivery")});
  node("start").press();
  await settle();
  assert.deepEqual(calls.at(-1), {path:api + "/start", body:{mode:"delivery"}});
  assert.equal(node("options").hidden, true);
  assert.equal(node("ack").hidden, true);
  assert.equal(document.activeElement, node("status"));
  assert.match(node("status").textContent, /Email delivery test in progress/);
  assert.match(node("results").innerHTML, /Primary responder.*Waiting to send/);
  assert.match(node("results").innerHTML, /Backup responder.*Waiting to send/);

  request = async () => view("primary", record("delivery", accepted));
  node("refresh").press();
  await settle();
  assert.equal(node("ack").hidden, true);
  assert.match(node("results").innerHTML, /Accepted by mail provider at 12:00 UK time/);

  const bothSent = record("delivery", accepted, accepted);
  request = async () => view("primary", bothSent);
  node("refresh").press();
  await settle();
  assert.equal(node("ack").hidden, false);
  assert.equal(node("ack").textContent, "Acknowledge email test");

  request = async () => ({drill:{...bothSent, active:false, acknowledgedAt:"2026-06-10T11:03:00Z", acknowledgedBy:"primary"}});
  node("ack").press();
  await settle();
  assert.deepEqual(calls.at(-1), {path:api + "/ack", body:{id:"drill_fixture"}});
  assert.match(node("status").textContent, /complete.*primary responder/);
  assert.equal(node("options").hidden, false);
  assert.equal(document.activeElement, node("start"));
  assert.equal(node("start").disabled, false);
  request = async () => ({drill:record("delivery")});
  node("start").press();
  await settle();
  assert.deepEqual(calls.at(-1), {path:api + "/start", body:{mode:"delivery"}});
});

test("backup cannot launch a drill and needs both email deliveries for delivery mode", async () => {
  request = async () => view("backup", record("delivery", waiting, accepted));
  renderSafetyDrill(outlet);
  await settle();
  assert.equal(node("options").hidden, true);
  assert.equal(node("ack").hidden, true);
  request = async () => view("backup", record("delivery", accepted, accepted));
  node("refresh").press();
  await settle();
  assert.equal(node("ack").hidden, false);
});

test("handoff uses the distinct action, warns the primary and retains the legacy mode", async () => {
  renderSafetyDrill(outlet);
  await settle();
  request = async () => ({drill:record("handoff", accepted)});
  node("handoff").press();
  await settle();
  assert.deepEqual(calls.at(-1), {path:api + "/start", body:{mode:"handoff"}});
  assert.equal(node("ack").hidden, false);
  assert.equal(node("ack").textContent, "Acknowledge as primary");
  assert.match(node("ack-help").textContent, /Acknowledging now stops the backup email/);
  assert.match(node("results").innerHTML, /Next attempt at 12:10 UK time/);

  request = async () => view("backup", record(undefined, accepted));
  node("refresh").press();
  await settle();
  assert.match(node("status").textContent, /Backup escalation test/);
  assert.equal(node("ack").hidden, true);
  request = async () => view("backup", record("handoff", accepted, accepted));
  node("refresh").press();
  await settle();
  assert.equal(node("ack").hidden, false);
  assert.equal(node("ack").textContent, "Acknowledge as backup");
});

test("an older automatic refresh cannot restore a completed drill or move focus", async () => {
  const active = record("delivery", accepted, accepted);
  request = async () => view("primary", active);
  renderSafetyDrill(outlet);
  await settle();
  let older;
  request = path => path === api ? new Promise(resolve => { older = resolve; }) :
    Promise.resolve({drill:{...active, active:false, acknowledgedAt:"2026-06-10T11:03:00Z", acknowledgedBy:"primary"}});
  mock.timers.tick(10000);
  node("ack").press();
  document.activeElement = node("owner");
  await settle();
  older(view("primary", active));
  await settle();
  assert.equal(node("ack").hidden, true);
  assert.equal(node("options").hidden, false);
  assert.equal(document.activeElement, node("owner"));
});

test("authorization loss clears delivery data and brings the resulting error into focus", async () => {
  request = async () => view("primary", record("delivery", accepted, accepted));
  renderSafetyDrill(outlet);
  await settle();
  request = async () => { throw Object.assign(new Error("Sign in again."), {status:401}); };
  node("ack").press();
  await settle();
  assert.equal(node("ack").hidden, true);
  assert.equal(node("options").hidden, true);
  assert.equal(node("results").innerHTML, "");
  assert.equal(node("error").textContent, "Sign in again.");
  assert.equal(document.activeElement, node("error"));
});
