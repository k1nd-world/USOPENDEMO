// node --test tools/personal_pilot_participation_test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setPersonalParticipation, getPersonalPilotPostIds, canCommentInPersonalPilot, personalPilotHref } from "../assets/js/lib/personalParticipation.js";

const member = { id:"fictional-member", personalProfile:true, role:"observer", canPost:false };
let catalog;
beforeEach(() => {
  setPersonalParticipation(undefined);
  catalog = { authenticated:true, posts:["p1", "p2", "p3"].map(id => ({ id, sport:"tennis", moderationStatus:"clean" })), comments:[
    { id:"c1", postId:"p1" }, { id:"c2", postId:"p1", parentId:"c1" }, { id:"c3", postId:"p2" },
  ] };
});

test("personal UI eligibility fails closed without authoritative bootstrap configuration", () => {
  assert.equal(canCommentInPersonalPilot(member, "p1", null, catalog), false);
  assert.equal(personalPilotHref(), "/feed");
  setPersonalParticipation({ personalCommentPostIds:["p1", "p2"] });
  assert.deepEqual(getPersonalPilotPostIds(), ["p1", "p2"]);
  assert.equal(personalPilotHref(), "/feed?post=p1");
  assert.equal(canCommentInPersonalPilot(member, "p1", null, catalog), true);
  assert.equal(canCommentInPersonalPilot(member, "p2", "c3", catalog), true);
  assert.equal(canCommentInPersonalPilot(member, "p3", null, catalog), false);
});

test("guest or non-personal callers cannot use this personal-member allowance", () => {
  setPersonalParticipation({ personalCommentPostIds:["p1", "p2"] });
  assert.equal(canCommentInPersonalPilot(member, "p1", null, { ...catalog, authenticated:false }), false);
  assert.equal(canCommentInPersonalPilot({ role:"observer" }, "p1", null, catalog), false);
  assert.equal(canCommentInPersonalPilot(member, null, null, catalog), false);
});

test("removed roots and cross-thread, missing or hidden ancestors remain closed", () => {
  setPersonalParticipation({ personalCommentPostIds:["p1", "p2"] });
  assert.equal(canCommentInPersonalPilot(member, "p1", "c2", catalog), true);
  assert.equal(canCommentInPersonalPilot(member, "p1", "c3", catalog), false);
  assert.equal(canCommentInPersonalPilot(member, "p1", "missing", catalog), false);
  catalog.comments[0].moderationStatus = "removed";
  assert.equal(canCommentInPersonalPilot(member, "p1", "c2", catalog), false);
  catalog.posts[1].moderationStatus = "removed";
  assert.equal(canCommentInPersonalPilot(member, "p2", null, catalog), false);
});

test("config replacement and returned ID copies cannot retain an obsolete grant", () => {
  setPersonalParticipation({ personalCommentPostIds:["p1", "p2", "p1", "//invalid"] });
  const ids = getPersonalPilotPostIds(); ids.push("p3");
  assert.deepEqual(getPersonalPilotPostIds(), ["p1", "p2"]);
  setPersonalParticipation({});
  assert.equal(canCommentInPersonalPilot(member, "p1", null, catalog), false);
});

test("the public store boundary keeps personal comments contextual and denies posts/reposts", async () => {
  const values = new Map();
  globalThis.localStorage = { getItem:key => values.get(key) ?? null, setItem:(key, value) => values.set(key, value) };
  const store = await import("../assets/js/store.js?personal-pilot-boundary");
  store.hydrateServerPlatform({ participation:{ personalCommentPostIds:["p1", "p2"] } });
  store.hydrateServerIdentity({ ...member, displayName:"Fictional Pilot", avatarUrl:"" });
  const owner = store.useCurrentUser();
  assert.equal(store.canComment(owner, "p1"), true);
  assert.equal(store.canComment(owner, "p2", "c5"), true);
  assert.equal(store.canComment(owner), false);
  assert.equal(store.canComment(owner, "p1", "c5"), false);
  assert.equal(store.canComment(owner, "p3"), false);
  assert.equal(store.canPublish(owner), false);
  assert.equal(store.toggleRepost(owner, "p1").ok, false);
  assert.equal(store.addComment(owner, "p3", "A patient rally made the difference.").ok, false);
  assert.equal(store.addPost(owner, "A patient rally made the difference.").ok, false);
  store.hydrateServerIdentity(store.getProfile("u_adult"));
  assert.equal(store.canComment(owner, "p1"), false);
  assert.equal(store.canComment(store.useCurrentUser(), "p3"), true);
  store.hydrateServerIdentity(null);
  assert.equal(store.canComment(owner, "p1"), false);
});
