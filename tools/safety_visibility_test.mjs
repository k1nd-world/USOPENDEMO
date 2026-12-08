import assert from "node:assert/strict";
import { test } from "node:test";
import { hideReportedLink, isSafetyHiddenComment, isSafetyHiddenPost, isSafetyHiddenReaction, setSafetyVisibility } from "../assets/js/lib/safetyVisibility.js";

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
