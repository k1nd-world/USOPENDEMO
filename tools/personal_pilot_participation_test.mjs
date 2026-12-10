// node --test tools/personal_pilot_participation_test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setPersonalParticipation, canCommentInPersonalPilot } from "../assets/js/lib/personalParticipation.js";
import { setSafetyVisibility } from "../assets/js/lib/safetyVisibility.js";

const member = { id:"fictional-member", personalProfile:true, role:"observer", canPost:false };
const currentPolicy = { personalCommentPostIds:["p1", "p2"], personalCommentPublications:true };
const publication = {id:"p_publication", publicationId:"pub_fixture", authorId:"u_athlete", sport:"football", moderationStatus:"clean", content:"A fixture post."};
let catalog;
beforeEach(() => {
  setPersonalParticipation(undefined);
  setSafetyVisibility(member.id);
  catalog = { authenticated:true, posts:[...["p1", "p2", "p3"].map(id => ({ id, sport:"tennis", moderationStatus:"clean" })), {...publication}], comments:[
    { id:"c1", postId:"p1" }, { id:"c2", postId:"p1", parentId:"c1" }, { id:"c3", postId:"p2" },
    { id:"c_live", postId:publication.id, authorId:"u_adult" },
  ] };
});

test("eligibility follows the current server config and keeps only the designated sample threads open", () => {
  assert.equal(canCommentInPersonalPilot(member, publication.id, null, catalog), false);
  assert.equal(canCommentInPersonalPilot(member, "p1", null, catalog), false);
  setPersonalParticipation({ personalCommentPostIds:["p1", "p2"] });
  assert.equal(canCommentInPersonalPilot(member, "p1", null, catalog), true);
  assert.equal(canCommentInPersonalPilot(member, publication.id, null, catalog), false);
  setPersonalParticipation(currentPolicy);
  assert.equal(canCommentInPersonalPilot(member, "p2", "c3", catalog), true);
  assert.equal(canCommentInPersonalPilot(member, "p3", null, catalog), false);
  assert.equal(canCommentInPersonalPilot(member, publication.id, "c_live", catalog), true);
});

test("guest or non-personal callers cannot use the personal-member allowance", () => {
  setPersonalParticipation(currentPolicy);
  assert.equal(canCommentInPersonalPilot(member, publication.id, null, { ...catalog, authenticated:false }), false);
  assert.equal(canCommentInPersonalPilot({ role:"observer" }, publication.id, null, catalog), false);
  assert.equal(canCommentInPersonalPilot(member, null, null, catalog), false);
});

test("removed and reported roots, hidden authors and missing or cross-thread ancestors remain closed", () => {
  setPersonalParticipation(currentPolicy);
  assert.equal(canCommentInPersonalPilot(member, "p1", "c2", catalog), true);
  assert.equal(canCommentInPersonalPilot(member, "p1", "c3", catalog), false);
  assert.equal(canCommentInPersonalPilot(member, "p1", "missing", catalog), false);
  catalog.comments[0].moderationStatus = "removed";
  assert.equal(canCommentInPersonalPilot(member, "p1", "c2", catalog), false);
  catalog.posts[1].moderationStatus = "removed";
  assert.equal(canCommentInPersonalPilot(member, "p2", null, catalog), false);
  const maskedAuthor = id => id === "u_adult";
  assert.equal(canCommentInPersonalPilot(member, publication.id, "c_live", {...catalog, isAuthorHidden:maskedAuthor}), false);
  const maskedPost = id => id === "u_athlete";
  assert.equal(canCommentInPersonalPilot(member, publication.id, null, {...catalog, isAuthorHidden:maskedPost}), false);
  setSafetyVisibility(member.id, [], ["/feed?post=p_publication"]);
  assert.equal(canCommentInPersonalPilot(member, publication.id, null, catalog), false);
});

test("the signed-in store permits ordinary replies while honoring explicit posting pauses", async () => {
  const values = new Map();
  globalThis.localStorage = { getItem:key => values.get(key) ?? null, setItem:(key, value) => values.set(key, value) };
  const store = await import("../assets/js/store.js?personal-pilot-boundary");
  store.hydrateServerPlatform({ participation:currentPolicy, posts:[...store.getState().posts, publication] });
  const profile = {...member, displayName:"Fictional Pilot", avatarUrl:""};
  store.hydrateServerIdentity(profile);
  const paused = store.useCurrentUser();
  assert.equal(store.canComment(paused, "p1"), true);
  assert.equal(store.canComment(paused, "p2", "c5"), true);
  assert.equal(store.canComment(paused, "p1", "c5"), false);
  assert.equal(store.canComment(paused, "p3"), false);
  assert.equal(store.canComment(paused, publication.id), true);
  assert.equal(store.canPublish(paused), false);
  assert.equal(store.toggleRepost(paused, "p1").ok, false);
  assert.match(store.addPost(paused, "A patient rally made the difference.").error, /Posting is paused/);
  store.hydrateServerIdentity({...profile, canPost:true});
  const active = store.useCurrentUser();
  assert.equal(store.canPublish(active), true);
  assert.match(store.addPost(active, "A patient rally made the difference.").error, /server-verified publication/);
  store.hydrateServerIdentity(store.getProfile("u_adult"));
  assert.equal(store.canComment(active, "p1"), false);
  assert.equal(store.canPublish(active), false);
  assert.equal(store.canComment(store.useCurrentUser(), "p3"), true);
  store.hydrateServerIdentity(null);
  assert.equal(store.canComment(active, publication.id), false);
  assert.equal(store.canPublish(active), false);
});
