import assert from "node:assert/strict";
import { mock, test } from "node:test";

const app = new URL("../assets/js/", import.meta.url);
const events = [];
mock.module(new URL("store.js?v=4.24.1.brand1", app), { exports: {
  commitSocialSnapshot() {},
  getLegacySocialPreferences: () => ({likedPostIds:[], followedProfileIds:[]}),
  getProfile() {}, useCurrentUser: () => null,
  hydrateServerIdentity: (...args) => events.push(["identity", ...args]),
  hydrateServerPlatform: (...args) => events.push(["platform", ...args]),
}});
const { loginServerSession } = await import(new URL("serverPlatform.js?v=4.24.1.brand1", app));
const user = {id:"fictional-member", handle:"fictionalmember", personalProfile:true};
const social = {viewerId:user.id, revision:5, blockedProfileIds:[]};
const login = {ok:true, user, csrfToken:"fictional-token", social};
const projection = {ok:true, session:{user}, profiles:[user], posts:[], comments:[], social};
const response = payload => new Response(JSON.stringify(payload), {status:200});

test("signing in replaces the guest roster before exposing the signed-in identity", async () => {
  events.length = 0;
  let finishProjection;
  const waiting = new Promise(resolve => { finishProjection = resolve; });
  globalThis.fetch = async path => path === "/api/auth/login" ? response(login) : waiting;
  const pending = loginServerSession(user.id, "fictional password");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, []);
  finishProjection(response(projection));
  await pending;
  assert.deepEqual(events, [["platform", projection, false], ["identity", user, social]]);
});

test("a failed projection never renders the guest roster as signed-in content", async () => {
  events.length = 0;
  globalThis.fetch = async path => {
    if (path === "/api/auth/login") return response(login);
    throw new Error("fictional offline request");
  };
  await loginServerSession(user.id, "fictional password");
  assert.deepEqual(events, [
    ["platform", {profiles:[], posts:[], comments:[], feedCursor:null}, false],
    ["identity", user, social],
  ]);
});
