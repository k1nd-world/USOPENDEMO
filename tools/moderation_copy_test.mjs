// node --test tools/moderation_copy_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { moderationGuidance, moderationReason, publicModerationMessage, reactionHeading } from "../assets/js/lib/moderationCopy.js";

test("known policy categories give plain reasons and concrete corrections without diagnostics", () => {
  for (const [category, pattern] of [
    ["personal_contact", /contact details/], ["targeted_violence", /threat of violence/],
    ["sexual_violence", /sexual harassment/], ["identity_hate", /hateful/],
    ["personal_degradation", /personal attack/], ["integrity_allegation", /allegation/],
    ["contextual_targeting", /context/], ["server_media_evidence", /image/],
  ]) {
    const result = {outcome:"block",category,reason:"private diagnostic: evidence hash and model score"};
    assert.match(moderationReason(result), pattern);
    const message = publicModerationMessage(result, {item:"comment"});
    assert.match(message.nextAction, /Edit your comment/);
    assert.match(message.nextAction, /appeal/);
    assert.doesNotMatch(JSON.stringify(message), /evidence hash|model score/);
  }
});

test("unknown categories never fall back to raw model or server reasons", () => {
  const result = {outcome:"review",category:"new_adapter_category",reason:"raw private detail a@example.invalid"};
  assert.doesNotMatch(moderationGuidance(result), /raw|example.invalid|adapter/);
  assert.doesNotMatch(JSON.stringify(publicModerationMessage(result)), /raw|example.invalid|adapter/);
  assert.match(moderationReason(result), /context/);
  assert.doesNotMatch(moderationReason({outcome:"review",category:"contextual_targeting"}), /pattern|replies|repeated/);
});

test("needs-review copy distinguishes a suggestion from an actual submission", () => {
  const message = publicModerationMessage({outcome:"review",category:"integrity_allegation"}, {item:"post",canSendForReview:true});
  assert.match(message.nextAction, /not been published or sent for review yet/);
  assert.match(message.nextAction, /choose Send for review/);
  for (const item of ["post", "comment", "reply"]) {
    for (const outcome of ["warning", "review"]) {
      const durable = publicModerationMessage({outcome}, {item,canSendForReview:true});
      assert.match(durable.nextAction, /After delivery is confirmed/);
      assert.match(durable.nextAction, /only you and the moderation team can see it until approval/);
      assert.match(durable.nextAction, /My submissions/);
      assert.doesNotMatch(durable.nextAction, /saved on this device|this preview|has been sent|was sent/);
    }
  }
  const unavailable = publicModerationMessage({outcome:"review"}, {item:"comment",canSendForReview:false});
  assert.doesNotMatch(unavailable.nextAction, /delivery is confirmed|My submissions|Send for review/);
});

test("service failure and uncertain publication have different truthful recovery actions", () => {
  const unavailable = publicModerationMessage({outcome:"review",category:"server_enforcement_unavailable"});
  assert.match(unavailable.reason, /unavailable/);
  assert.match(unavailable.nextAction, /draft is still here/);
  assert.match(unavailable.nextAction, /try Publish again/);
  const uncertain = publicModerationMessage({outcome:"review",category:"publication_commit_unavailable"}, {item:"comment"});
  assert.match(uncertain.reason, /whether your comment was published/);
  assert.match(uncertain.nextAction, /Check the feed before/);
  assert.doesNotMatch(uncertain.nextAction, /not published|stays private/);
});

test("reaction delivery heading and athlete preferences remain distinct", () => {
  assert.equal(reactionHeading({deliveredToAthlete:true,outcome:"clean"}), "Reaction sent");
  assert.equal(reactionHeading({outcome:"review"}), "Reaction held for review");
  assert.match(moderationGuidance({outcome:"review",category:"athlete_reply_boundary"}), /reply settings/);
});
