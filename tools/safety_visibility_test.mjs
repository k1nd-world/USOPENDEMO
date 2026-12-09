import assert from "node:assert/strict";
import { test } from "node:test";
import { hideReportedLink, isSafetyHiddenComment, isSafetyHiddenPost, isSafetyHiddenReaction, publicAvatarVersion, setSafetyVisibility, visibleAvatarUrl } from "../assets/js/lib/safetyVisibility.js";

test("report hiding is scoped to the exact contribution and local identity", () => {
  const reaction = "arena_msg_" + "9".repeat(32);
  assert.equal(hideReportedLink("/feed?post=p1&reply=c1"), true);
  assert.equal(hideReportedLink("/arena?reaction=" + reaction), true);
  assert.equal(hideReportedLink("/feed?post=p2&post=p3"), false);
  assert.equal(isSafetyHiddenComment("c1"), true);
  assert.equal(isSafetyHiddenPost("p1"), false);
  assert.equal(isSafetyHiddenReaction(reaction), true);
  setSafetyVisibility("local-member", [
    {reporterId:"local-member", targetType:"post", targetId:"p2"},
  ]);
  assert.equal(isSafetyHiddenComment("c1"), false);
  assert.equal(isSafetyHiddenReaction(reaction), false);
  assert.equal(isSafetyHiddenPost("p2"), true);
  setSafetyVisibility(null);
  assert.equal(isSafetyHiddenComment("c1"), true);
  assert.equal(isSafetyHiddenPost("p2"), false);
});

test("a reported profile photo is hidden only for its reporter at the exact public version", () => {
  const version = "b".repeat(32);
  const photo = "/api/profile/avatars/" + version + ".jpg";
  const newer = "/api/profile/avatars/" + "c".repeat(32) + ".jpg";
  const pending = "/api/profile/avatars/pending/" + version + ".jpg";
  const fallback = "/assets/images/profile-avatar.svg";
  setSafetyVisibility(null);
  assert.equal(publicAvatarVersion(photo), version);
  for (const value of [photo + "?ref=1", photo + "#preview", photo + "\n", pending]) {
    assert.equal(publicAvatarVersion(value), null);
    assert.equal(hideReportedLink(value), false);
  }
  assert.equal(visibleAvatarUrl(photo), photo);
  assert.equal(hideReportedLink(photo), true);
  assert.equal(visibleAvatarUrl(photo), fallback);
  assert.equal(visibleAvatarUrl(newer), newer);
  setSafetyVisibility("unrelated-member");
  assert.equal(visibleAvatarUrl(photo), photo);
  setSafetyVisibility("profile-photo-reporter", [], [photo]);
  assert.equal(visibleAvatarUrl(photo), fallback);
  setSafetyVisibility(null);
});
