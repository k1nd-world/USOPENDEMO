// node --test tools/appeal_retry_test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const storage = new Map();
globalThis.localStorage = { getItem:key => storage.get(key) || null, setItem:(key, value) => storage.set(key, value) };
globalThis.window = { location:{ pathname:"/appeals", search:"" } };
const store = await import("../assets/js/store.js?v=4.24.1.brand1");
const { persistAppealOnServer } = await import("../assets/js/serverEvidence.js");
const { renderAppeals } = await import("../assets/js/pages/appeals.js");
let owner, appeal;
beforeEach(() => {
  store.resetDemo();
  owner = store.getProfile("u_trusted");
  store.hydrateServerIdentity(owner);
  appeal = {
    id:"ap_fictional_retry", userId:owner.id, moderationEventId:"fictional-event", receiptId:"fictional-receipt",
    statement:"Please reconsider the context of this fictional example.", status:"pending", durableStatus:"unavailable",
  };
  store.getState().appeals.push(appeal);
  globalThis.fetch = async () => ({ok:true,status:200,json:async () => ({ok:true,appeals:[],decisions:store.useCurrentUser().id === owner.id ? [{id:"server_fictional",receiptId:appeal.receiptId,userId:owner.id,contentType:"post",eventType:"block",category:"personal_contact",createdAt:new Date().toISOString()}] : []})});
});

test("retry keeps identity and statement, disables duplicates and stops after receipt", () => {
  const original = { ...appeal };
  assert.equal(store.canRetryAppeal(owner, appeal), true);
  assert.equal(store.beginAppealRetry(owner, appeal.id).ok, true);
  assert.equal(appeal.durableStatus, "pending");
  assert.equal(store.beginAppealRetry(owner, appeal.id).ok, false);
  assert.deepEqual([appeal.id, appeal.statement, appeal.moderationEventId, appeal.receiptId],
    [original.id, original.statement, original.moderationEventId, original.receiptId]);
  store.markAppealDurability(appeal.id, "stored");
  assert.equal(store.canRetryAppeal(owner, appeal), false);
  assert.equal(appeal.status, "pending");
});

test("guest, another account, resolved and seeded appeals cannot retry", () => {
  const seed = store.getState().appeals.find(item => item.id === "ap1");
  seed.durableStatus = "unavailable";
  assert.equal(store.canRetryAppeal(store.getProfile(seed.userId), seed), false);
  appeal.status = "upheld";
  assert.equal(store.beginAppealRetry(owner, appeal.id).ok, false);
  appeal.status = "pending";
  store.hydrateServerIdentity(store.getProfile("u_adult"));
  assert.equal(store.beginAppealRetry(store.useCurrentUser(), appeal.id).ok, false);
  assert.equal(store.beginAppealRetry(owner, appeal.id).ok, false);
  store.hydrateServerIdentity(null);
  assert.equal(store.beginAppealRetry(owner, appeal.id).ok, false);
});

test("lost-response receipt can reconcile a decision without reopening it", () => {
  store.beginAppealRetry(owner, appeal.id);
  store.markAppealDurability(appeal.id, "stored", {
    appealId:appeal.id, status:"corrected", resolvedAt:"2026-12-06T12:00:00Z", resolvedBy:"fictional-moderator",
  });
  assert.equal(appeal.status, "corrected");
  assert.equal(appeal.durableStatus, "stored");
  assert.equal(store.canRetryAppeal(owner, appeal), false);
  assert.equal(appeal.statement, "Please reconsider the context of this fictional example.");
});

test("persisted pending delivery is retryable after a reload, while an active request is not", async () => {
  assert.equal(store.beginAppealRetry(owner, appeal.id).ok, true);
  assert.equal(store.canRetryAppeal(owner, appeal), false);
  const reloaded = await import("../assets/js/store.js?appeal-reload-fixture");
  reloaded.hydrateServerIdentity(reloaded.getProfile(owner.id));
  const restored = reloaded.getState().appeals.find(item => item.id === appeal.id);
  assert.equal(restored.durableStatus, "pending");
  assert.equal(reloaded.canRetryAppeal(reloaded.useCurrentUser(), restored), true);
  assert.equal(reloaded.beginAppealRetry(reloaded.useCurrentUser(), restored.id).ok, true);
  assert.equal(reloaded.canRetryAppeal(reloaded.useCurrentUser(), restored), false);
  store.markAppealDurability(appeal.id, "unavailable");
});

test("guest and another account do not see this owner's appeal history", async () => {
  const outlet = { innerHTML:"", querySelector:() => null, querySelectorAll:() => [] };
  await renderAppeals(outlet);
  assert.match(outlet.innerHTML, /data-retry-appeal="ap_fictional_retry"/);
  store.hydrateServerIdentity(store.getProfile("u_adult"));
  await renderAppeals(outlet);
  assert.doesNotMatch(outlet.innerHTML, /fictional_retry|fictional example/);
  store.hydrateServerIdentity(null);
  await renderAppeals(outlet);
  assert.match(outlet.innerHTML, /\/sign-in\?next=appeals/);
  assert.doesNotMatch(outlet.innerHTML, /data-appeal-form|data-retry-appeal|fictional example/);
  assert.equal(store.submitAppeal(store.useCurrentUser(), "m4", "A fictional context explanation.").ok, false);
});

test("only a matching durable server acknowledgment counts as delivery", async () => {
  const payload = { appealId:appeal.id, statement:appeal.statement };
  globalThis.fetch = async () => ({ ok:true, status:200, json:async () => ({ ok:true, durable:true, appealId:"some-other-appeal" }) });
  await assert.rejects(persistAppealOnServer(payload), /did not confirm/);
  globalThis.fetch = async () => ({ ok:true, status:200, json:async () => ({ ok:true, durable:true, appealId:appeal.id, status:"pending", idempotent:true }) });
  assert.equal((await persistAppealOnServer(payload)).idempotent, true);
});

test("server reasons use plain category copy, and outcomes do not promise publication", async () => {
  store.getState().appeals = [];
  const outlet = {innerHTML:"",querySelector:() => null,querySelectorAll:() => []};
  await renderAppeals(outlet);
  assert.match(outlet.innerHTML, /This includes personal contact details/);
  assert.doesNotMatch(outlet.innerHTML, /Private adapter diagnostic|Decision details/);
  globalThis.fetch = async () => ({ok:true,status:200,json:async () => ({ok:true,appeals:[{...appeal,status:"overturned",durableStatus:"stored",reason:"The original sporting context was missed."}],decisions:[]})});
  await renderAppeals(outlet);
  assert.match(outlet.innerHTML, /does not automatically publish your original contribution/);
  assert.match(outlet.innerHTML, /Delivery confirmed/);
  assert.match(outlet.innerHTML, /The original sporting context was missed/);
});

test("private appeal statements remain outside the unsupported-emoji product rule", () => {
  const id = "fixture-private-appeal-emoji";
  store.getState().moderationEvents.push({id,userId:owner.id,eventType:"block",contentType:"post",reason:"Fixture decision",createdAt:new Date().toISOString()});
  const statement = "The private review context includes the quoted symbol 🐒.";
  const result = store.submitAppeal(owner, id, statement);
  assert.equal(result.ok, true);
  assert.equal(result.appeal.statement, statement);
});
