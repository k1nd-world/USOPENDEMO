// node --experimental-test-module-mocks --test tools/owner_access_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
let request, calls;
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", lib), { exports:{
  serverRequest:async (path, options) => { calls.push({ path, options }); return request(path, options); },
} });
const { setOwnerAccess, getOwnerAccess, isOwnerActor, subscribeOwnerAccess,
  refreshOwnerAccess, unlockOwnerAccess, lockOwnerAccess } = await import(new URL("ownerAccess.js", lib));
const owner = { id:"fictional-owner", handle:"n1m", personalProfile:true, role:"observer" };
const other = { id:"fictional-hq", handle:"hq", personalProfile:true, role:"observer" };
const grant = (extra = {}) => ({ eligible:true, unlocked:true, expiresAt:new Date(Date.now() + 60000).toISOString(), ...extra });
const settle = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };

beforeEach(() => {
  calls = []; request = async () => ({ ok:true, ownerAccess:grant() });
  setOwnerAccess(null, null);
  globalThis.localStorage = { getItem() { throw new Error("No stored owner access"); }, setItem() { throw new Error("No stored owner access"); } };
  mock.timers.enable({ apis:["setTimeout", "Date"], now:new Date("2026-12-07T12:00:00Z") });
});
afterEach(() => { setOwnerAccess(null, null); mock.timers.reset(); });

test("access is account-bound, requires n1m plus server eligibility and preserves personal role", () => {
  const role = owner.role;
  setOwnerAccess(grant(), owner);
  assert.equal(getOwnerAccess(owner).unlocked, true);
  assert.equal(getOwnerAccess(other).eligible, false);
  assert.equal(owner.role, role);
  setOwnerAccess(grant(), other);
  assert.deepEqual(getOwnerAccess(other), { eligible:false, unlocked:false, expiresAt:null });
  assert.equal(isOwnerActor({ ...owner, handle:"@N1M" }), true);
  assert.equal(isOwnerActor({ handle:"n1m" }), false);
  setOwnerAccess(grant({ eligible:false }), owner);
  assert.equal(getOwnerAccess(owner).unlocked, false);
});

test("only the three owner endpoints are called, with no secret in returned state", async () => {
  setOwnerAccess({ eligible:true, unlocked:false }, owner);
  await refreshOwnerAccess(owner);
  const secret = "fictional-moderator-password";
  const result = await unlockOwnerAccess(owner, secret);
  request = async () => ({ ok:true, ownerAccess:{ eligible:true, unlocked:false, expiresAt:null } });
  await lockOwnerAccess(owner);
  assert.deepEqual(calls.map(call => call.path), ["/api/owner/status", "/api/owner/unlock", "/api/owner/lock"]);
  assert.deepEqual(JSON.parse(calls[1].options.body), { password:secret });
  assert.deepEqual(JSON.parse(calls[2].options.body), {});
  assert.equal(calls[0].options.method, undefined);
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(getOwnerAccess(owner)), /fictional-moderator-password/);
});

test("guests, other accounts and invalid password values cannot request access", async () => {
  await assert.rejects(refreshOwnerAccess(other), /@n1m/);
  await assert.rejects(refreshOwnerAccess(null), /@n1m/);
  for (const secret of ["", null, "x".repeat(129)]) await assert.rejects(unlockOwnerAccess(owner, secret), /moderator password/);
  assert.equal(calls.length, 0);
});

test("expiry revokes local capability and notifies mounted consumers", () => {
  setOwnerAccess(grant(), owner);
  const updates = [], unsubscribe = subscribeOwnerAccess(status => updates.push(status));
  mock.timers.tick(60001);
  assert.equal(getOwnerAccess(owner).unlocked, false);
  assert.equal(updates.at(-1).unlocked, false);
  unsubscribe();
});

test("logout/account switch discards a pending unlock response", async () => {
  let finish;
  setOwnerAccess({ eligible:true, unlocked:false }, owner);
  request = () => new Promise(resolve => { finish = resolve; });
  const pending = unlockOwnerAccess(owner, "fictional-secret"); await settle();
  setOwnerAccess(null, null);
  finish({ ok:true, ownerAccess:grant() });
  await assert.rejects(pending, /account or owner session changed/);
  assert.deepEqual(getOwnerAccess(owner), { eligible:false, unlocked:false, expiresAt:null });
});

test("later lock wins over an older status response", async () => {
  let finishStatus;
  setOwnerAccess(grant(), owner);
  request = (path) => path.endsWith("/status") ? new Promise(resolve => { finishStatus = resolve; })
    : Promise.resolve({ ok:true, ownerAccess:{ eligible:true, unlocked:false, expiresAt:null } });
  const pending = refreshOwnerAccess(owner); await settle();
  await lockOwnerAccess(owner);
  finishStatus({ ok:true, ownerAccess:grant() });
  await assert.rejects(pending, /owner session changed/);
  assert.equal(getOwnerAccess(owner).unlocked, false);
});

test("malformed and expired server grants cannot unlock controls", async () => {
  setOwnerAccess({ eligible:true, unlocked:false }, owner);
  request = async () => ({ ok:true });
  await assert.rejects(refreshOwnerAccess(owner), /did not confirm/);
  setOwnerAccess(grant({ expiresAt:"not-a-date" }), owner);
  assert.equal(getOwnerAccess(owner).unlocked, false);
  setOwnerAccess(grant({ expiresAt:new Date(Date.now() - 1).toISOString() }), owner);
  assert.equal(getOwnerAccess(owner).unlocked, false);
  setOwnerAccess(grant({ expiresAt:null }), owner);
  assert.equal(getOwnerAccess(owner).unlocked, false);
});
