// node --test tools/local_report_storage_test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const STATE_KEY = "k1nd_state_v4_15_authenticated_platform";
const PREFIX = "k1nd_device_report_v1:";
let storage, storageListeners, sequence = 0;

class DeviceStorage {
  constructor() { this.values = new Map(); this.reads = []; this.keyReads = 0; this.failReportWrite = false; this.failStateWrite = false; this.failRead = false; }
  get length() { return this.values.size; }
  key(index) { this.keyReads++; return [...this.values.keys()][index] ?? null; }
  getItem(key) { this.reads.push(key); if (this.failRead) throw new Error("Fictional blocked storage"); return this.values.get(key) ?? null; }
  setItem(key, value) {
    if ((this.failReportWrite && key.startsWith(PREFIX)) || (this.failStateWrite && key === STATE_KEY)) throw new Error("Fictional full storage");
    this.values.set(key, value);
  }
  removeItem(key) { this.values.delete(key); }
}
function webLocks() {
  const queues = new Map();
  return { request(name, options, callback) {
    const previous = queues.get(name) || Promise.resolve();
    const result = previous.then(callback);
    queues.set(name, result.catch(() => {}));
    return result;
  } };
}
async function tab(userId = "u_adult") {
  const store = await import(`../assets/js/store.js?report-storage-tab=${++sequence}`);
  if (userId) store.hydrateServerIdentity(store.getProfile(userId));
  return store;
}
const reportKeys = () => [...storage.values.keys()].filter(key => key.startsWith(PREFIX));
function storageEvent(key, oldValue = null) {
  for (const listener of storageListeners) listener({ key, oldValue, newValue:storage.getItem(key) });
}

beforeEach(() => {
  storage = new DeviceStorage(); storageListeners = new Set(); globalThis.localStorage = storage;
  globalThis.window = { addEventListener(type, listener) { if (type === "storage") storageListeners.add(listener); } };
  Object.defineProperty(globalThis, "navigator", { configurable:true, value:{ locks:webLocks() } });
});

test("saved report identity/reason survives reload and repeated reporting returns the original", async () => {
  const first = await tab();
  const saved = await first.addReport(first.useCurrentUser(), "post", "p1", "Personal abuse");
  assert.equal(saved.ok, true); assert.equal(saved.persisted, true); assert.equal(saved.alreadyReported, false);
  const reloaded = await tab();
  assert.deepEqual(reloaded.getReportFor("u_adult", "post", "p1"), saved.report);
  const duplicate = await reloaded.addReport(reloaded.useCurrentUser(), "post", "p1", "Spam or off-topic");
  assert.equal(duplicate.alreadyReported, true); assert.deepEqual(duplicate.report, saved.report);
  assert.equal(reportKeys().length, 1);
  assert.equal(reloaded.getState().reports.filter(row => row.source === "device-local").length, 1);
});

test("authentication and account/type/item identity scope saved actions", async () => {
  const owner = await tab();
  await owner.addReport(owner.useCurrentUser(), "post", "p1", "Personal abuse");
  const other = await tab("u_trusted");
  assert.equal(other.getReportFor("u_adult", "post", "p1"), null);
  assert.equal(other.getReportFor("u_trusted", "post", "p1"), null);
  assert.equal((await other.addReport(owner.useCurrentUser(), "post", "p1", "Spam")).ok, false);
  assert.equal((await other.addReport(other.useCurrentUser(), "post", "p1", "Spam")).alreadyReported, false);
  owner.getState().comments.push({ id:"p1", postId:"p1", authorId:"u_fan", content:"Fictional comment", createdAt:new Date().toISOString() });
  assert.equal((await owner.addReport(owner.useCurrentUser(), "comment", "p1", "Threat or safety concern")).ok, true);
  assert.equal(owner.getReportFor("u_adult", "post", "p1").reason, "Personal abuse");
  assert.equal(owner.getReportFor("u_adult", "comment", "p1").reason, "Threat or safety concern");
  owner.hydrateServerIdentity(null);
  assert.equal(owner.getReportFor("u_adult", "post", "p1"), null);
  assert.equal((await owner.addReport(owner.getProfile("u_adult"), "post", "p2", "Spam")).ok, false);
  assert.equal(reportKeys().length, 3);
});

