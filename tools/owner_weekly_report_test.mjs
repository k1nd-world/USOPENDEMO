import assert from "node:assert/strict";
import {afterEach, beforeEach, mock, test} from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
const endpoint = "/api/owner/weekly-report";
const now = new Date("2026-12-10T15:00:00Z");
let allowed, response, calls, urls, revoked, panel, cleanup;

mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1",lib), {exports:{
  serverRequest:(path, options) => { calls.push({path, options}); return response(path, options); },
}});
const {mountOwnerWeeklyReport} = await import(new URL("ownerWeeklyReport.js",lib));

const report = (extra = {}) => ({
  from:"2026-12-03", to:"2026-12-09", timeZone:"Europe/London", asOf:now.toISOString(), groups:[
    {id:"safety", label:"Safety", metrics:[
      {label:"Safety cases received",value:0,unit:"count"}, {label:"Safety cases closed",value:0,unit:"count"},
      {label:"Median time to acknowledge urgent cases received",value:null,unit:"minutes"},
    ]},
    {id:"workload", label:"Workload now", metrics:[{label:"Open safety cases",value:0,unit:"count"}]},
  ], ...extra,
});

class Node {
  constructor() {
    this.events = new Map(); this.nodes = new Map(); this.attrs = new Map();
    this.isConnected = true; this.innerHTML = ""; this.textContent = ""; this.value = "";
    this.open = false; this.hidden = true; this.disabled = false;
  }
  addEventListener(name, callback) { this.events.set(name, callback); }
  querySelector(selector) {
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Node());
    return this.nodes.get(selector);
  }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { this.attrs.delete(name); delete this[name]; }
  focus() { document.activeElement = this; }
  fire(name) {
    let prevented = false;
    this.events.get(name)?.({target:this, preventDefault() { prevented = true; }});
    return prevented;
  }
}

const node = name => panel.querySelector("[data-weekly-" + name + "]");
const fields = () => node("form").elements;
const settle = () => new Promise(resolve => setImmediate(resolve));
function mount() { cleanup = mountOwnerWeeklyReport(panel, () => allowed); }
async function open() { node("disclosure").open = true; node("disclosure").fire("toggle"); await settle(); }
async function run() { node("run").focus(); node("form").fire("submit"); await settle(); }

beforeEach(() => {
  allowed = true; calls = []; urls = []; revoked = []; panel = new Node();
  node("form").elements = {from:new Node(), to:new Node()};
  response = async () => ({ok:true, report:report()});
  globalThis.document = {activeElement:null, body:{}};
  mock.timers.enable({apis:["Date"], now});
  mock.method(URL, "createObjectURL", blob => { urls.push(blob); return "blob:fictional-" + urls.length; });
  mock.method(URL, "revokeObjectURL", url => revoked.push(url));
});
afterEach(() => { cleanup?.(); mock.restoreAll(); mock.timers.reset(); });

test("only unlocked Owner can mount, and collapse defers all fetching", async () => {
  allowed = false; mount();
  assert.equal(panel.innerHTML,""); assert.equal(calls.length,0);
  allowed = true; mount();
  assert.match(panel.innerHTML,/<summary>Weekly report<\/summary>/);
  assert.equal(calls.length,0);
  await open();
  assert.equal(calls[0].path, endpoint);
  assert.equal(calls[0].options.cache,"no-store");
  assert.equal(fields().from.value,"2026-12-03");
  assert.equal(fields().to.value,"2026-12-09");
  assert.equal(fields().to.max,"2026-12-10");
  node("disclosure").open = false; node("disclosure").fire("toggle");
  await open();
  assert.equal(calls.length,1, "an already loaded report stays available during this unlocked visit");
});

test("a confirmed all-zero report exports counts with clear period and current snapshot scope", async () => {
  mount(); await open();
  const html = node("results").innerHTML;
  assert.match(html,/Totals come from retained records/);
  assert.match(html,/No timing sample/);
  assert.match(html,/class="owner-weekly-snapshot"[\s\S]+Workload now[\s\S]+independent of the date range/);
  assert.equal(node("download").hidden,false);
  assert.equal(node("download").download,"k1nd-weekly-report-2026-12-03-to-2026-12-09.csv");
  const csv = await urls[0].text();
  assert.match(csv,/"2026-12-03","2026-12-09","2026-12-10T15:00:00.000Z","Selected period","Safety","Safety cases received","0","count"/);
  assert.match(csv,/"","","2026-12-10T15:00:00.000Z","Current snapshot","Workload now","Open safety cases","0","count"/);
  assert.doesNotMatch(csv,/acknowledge/);
});

test("invalid dates stay local, explicit today is allowed, and editing invalidates CSV", async () => {
  mount(); await open();
  fields().from.value = "2026-09-10";
  fields().to.value = "2026-12-10";
  node("form").fire("input");
  assert.equal(node("download").hidden,true);
  assert.deepEqual(revoked,["blob:fictional-1"]);
  await run();
  assert.equal(calls.length,1);
  assert.match(node("error").textContent,/90 days/);
  assert.equal(document.activeElement,fields().to);
  fields().from.value = "2026-09-12";  // Inclusive 90 days.
  response = async () => ({ok:true,report:report({from:"2026-09-12",to:"2026-12-10"})});
  await run();
  assert.equal(calls.at(-1).path,endpoint+"?from=2026-09-12&to=2026-12-10");
  assert.equal(node("error").hidden,true);
  assert.equal(document.activeElement,node("results").querySelector("[data-weekly-result-heading]"));
});

test("bad projections and access failures leak no fields and retry an authentic report", async () => {
  response = async () => ({ok:true,report:report({groups:[
    {id:"safety",label:"Safety",metrics:[{label:"=fictional sensitive text",value:5,unit:"count"}]},
  ]})});
  mount(); await open();
  assert.match(node("error").textContent,/Try again/);
  assert.doesNotMatch(node("error").textContent,/fictional sensitive/);
  assert.equal(node("results").innerHTML,""); assert.equal(urls.length,0);
  response = async () => { throw Object.assign(new Error("private backend detail"),{status:403}); };
  await run();
  assert.match(node("error").textContent,/Unlock Owner controls again/);
  response = async () => ({ok:true,report:report({groups:[]})});
  await run();
  assert.match(node("results").innerHTML,/No reporting figures/);
  assert.equal(node("download").hidden,true);
});

test("closing or locking aborts pending responses and removes the in-memory download", async () => {
  let finish;
  response = () => new Promise(resolve => {finish = resolve;});
  mount();
  await open();
  const first = calls[0].options.signal;
  node("disclosure").open = false; node("disclosure").fire("toggle");
  assert.equal(first.aborted,true);
  finish({ok:true,report:report()}); await settle();
  assert.equal(node("results").innerHTML,""); assert.equal(urls.length,0);
  response = async () => ({ok:true,report:report()});
  await open();
  allowed = false;
  assert.equal(node("download").fire("click"),true);
  cleanup();
  assert.equal(panel.innerHTML,""); assert.deepEqual(revoked,["blob:fictional-1"]);
});