test("fixtures do not masquerade as actual actions; legacy actual rows retain their identity and status", async () => {
  const first = await tab();
  assert.equal(first.getReportFor("u_adult", "comment", "c5"), null);
  const original = { id:"r_actual_legacy", reporterId:"u_adult", targetType:"comment", targetId:"c5", reason:"Legacy actual reason", status:"reviewed", createdAt:"2026-11-01T12:00:00Z" };
  first.getState().reports.push(original, { ...original, id:"r_later_duplicate", reason:"Later duplicate", createdAt:"2026-11-02T12:00:00Z" });
  storage.setItem(STATE_KEY, JSON.stringify(first.getState()));
  const restored = await tab();
  assert.equal(restored.getReportFor("u_adult", "comment", "c5").id, original.id);
  const duplicate = await restored.addReport(restored.useCurrentUser(), "comment", "c5", "Different reason");
  assert.equal(duplicate.alreadyReported, true); assert.equal(duplicate.report.id, original.id);
  assert.equal(duplicate.report.reason, original.reason); assert.equal(duplicate.report.status, "reviewed");
  assert.equal(restored.getState().reports.filter(row => row.source !== "fixture" && row.reporterId === "u_adult" && row.targetId === "c5").length, 1);
  assert.equal((await tab()).getReportFor("u_adult", "comment", "c5").id, original.id);
});

test("Web Locks serialize simultaneous tab confirmations and preserve the first chosen reason", async () => {
  const first = await tab(), second = await tab();
  const [a, b] = await Promise.all([
    first.addReport(first.useCurrentUser(), "post", "p2", "Personal abuse"),
    second.addReport(second.useCurrentUser(), "post", "p2", "Spam or off-topic"),
  ]);
  assert.equal(a.alreadyReported, false); assert.equal(b.alreadyReported, true);
  assert.deepEqual(a.report, b.report); assert.equal(b.report.reason, "Personal abuse");
  assert.equal(reportKeys().length, 1);
});

test("without Web Locks deterministic keys and fresh duplicate reads retain one stored item", async () => {
  Object.defineProperty(globalThis, "navigator", { configurable:true, value:{} });
  const first = await tab(), second = await tab();
  const a = await first.addReport(first.useCurrentUser(), "post", "p3", "Hate or discrimination");
  const b = await second.addReport(second.useCurrentUser(), "post", "p3", "Different reason");
  assert.equal(a.ok, true); assert.equal(b.alreadyReported, true); assert.deepEqual(a.report, b.report);
  assert.equal(reportKeys().length, 1);
  navigator.locks = { request:async () => { throw new Error("Unavailable transaction API"); } };
  const fallback = await first.addReport(first.useCurrentUser(), "post", "p4", "Spam");
  assert.equal(fallback.ok, true); assert.equal(reportKeys().length, 2);
});

test("persistence failures do not create an optimistic saved state and recover on retry", async () => {
  const store = await tab(); storage.failReportWrite = true;
  const failed = await store.addReport(store.useCurrentUser(), "post", "p1", "Personal abuse");
  assert.equal(failed.ok, false); assert.match(failed.error, /saved on this device/);
  assert.equal(store.getReportFor("u_adult", "post", "p1"), null);
  assert.equal(reportKeys().length, 0);
  assert.equal(store.getState().reports.filter(row => row.source === "device-local").length, 0);
  storage.failReportWrite = false; storage.failStateWrite = true;
  const saved = await store.addReport(store.useCurrentUser(), "post", "p1", "Personal abuse");
  assert.equal(saved.ok, true); // The dedicated report record, not the large social-state mirror, is authoritative.
  assert.equal((await tab()).getReportFor("u_adult", "post", "p1").id, saved.report.id);
});

test("render-time lookups do not parse/read the large social-state blob and storage events merge one item", async () => {
  const first = await tab(), second = await tab(); storage.reads = []; storage.keyReads = 0;
  for (let i = 0; i < 5; i++) second.getReportFor("u_adult", "post", "p1");
  assert.equal(storage.reads.includes(STATE_KEY), false);
  const saved = await first.addReport(first.useCurrentUser(), "post", "p1", "Personal abuse");
  let notified = 0; second.subscribe(() => { notified++; });
  storage.reads = []; storage.keyReads = 0; storageEvent(reportKeys()[0]);
  assert.equal(notified, 1); assert.equal(storage.keyReads, 0);
  assert.equal(second.getReportFor("u_adult", "post", "p1").id, saved.report.id);
  assert.equal(storage.reads.includes(STATE_KEY), false);
});

test("local staff status remains compatible and reviewed reports cannot be submitted again", async () => {
  const owner = await tab();
  const saved = await owner.addReport(owner.useCurrentUser(), "post", "p1", "Personal abuse");
  const staff = await tab("u_admin");
  assert.equal(staff.updateReportStatus(staff.useCurrentUser(), saved.report.id, "reviewed").ok, true);
  const reloaded = await tab();
  assert.equal(reloaded.getReportFor("u_adult", "post", "p1").status, "reviewed");
  const duplicate = await reloaded.addReport(reloaded.useCurrentUser(), "post", "p1", "New reason");
  assert.equal(duplicate.alreadyReported, true); assert.equal(duplicate.report.status, "reviewed");
  assert.equal(duplicate.report.reason, "Personal abuse");
});

test("removed/orphan items and identity changes while awaiting a lock cannot create reports", async () => {
  const store = await tab(); store.getState().posts.find(post => post.id === "p1").moderationStatus = "removed";
  assert.equal((await store.addReport(store.useCurrentUser(), "post", "p1", "Spam")).ok, false);
  assert.equal((await store.addReport(store.useCurrentUser(), "comment", "c1", "Spam")).ok, false);
  assert.equal((await store.addReport(store.useCurrentUser(), "comment", "missing", "Spam")).ok, false);
  let run;
  navigator.locks = { request:(name, options, callback) => new Promise(resolve => { run = () => resolve(callback()); }) };
  const pending = store.addReport(store.useCurrentUser(), "post", "p2", "Spam");
  store.hydrateServerIdentity(store.getProfile("u_trusted")); run();
  assert.equal((await pending).ok, false); assert.equal(reportKeys().length, 0);
});

test("only a first confirmed real report adds one privacy-safe local audit stub", async () => {
  const store = await tab();
  const before = store.getState().moderationEvents.filter(event => event.eventType === "report").length;
  storage.failReportWrite = true;
  await store.addReport(store.useCurrentUser(), "post", "p1", "Personal abuse");
  assert.equal(store.getState().moderationEvents.filter(event => event.eventType === "report").length, before);
  storage.failReportWrite = false;
  const result = await store.addReport(store.useCurrentUser(), "post", "p1", "Personal abuse");
  const events = store.getState().moderationEvents.filter(event => event.context?.reportId === result.report.id);
  assert.equal(events.length, 1); assert.equal(events[0].eventType, "report");
  assert.equal(events[0].originalText, "(reported content)"); assert.equal(events[0].reason, result.report.reason);
  const reloaded = await tab();
  await reloaded.addReport(reloaded.useCurrentUser(), "post", "p1", "Different reason");
  assert.equal(reloaded.getState().moderationEvents.filter(event => event.context?.reportId === result.report.id).length, 1);
  const legacy = { id:"r_legacy_audit", reporterId:"u_adult", targetType:"post", targetId:"p2", reason:"Legacy reason", status:"open", createdAt:"2026-11-01T12:00:00Z" };
  reloaded.getState().reports.push(legacy);
  await reloaded.addReport(reloaded.useCurrentUser(), "post", "p2", "New reason");
  assert.equal(reloaded.getState().moderationEvents.some(event => event.context?.reportId === legacy.id), false);
});
